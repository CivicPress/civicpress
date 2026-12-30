/**
 * Durable media-job queue (resilience P1-C).
 *
 * Redaction and transcription are the two heavy media jobs on the platform.
 * Each reads a full meeting recording and writes at least one more copy of
 * it, so running both at once (or one twice) is what used to fill the disk.
 * This queue gives them:
 *
 *  - ONE global heavy-job slot. A row in state `running` with an unexpired
 *    `lease_until` holds it; a claim is a single conditional UPDATE that only
 *    succeeds when no other row holds the slot, so the two workers (both in
 *    the API process) never run at once.
 *  - A lease, renewed while the job works. A crash or kill leaves `running`
 *    with an expired lease; the next claim (or boot recovery) puts it back in
 *    the queue, so the job resumes without an operator.
 *  - Error classes. Disk-full, busy and lock-timeout errors back off with
 *    jitter WITHOUT using up attempts (they clear on their own); other
 *    failures count, and at the cap the job goes to `needs_attention`
 *    (D9: distinct from the `awaiting_visibility` review hold).
 *  - Disk admission (D3): a claim is refused while the filesystem is past the
 *    95 % heavy watermark (shared helper), and a running job is aborted when
 *    the disk crosses it mid-run.
 *  - The redaction worker's publish intent, so a crash between publishing
 *    and the record write-back can be cleaned up on the next run.
 *
 * The record (its `capture` block) still decides WHAT needs doing; this
 * table only decides WHEN and makes it safe to do.
 */

import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import type { DatabaseService, Logger } from '@civicpress/core';
import {
  checkDiskAdmission,
  InsufficientStorageError,
  type AdmissionOptions,
} from '../utils/disk-admission.js';

export type MediaJobKind = 'redaction' | 'transcription';
export type MediaJobState = 'queued' | 'running' | 'done' | 'needs_attention';

/** Written before the redaction worker publishes, cleared after write-back. */
export interface PublishIntent {
  stage: 'uploading' | 'uploaded';
  /** The published storage file, once the upload returned it. */
  fileId?: string;
  at: number;
}

export interface MediaJob {
  id: string;
  kind: MediaJobKind;
  recordId: string;
  subject: string | null;
  state: MediaJobState;
  leaseOwner: string | null;
  leaseUntil: number | null;
  attempts: number;
  transientFailures: number;
  nextRunAt: number;
  lastError: string | null;
  publishIntent: PublishIntent | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * - `transient`: the resource will come back by itself (disk full, file or DB
 *   busy, a lock timeout, our own 95 % refusal). Back off, never count.
 * - `failure`: counts against the attempt cap.
 * - `permanent`: straight to needs_attention (an error that says so).
 */
export type JobErrorClass = 'transient' | 'failure' | 'permanent';

const TRANSIENT_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'EBUSY',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'ETXTBSY',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_FULL',
  'SAGA_LOCK_ERROR',
  'SAGA_TIMEOUT',
  'ERR_INSUFFICIENT_STORAGE',
  'ERR_LOCK_TIMEOUT',
]);

const TRANSIENT_MESSAGE =
  /\b(ENOSPC|EDQUOT|EBUSY|EAGAIN|EMFILE|ENFILE|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL)\b|no space left on device|disk quota exceeded|database or disk is full|database is locked|resource busy|lock(?:[\s\w-]{0,40})?(?:time[sd]?\s?-?out|timed out)|timed out (?:waiting for|acquiring) (?:a |the )?lock|could not acquire (?:a |the )?lock/i;

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : '';
  }
  return '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '');
}

/** Classify a job failure (see {@link JobErrorClass}). */
export function classifyJobError(error: unknown): JobErrorClass {
  if (error instanceof InsufficientStorageError) return 'transient';
  if (
    error &&
    typeof error === 'object' &&
    (error as { permanent?: unknown }).permanent === true
  ) {
    return 'permanent';
  }
  const code = errorCode(error);
  if (TRANSIENT_CODES.has(code)) return 'transient';
  // Wrapped errors (saga step errors, child-process exits) keep only the
  // original text, so the message is checked too.
  let cause: unknown = error;
  for (let depth = 0; cause && depth < 4; depth++) {
    if (TRANSIENT_MESSAGE.test(errorMessage(cause))) return 'transient';
    if (TRANSIENT_CODES.has(errorCode(cause))) return 'transient';
    cause = (cause as { cause?: unknown }).cause;
  }
  return 'failure';
}

