import {
  CivicPress,
  RecordManager,
  userCan,
  DatabaseService,
  DraftConflictError,
  Logger,
  WorkflowConfigManager,
  newDraftVersion,
} from '@civicpress/core';
import type {
  AuthUser,
  DraftRow,
  DraftSaveGuard,
  Geography,
  RecordRow,
  SqlParam,
} from '@civicpress/core';
import { normalizeDateString } from './helpers.js';
import { assertStatusWritableByRole } from './status-transition-guard.js';

/** Shape returned by RecordsDrafts endpoints (draft envelope for API). */
interface ApiDraft {
  id: string;
  title?: string;
  type?: string;
  status?: string;
  workflowState?: string;
  markdownBody?: string;
  content?: string;
  metadata: Record<string, unknown>;
  geography?: Geography;
  attachedFiles: unknown[];
  linkedRecords: unknown[];
  linkedGeographyFiles: unknown[];
  author?: string;
  created_by?: string;
  created_at: string | null | undefined;
  updated_at: string | null | undefined;
  last_draft_saved_at: string | null | undefined;
  isDraft?: boolean;
  isUnpublished?: boolean;
  /** Version produced by this create/save (the editor's next base version). */
  draftVersion?: number;
}

/** Subset of DraftRow's columns that updateDraft is permitted to write. */
type DraftUpdates = Partial<
  Pick<
    DraftRow,
    | 'title'
    | 'type'
    | 'status'
    | 'workflow_state'
    | 'markdown_body'
    | 'metadata'
    | 'geography'
    | 'attached_files'
    | 'linked_records'
    | 'linked_geography_files'
  >
>;

function parseJsonObject(
  value: string | undefined | null
): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonArray(value: string | undefined | null): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseGeography(
  value: string | undefined | null
): Geography | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as Geography;
  } catch {
    return undefined;
  }
}

export interface RecordsDraftsDeps {
  civicPress: CivicPress;
  recordManager: RecordManager;
  workflowManager: WorkflowConfigManager;
  db: DatabaseService;
  logger: Logger;
}

/**
 * RecordsDrafts — owns the `record_drafts` table lifecycle (create/update/
 * list/delete) plus the `listUnpublishedRecords` view over the published
 * records table filtered by workflow_state.
 *
 * Method bodies moved verbatim; `this.foo` references rewritten to
 * `this.deps.foo`, and `this.normalizeDateString` to the module helper.
 */
export class RecordsDrafts {
  constructor(private readonly deps: RecordsDraftsDeps) {}

