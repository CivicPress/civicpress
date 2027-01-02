/**
 * Record Store — owns CRUD for `records` plus the search-index glue
 * (`indexRecord` / `searchRecords` / `removeRecordFromIndex`).
 *
 * Extracted from `database-service.ts` as part of Phase 2d W2-T5
 * decomposition. Method bodies are moved verbatim; only the receiver
 * changes (the store owns adapter + optional search-service refs).
 * The orchestrator delegates one-liners to this store so external
 * consumers see no signature change.
 */

import { DatabaseAdapter, SqlParam } from '../database-adapter.js';
import { Logger } from '../../utils/logger.js';
import { SearchService } from '../../search/search-service.js';
import type {
  RecordRow,
  CountRow,
  SearchIndexRow,
} from '../types/row-types.js';

/**
 * How many rows `limit: 'all'` will materialize before it refuses to run.
 *
 * `'all'` exists so callers that need a COMPLETE set can say so instead of
 * guessing a page size, but "complete" still has to fit in memory. Rather than
 * quietly clipping the result — the exact failure this contract was written to
 * kill — a corpus past this cap throws and names the paging escape hatch. The
 * value matches the ceiling the three former hand-rolled scan loops already
 * accepted (200 rows x 500 pages) and sits far above any realistic municipal
 * corpus, so crossing it means something is wrong, not merely large.
 *
 * Shared by `listRecords` and `searchRecords` so "all" means one thing here.
 */
export const ALL_ROWS_HARD_CAP = 100_000;

/**
 * The `media.*` keys of the session schema that point at a file ("Path or
 * URL", session-schema.json). A file named by one of them belongs to the
 * record — see RecordStore.fileRecordVisibility. Fixed identifiers: they are
 * spliced into a JSON path, never taken from input.
 */
const MEDIA_FILE_KEYS = [
  'transcript',
  'recording',
  'minutes',
  'agenda',
] as const;

/**
 * A date in the one text form the `records` date columns hold: SQLite's own
 * CURRENT_TIMESTAMP form, UTC, `YYYY-MM-DD HH:MM:SS`. Lists sort these
 * columns as TEXT, so a second form (`2026-12-31T23:18:08.779Z`) sorts above
 * every same-day row in the other form, whatever the time (Mac check of
 * 2fb72349). Null for anything that is not a date. A form with a space and no
 * zone is read as UTC, as SQLite writes it.
 */
export function toDbTimestamp(value: unknown): string | null {
  let ms = NaN;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'string' && value.trim()) {
    const v = value.trim();
    ms = Date.parse(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v)
        ? `${v.replace(' ', 'T')}Z`
        : v
    );
  }
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

export class RecordStore {
  private adapter: DatabaseAdapter;
  private searchService?: SearchService;
  private logger: Logger;

  constructor(
    adapter: DatabaseAdapter,
    searchService?: SearchService,
    logger?: Logger
  ) {
    this.adapter = adapter;
    this.searchService = searchService;
    this.logger = logger || new Logger();
  }