/** AWS "full jitter": a random delay in [0, min(cap, base * 2^n)]. */
export function fullJitterMs(
  baseMs: number,
  capMs: number,
  n: number,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(Math.max(n, 0), 30));
  return Math.floor(random() * ceiling);
}

const MAX_ERROR_CHARS = 500;
const clip = (s: string) =>
  s.length > MAX_ERROR_CHARS ? s.slice(0, MAX_ERROR_CHARS) : s;

export type ClaimResult =
  | { ok: true; lease: MediaJobLease }
  | {
      ok: false;
      /** busy = another job holds the slot: stop scanning this cycle. */
      reason: 'busy' | 'not_due' | 'needs_attention' | 'done' | 'disk';
      job: MediaJob | null;
      detail?: string;
    };

export interface ClaimOptions {
  /** Filesystems the job will write into (checked against the 95 % mark). */
  diskPaths?: string[];
  /** Bytes the job is about to write (raw size for a redaction). */
  neededBytes?: number;
}

export interface FailResult {
  state: MediaJobState;
  attempts: number;
  errorClass: JobErrorClass;
  nextRunAt: number;
}

export interface MediaJobQueueOptions {
  logger?: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  now?: () => number;
  random?: () => number;
  /** Lease length (default 10 min) and renewal period (default 1 min). */
  leaseMs?: number;
  renewMs?: number;
  /** Counted failures before needs_attention (default 5). */
  maxAttempts?: number;
  /** Transient back-off: base 30 s, cap 15 min. */
  transientBaseMs?: number;
  transientCapMs?: number;
  /** Counted-failure back-off: base 60 s, cap 30 min. */
  failureBaseMs?: number;
  failureCapMs?: number;
  /** Lease owner id (default `<host>:<pid>:<random>`). */
  owner?: string;
  /** Disk admission seam (tests: fake statfs). */
  disk?: Pick<AdmissionOptions, 'statfs' | 'reserveBytes' | 'maxUsedPercent'>;
  /** Is a process alive? (boot recovery; tests override). */
  isProcessAlive?: (pid: number) => boolean;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = alive but not ours.
    return errorCode(error) === 'EPERM';
  }
}

const jobId = (kind: MediaJobKind, recordId: string) => `${kind}:${recordId}`;

export class MediaJobQueue {
  readonly owner: string;
  private readonly now: () => number;
  private readonly random: () => number;
  readonly leaseMs: number;
  readonly renewMs: number;
  readonly maxAttempts: number;
  private readonly leases = new Set<MediaJobLease>();