  /**
   * Create a new draft (saves to record_drafts table only, no file)
   */
  async createDraft(
    data: {
      title: string;
      type: string;
      status?: string; // Legal status (stored in YAML + DB)
      workflowState?: string; // Internal editorial status (DB-only, never in YAML)
      markdownBody?: string;
      metadata?: Record<string, unknown>;
      geography?: Geography;
      attachedFiles?: Array<{
        id: string;
        path: string;
        original_name: string;
        description?: string;
        category?:
          | string
          | {
              label: string;
              value: string;
              description: string;
            };
      }>;
      linkedRecords?: Array<{
        id: string;
        type: string;
        description: string;
        path?: string;
        category?: string;
      }>;
      linkedGeographyFiles?: Array<{
        id: string;
        name: string;
        description?: string;
      }>;
    },
    user: AuthUser,
    recordId?: string, // Optional ID - if not provided, will be generated
    // Given when the sender's copy had no draft (PUT /draft with baseVersion 0)
    guard?: { editSession?: string }
  ): Promise<ApiDraft> {
    // Validate permissions
    const hasPermission = await userCan(user, 'records:create', {
      recordType: data.type,
      action: 'create',
    });

    if (!hasPermission) {
      throw new Error(
        `Permission denied: Cannot create records of type '${data.type}'`
      );
    }

    // FA-API-008: a draft is born at the workflow's initial status. If the
    // caller supplies a workflow-CONTROLLED status (approved/archived/…), it
    // must be a legal transition FROM the initial status for this role —
    // otherwise createDraft would store it verbatim and an empty-body publish
    // would land a published record at that status, skipping the review chain.
    if (typeof data.status === 'string') {
      const statuses = await this.deps.workflowManager.getAvailableStatuses(
        data.type
      );
      // A workflows.yml without a usable `statuses` list has no initial
      // status: judge from 'draft' (as updateDraft does) rather than skip the
      // check, which let any role create or publish at a public status.
      const initialStatus = statuses[0] || 'draft';
      await assertStatusWritableByRole(this.deps.workflowManager, {
        fromStatus: initialStatus,
        toStatus: data.status,
        type: data.type,
        userRole: user.role,
      });
    }

    // Use provided ID or generate one
    const finalRecordId = recordId || `record-${Date.now()}`;

    // Extract username (AuthUser.username is required; name/id provide fallbacks
    // for non-standard AuthUser shapes received from older middleware paths).
    const username =
      user.username || user.name || user.id?.toString() || 'unknown';
    const userId = user.id ? user.id.toString() : username;

    // The answer reports the version inserted here, never a re-read (which
    // could already include somebody else's later write).
    const version = newDraftVersion();

    // Save to draft table
    try {
      await this.deps.db.createDraft({
        id: finalRecordId,
        title: data.title,
        type: data.type,
        status: data.status || 'draft',
        // Always use the provided workflowState, default to 'draft' only if not provided
        workflow_state:
          data.workflowState !== undefined &&
          data.workflowState !== null &&
          data.workflowState !== ''
            ? data.workflowState
            : 'draft',
        markdown_body: data.markdownBody || null,
        metadata: data.metadata ? JSON.stringify(data.metadata) : null,
        geography: data.geography ? JSON.stringify(data.geography) : null,
        // An empty list is stored as '[]', not NULL: NULL means "no list"
        // and publishing it over a record keeps the record's attachments,
        // while '[]' is the clerk removing them all (server-owned-fields).
        attached_files: Array.isArray(data.attachedFiles)
          ? JSON.stringify(data.attachedFiles)
          : null,
        linked_records:
          data.linkedRecords && data.linkedRecords.length > 0
            ? JSON.stringify(data.linkedRecords)
            : null,
        linked_geography_files:
          data.linkedGeographyFiles && data.linkedGeographyFiles.length > 0
            ? JSON.stringify(data.linkedGeographyFiles)
            : null,
        author: username,
        created_by: userId,
        version,
        last_edit_session: guard?.editSession ?? null,
      });
      await this.syncInternalOnlyToRecord(
        finalRecordId,
        data.workflowState || 'draft',
        user
      );
    } catch (error: unknown) {
      // A versioned first save lost a create race: another save made the row
      // between the caller's read and this INSERT (primary key). Decide it by
      // the ordinary rule instead — accepted if this same editor created it
      // (a double-click, or a retry of a save whose reply was lost),
      // DRAFT_CONFLICT for anyone else.
      const raced = guard
        ? await this.deps.db.getDraft(finalRecordId).catch(() => null)
        : null;
      if (guard && raced) {
        return this.updateDraft(finalRecordId, data, user, {
          expectedVersion: 0,
          editSession: guard.editSession,
        });
      }
      // Log the error for debugging
      this.deps.logger.error('Failed to create draft', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        recordId,
        title: data.title,
        type: data.type,
        username,
        userId,
        markdownBodyLength: data.markdownBody?.length || 0,
      });
      throw error;
    }

    // Get the created draft
    const draft = await this.deps.db.getDraft(finalRecordId);
    if (!draft) {
      throw new Error(`Draft not found after create: ${finalRecordId}`);
    }

    // workflowState: Prioritize the value we sent if it's non-default, otherwise use DB value
    // This ensures that when we create a draft with a specific workflowState, it's honored
    // even if the DB has a default 'draft' value (which can happen if column was added with DEFAULT)
    const dbWorkflowState = draft.workflow_state;

    // Priority: 1) Value we sent (if non-default), 2) DB value, 3) 'draft' default
    const finalWorkflowState =
      data.workflowState !== undefined &&
      data.workflowState !== null &&
      data.workflowState !== '' &&
      data.workflowState !== 'draft'
        ? data.workflowState // If we sent a non-default value, use it (this handles cases where DB has default)
        : dbWorkflowState !== undefined &&
            dbWorkflowState !== null &&
            dbWorkflowState !== ''
          ? dbWorkflowState // Otherwise use DB value
          : 'draft'; // Final fallback to default

