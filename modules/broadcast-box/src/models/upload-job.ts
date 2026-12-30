/**
 * Upload Job Model
 *
 * Manages upload job data and database operations
 */

import type { DatabaseService, Logger } from '@civicpress/core';
import type { LinkStatus, UploadJob, UploadStatus } from '../types/index.js';

export class UploadJobModel {
  constructor(
    private db: DatabaseService,
    private logger: Logger
  ) {}

  /**
   * Create a new upload job
   */
  async create(
    upload: Omit<UploadJob, 'createdAt' | 'updatedAt'>
  ): Promise<UploadJob> {
    const now = new Date();
    const createdAt = now;
    const updatedAt = now;

    // `metadata` (migration 007) only when there is some, so an instance
    // whose 007 has not run yet still accepts plain creates.
    const withMeta = upload.metadata !== undefined;
    // Likewise the declared chunk layout (migration 009): legacy creates
    // never name the columns.
    let withLayout =
      upload.chunkSize !== undefined &&
      upload.declaredTotalChunks !== undefined;
    const insert = () =>
      this.db.getAdapter().execute(
        `INSERT INTO broadcast_uploads (
        id, session_id, device_id, file_path, file_name, file_size,
        file_hash, mime_type, status, progress_percent, storage_location,
        error, started_at, completed_at, created_at, updated_at${withMeta ? ', metadata' : ''}${withLayout ? ', chunk_size, total_chunks, received_bytes' : ''}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${withMeta ? ', ?' : ''}${withLayout ? ', ?, ?, 0' : ''})`,
        [
          upload.id,
          upload.sessionId,
          upload.deviceId,
          upload.filePath,
          upload.fileName,
          upload.fileSize,
          upload.fileHash,
          upload.mimeType,
          upload.status,
          upload.progressPercent,
          upload.storageLocation || null,
          upload.error || null,
          upload.startedAt ? upload.startedAt.toISOString() : null,
          upload.completedAt ? upload.completedAt.toISOString() : null,
          createdAt.toISOString(),
          updatedAt.toISOString(),
          ...(withMeta ? [JSON.stringify(upload.metadata)] : []),
          ...(withLayout ? [upload.chunkSize, upload.declaredTotalChunks] : []),
        ]
      );
    try {
      await insert();
    } catch (error) {
      // Migration 009 did not apply (the runner only logs a failure): the
      // layout cannot be stored, so the upload is created as a legacy one
      // (budget by scan, inferred chunk count) instead of failing the create.
      if (
        !withLayout ||
        !/no such column|has no column named/i.test(
          String((error as Error)?.message)
        )
      ) {
        throw error;
      }
      this.logger.warn(
        'Chunk layout not stored: migration 009 columns are missing',
        {
          operation: 'broadcast-box:upload:layout-unsupported',
          uploadId: upload.id,
        }
      );
      withLayout = false;
      await insert();
    }

    const { chunkSize: _cs, declaredTotalChunks: _dt, ...base } = upload;
    return {
      ...(withLayout ? upload : base),
      ...(withLayout ? { receivedBytes: 0 } : {}),
      createdAt,
      updatedAt,
    };
  }

  /**
   * Get upload job by ID
   */
  async getById(id: string): Promise<UploadJob | null> {
    const rows = await this.db
      .getAdapter()
      .query<
        Record<string, any>
      >(`SELECT * FROM broadcast_uploads WHERE id = ?`, [id]);

    if (rows.length === 0) {
      return null;
    }

    return this.mapRowToUpload(rows[0]);
  }

  /**
   * Get upload job by session ID
   */
  async getBySessionId(sessionId: string): Promise<UploadJob | null> {
    const rows = await this.db
      .getAdapter()
      .query<
        Record<string, any>
      >(`SELECT * FROM broadcast_uploads WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`, [sessionId]);

    if (rows.length === 0) {
      return null;
    }

    return this.mapRowToUpload(rows[0]);
  }