  constructor(
    private readonly db: DatabaseService,
    private readonly opts: MediaJobQueueOptions = {}
  ) {
    this.owner =
      opts.owner ??
      `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.leaseMs = opts.leaseMs ?? 10 * 60 * 1000;
    this.renewMs = opts.renewMs ?? 60 * 1000;
    this.maxAttempts = opts.maxAttempts ?? 5;
  }

  private get adapter() {
    return this.db.getAdapter();
  }

  private rowToJob(row: Record<string, any>): MediaJob {
    let intent: PublishIntent | null = null;
    if (row.publish_intent) {
      try {
        intent = JSON.parse(row.publish_intent) as PublishIntent;
      } catch {
        intent = null;
      }
    }
    return {
      id: row.id,
      kind: row.kind,
      recordId: row.record_id,
      subject: row.subject ?? null,
      state: row.state,
      leaseOwner: row.lease_owner ?? null,
      leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
      attempts: Number(row.attempts) || 0,
      transientFailures: Number(row.transient_failures) || 0,
      nextRunAt: Number(row.next_run_at) || 0,
      lastError: row.last_error ?? null,
      publishIntent: intent,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async get(kind: MediaJobKind, recordId: string): Promise<MediaJob | null> {
    const rows = await this.adapter.query<Record<string, any>>(
      'SELECT * FROM broadcast_media_jobs WHERE id = ?',
      [jobId(kind, recordId)]
    );
    return rows.length ? this.rowToJob(rows[0]) : null;
  }

  async list(filter: { state?: MediaJobState; recordId?: string } = {}) {
    let sql = 'SELECT * FROM broadcast_media_jobs WHERE 1=1';
    const params: (string | number)[] = [];
    if (filter.state) {
      sql += ' AND state = ?';
      params.push(filter.state);
    }
    if (filter.recordId) {
      sql += ' AND record_id = ?';
      params.push(filter.recordId);
    }
    sql += ' ORDER BY updated_at DESC';
    const rows = await this.adapter.query<Record<string, any>>(sql, params);
    return rows.map((r) => this.rowToJob(r));
  }

  /** The job holding the heavy slot right now, if any. */
  async slotHolder(): Promise<MediaJob | null> {
    const rows = await this.adapter.query<Record<string, any>>(
      `SELECT * FROM broadcast_media_jobs WHERE state = 'running' AND lease_until > ? LIMIT 1`,
      [this.now()]
    );
    return rows.length ? this.rowToJob(rows[0]) : null;
  }

  /**
   * Make sure the job row exists. A different `subject` (a new raw
   * recording on the same record) starts the job over, unless it is running.
   */
  async ensure(
    kind: MediaJobKind,
    recordId: string,
    subject: string | null
  ): Promise<MediaJob> {
    const now = this.now();
    const id = jobId(kind, recordId);
    await this.adapter.execute(
      `INSERT OR IGNORE INTO broadcast_media_jobs
         (id, kind, record_id, subject, state, attempts, transient_failures, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', 0, 0, ?, ?, ?)`,
      [id, kind, recordId, subject, now, now, now]
    );
    const job = (await this.get(kind, recordId))!;
    if (job.subject !== subject && job.state !== 'running') {
      await this.adapter.execute(
        `UPDATE broadcast_media_jobs
            SET subject = ?, state = 'queued', attempts = 0, transient_failures = 0,
                next_run_at = ?, last_error = NULL, lease_owner = NULL, lease_until = NULL,
                updated_at = ?
          WHERE id = ? AND state != 'running'`,
        [subject, now, now, id]
      );
      return (await this.get(kind, recordId))!;
    }
    return job;
  }

  /**
   * Put a finished or escalated job back in the queue with a fresh attempt
   * budget (an operator Retry). Returns how many rows changed.
   */
  async rearm(recordId: string, kind?: MediaJobKind): Promise<number> {
    const now = this.now();
    const params: (string | number)[] = [now, now, recordId];
    let sql = `UPDATE broadcast_media_jobs
                  SET state = 'queued', attempts = 0, transient_failures = 0,
                      next_run_at = ?, last_error = NULL, updated_at = ?
                WHERE record_id = ? AND state IN ('done', 'needs_attention')`;
    if (kind) {
      sql += ' AND kind = ?';
      params.push(kind);
    }
    const r = await this.adapter.execute(sql, params);
    return r.changes ?? 0;
  }

  /** Running rows whose lease expired (crash, kill) go back to the queue. */
  async reclaimExpired(): Promise<number> {
    const now = this.now();
    const r = await this.adapter.execute(
      `UPDATE broadcast_media_jobs
          SET state = 'queued', lease_owner = NULL, lease_until = NULL, next_run_at = ?,
              last_error = 'interrupted (the worker stopped before finishing); resumed',
              updated_at = ?
        WHERE state = 'running' AND (lease_until IS NULL OR lease_until <= ?)`,
      [now, now, now]
    );
    const n = r.changes ?? 0;
    if (n > 0) {
      this.opts.logger?.warn('media jobs: reclaimed expired leases', {
        operation: 'broadcast-box:media-jobs:reclaimed',
        count: n,
      });
    }
    return n;
  }