    return {
      id: draft.id,
      title: draft.title,
      type: draft.type,
      status: draft.status, // Legal status (stored in YAML + DB)
      workflowState: finalWorkflowState, // Internal editorial status (DB-only)
      markdownBody: draft.markdown_body,
      metadata: parseJsonObject(draft.metadata),
      geography: parseGeography(draft.geography),
      attachedFiles: parseJsonArray(draft.attached_files),
      linkedRecords: parseJsonArray(draft.linked_records),
      linkedGeographyFiles: parseJsonArray(draft.linked_geography_files),
      author: draft.author,
      created_by: draft.created_by,
      created_at: normalizeDateString(draft.created_at),
      updated_at: normalizeDateString(draft.updated_at),
      last_draft_saved_at: normalizeDateString(draft.last_draft_saved_at),
      draftVersion: version,
    };
  }

  /**
   * Update a draft. With `guard.expectedVersion` the save is applied only if
   * the draft is still at that version, or `guard.editSession` wrote it last;
   * otherwise DraftConflictError (409) and nothing is written.
   */
  async updateDraft(
    id: string,
    data: {
      title?: string;
      type?: string;
      status?: string; // Legal status (stored in YAML + DB)
      workflowState?: string; // Internal editorial status (DB-only, never in YAML)
      markdownBody?: string;
      metadata?: Record<string, unknown>;
      geography?: Geography;
      attachedFiles?: Array<{
        id: string;
        path: string;
        original_name: string;
        description?: string;
        category?:
          | string
          | {
              label: string;
              value: string;
              description: string;
            };
      }>;
      linkedRecords?: Array<{
        id: string;
        type: string;
        description: string;
        path?: string;
        category?: string;
      }>;
      linkedGeographyFiles?: Array<{
        id: string;
        name: string;
        description?: string;
      }>;
    },
    user: AuthUser,
    guard?: DraftSaveGuard
  ): Promise<ApiDraft> {
    const expectedVersion = guard?.expectedVersion;

    // Check if draft exists
    const draft = await this.deps.db.getDraft(id);
    if (!draft) {
      if (expectedVersion !== undefined) {
        // Published or deleted since the sender loaded it: do not re-create.
        throw new DraftConflictError(id, null);
      }
      throw new Error(`Draft not found: ${id}`);
    }

    // Report a stale save as the conflict it is BEFORE the permission and
    // status checks below judge its outdated fields and refuse it with some
    // other error. What decides is the compare-and-set in saveDraft.
    if (
      expectedVersion !== undefined &&
      draft.version !== expectedVersion &&
      !(
        guard?.editSession !== undefined &&
        draft.last_edit_session === guard.editSession
      )
    ) {
      throw new DraftConflictError(id, draft.version ?? null);
    }

    // Use new type if provided, otherwise use existing type for permission check
    const recordType = data.type || draft.type;

    // Validate permissions - check both old and new type if type is being changed
    const hasPermission = await userCan(user, 'records:edit', {
      recordType: recordType,
      action: 'edit',
    });

    if (!hasPermission) {
      throw new Error(
        `Permission denied: Cannot edit records of type '${recordType}'`
      );
    }

    // If type is being changed, also check permission for the new type
    if (data.type && data.type !== draft.type) {
      const hasNewTypePermission = await userCan(user, 'records:edit', {
        recordType: data.type,
        action: 'edit',
      });

      if (!hasNewTypePermission) {
        throw new Error(
          `Permission denied: Cannot change record type to '${data.type}'`
        );
      }
    }

    // FA-API-008: moving the draft INTO a workflow-controlled status must be a
    // legal transition from its current status for this role (same rule as
    // POST /:id/status and generic update) — else a coarse records:edit role
    // could set status:'approved' on a draft and publish it, skipping review.
    if (typeof data.status === 'string') {
      await assertStatusWritableByRole(this.deps.workflowManager, {
        fromStatus: draft.status || 'draft',
        toStatus: data.status,
        type: recordType,
        userRole: user.role,
      });
    }

    // Get existing draft to preserve workflowState if not being updated
    const existingDraft = await this.deps.db.getDraft(id);
    const existingWorkflowState = existingDraft?.workflow_state;

    // Update draft
    // Only include workflow_state if it's explicitly provided (not undefined)
    const draftUpdates: DraftUpdates = {
      title: data.title,
      type: data.type,
      status: data.status,
      markdown_body: data.markdownBody,
      metadata: data.metadata ? JSON.stringify(data.metadata) : undefined,
      geography: data.geography ? JSON.stringify(data.geography) : undefined,
      attached_files: data.attachedFiles
        ? JSON.stringify(data.attachedFiles)
        : undefined,
      linked_records: data.linkedRecords
        ? JSON.stringify(data.linkedRecords)
        : undefined,
      linked_geography_files: data.linkedGeographyFiles
        ? JSON.stringify(data.linkedGeographyFiles)
        : undefined,
    };

    // Only update workflow_state if it's explicitly provided (not undefined/null/empty)
    // Otherwise preserve the existing value
    if (
      data.workflowState !== undefined &&
      data.workflowState !== null &&
      data.workflowState !== ''
    ) {
      draftUpdates.workflow_state = data.workflowState;
    } else if (
      existingWorkflowState !== undefined &&
      existingWorkflowState !== null &&
      existingWorkflowState !== ''
    ) {
      // Preserve existing workflowState if not being updated
      draftUpdates.workflow_state = existingWorkflowState;
    }

    const newVersion = await this.deps.db.saveDraft(
      id,
      draftUpdates,
      guard ?? {}
    );

    // Get updated draft
    const updatedDraft = await this.deps.db.getDraft(id);
    if (!updatedDraft) {
      throw new Error(`Draft not found after update: ${id}`);
    }
    await this.syncInternalOnlyToRecord(id, updatedDraft.workflow_state, user);

    // Determine workflowState value with priority:
    // 1. Explicitly provided value (highest priority)
    // 2. Preserved value from existing draft
    // 3. Value from updated draft (DB)
    // 4. Default 'draft' (lowest priority)
    let workflowStateValue = 'draft'; // Default

    if (
      data.workflowState !== undefined &&
      data.workflowState !== null &&
      data.workflowState !== ''
    ) {
      // Priority 1: explicitly provided in the update
      workflowStateValue = data.workflowState;
    } else if (
      existingWorkflowState !== undefined &&
      existingWorkflowState !== null &&
      existingWorkflowState !== ''
    ) {
      // Priority 2: preserved from the existing draft
      workflowStateValue = existingWorkflowState;
    } else if (
      updatedDraft &&
      'workflow_state' in updatedDraft &&
      updatedDraft.workflow_state !== null &&
      updatedDraft.workflow_state !== undefined &&
      updatedDraft.workflow_state !== ''
    ) {
      // Priority 3: value from the updated draft row
      workflowStateValue = updatedDraft.workflow_state;
    } else if (!updatedDraft || !('workflow_state' in updatedDraft)) {
      // Priority 4: default 'draft'. The column being ABSENT means the
      // migration has not run — surface that. (A present-but-empty column
      // legitimately falls back to 'draft' and needs no log.)
      this.deps.logger.warn(
        'workflow_state column does not exist in database - migration may not have run',
        {
          id,
          availableColumns: updatedDraft ? Object.keys(updatedDraft) : [],
          existingWorkflowState,
          hasExistingValue:
            existingWorkflowState !== undefined &&
            existingWorkflowState !== null,
        }
      );
    }

    return {
      id: updatedDraft.id,
      title: updatedDraft.title,
      type: updatedDraft.type,
      status: updatedDraft.status, // Legal status (stored in YAML + DB)
      workflowState: workflowStateValue, // Internal editorial status (DB-only)
      markdownBody: updatedDraft.markdown_body,
      metadata: parseJsonObject(updatedDraft.metadata),
      geography: parseGeography(updatedDraft.geography),
      attachedFiles: parseJsonArray(updatedDraft.attached_files),
      linkedRecords: parseJsonArray(updatedDraft.linked_records),
      linkedGeographyFiles: parseJsonArray(updatedDraft.linked_geography_files),
      author: updatedDraft.author,
      created_by: updatedDraft.created_by,
      created_at: normalizeDateString(updatedDraft.created_at),
      updated_at: normalizeDateString(updatedDraft.updated_at),
      last_draft_saved_at: normalizeDateString(
        updatedDraft.last_draft_saved_at
      ),
      // The version THIS write produced (RETURNING), not the re-read's: the
      // re-read may already include a later write by somebody else.
      draftVersion: newVersion ?? updatedDraft.version,
    };
  }

  /**
   * List drafts from the record_drafts table
   */
  async listDrafts(
    options: {
      type?: string;
      created_by?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ drafts: ApiDraft[]; total: number }> {
    const result = await this.deps.db.listDrafts(options);

    // Transform drafts to match record format
    const drafts: ApiDraft[] = result.drafts.map((draft) => ({
      id: draft.id,
      title: draft.title,
      type: draft.type,
      status: draft.status, // Legal status (stored in YAML + DB)
      workflowState:
        draft.workflow_state !== undefined && draft.workflow_state !== null
          ? draft.workflow_state
          : 'draft', // Internal editorial status (DB-only)
      markdownBody: draft.markdown_body,
      content: draft.markdown_body, // Alias for compatibility
      metadata: parseJsonObject(draft.metadata),
      geography: parseGeography(draft.geography),
      attachedFiles: parseJsonArray(draft.attached_files),
      linkedRecords: parseJsonArray(draft.linked_records),
      linkedGeographyFiles: parseJsonArray(draft.linked_geography_files),
      author: draft.author,
      created_by: draft.created_by,
      created_at: normalizeDateString(draft.created_at),
      updated_at: normalizeDateString(draft.updated_at),
      last_draft_saved_at: normalizeDateString(draft.last_draft_saved_at),
      isDraft: true,
    }));

    return {
      drafts,
      total: result.total,
    };
  }

  /**
   * List unpublished records from records table (filtered by workflowState)
   * Returns records where workflowState indicates draft/unpublished state
   */
  async listUnpublishedRecords(
    options: {
      type?: string;
      limit?: number;
      cursor?: string;
    } = {}
  ): Promise<{
    records: ApiDraft[];
    nextCursor: string | null;
    hasMore: boolean;
    total: number;
  }> {
    const { type, limit = 20, cursor } = options;

    // Workflow states that indicate draft/unpublished
    const unpublishedWorkflowStates = [
      'draft',
      'under_review',
      'ready_for_publication',
    ];

    // Query records table with workflowState filter.
    //
    // Pagination is done SQL-side (COUNT + keyset + LIMIT). This method used to
    // `SELECT *` EVERY matching row, JSON-parse and transform all of them into
    // ApiDraft objects, then `.slice()` a `limit`-sized window out of the
    // result — so requesting 20 drafts parsed the entire unpublished corpus on
    // every call, and `total` was just `records.length` of that fully
    // materialized array.
    const db = this.deps.civicPress.getDatabaseService();

    // One shared predicate for the count, the cursor lookup and the page query,
    // so the three can never disagree about what "matching" means.
    let where = `workflow_state IN (${unpublishedWorkflowStates
      .map(() => '?')
      .join(',')})`;
    const whereParams: SqlParam[] = [...unpublishedWorkflowStates];

    if (type) {
      const types = type.split(',').map((t) => t.trim());
      where += ` AND type IN (${types.map(() => '?').join(',')})`;
      whereParams.push(...types);
    }

    // `total` is the count of ALL matching rows (unchanged meaning — it was
    // never the page size), now from COUNT(*) instead of an array length.
    const countRows = await db.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM records WHERE ${where}`,
      whereParams
    );
    const total = Number(countRows[0]?.total ?? 0);

    // The sort gains an explicit `id ASC` tiebreak. `ORDER BY updated_at DESC`
    // alone is not a total order — records sharing a timestamp came back in
    // whatever order the engine chose, which differs between queries. That was
    // already latent breakage for a CURSOR-based API (the cursor is a row id
    // whose position has to be stable between the call that returned it and the
    // call that spends it); keyset pagination makes it load-bearing, so the
    // order is pinned rather than left to the engine.
    const orderBy = 'ORDER BY updated_at DESC, id ASC';

    // Resolve the cursor to its sort position. The cursor is a record id, so we
    // need that row's `updated_at` to build the keyset predicate. Looking it up
    // through the SAME predicate preserves the old behaviour exactly: the JS
    // version ran `records.findIndex(...)` over the already-FILTERED list, so a
    // cursor naming a row that no longer exists — or that does not match the
    // current filter — yielded -1 and fell through to `startIndex = 0`, i.e.
    // the first page. A null lookup here does the same.
    let cursorUpdatedAt: string | null = null;
    if (cursor) {
      const cursorRows = await db.query<{ updated_at: string }>(
        `SELECT updated_at FROM records WHERE ${where} AND id = ?`,
        [...whereParams, cursor]
      );
      cursorUpdatedAt = cursorRows[0]?.updated_at ?? null;
    }

    const pageParams: SqlParam[] = [...whereParams];
    let keyset = '';
    if (cursorUpdatedAt !== null) {
      // "Strictly after the cursor" under `updated_at DESC, id ASC`.
      keyset = ' AND (updated_at < ? OR (updated_at = ? AND id > ?))';
      pageParams.push(cursorUpdatedAt, cursorUpdatedAt, cursor as string);
    }
    // Fetch one row more than asked for: its presence IS `hasMore`, which the
    // old code derived from `endIndex < records.length` after loading the lot.
    pageParams.push(limit + 1);

    const pageRows = await db.query<RecordRow>(
      `SELECT * FROM records WHERE ${where}${keyset} ${orderBy} LIMIT ?`,
      pageParams
    );

    const hasMore = pageRows.length > limit;
    const windowRows = hasMore ? pageRows.slice(0, limit) : pageRows;

    // Transform only the page, not the whole corpus
    const paginatedRecords: ApiDraft[] = windowRows.map((record) => ({
      id: record.id,
      title: record.title,
      type: record.type,
      status: record.status, // Legal status
      workflowState:
        record.workflow_state !== undefined && record.workflow_state !== null
          ? record.workflow_state
          : undefined, // Internal editorial status
      content: record.content,
      metadata: parseJsonObject(record.metadata),
      geography: parseGeography(record.geography),
      attachedFiles: parseJsonArray(record.attached_files),
      linkedRecords: parseJsonArray(record.linked_records),
      linkedGeographyFiles: parseJsonArray(record.linked_geography_files),
      author: record.author,
      created_at: normalizeDateString(record.created_at),
      updated_at: normalizeDateString(record.updated_at),
      last_draft_saved_at: undefined,
      isUnpublished: true,
    }));

    const nextCursor = hasMore
      ? paginatedRecords[paginatedRecords.length - 1]?.id || null
      : null;

    return {
      records: paginatedRecords,
      nextCursor,
      hasMore,
      total,
    };
  }

  /**
   * Delete a draft
   */
  async deleteDraft(id: string): Promise<void> {
    await this.deps.db.deleteDraft(id);
  }

  /**
   * "Internal only" takes a published record out of public view at once
   * (maintainer decision 2027-01-01), not at the next publish: the editor's
   * editorial state belongs to the draft, so saving the draft with that state
   * marks the published row too, and saving it with another state takes the
   * mark off. The public read gate reads the row (visibility.ts).
   *
   * Through the record update, not a bare row write: it also rewrites the
   * published file (`internal_only: true`, or the line removed) and commits
   * it, so a rebuild from files keeps the record hidden and the history
   * shows who changed its visibility.
   */
  private async syncInternalOnlyToRecord(
    id: string,
    draftWorkflowState: string | null | undefined,
    user: AuthUser
  ): Promise<void> {
    const record = await this.deps.db.getRecord(id);
    if (!record) return;
    const marked = record.workflow_state === 'internal_only';
    const wantMarked = draftWorkflowState === 'internal_only';
    if (marked === wantMarked) return;
    // Not an edit of the record: its updated time stays (maintainer
    // decision 2027-01-02), so it keeps its place in "Last updated" and the
    // date the public version shows. The commit says what changed, and who.
    const who = user.username || `user ${user.id}`;
    const updated = await this.deps.recordManager.updateRecord(
      id,
      {
        workflowState: wantMarked ? 'internal_only' : null,
        keepUpdatedAt: true,
        commitMessage: wantMarked
          ? `Mark Internal only (hidden from the public) by ${who}: ${record.title}`
          : `Remove Internal only (public again) by ${who}: ${record.title}`,
      },
      user
    );
    if (!updated) {
      throw new Error(`Record not found while changing Internal only: ${id}`);
    }
  }
}