  /**
   * List upload jobs with optional filters
   */
  async list(filters?: {
    sessionId?: string;
    deviceId?: string;
    status?: UploadStatus;
    limit?: number;
    offset?: number;
  }): Promise<UploadJob[]> {
    let query = 'SELECT * FROM broadcast_uploads WHERE 1=1';
    const params: any[] = [];

    if (filters?.sessionId) {
      query += ' AND session_id = ?';
      params.push(filters.sessionId);
    }

    if (filters?.deviceId) {
      query += ' AND device_id = ?';
      params.push(filters.deviceId);
    }

    if (filters?.status) {
      query += ' AND status = ?';
      params.push(filters.status);
    }

    query += ' ORDER BY created_at DESC';

    if (filters?.limit) {
      query += ' LIMIT ?';
      params.push(filters.limit);
    }

    if (filters?.offset) {
      query += ' OFFSET ?';
      params.push(filters.offset);
    }

    const rows = await this.db
      .getAdapter()
      .query<Record<string, any>>(query, params);
    return rows.map((row) => this.mapRowToUpload(row));
  }

  /**
   * Update upload job
   */
  async update(
    id: string,
    updates: Partial<{
      status: UploadStatus;
      progressPercent: number;
      storageLocation: string;
      error: string;
      startedAt: Date;
      completedAt: Date;
      lastErrorCode: string;
      metadata: Record<string, unknown>;
    }>
  ): Promise<UploadJob> {
    const setClauses: string[] = [];
    const params: any[] = [];

    if (updates.status !== undefined) {
      setClauses.push('status = ?');
      params.push(updates.status);
    }

    if (updates.progressPercent !== undefined) {
      setClauses.push('progress_percent = ?');
      params.push(updates.progressPercent);
    }

    if (updates.storageLocation !== undefined) {
      setClauses.push('storage_location = ?');
      params.push(updates.storageLocation || null);
    }

    if (updates.error !== undefined) {
      setClauses.push('error = ?');
      params.push(updates.error || null);
    }

    if (updates.startedAt !== undefined) {
      setClauses.push('started_at = ?');
      params.push(updates.startedAt ? updates.startedAt.toISOString() : null);
    }

    if (updates.completedAt !== undefined) {
      setClauses.push('completed_at = ?');
      params.push(
        updates.completedAt ? updates.completedAt.toISOString() : null
      );
    }

    if (updates.lastErrorCode !== undefined) {
      setClauses.push('last_error_code = ?');
      params.push(updates.lastErrorCode || null);
    }

    if (updates.metadata !== undefined) {
      setClauses.push('metadata = ?');
      params.push(JSON.stringify(updates.metadata));
    }

    if (setClauses.length === 0) {
      // No updates, just return existing upload
      const upload = await this.getById(id);
      if (!upload) {
        throw new Error(`Upload job not found: ${id}`);
      }
      return upload;
    }

    setClauses.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);

    await this.db
      .getAdapter()
      .execute(
        `UPDATE broadcast_uploads SET ${setClauses.join(', ')} WHERE id = ?`,
        params
      );

    const updated = await this.getById(id);
    if (!updated) {
      throw new Error(`Upload job not found after update: ${id}`);
    }