  // Search index management
  async indexRecord(recordData: {
    recordId: string;
    recordType: string;
    title: string;
    content?: string;
    tags?: string;
    metadata?: string;
  }): Promise<void> {
    // Use search service if available (handles FTS indexing)
    if (this.searchService) {
      try {
        let metadata: Record<string, unknown> | null = null;
        if (recordData.metadata) {
          try {
            metadata = JSON.parse(recordData.metadata) as Record<
              string,
              unknown
            >;
          } catch {
            metadata = null;
          }
        }

        await this.searchService.indexRecord({
          recordId: recordData.recordId,
          recordType: recordData.recordType,
          title: recordData.title,
          content: recordData.content,
          tags: recordData.tags,
          metadata: metadata ?? undefined,
        });
        return;
      } catch (error) {
        // Fall back to old method if search service fails
        this.logger.warn(
          'Search service indexing failed, falling back to basic indexing',
          {
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    }

    // Fallback: Basic indexing (no FTS)
    // Delete existing index entry if it exists
    await this.adapter.execute(
      'DELETE FROM search_index WHERE record_id = ? AND record_type = ?',
      [recordData.recordId, recordData.recordType]
    );

    // Insert new index entry
    await this.adapter.execute(
      'INSERT INTO search_index (record_id, record_type, title, content, tags, metadata) VALUES (?, ?, ?, ?, ?, ?)',
      [
        recordData.recordId,
        recordData.recordType,
        recordData.title,
        recordData.content,
        recordData.tags,
        recordData.metadata,
      ]
    );
  }

  /**
   * Search the index, most relevant first.
   *
   * Same limit contract as {@link RecordStore.listRecords}: a page size, or
   * `'all'` for every match, and omitting it means `'all'`.
   *
   * It returns `total` — the count of ALL matches, not of the page — for the
   * same reason. This used to hand back a bare array with a silent default of
   * 20, which made truncation not merely easy to miss but genuinely
   * undetectable: with no total, a caller holding 20 rows had nothing to
   * compare them against. The layer above filled that vacuum by reporting
   * `total: resultRecords.length` — the page size relabelled as the corpus
   * count — so a search matching 500 records told the user there were 20, in
   * one page, whenever the FTS service was down.
   */
  async searchRecords(
    query: string,
    options?: {
      type?: string;
      status?: string;
      /** Page size, or `'all'` for every match. Defaults to `'all'`. */
      limit?: number | 'all';
      offset?: number;
      sort?: string;
    }
  ): Promise<{ results: Array<{ record_id: string }>; total: number }> {
    // Resolve the window ONCE, for both paths. They used to disagree: the FTS
    // path defaulted to 20 while the LIKE fallback below applied no limit at
    // all and silently dropped `offset` unless a limit came with it. So the
    // same query returned a different result set depending on whether the
    // search service happened to be up — and a fallback is exactly when nobody
    // is looking. `??` keeps an explicit `limit: 0` from being re-read as
    // "unset".
    const limit = options?.limit ?? 'all';
    const offset = options?.offset ?? 0;
    // The engines below take a number. Asking for one row MORE than the cap is
    // what makes `'all'` honest without a second COUNT: if that extra row comes
    // back, the result set was larger than we promised to return and we throw
    // instead of handing over a quietly clipped page.
    const sqlLimit = limit === 'all' ? ALL_ROWS_HARD_CAP + 1 : limit;

    // Use search service if available (FTS search)
    if (this.searchService) {
      // The result is checked and returned OUTSIDE the catch on purpose. The
      // over-cap guard below throws, and a throw raised inside this try would
      // be swallowed by the fallback handler — turning "this result set is too
      // big to return honestly" into a silent downgrade to LIKE search, which
      // is the failure mode this whole contract exists to prevent. Only a
      // genuine search-service fault may fall through.
      let ftsResult:
        | { results: Array<{ record_id: string }>; total: number }
        | undefined;
      try {
        ftsResult = await this.searchService.search(query, {
          type: options?.type,
          status: options?.status,
          limit: sqlLimit,
          offset,
          sort: options?.sort,
        });
      } catch (error) {
        // Fall back to old method if search service fails
        this.logger.warn('Search service failed, falling back to LIKE search', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (ftsResult) {
        this.assertNotOverCap(limit, ftsResult.results.length);
        return { results: ftsResult.results, total: ftsResult.total };
      }
    }

    // Fallback: Old LIKE-based search
    const recordType = options?.type;
    let sql = `
      SELECT si.* FROM search_index si
      INNER JOIN records r ON si.record_id = r.id
      WHERE (si.title LIKE ? OR si.content LIKE ? OR si.tags LIKE ?)
      AND (r.workflow_state IS NULL OR r.workflow_state != ?)
    `;
    const params: SqlParam[] = [
      `%${query}%`,
      `%${query}%`,
      `%${query}%`,
      'internal_only',
    ];

    if (recordType) {
      const typeFilters = recordType.split(',').map((t) => t.trim());
      if (typeFilters.length === 1) {
        sql += ' AND si.record_type = ?';
        params.push(typeFilters[0]);
      } else {
        const placeholders = typeFilters.map(() => '?').join(',');
        sql += ` AND si.record_type IN (${placeholders})`;
        params.push(...typeFilters);
      }
    }

    // Comma-separated, like `type` above and like the FTS builder. A bare
    // equality here would make the LIKE fallback disagree with FTS about what a
    // status LIST means — and the fallback runs exactly when the search service
    // is down, i.e. when nobody is watching.
    if (options?.status) {
      const statusFilters = options.status
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (statusFilters.length === 1) {
        sql += ' AND r.status = ?';
        params.push(statusFilters[0]);
      } else if (statusFilters.length > 1) {
        const placeholders = statusFilters.map(() => '?').join(',');
        sql += ` AND r.status IN (${placeholders})`;
        params.push(...statusFilters);
      }
    }

    // Count ALL matches before the window narrows the query. Captured here,
    // after every filter is in `sql` but before ORDER BY / LIMIT, so it counts
    // the same rows the page is drawn from. Without this the layer above had
    // nothing to report but the page size, which it did.
    const countSql = sql.replace('SELECT si.*', 'SELECT COUNT(*) as count');
    const countResult = await this.adapter.query<CountRow>(countSql, params);
    const total = countResult[0].count;

    // Apply ordering with kind priority and user sort
    const sortOption = options?.sort || 'updated_desc';
    const kindPriority = `CASE
      WHEN json_extract(r.metadata, '$.kind') = 'root' THEN 3
      WHEN json_extract(r.metadata, '$.kind') = 'chapter' THEN 2
      ELSE 1
    END`;
    let userSort = '';
    switch (sortOption) {
      case 'updated_desc':
        userSort = 'si.updated_at DESC';
        break;
      case 'created_desc':
        userSort = 'r.created_at DESC';
        break;
      case 'title_asc':
        userSort = 'LOWER(si.title) ASC, r.created_at DESC';
        break;
      case 'title_desc':
        userSort = 'LOWER(si.title) DESC, r.created_at DESC';
        break;
      default:
        userSort = 'si.updated_at DESC';
    }
    sql += ` ORDER BY ${kindPriority} ASC, ${userSort}`;

    sql += ' LIMIT ? OFFSET ?';
    params.push(sqlLimit, offset);

    const results = await this.adapter.query<SearchIndexRow>(sql, params);
    this.assertNotOverCap(limit, results.length);

    return { results, total };
  }

  /**
   * Guard for `limit: 'all'`: the query asked for one row past the cap, so
   * receiving that row proves the honest answer is bigger than we agreed to
   * materialize. Refuse loudly instead of returning the clipped set, which
   * would be indistinguishable from a complete one.
   */
  private assertNotOverCap(limit: number | 'all', received: number): void {
    if (limit === 'all' && received > ALL_ROWS_HARD_CAP) {
      throw new Error(
        `searchRecords: refusing to materialize more than ${ALL_ROWS_HARD_CAP} ` +
          `rows for limit:'all'. Pass an explicit numeric limit and page ` +
          `through the results instead.`
      );
    }
  }

  async removeRecordFromIndex(
    recordId: string,
    recordType: string
  ): Promise<void> {
    // Remove from search service if available (clears FTS5 and cache)
    if (this.searchService) {
      await this.searchService.removeRecord(recordId, recordType);
    }

    // Also remove from search_index table directly (for fallback searches)
    await this.adapter.execute(
      'DELETE FROM search_index WHERE record_id = ? AND record_type = ?',
      [recordId, recordType]
    );
  }

  // Record management
  async createRecord(recordData: {
    id: string;
    title: string;
    type: string;
    status?: string;
    workflow_state?: string | null;
    content?: string;
    metadata?: string;
    geography?: string;
    attached_files?: string;
    linked_records?: string;
    linked_geography_files?: string;
    path?: string;
    author: string;
    /**
     * The record's creation / last-change time. Omitted: the time of the
     * insert. A record published from a draft passes the DRAFT's creation
     * time: without it the row said "created at the first publication", and
     * the next publish wrote that date into the record file (S12).
     */
    created_at?: string;
    updated_at?: string;
  }): Promise<void> {
    await this.adapter.execute(
      'INSERT INTO records (id, title, type, status, workflow_state, content, metadata, geography, attached_files, linked_records, linked_geography_files, path, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))',
      [
        recordData.id,
        recordData.title,
        recordData.type,
        recordData.status || 'draft',
        recordData.workflow_state !== undefined
          ? recordData.workflow_state
          : 'draft',
        recordData.content,
        recordData.metadata,
        recordData.geography,
        recordData.attached_files,
        recordData.linked_records,
        recordData.linked_geography_files,
        recordData.path,
        recordData.author,
        toDbTimestamp(recordData.created_at),
        toDbTimestamp(recordData.updated_at),
      ]
    );

    // Extract tags from metadata for indexing
    let tags = '';
    if (recordData.metadata) {
      try {
        const metadata = JSON.parse(recordData.metadata);
        if (metadata.tags) {
          // Handle both array and string formats
          tags = Array.isArray(metadata.tags)
            ? metadata.tags.join(',')
            : typeof metadata.tags === 'string'
              ? metadata.tags
              : '';
        }
      } catch {
        // If metadata parsing fails, tags remain empty
      }
    }

    // Index the record for search
    await this.indexRecord({
      recordId: recordData.id,
      recordType: recordData.type,
      title: recordData.title,
      content: recordData.content,
      tags,
      metadata: recordData.metadata,
    });
  }

  async getRecord(id: string): Promise<RecordRow | null> {
    const rows = await this.adapter.query<RecordRow>(
      'SELECT *, attached_files FROM records WHERE id = ?',
      [id]
    );
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Every `document_number` already assigned to records of a type.
   *
   * Legal numbering has to be unique and gapless-ish per year, so the
   * generator needs to know what has already been issued. `document_number`
   * lives inside the metadata JSON rather than its own column, so this reads
   * it with json_extract and returns only the non-null values — parsing the
   * prefix/year/sequence is the generator's job, since the format is
   * per-type configuration.
   */
  async getDocumentNumbers(recordType: string): Promise<string[]> {
    const rows = await this.adapter.query<{ document_number: string | null }>(
      `SELECT json_extract(metadata, '$.document_number') AS document_number
       FROM records
       WHERE type = ? AND json_extract(metadata, '$.document_number') IS NOT NULL`,
      [recordType]
    );
    return rows
      .map((row) => row.document_number)
      .filter((value): value is string => typeof value === 'string');
  }

  /**
   * Every document number RESERVED for a type, issued or not yet written.
   *
   * `getDocumentNumbers` only sees numbers that reached a record row, which is
   * one step too late to decide the next sequence: between reserving a number
   * and inserting the record there is a window (a whole saga, on the publish
   * path) in which a concurrent create would read the same "highest issued"
   * and pick the same next number. Reservations close that window, and reading
   * both sources means a database predating this table — where numbers exist
   * only in record metadata — still gets the right answer with no backfill.
   */
  async getReservedDocumentNumbers(recordType: string): Promise<string[]> {
    const rows = await this.adapter.query<{ document_number: string }>(
      `SELECT document_number FROM document_numbers WHERE record_type = ?`,
      [recordType]
    );
    return rows
      .map((row) => row.document_number)
      .filter((value): value is string => typeof value === 'string');
  }

  /**
   * Claim `documentNumber` for `recordId`. True if this caller won it.
   *
   * The whole point is the return value: `INSERT OR IGNORE` against the
   * PRIMARY KEY means exactly one concurrent caller can get `true` for a given
   * number, and the losers are told so rather than failing. Re-reserving the
   * same number for the same record also answers `true` — the sync and retry
   * paths can re-run without a spurious conflict.
   */
  async reserveDocumentNumber(
    documentNumber: string,
    recordType: string,
    year: number,
    recordId: string
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `INSERT OR IGNORE INTO document_numbers
         (document_number, record_type, year, record_id)
       VALUES (?, ?, ?, ?)`,
      [documentNumber, recordType, year, recordId]
    );

    if ((result.changes ?? 0) > 0) return true;

    // Lost the race — unless the existing holder IS this record.
    const existing = await this.adapter.query<{ record_id: string }>(
      `SELECT record_id FROM document_numbers WHERE document_number = ?`,
      [documentNumber]
    );
    return existing.length > 0 && existing[0].record_id === recordId;
  }

  /**
   * Give a reserved number back, so a create that failed after reserving does
   * not burn a sequence. Called from saga compensation; a legal register is
   * expected to be gapless-ish, and a hole left by a rolled-back create is
   * indistinguishable, later, from a record someone removed.
   */
  async releaseDocumentNumber(
    documentNumber: string,
    recordId: string
  ): Promise<void> {
    await this.adapter.execute(
      `DELETE FROM document_numbers WHERE document_number = ? AND record_id = ?`,
      [documentNumber, recordId]
    );
  }

  /**
   * Which records does this storage file belong to, and are any of them public?
   *
   *   'public'      — a `records` row whose status is in `publicStatuses`,
   *                   and that is not marked "Internal only", references the
   *                   file.
   *   'unpublished' — only records that are not public yet reference it: a
   *                   `records` row in any other status, or an editor draft in
   *                   `record_drafts`.
   *   'none'        — nothing references it.
   *
   * This is the lookup behind the storage read gate (checkFileReadAccess in the
   * API). Maintainer decision S4, 2026-12-28: nothing that belongs to a record
   * — video, transcript, attachments, any other file — is reachable by guests
   * before the record is public. The gate serves 'public' to everyone and
   * refuses 'unpublished' to callers who may not see unpublished records,
   * whatever the folder's own access level. Callers must NOT use it to open a
   * confidential (`access: private`) folder.
   *
   * `publicStatuses` is CentralConfigManager.getPublicRecordStatuses(), the
   * list the record routes use, passed in so the store stays config-free. An
   * empty list makes nothing public.
   *
   * What counts as a reference, and nothing else:
   *   - `attached_files` (the sidebar attachment list; also where the
   *     BroadcastBox redaction worker attaches the public video);
   *   - the body (`records.content`, `record_drafts.markdown_body`): an image
   *     dragged into the editor is stored there as a bare UUID — see
   *     useMarkdown's normalizeInternalImageUrls;
   *   - the session schema's file pointers `media.transcript`,
   *     `media.recording`, `media.minutes` and `media.agenda`, when the value
   *     IS this file: `/api/v1/storage/files/<id>` (optionally after a scheme
   *     and host, optionally followed by `?query` or `#fragment`) or the bare
   *     id. The transcription gateway writes `media.transcript` that way.
   * Never `capture.*`: `capture.av_file` is the unredacted original (kept
   * private) and `capture.public_file` duplicates the attached_files entry.
   * Never a match over the whole metadata column.
   *
   * A draft row's own `status` is ignored: POST /records stores whatever
   * status the client sends on the draft, so only a `records` row can make a
   * file public.
   *
   * The id is matched as a LIKE substring, so it MUST be a UUID: anything else
   * answers 'none' rather than being concatenated into a pattern, which keeps
   * `%`/`_` (and a bare `''`, which would match every row) out of the query.
   */
  async fileRecordVisibility(
    fileId: string,
    publicStatuses: readonly string[]
  ): Promise<'public' | 'unpublished' | 'none'> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        fileId
      )
    ) {
      return 'none';
    }

    const needle = `%${fileId}%`;
    const filePath = `/api/v1/storage/files/${fileId}`;
    // `CASE WHEN json_valid(...)`, not `json_valid(...) AND json_extract(...)`:
    // json_extract raises "malformed JSON" on a row that is not valid JSON and
    // aborts the whole query, and SQLite does not promise to evaluate the left
    // side of AND first. CASE does evaluate in order.
    const mediaMatch = MEDIA_FILE_KEYS.map((key) => {
      const value = `(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.media.${key}') END)`;
      return `${value} = ? OR ${value} LIKE ? OR ${value} LIKE ? OR ${value} LIKE ?`;
    }).join(' OR ');
    const mediaParams = MEDIA_FILE_KEYS.flatMap(() => [
      fileId,
      `%${filePath}`,
      `%${filePath}?%`,
      `%${filePath}#%`,
    ]);

    const statuses = await this.adapter.query<{
      status: string | null;
      workflow_state: string | null;
    }>(
      `SELECT DISTINCT status, workflow_state FROM records
       WHERE attached_files LIKE ? OR content LIKE ? OR ${mediaMatch}`,
      [needle, needle, ...mediaParams]
    );
    // A record marked "Internal only" is not public, nor are its files.
    if (
      statuses.some(
        (row) =>
          row.workflow_state !== 'internal_only' &&
          publicStatuses.includes(String(row.status))
      )
    ) {
      return 'public';
    }
    if (statuses.length > 0) return 'unpublished';

    const drafts = await this.adapter.query<{ found: number }>(
      `SELECT 1 AS found FROM record_drafts
       WHERE attached_files LIKE ? OR markdown_body LIKE ? OR ${mediaMatch}
       LIMIT 1`,
      [needle, needle, ...mediaParams]
    );
    return drafts.length > 0 ? 'unpublished' : 'none';
  }

  async updateRecord(
    id: string,
    updates: {
      title?: string;
      status?: string;
      workflow_state?: string | null;
      content?: string;
      metadata?: string;
      // `null` writes SQL NULL — saga compensation uses it to reset fields
      // that did not exist before a failed update (FA-CORE-009).
      geography?: string | null;
      attached_files?: string | null;
      linked_records?: string | null;
      linked_geography_files?: string | null;
      path?: string;
      /** Only to repair a creation time written wrong (S12); never moves it later. */
      created_at?: string;
      /**
       * Leave updated_at as it is: a change that is not an edit of the
       * record (the "Internal only" mark) must not move it in "Last updated".
       */
      keep_updated_at?: boolean;
    }
  ): Promise<void> {
    const fields: string[] = [];
    const values: SqlParam[] = [];

    if (updates.title !== undefined) {
      fields.push('title = ?');
      values.push(updates.title);
    }
    if (updates.status !== undefined) {
      fields.push('status = ?');
      values.push(updates.status);
    }
    if (updates.workflow_state !== undefined) {
      fields.push('workflow_state = ?');
      values.push(updates.workflow_state);
    }
    if (updates.content !== undefined) {
      fields.push('content = ?');
      values.push(updates.content);
    }
    if (updates.metadata !== undefined) {
      fields.push('metadata = ?');
      values.push(updates.metadata);
    }
    if (updates.path !== undefined) {
      fields.push('path = ?');
      values.push(updates.path);
    }
    if (updates.geography !== undefined) {
      fields.push('geography = ?');
      values.push(updates.geography);
    }
    if (updates.attached_files !== undefined) {
      fields.push('attached_files = ?');
      values.push(updates.attached_files);
    }
    if (updates.linked_records !== undefined) {
      fields.push('linked_records = ?');
      values.push(updates.linked_records);
    }
    if (updates.linked_geography_files !== undefined) {
      fields.push('linked_geography_files = ?');
      values.push(updates.linked_geography_files);
    }
    const createdAt =
      updates.created_at !== undefined
        ? toDbTimestamp(updates.created_at)
        : null;
    if (createdAt !== null) {
      fields.push('created_at = ?');
      values.push(createdAt);
    }

    if (!updates.keep_updated_at) fields.push('updated_at = CURRENT_TIMESTAMP');
    values.push(id);

    await this.adapter.execute(
      `UPDATE records SET ${fields.join(', ')} WHERE id = ?`,
      values
    );

    // Update search index
    const record = await this.getRecord(id);
    if (record) {
      // Extract tags from metadata for indexing
      let tags = '';
      if (record.metadata) {
        try {
          const metadata =
            typeof record.metadata === 'string'
              ? JSON.parse(record.metadata)
              : record.metadata;
          if (metadata.tags) {
            // Handle both array and string formats
            tags = Array.isArray(metadata.tags)
              ? metadata.tags.join(',')
              : typeof metadata.tags === 'string'
                ? metadata.tags
                : '';
          }
        } catch {
          // If metadata parsing fails, tags remain empty
        }
      }

      await this.indexRecord({
        recordId: record.id,
        recordType: record.type,
        title: record.title,
        content: record.content,
        tags,
        metadata:
          typeof record.metadata === 'string'
            ? record.metadata
            : JSON.stringify(record.metadata || {}),
      });
    }
  }

  async deleteRecord(id: string): Promise<void> {
    // record_locks intentionally has no FK/cascade (locks are taken on
    // drafts too, which have no records row) — clean up explicitly.
    await this.adapter.execute('DELETE FROM record_locks WHERE record_id = ?', [
      id,
    ]);
    await this.adapter.execute('DELETE FROM records WHERE id = ?', [id]);
    await this.removeRecordFromIndex(id, '');
  }

  /**
   * List records with optional filtering
   */
  /**
   * Build ORDER BY clause with kind priority and user sort
   */
  private buildOrderByClause(sort: string = 'created_desc'): string {
    // Kind priority calculation (record=1, chapter=2, root=3)
    const kindPriority = `CASE
      WHEN json_extract(metadata, '$.kind') = 'root' THEN 3
      WHEN json_extract(metadata, '$.kind') = 'chapter' THEN 2
      ELSE 1
    END`;

    // User sort clause
    let userSort = '';
    switch (sort) {
      case 'updated_desc':
        userSort = 'updated_at DESC, created_at DESC';
        break;
      case 'created_desc':
        userSort = 'created_at DESC';
        break;
      case 'title_asc':
        userSort = 'LOWER(title) ASC, created_at DESC';
        break;
      case 'title_desc':
        userSort = 'LOWER(title) DESC, created_at DESC';
        break;
      default:
        userSort = 'created_at DESC';
    }

    return `ORDER BY ${kindPriority} ASC, ${userSort}`;
  }

  /**
   * List records, newest first by default.
   *
   * `limit` is deliberately explicit — either a page size, or `'all'` for the
   * complete set. Omitting it means `'all'`.
   *
   * It used to mean `LIMIT 10`. That default was silent and it was wrong in the
   * one way a list can be catastrophically wrong: a caller that omitted `limit`
   * got the 10 newest rows in a shape indistinguishable from "these are all the
   * rows". Three separate consumers (the BroadcastBox redaction worker, the
   * recordings backfill, the transcription gateway) independently discovered
   * this and each hand-rolled the same offset-paging loop to escape it; the
   * backfill's map decides which files in the PUBLIC folder are unverified and
   * get DELETED, so a truncated scan there would have deleted the published
   * copy of a verified recording belonging to any but the 10 newest sessions.
   * Three copies of one workaround is a missing primitive, not three bugs.
   *
   * So the default now errs toward the complete, correct answer, and the
   * failure mode for an oversized corpus is a loud throw ({@link
   * ALL_ROWS_HARD_CAP}) rather than a plausible-looking short array.
   */
  async listRecords(
    options: {
      type?: string;
      /**
       * Optional status filter. NOT deprecated, and NOT redundant: this table
       * is not published-only. `createRecord` inserts `status || 'draft'` and
       * the indexer syncs every on-disk entry whatever its status, so callers
       * serving anonymous readers MUST pass the publicly-visible set (the API
       * does this in RecordsService.listRecords).
       */
      status?: string;
      /** Page size, or `'all'` for the complete set. Defaults to `'all'`. */
      limit?: number | 'all';
      offset?: number;
      sort?: string;
      /**
       * Keep only records that link the given geography file id. Exists so the
       * geography `/linked-records` endpoint can filter + count + page in ONE
       * query instead of scanning the whole corpus in 1000-row batches and
       * matching `linkedGeographyFiles` in JS.
       */
      linkedGeographyId?: string;
      /**
       * Also return rows whose workflow state is `internal_only`, which are
       * left out by default. Such a record is not public whatever its status
       * (2027-01-01); a service that must see EVERY record (recordings to
       * redact, check or transcribe) asks for them, and so does the API for
       * callers who may see unpublished records (staff must find them).
       */
      includeInternalOnly?: boolean;
    } = {}
  ): Promise<{ records: RecordRow[]; total: number }> {
    let sql = 'SELECT * FROM records WHERE 1=1';
    const params: SqlParam[] = [];

    // Listings leave internal_only records out unless asked for.
    if (!options.includeInternalOnly) {
      sql += ' AND (workflow_state IS NULL OR workflow_state != ?)';
      params.push('internal_only');
    }

    // Apply type filter (handle comma-separated values)
    if (options.type) {
      const typeFilters = options.type.split(',').map((t) => t.trim());
      if (typeFilters.length === 1) {
        sql += ' AND type = ?';
        params.push(typeFilters[0]);
      } else {
        const placeholders = typeFilters.map(() => '?').join(',');
        sql += ` AND type IN (${placeholders})`;
        params.push(...typeFilters);
      }
    }

    // Status filter. See the option's doc comment: the records table is not
    // published-only, so this is the mechanism the public read path relies on.
    if (options.status) {
      const statusFilters = options.status.split(',').map((s) => s.trim());
      if (statusFilters.length === 1) {
        sql += ' AND status = ?';
        params.push(statusFilters[0]);
      } else {
        const placeholders = statusFilters.map(() => '?').join(',');
        sql += ` AND status IN (${placeholders})`;
        params.push(...statusFilters);
      }
    }

    // Linked-geography filter.
    //
    // `linked_geography_files` holds a JSON array of `{id,name,description}`,
    // so the match has to look INSIDE the document — hence json_each + a
    // json_extract on each element's `$.id`. Matching on the element id (not a
    // LIKE over the raw text) is what makes it exact: a `LIKE '%geo-1%'` would
    // also match `geo-10`, and LIKE's `_` wildcard would make an id containing
    // an underscore match unrelated rows.
    //
    // The two guards are load-bearing, not defensive noise: `json_each()`
    // raises "malformed JSON" and aborts the whole query on any row whose
    // column is not valid JSON, so one bad row would 500 the endpoint for
    // everyone. `json_valid()` (plus the NULL check, since most records link no
    // geography at all) skips those rows the same way the previous JS
    // `parseJsonArray` did.
    if (options.linkedGeographyId) {
      sql +=
        ' AND linked_geography_files IS NOT NULL' +
        ' AND json_valid(linked_geography_files)' +
        ' AND EXISTS (SELECT 1 FROM json_each(records.linked_geography_files)' +
        " WHERE json_extract(json_each.value, '$.id') = ?)";
      params.push(options.linkedGeographyId);
    }

    // Get total count
    const countSql = sql.replace('SELECT *', 'SELECT COUNT(*) as count');
    const countResult = await this.adapter.query<CountRow>(countSql, params);
    const total = countResult[0].count;

    // Apply ordering and pagination (with kind priority and user sort)
    const sortOption = options.sort || 'created_desc';
    sql += ' ' + this.buildOrderByClause(sortOption);

    // `??`, not `||`: an explicit `limit: 0` is a real request (count-only) and
    // must not be re-read as "no limit given". The old `||` silently turned it
    // into 10 rows.
    const limit = options.limit ?? 'all';

    if (limit === 'all') {
      // Refuse rather than truncate. `total` is the count computed above, so
      // this guard costs no extra query. It is checked before the offset is
      // applied, which makes it a conservative upper bound on what we return.
      if (total > ALL_ROWS_HARD_CAP) {
        throw new Error(
          `listRecords: refusing to materialize ${total} rows for limit:'all' ` +
            `(cap ${ALL_ROWS_HARD_CAP}). Pass an explicit numeric limit and page ` +
            `through the results instead.`
        );
      }
      // No LIMIT clause at all for the common no-offset case. When an offset IS
      // present a limit is syntactically required before it, so bound it with
      // the cap — provably not truncating, since total <= cap was just checked.
      // (A dialect-specific unbounded form like SQLite's `LIMIT -1` would not
      // survive the Postgres adapter.)
      if (options.offset) {
        sql += ' LIMIT ? OFFSET ?';
        params.push(ALL_ROWS_HARD_CAP, options.offset);
      }
    } else {
      sql += ' LIMIT ?';
      params.push(limit);

      if (options.offset) {
        sql += ' OFFSET ?';
        params.push(options.offset);
      }
    }

    const records = await this.adapter.query<RecordRow>(sql, params);

    return {
      records,
      total,
    };
  }
}