  /**
   * Boot recovery: besides expired leases, a lease held by a process on this
   * host that is gone (or an earlier queue in this same process) is released
   * at once instead of waiting out the lease.
   */
  async recoverOnBoot(): Promise<number> {
    let n = await this.reclaimExpired();
    const host = os.hostname();
    const alive = this.opts.isProcessAlive ?? defaultIsProcessAlive;
    const rows = await this.adapter.query<Record<string, any>>(
      `SELECT id, lease_owner FROM broadcast_media_jobs WHERE state = 'running'`
    );
    const now = this.now();
    for (const row of rows) {
      const owner = String(row.lease_owner ?? '');
      if (owner === this.owner) continue;
      const [ownerHost, pidText] = owner.split(':');
      const pid = Number(pidText);
      if (ownerHost !== host || !Number.isInteger(pid)) continue;
      if (pid !== process.pid && alive(pid)) continue;
      const r = await this.adapter.execute(
        `UPDATE broadcast_media_jobs
            SET state = 'queued', lease_owner = NULL, lease_until = NULL, next_run_at = ?,
                last_error = 'interrupted (the server restarted); resumed', updated_at = ?
          WHERE id = ? AND state = 'running' AND lease_owner = ?`,
        [now, now, row.id, owner]
      );
      n += r.changes ?? 0;
    }
    return n;
  }

  /**
   * Try to take the heavy slot for one job. Never throws for an ordinary
   * refusal; the reason tells the worker whether to keep scanning.
   */
  async claim(
    kind: MediaJobKind,
    recordId: string,
    subject: string | null,
    options: ClaimOptions = {}
  ): Promise<ClaimResult> {
    await this.reclaimExpired();
    const job = await this.ensure(kind, recordId, subject);
    if (job.state === 'needs_attention') {
      return { ok: false, reason: 'needs_attention', job };
    }
    if (job.state === 'done') return { ok: false, reason: 'done', job };
    if (job.state === 'running') return { ok: false, reason: 'busy', job };
    const now = this.now();
    if (job.nextRunAt > now) return { ok: false, reason: 'not_due', job };

    const holder = await this.slotHolder();
    if (holder) return { ok: false, reason: 'busy', job };

    // D3: no heavy job past the 95 % watermark (or without room for its output).
    const refusal = await this.diskRefusal(
      options.diskPaths,
      options.neededBytes
    );
    if (refusal) {
      const failed = await this.backOffTransient(job, refusal.message, {
        minDelayMs: refusal.retryAfterSeconds * 1000,
      });
      return {
        ok: false,
        reason: 'disk',
        job: failed,
        detail: refusal.message,
      };
    }

    const until = now + this.leaseMs;
    const r = await this.adapter.execute(
      `UPDATE broadcast_media_jobs
          SET state = 'running', lease_owner = ?, lease_until = ?, updated_at = ?
        WHERE id = ? AND state = 'queued' AND next_run_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM broadcast_media_jobs
             WHERE state = 'running' AND lease_until > ?)`,
      [this.owner, until, now, job.id, now, now]
    );
    if ((r.changes ?? 0) !== 1) {
      return { ok: false, reason: 'busy', job: await this.get(kind, recordId) };
    }
    const claimed = (await this.get(kind, recordId))!;
    const lease = new MediaJobLease(this, claimed, options);
    this.leases.add(lease);
    lease.startRenewal();
    return { ok: true, lease };
  }

  /** The admission check as an error, or null when admitted. */
  async diskRefusal(
    paths: string[] | undefined,
    neededBytes = 0
  ): Promise<InsufficientStorageError | null> {
    for (const p of new Set(paths ?? [])) {
      const result = await checkDiskAdmission(p, 'heavy', {
        neededBytes,
        ...(this.opts.disk ?? {}),
      });
      if (!result.ok) {
        return new InsufficientStorageError(
          result.reason ?? 'Insufficient storage',
          result.retryAfterSeconds
        );
      }
    }
    return null;
  }