    return updated;
  }

  /**
   * The upload a create for this recording should resume (P1 contract
   * section 2): same device, session and hash (case-insensitive), status
   * pending | uploading | processing | complete. A `complete` row wins (the
   * recording is already stored), then the newest active one.
   */
  async findReusable(
    deviceId: string,
    sessionId: string,
    fileHash: string
  ): Promise<UploadJob | null> {
    const rows = await this.db.getAdapter().query<Record<string, any>>(
      `SELECT * FROM broadcast_uploads
       WHERE device_id = ? AND session_id = ? AND lower(file_hash) = lower(?)
         AND status IN ('pending', 'uploading', 'processing', 'complete')
       ORDER BY CASE status WHEN 'complete' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 1`,
      [deviceId, sessionId, fileHash]
    );
    return rows.length > 0 ? this.mapRowToUpload(rows[0]) : null;
  }

  /**
   * P2: reserve `delta` bytes (a chunk's size minus the size of the file it
   * replaces) on the running total, in ONE statement that also enforces the
   * declared-size budget, and move the progress with it. Atomic, so two
   * API processes on one database add up instead of overwriting each other.
   * False when the total is unknown (NULL) or the reservation would exceed
   * `file_size`: the caller then decides on the bytes on disk.
   */
  async reserveReceivedBytes(id: string, delta: number): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads
       SET received_bytes = received_bytes + ?,
           progress_percent = MIN(99, ((received_bytes + ?) * 100) / file_size),
           updated_at = ?
       WHERE id = ? AND received_bytes IS NOT NULL
         AND received_bytes + ? <= file_size`,
      [delta, delta, new Date().toISOString(), id, delta]
    );
    return (r?.changes ?? 0) > 0;
  }

  /**
   * P2: after a directory scan, raise the total to at least `diskBytes`
   * (MAX keeps a concurrent writer's reservation) and reserve `delta`.
   */
  async resyncReceivedBytes(
    id: string,
    diskBytes: number,
    delta: number
  ): Promise<void> {
    await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads
       SET received_bytes = MAX(COALESCE(received_bytes, 0), ?) + ?,
           progress_percent = MIN(99,
             ((MAX(COALESCE(received_bytes, 0), ?) + ?) * 100) / file_size),
           updated_at = ?
       WHERE id = ?`,
      [diskBytes, delta, diskBytes, delta, new Date().toISOString(), id]
    );
  }

  /**
   * P2 (review L4): set the total to what the directory scan proved, DOWN
   * as well as up — used when a reservation was refused over budget (the
   * cache may have run high after a crash) and on a rewrite of an existing
   * chunk (whose replaced size a concurrent rewrite may already have
   * subtracted). `total` already includes this chunk.
   */
  async setReceivedBytesFromDisk(id: string, total: number): Promise<void> {
    await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads
       SET received_bytes = ?,
           progress_percent = MIN(99, (? * 100) / file_size),
           updated_at = ?
       WHERE id = ?`,
      [total, total, new Date().toISOString(), id]
    );
  }

  /** P2: the running total, or null when unknown (pre-P2 row). */
  async getReceivedBytes(id: string): Promise<number | null> {
    const rows = await this.db
      .getAdapter()
      .query<{
        received_bytes: number | null;
      }>(`SELECT received_bytes FROM broadcast_uploads WHERE id = ?`, [id]);
    const v = rows?.[0]?.received_bytes;
    return typeof v === 'number' ? v : null;
  }

  /** P2: give back a reservation whose chunk write failed. */
  async releaseReceivedBytes(id: string, delta: number): Promise<void> {
    await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads SET received_bytes = received_bytes - ?
       WHERE id = ? AND received_bytes IS NOT NULL`,
      [delta, id]
    );
  }

  /** `pending -> uploading` on the first chunk. False when it was not pending. */
  async markUploadingIfPending(id: string, now = new Date()): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads SET status = 'uploading', started_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      [now.toISOString(), now.toISOString(), id]
    );
    return (r?.changes ?? 0) > 0;
  }

  /**
   * Finalize claim (CAS): `uploading -> processing` (or `pending`, when the
   * first-chunk status write was lost), or take over a
   * `processing` row whose lease expired (or never had one: a row left by a
   * pre-P1 crash). True when this caller now holds the lease.
   */
  async claimFinalize(
    id: string,
    owner: string,
    leaseUntil: Date,
    now = new Date()
  ): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads
       SET status = 'processing', lease_owner = ?, lease_until = ?, updated_at = ?
       WHERE id = ? AND (status IN ('pending', 'uploading')
         OR (status = 'processing' AND (lease_until IS NULL OR lease_until < ?)))`,
      [
        owner,
        leaseUntil.toISOString(),
        now.toISOString(),
        id,
        now.toISOString(),
      ]
    );
    return (r?.changes ?? 0) > 0;
  }

  /** Extend the lease. False when `owner` no longer holds it. */
  async renewLease(
    id: string,
    owner: string,
    leaseUntil: Date
  ): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads SET lease_until = ?
       WHERE id = ? AND status = 'processing' AND lease_owner = ?`,
      [leaseUntil.toISOString(), id, owner]
    );
    return (r?.changes ?? 0) > 0;
  }

  /**
   * End a finalize run (CAS on the lease owner): set the outcome and drop
   * the lease. False when `owner` lost the lease (another run took over), in
   * which case nothing is written.
   */
  async releaseFinalize(
    id: string,
    owner: string,
    outcome: {
      status: Extract<UploadStatus, 'uploading' | 'complete' | 'failed'>;
      error?: string | null;
      lastErrorCode?: string | null;
      storageLocation?: string;
      completedAt?: Date;
      progressPercent?: number;
      /** P1-G: the file is stored; the link reconciler may try from then. */
      linkPendingFrom?: Date;
    },
    now = new Date()
  ): Promise<boolean> {
    const sets = [
      'status = ?',
      'lease_owner = NULL',
      'lease_until = NULL',
      'error = ?',
      'last_error_code = ?',
      'updated_at = ?',
    ];
    const params: any[] = [
      outcome.status,
      outcome.error ?? null,
      outcome.lastErrorCode ?? null,
      now.toISOString(),
    ];
    if (outcome.storageLocation !== undefined) {
      sets.push('storage_location = ?');
      params.push(outcome.storageLocation);
    }
    if (outcome.completedAt !== undefined) {
      sets.push('completed_at = ?');
      params.push(outcome.completedAt.toISOString());
    }
    if (outcome.progressPercent !== undefined) {
      sets.push('progress_percent = ?');
      params.push(outcome.progressPercent);
    }
    if (outcome.linkPendingFrom !== undefined) {
      sets.push(
        "link_status = 'pending'",
        'link_attempts = 0',
        'link_next_at = ?',
        'link_error = NULL'
      );
      params.push(outcome.linkPendingFrom.toISOString());
    }
    params.push(id, owner);
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads SET ${sets.join(', ')}
       WHERE id = ? AND status = 'processing' AND lease_owner = ?`,
      params
    );
    return (r?.changes ?? 0) > 0;
  }

  /** Record the last error without changing the status (e.g. missing chunks). */
  async setLastError(id: string, code: string, message: string): Promise<void> {
    await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads SET last_error_code = ?, error = ?, updated_at = ?
       WHERE id = ?`,
      [code, message, new Date().toISOString(), id]
    );
  }

  /** `processing` rows whose lease has expired (or that never had one). */
  async listExpiredProcessing(now = new Date(), limit = 50): Promise<string[]> {
    const rows = await this.db.getAdapter().query<{ id: string }>(
      `SELECT id FROM broadcast_uploads
       WHERE status = 'processing' AND (lease_until IS NULL OR lease_until < ?)
       ORDER BY updated_at ASC LIMIT ?`,
      [now.toISOString(), limit]
    );
    return rows.map((r) => r.id);
  }

  // -- P1-G: link of a stored file to its session record ----------------------

  /** Complete uploads whose link is pending and due at `now`. */
  async listLinkDue(now = new Date(), limit = 50): Promise<UploadJob[]> {
    const rows = await this.db.getAdapter().query<Record<string, any>>(
      `SELECT * FROM broadcast_uploads
       WHERE status = 'complete' AND link_status = 'pending'
         AND (link_next_at IS NULL OR link_next_at <= ?)
       ORDER BY link_next_at ASC LIMIT ?`,
      [now.toISOString(), limit]
    );
    return rows.map((row) => this.mapRowToUpload(row));
  }

  /**
   * Take a due link attempt (CAS): push `link_next_at` to `holdUntil` so no
   * other pass picks the row while this one works. False when the row is
   * not pending or not due (someone else has it).
   */
  async claimLinkAttempt(
    id: string,
    holdUntil: Date,
    now = new Date()
  ): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads SET link_next_at = ?
       WHERE id = ? AND status = 'complete' AND link_status = 'pending'
         AND (link_next_at IS NULL OR link_next_at <= ?)`,
      [holdUntil.toISOString(), id, now.toISOString()]
    );
    return (r?.changes ?? 0) > 0;
  }

  /** The link succeeded. False when the row was not pending. */
  async markLinked(id: string, now = new Date()): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads
       SET link_status = 'linked', link_next_at = NULL, link_error = NULL,
           updated_at = ?
       WHERE id = ? AND link_status = 'pending'`,
      [now.toISOString(), id]
    );
    return (r?.changes ?? 0) > 0;
  }

  /** A link attempt failed: count it and schedule (or stop) the next. */
  async recordLinkFailure(
    id: string,
    outcome: {
      status: Extract<LinkStatus, 'pending' | 'failed'>;
      attempts: number;
      nextAt: Date | null;
      error: string;
    },
    now = new Date()
  ): Promise<boolean> {
    const r = await this.db.getAdapter().execute(
      `UPDATE broadcast_uploads
       SET link_status = ?, link_attempts = ?, link_next_at = ?,
           link_error = ?, updated_at = ?
       WHERE id = ? AND link_status = 'pending'`,
      [
        outcome.status,
        outcome.attempts,
        outcome.nextAt ? outcome.nextAt.toISOString() : null,
        outcome.error,
        now.toISOString(),
        id,
      ]
    );
    return (r?.changes ?? 0) > 0;
  }

  /**
   * True when another upload of the same CivicPress record completed after
   * this one and is already linked: linking this (older) file now would
   * replace the newer recording on the record.
   */
  async hasNewerLinkedRecording(upload: UploadJob): Promise<boolean> {
    const rows = await this.db.getAdapter().query<{ id: string }>(
      `SELECT u.id FROM broadcast_uploads u
       JOIN broadcast_sessions s ON s.id = u.session_id
       WHERE s.civicpress_session_id = (
           SELECT civicpress_session_id FROM broadcast_sessions WHERE id = ?)
         AND u.id <> ? AND u.status = 'complete' AND u.link_status = 'linked'
         AND u.completed_at > ?
       LIMIT 1`,
      [
        upload.sessionId,
        upload.id,
        (upload.completedAt ?? upload.updatedAt).toISOString(),
      ]
    );
    return rows.length > 0;
  }

  /**
   * Delete upload job
   */
  async delete(id: string): Promise<void> {
    await this.db
      .getAdapter()
      .execute(`DELETE FROM broadcast_uploads WHERE id = ?`, [id]);
  }

  /**
   * Map database row to UploadJob object
   */
  private mapRowToUpload(row: Record<string, any>): UploadJob {
    return {
      id: row.id,
      sessionId: row.session_id,
      deviceId: row.device_id,
      filePath: row.file_path,
      fileName: row.file_name,
      fileSize: row.file_size,
      fileHash: row.file_hash,
      mimeType: row.mime_type,
      status: row.status as UploadStatus,
      progressPercent: row.progress_percent || 0,
      storageLocation: row.storage_location || undefined,
      error: row.error || undefined,
      startedAt: row.started_at ? new Date(row.started_at) : undefined,
      completedAt: row.completed_at ? new Date(row.completed_at) : undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      leaseUntil: row.lease_until ? new Date(row.lease_until) : undefined,
      leaseOwner: row.lease_owner || undefined,
      lastErrorCode: row.last_error_code || undefined,
      metadata: parseMetadata(row.metadata),
      linkStatus: (row.link_status as LinkStatus) || undefined,
      linkAttempts:
        typeof row.link_attempts === 'number' ? row.link_attempts : undefined,
      linkNextAt: row.link_next_at ? new Date(row.link_next_at) : undefined,
      linkError: row.link_error || undefined,
      chunkSize: positiveInt(row.chunk_size),
      declaredTotalChunks: positiveInt(row.total_chunks),
      receivedBytes:
        typeof row.received_bytes === 'number' && row.received_bytes >= 0
          ? row.received_bytes
          : row.received_bytes === null
            ? null
            : undefined,
    };
  }
}

function parseMetadata(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : undefined;
}