  /** Abort every lease this queue holds (shutdown). */
  abortAll(reason = 'stopping'): void {
    for (const lease of this.leases) lease.abort(reason);
  }

  /* ---- internals used by MediaJobLease ---- */

  /** @internal */
  forget(lease: MediaJobLease): void {
    this.leases.delete(lease);
  }

  /** @internal */
  async renew(job: MediaJob): Promise<boolean> {
    const now = this.now();
    const r = await this.adapter.execute(
      `UPDATE broadcast_media_jobs SET lease_until = ?, updated_at = ?
        WHERE id = ? AND state = 'running' AND lease_owner = ?`,
      [now + this.leaseMs, now, job.id, this.owner]
    );
    return (r.changes ?? 0) === 1;
  }

  /** @internal */
  async setIntent(job: MediaJob, intent: PublishIntent | null): Promise<void> {
    await this.adapter.execute(
      `UPDATE broadcast_media_jobs SET publish_intent = ?, updated_at = ? WHERE id = ?`,
      [intent ? JSON.stringify(intent) : null, this.now(), job.id]
    );
  }

  /** @internal */
  async settle(
    job: MediaJob,
    patch: {
      state: MediaJobState;
      attempts?: number;
      transientFailures?: number;
      nextRunAt?: number;
      lastError?: string | null;
    }
  ): Promise<boolean> {
    const now = this.now();
    const r = await this.adapter.execute(
      `UPDATE broadcast_media_jobs
          SET state = ?, lease_owner = NULL, lease_until = NULL,
              attempts = COALESCE(?, attempts),
              transient_failures = COALESCE(?, transient_failures),
              next_run_at = COALESCE(?, next_run_at),
              last_error = ?, updated_at = ?
        WHERE id = ? AND state = 'running' AND lease_owner = ?`,
      [
        patch.state,
        patch.attempts ?? null,
        patch.transientFailures ?? null,
        patch.nextRunAt ?? null,
        patch.lastError === undefined ? job.lastError : patch.lastError,
        now,
        job.id,
        this.owner,
      ]
    );
    if ((r.changes ?? 0) !== 1) {
      this.opts.logger?.warn(
        'media jobs: lease was lost before the job settled',
        { operation: 'broadcast-box:media-jobs:lease-lost', jobId: job.id }
      );
      return false;
    }
    return true;
  }

  /** @internal Transient back-off: no attempt used. */
  async backOffTransient(
    job: MediaJob,
    message: string,
    options: { minDelayMs?: number; fromLease?: boolean } = {}
  ): Promise<MediaJob> {
    const n = job.transientFailures + 1;
    const delay = Math.max(
      options.minDelayMs ?? 0,
      fullJitterMs(
        this.opts.transientBaseMs ?? 30_000,
        this.opts.transientCapMs ?? 15 * 60_000,
        n,
        this.random
      )
    );
    const patch = {
      state: 'queued' as const,
      transientFailures: n,
      nextRunAt: this.now() + delay,
      lastError: clip(message),
    };
    if (options.fromLease) {
      await this.settle(job, patch);
    } else {
      await this.adapter.execute(
        `UPDATE broadcast_media_jobs
            SET transient_failures = ?, next_run_at = ?, last_error = ?, updated_at = ?
          WHERE id = ? AND state = 'queued'`,
        [n, patch.nextRunAt, patch.lastError, this.now(), job.id]
      );
    }
    return (await this.get(job.kind, job.recordId)) ?? job;
  }

  /** @internal */
  failureDelayMs(attempts: number): number {
    return fullJitterMs(
      this.opts.failureBaseMs ?? 60_000,
      this.opts.failureCapMs ?? 30 * 60_000,
      attempts,
      this.random
    );
  }

  /** @internal */
  clock(): number {
    return this.now();
  }
}

/**
 * A claimed job. Exactly one of succeed / defer / fail / escalate settles it;
 * later calls are no-ops. `signal` aborts when the lease is lost, the disk
 * crosses the heavy watermark mid-run, or the queue shuts down: the worker
 * kills its child processes on it.
 */
export class MediaJobLease {
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private settled = false;
  /** Why the signal fired (an InsufficientStorageError for disk). */
  abortReason: unknown = null;

  constructor(
    private readonly queue: MediaJobQueue,
    readonly job: MediaJob,
    private readonly claimOptions: ClaimOptions
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get attempts(): number {
    return this.job.attempts;
  }

  get publishIntent(): PublishIntent | null {
    return this.job.publishIntent;
  }

  /** @internal */
  startRenewal(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, this.queue.renewMs);
    this.timer.unref?.();
  }

  /** One renewal: extend the lease, re-check the disk. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.settled) return;
    try {
      const held = await this.queue.renew(this.job);
      if (!held) {
        this.abort(new Error('lease lost'));
        return;
      }
      const refusal = await this.queue.diskRefusal(
        this.claimOptions.diskPaths,
        0
      );
      if (refusal) this.abort(refusal);
    } catch {
      // a failed renewal is retried on the next tick; the lease is long
    }
  }

  abort(reason: unknown): void {
    if (this.controller.signal.aborted) return;
    this.abortReason = reason;
    this.controller.abort(reason);
  }

  async setPublishIntent(intent: PublishIntent | null): Promise<void> {
    this.job.publishIntent = intent;
    await this.queue.setIntent(this.job, intent);
  }

  private finish(): boolean {
    if (this.settled) return false;
    this.settled = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue.forget(this);
    return true;
  }

  async succeed(): Promise<void> {
    if (!this.finish()) return;
    await this.queue.settle(this.job, {
      state: 'done',
      attempts: 0,
      transientFailures: 0,
      lastError: null,
    });
  }

  /** Back in the queue with no attempt used (held, stopped, waiting). */
  async defer(delayMs = 0, lastError?: string | null): Promise<void> {
    if (!this.finish()) return;
    await this.queue.settle(this.job, {
      state: 'queued',
      nextRunAt: this.queue.clock() + Math.max(0, delayMs),
      ...(lastError !== undefined ? { lastError } : {}),
    });
  }

  /**
   * Record a failure. Transient → back off without counting; otherwise count,
   * and at `maxAttempts` (default the queue's) go to needs_attention.
   */
  async fail(
    error: unknown,
    options: { maxAttempts?: number; errorClass?: JobErrorClass } = {}
  ): Promise<FailResult> {
    const errorClass = options.errorClass ?? classifyJobError(error);
    const message = clip(errorMessage(error));
    if (!this.finish()) {
      return {
        state: this.job.state,
        attempts: this.job.attempts,
        errorClass,
        nextRunAt: this.job.nextRunAt,
      };
    }
    if (errorClass === 'transient') {
      const job = await this.queue.backOffTransient(this.job, message, {
        fromLease: true,
        minDelayMs:
          error instanceof InsufficientStorageError
            ? error.retryAfterSeconds * 1000
            : 0,
      });
      return {
        state: job.state,
        attempts: job.attempts,
        errorClass,
        nextRunAt: job.nextRunAt,
      };
    }
    const attempts = this.job.attempts + 1;
    const max = options.maxAttempts ?? this.queue.maxAttempts;
    const escalate = errorClass === 'permanent' || attempts >= max;
    const nextRunAt = escalate
      ? this.job.nextRunAt
      : this.queue.clock() + this.queue.failureDelayMs(attempts);
    const state: MediaJobState = escalate ? 'needs_attention' : 'queued';
    await this.queue.settle(this.job, {
      state,
      attempts,
      nextRunAt,
      lastError: message,
    });
    return { state, attempts, errorClass, nextRunAt };
  }

  /** Straight to needs_attention (the caller decided the cap was reached). */
  async escalate(error: unknown): Promise<void> {
    if (!this.finish()) return;
    await this.queue.settle(this.job, {
      state: 'needs_attention',
      attempts: this.job.attempts + 1,
      lastError: clip(errorMessage(error)),
    });
  }
}
