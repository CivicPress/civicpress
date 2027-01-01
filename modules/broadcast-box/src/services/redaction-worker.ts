/**
 * The FA-BB-002 redaction worker.
 *
 * Polls `session` records whose capture block is latched
 * `redaction_status: 'pending'` (written only by upload-finalize) and, for
 * each, produces the ONLY publicly-servable variant of the recording:
 *
 *   raw (private `recordings_raw`)
 *     → resolveVisibility(capture)                 [fail-closed: UNKNOWN → HOLD]
 *       → blank padded hidden windows (ffmpeg)     [or -c copy when attested all-public]
 *         → POST-ENCODE VERIFICATION               [decode frames + measure audio]
 *           → publish to public `recordings`
 *             → capture.public_file + redaction_status:'complete'
 *               + the public attached_files 'Recording' entry.
 *
 * The fail-closed invariant (design doc): `capture.public_file` is written
 * ONLY here, ONLY after verification confirms every hidden window is black +
 * silent in the OUTPUT file. Every failure path leaves `public_file` absent
 * and the status 'pending' (retried next cycle; bounded retry / manual
 * escape-hatch is Commit G). ffmpeg missing → the worker idles without
 * touching any record.
 *
 * Design: docs/specs/2026-07-07-fa-bb-002-redaction-design.md (Commit C).
 */

import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Logger } from '@civicpress/core';
import {
  resolveVisibility,
  type SessionCapture,
  type TimeRange,
} from '@civicpress/transcription';
import type { MediaProcessor, MediaProbe } from './redaction-ffmpeg.js';
import type { BroadcastBoxAlerts } from './operator-alerts.js';
import {
  classifyJobError,
  type MediaJobLease,
  type MediaJobQueue,
} from './media-jobs.js';
import { InsufficientStorageError } from '../utils/disk-admission.js';
import { canonicalJson } from './canonical-json.js';

/**
 * Written as `capture.closed_parts_rule` with every outcome of this worker:
 * the variant was made with every declared closed part hidden, whatever
 * `all_public` said. A published variant without it is checked by
 * PublishedClosedPartsSweep.
 */
export const CLOSED_PARTS_RULE = 1;

/** The capture fields that decide what may be public. */
function visibilityInputs(capture: Record<string, unknown>): string {
  return canonicalJson([
    capture.av_file ?? null,
    capture.all_public === true,
    capture.duration_s ?? null,
    capture.segments ?? null,
    capture.segments_av_file ?? null,
  ]);
}

/** Verification thresholds (design: black ≈ luma 16, silence ≈ -91 dB). */
const MAX_BLACK_LUMA = 48;
const MAX_SILENT_DB = -70;
const DURATION_TOLERANCE_S = 1.5;

/**
 * Post-encode probing (see verifyOutput + hiddenWindowProbes): how far inside a
 * hidden window the edge probes sit, the nominal volumedetect width, and how
 * far back from the output's EOF the last decodable instant is assumed to be.
 */
const PROBE_EDGE_INSET_S = 0.25;
const AUDIO_PROBE_WINDOW_S = 1;
/**
 * How far inside a hidden window an audio measurement must stay, to clear the
 * partly-silenced codec frame that straddles the boundary. See
 * audioProbeWidthS for the measured justification.
 */
const AUDIO_EDGE_MARGIN_S = 0.05;
const EOF_GUARD_S = 0.1;

/**
 * The instants to verify inside ONE hidden window.
 *
 * Verification used to decode a SINGLE frame at the window's midpoint. That
 * only ever proved the window was blanked AT THAT INSTANT: a partially-blanked
 * window — the `drawbox`/`volume` enable expression true at the midpoint but
 * false near an edge (an off-by-a-frame `between()` boundary, a filter re-init
 * after a keyframe, a container whose timeline drifts from the filter clock) —
 * passed verification and PUBLISHED in-camera content at the window edges.
 * Sample near the start, the middle AND the end instead; verifyOutput fails on
 * the first probe that is not black/silent, so nothing publishes.
 *
 * Robustness rules, in order:
 *  - the window is first clamped to the decodable part of the OUTPUT (a window
 *    running past EOF yields no probes, matching the old clamp behaviour);
 *  - probes are inset from both edges — never the boundary frame itself, which
 *    an encoder may legitimately render either way — by at most a QUARTER of
 *    the window, so a sub-second window still produces usable probes;
 *  - instants are de-duplicated at millisecond resolution, so a very short
 *    window yields ONE probe instead of three identical decodes.
 */
export function hiddenWindowProbes(
  range: TimeRange,
  outDurationS: number
): number[] {
  const end = Math.min(range.end, outDurationS - EOF_GUARD_S);
  if (!(end > range.start)) return []; // window fell past EOF (clamped away)
  const inset = Math.min(PROBE_EDGE_INSET_S, (end - range.start) / 4);
  const first = range.start + inset;
  const last = end - inset;
  const seen = new Set<string>();
  const points: number[] = [];
  for (const t of [first, (first + last) / 2, last]) {
    const key = t.toFixed(3);
    if (seen.has(key)) continue;
    seen.add(key);
    points.push(t);
  }
  return points;
}

/**
 * Width of the volumedetect measurement at `atS`, never wider than the part of
 * the hidden window surrounding it. meanVolumeDb() CENTRES its window on `atS`,
 * so a fixed 1 s width at an edge probe would spill past the (already
 * skew-padded) hidden range into legitimately audible public audio and fail a
 * correctly-blanked recording.
 *
 * The window must also stay strictly INSIDE the range, clear of the boundary by
 * more than one codec frame. `volume=0` is applied with an
 * `enable=between(t,start,end)` expression, but the encoder emits fixed-size
 * frames (1024 samples ≈ 21 ms for AAC at 48 kHz) that do not align to the
 * window edges — so the single frame straddling a boundary is only PARTLY
 * silenced. Measured against the real pipeline: a window starting exactly at
 * the boundary reads −31.9 dB, while one starting 20 ms later reads −91 dB.
 * A measurement that merely touches the edge therefore reports a leak on a
 * correctly blanked file. The margin below is ~2.4 AAC frames, and the spill it
 * excludes lies inside the clock-skew padding that surrounds the real in-camera
 * range — it is never in-camera content.
 *
 * Returns 0 when `atS` is too close to an edge to measure anything meaningful;
 * the caller skips that probe and fails closed if NO probe in the range was
 * measurable.
 */
function audioProbeWidthS(
  range: TimeRange,
  atS: number,
  outDurationS: number
): number {
  const end = Math.min(range.end, outDurationS - EOF_GUARD_S);
  const halfInside =
    Math.min(atS - range.start, end - atS) - AUDIO_EDGE_MARGIN_S;
  if (halfInside <= 0) {
    return 0;
  }
  return Math.min(AUDIO_PROBE_WINDOW_S, 2 * halfInside);
}

/**
 * One row as `RecordManager.listRecords` actually returns it: the raw `records`
 * table row, whose `metadata` column is the record's frontmatter serialized to
 * JSON (so it carries `capture.redaction_status` — see scanPendingSessionIds).
 */
export interface ScannedRecordRow {
  id: string;
  metadata?: string | Record<string, unknown> | null;
}

/** The narrow record-manager slice the worker needs (structurally satisfied). */
export interface RedactionRecordStore {
  listRecords(options: {
    type?: string;
    limit?: number | 'all';
    offset?: number;
    includeInternalOnly?: boolean;
  }): Promise<{ records: ScannedRecordRow[] }>;
  getRecord(id: string): Promise<Record<string, any> | null>;
  /**
   * Concurrency-safe field-level capture merge (RecordManager.mergeCapture,
   * FA-BB-002 E): serialized on a capture lock so racing writers (finalize,
   * manifest, this worker) never clobber each other's fields.
   */
  mergeCapture(
    id: string,
    partialCapture: Record<string, unknown>,
    user: Record<string, unknown>,
    options?: {
      precondition?: (
        existingCapture: Record<string, unknown>,
        record?: Record<string, unknown>
      ) => boolean;
      appendAttachedFile?: { id: string } & Record<string, unknown>;
      /** Optional on older stores: a superseded variant then stays attached. */
      removeAttachedFileIds?: (
        existingCapture: Record<string, unknown>
      ) => string[];
      /** Other metadata keys for the same update; undefined removes one. */
      patchMetadata?: (
        metadata: Record<string, unknown>
      ) => Record<string, unknown>;
    }
  ): Promise<Record<string, unknown> | null>;
}

/** The narrow storage slice the worker needs. */
export interface RedactionBlobStore {
  getFileById(id: string): Promise<{
    id: string;
    folder: string;
    provider_path: string;
    original_name: string;
  } | null>;
  /**
   * Remove a published file whose record write-back failed (P1-C). Optional:
   * without it the orphan is only logged (the orphan report still finds it).
   */
  deleteFile?(id: string, userId?: string): Promise<boolean>;
  uploadFileStream(request: {
    stream: NodeJS.ReadableStream;
    filename: string;
    folder: string;
    size: number;
    contentType?: string;
    description?: string;
    uploaded_by?: string;
  }): Promise<{ success: boolean; file?: { id: string }; error?: string }>;
}

export interface RedactionWorkerOptions {
  records: RedactionRecordStore;
  storage: RedactionBlobStore;
  media: MediaProcessor;
  logger: Logger;
  /** Clock-skew padding on hidden windows (seconds; defaults 3 lead / 5 trail). */
  leadPadS?: number;
  trailPadS?: number;
  /** Scratch directory for encode outputs (default: a per-job os.tmpdir()). */
  workDir?: string;
  /**
   * How long a session may HOLD on unknown visibility before it escalates to
   * `awaiting_visibility` for manual review (Commit G). Default 30 min.
   */
  visibilityTimeoutMs?: number;
  /**
   * Bounded retry (Commit G): after this many failed redaction attempts the
   * session escalates to `needs_attention` instead of retrying forever
   * (no permanent 'failed' latch — a human decides). Default 5.
   */
  maxAttempts?: number;
  /** Operator inbox (P0-E): told once per escalation. */
  alerts?: Pick<BroadcastBoxAlerts, 'redactionEscalated'>;
  /**
   * Durable media-job queue (P1-C): the global heavy-job slot shared with
   * transcription, the lease, transient back-off and the publish intent.
   * Optional: without it the worker runs as before (no slot, no back-off
   * persistence), but transient errors still never use up attempts.
   */
  jobs?: Pick<MediaJobQueue, 'get' | 'claim' | 'rearm'>;
}

/** Liveness of the worker loop, for /health/detailed (P0-E). */
export interface WorkerHeartbeat {
  /** The poll loop is running (start() called, stop() not). */
  running: boolean;
  /** A cycle is in progress (a long encode is not a hang). */
  busy: boolean;
  /** When the last cycle finished, or the loop started (ms epoch). */
  lastBeatAt: number | null;
  pollIntervalMs: number | null;
}

/**
 * Why a session left the automatic path (written as
 * `capture.redaction_hold_reason` so the UI can say why and offer the
 * matching action).
 */
export type RedactionHoldReason = 'visibility_unknown' | 'attempts_exhausted';

export interface RedactionRunSummary {
  published: number;
  held: number;
  failed: number;
}

const SYSTEM_USER = { id: 1, username: 'system', role: 'admin' };

type RawFile = NonNullable<
  Awaited<ReturnType<RedactionBlobStore['getFileById']>>
>;

/** busy = the heavy slot is taken (stop the scan); deferred = not now. */
type JobOutcome = 'published' | 'held' | 'failed' | 'busy' | 'deferred';

/**
 * Capture states that can never become work for this worker again.
 * `awaiting_visibility` = held for review (the visibility of the meeting is
 * unknown); `needs_attention` = redaction kept failing (D9: a processing
 * problem, distinct from a review hold). Both leave only through the
 * operator override (Retry / Publish), which sets `pending` again.
 */
const TERMINAL_REDACTION_STATUS = new Set([
  'complete',
  'awaiting_visibility',
  'needs_attention',
]);

const MAX_ERROR_CHARS = 500;
const clipError = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return text.length > MAX_ERROR_CHARS ? text.slice(0, MAX_ERROR_CHARS) : text;
};

/**
 * The text stored as `capture.redaction_last_error`. The capture block is
 * part of the record, which anonymous readers get once it is published, so
 * it must never carry a raw exception message (absolute storage paths,
 * ffmpeg stderr, provider errors). Only our own verification messages pass
 * through; anything else becomes a generic line plus its errno code. The
 * full text goes to the log and the staff-only operator inbox.
 */
export function publicRedactionError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (/^verification failed: [^/\\]*$/.test(text)) return clipError(text);
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  return /^[A-Z][A-Z0-9_]{1,31}$/.test(code)
    ? `processing error (${code})`
    : 'processing error';
}

/** Read a field that may live under `metadata` or be lifted top-level. */
function field<T>(record: Record<string, any>, key: string): T | undefined {
  return (record.metadata?.[key] ?? record[key]) as T | undefined;
}

/**
 * `capture.redaction_status` as carried by a listRecords ROW, or undefined when
 * the row has no readable capture block (metadata absent, unparseable, or the
 * record predates the capture block). Undefined means "unknown", NOT "done".
 */
function rowRedactionStatus(row: ScannedRecordRow): string | undefined {
  let meta: unknown = row.metadata;
  if (typeof meta === 'string') {
    try {
      meta = JSON.parse(meta);
    } catch {
      return undefined;
    }
  }
  const capture = (meta as Record<string, any> | null | undefined)?.capture;
  const status = capture?.redaction_status;
  return typeof status === 'string' ? status : undefined;
}

export class RedactionWorker {
  private running = false;
  private stopRequested = false;
  private sleepTimer: NodeJS.Timeout | null = null;
  private wakeSleep: (() => void) | null = null;
  private warnedUnavailable = false;
  private busy = false;
  private lastBeatAt: number | null = null;
  private pollIntervalMs: number | null = null;
  /** Why the last processSession returned 'failed' (no throw). */
  private failureReason: string | null = null;

  constructor(private readonly opts: RedactionWorkerOptions) {}

  /** Loop liveness for the health check. */
  heartbeat(): WorkerHeartbeat {
    return {
      running: this.running,
      busy: this.busy,
      lastBeatAt: this.lastBeatAt,
      pollIntervalMs: this.pollIntervalMs,
    };
  }

  /** One poll cycle. Per-session failures are contained; never throws. */
  async runOnce(): Promise<RedactionRunSummary> {
    this.busy = true;
    try {
      return await this.runCycle();
    } finally {
      this.busy = false;
      this.lastBeatAt = Date.now();
    }
  }

  private async runCycle(): Promise<RedactionRunSummary> {
    const { records, media, logger } = this.opts;
    const summary: RedactionRunSummary = { published: 0, held: 0, failed: 0 };

    // ffmpeg-missing → idle. No record is touched, nothing is marked failed.
    if (!(await media.available())) {
      if (!this.warnedUnavailable) {
        logger.warn(
          'redaction: ffmpeg/ffprobe unavailable — worker idle (recordings stay unpublished)',
          { operation: 'broadcast-box:redaction:unavailable' }
        );
        this.warnedUnavailable = true;
      }
      return summary;
    }
    this.warnedUnavailable = false;

    let ids: string[];
    try {
      ids = await this.scanPendingSessionIds();
    } catch (error) {
      logger.error('redaction: session scan failed', {
        operation: 'broadcast-box:redaction:scan-error',
        error: error instanceof Error ? error.message : String(error),
      });
      return summary;
    }

    for (const id of ids) {
      if (this.stopRequested) break;
      let record: Record<string, any> | null = null;
      try {
        record = await records.getRecord(id);
      } catch {
        continue;
      }
      if (!record) continue;
      const capture = field<SessionCapture>(record, 'capture');
      if (!capture?.av_file || capture.redaction_status !== 'pending') continue;

      let outcome: JobOutcome;
      try {
        outcome = await this.runJob(id, capture);
      } catch (error) {
        // The queue itself failed (DB): leave the session for the next cycle.
        logger.error('redaction: job bookkeeping failed — will retry', {
          operation: 'broadcast-box:redaction:job-error',
          recordId: id,
          error: error instanceof Error ? error.message : String(error),
        });
        summary.failed++;
        continue;
      }
      if (outcome === 'busy') break; // the heavy slot is taken: next cycle
      if (outcome === 'published') summary.published++;
      else if (outcome === 'held') summary.held++;
      else if (outcome === 'failed') summary.failed++;
    }

    if (summary.published + summary.held + summary.failed > 0) {
      logger.info('redaction cycle complete', {
        operation: 'broadcast-box:redaction:cycle',
        ...summary,
      });
    }
    return summary;
  }

  /**
   * The candidate scan.
   *
   * `limit: 'all'` is load-bearing. core's listRecords used to default to a
   * silent `LIMIT 10`, so a poll only ever saw the 10 most recent sessions:
   * past the tenth recording an older still-`pending` session was never
   * scanned again and its verified variant would never publish. This method
   * hand-rolled offset paging to escape that. The store now takes `'all'`
   * directly, which additionally retires two properties of that loop — its
   * silent truncation at the page cap, and the page-edge race it carried
   * (offset paging over a non-unique sort can shift a row across an edge under
   * a concurrent insert).
   *
   * Every returned id would otherwise be fetched with getRecord() — a DB read
   * PLUS a markdown read + YAML parse per session, every poll cycle — only to
   * discard the non-pending ones in JS. Scope on the status the row already
   * carries: the `records.metadata` column is the frontmatter as JSON, so a row
   * that positively reports a TERMINAL redaction_status is dropped without
   * touching the disk.
   *
   * The scoping is deliberately evidence-gated: a row we cannot read a status
   * from (no capture in the indexed metadata, unparseable JSON) still gets the
   * authoritative getRecord(). The markdown file is the source of truth, so the
   * cheap filter may only discard on POSITIVE evidence, never on absence —
   * otherwise an un-reindexed capture would stall unpublished forever.
   */
  private async scanPendingSessionIds(): Promise<string[]> {
    const { records } = this.opts;
    const ids: string[] = [];
    const { records: rows } = await records.listRecords({
      type: 'session',
      limit: 'all',
      includeInternalOnly: true,
    });
    for (const row of rows) {
      if (this.stopRequested) break;
      const status = rowRedactionStatus(row);
      if (status !== undefined && TERMINAL_REDACTION_STATUS.has(status)) {
        continue;
      }
      ids.push(row.id);
    }
    return ids;
  }

  /**
   * One session through the job queue: claim the heavy slot (P1-C), run,
   * then settle the job by outcome and error class.
   */
  private async runJob(
    recordId: string,
    capture: SessionCapture
  ): Promise<JobOutcome> {
    const { storage, media, logger, jobs } = this.opts;

    let rawFile: RawFile | null = null;
    try {
      rawFile = await storage.getFileById(capture.av_file!);
    } catch (error) {
      rawFile = null;
      this.failureReason = null;
      if (classifyJobError(error) === 'transient') {
        // A busy storage DB: come back later without spending an attempt.
        return 'deferred';
      }
    }
    let rawSize = 0;
    if (rawFile) {
      rawSize = await fs
        .stat(rawFile.provider_path)
        .then((s) => s.size)
        .catch(() => 0);
    }

    let lease: MediaJobLease | null = null;
    if (jobs) {
      // The capture is the source of truth for redaction: `pending` on a job
      // that finished or escalated means someone re-queued it (operator
      // Retry / Publish). Start it over, and give the record's transcription
      // a fresh budget with it (the operator has one Retry per record).
      const existing = await jobs.get('redaction', recordId);
      if (
        existing &&
        existing.subject === capture.av_file &&
        (existing.state === 'done' || existing.state === 'needs_attention')
      ) {
        await jobs.rearm(recordId);
      }
      const claim = await jobs.claim('redaction', recordId, capture.av_file!, {
        diskPaths: [
          this.opts.workDir ?? os.tmpdir(),
          ...(rawFile && path.isAbsolute(rawFile.provider_path)
            ? [path.dirname(rawFile.provider_path)]
            : []),
        ],
        neededBytes: rawSize,
      });
      if (!claim.ok) {
        if (claim.reason === 'busy') return 'busy';
        if (claim.reason === 'disk') {
          logger.warn('redaction: disk past the heavy-job watermark — waiting', {
            operation: 'broadcast-box:redaction:disk-wait',
            recordId,
            detail: claim.detail,
          });
          await this.noteTransient(
            recordId,
            capture,
            new InsufficientStorageError(claim.detail ?? 'disk full')
          );
        }
        return 'deferred';
      }
      lease = claim.lease;
    }

    // Stop, a lost lease or the disk crossing 95 % mid-run kills the encode.
    const onAbort = () => media.abort?.();
    lease?.signal.addEventListener('abort', onAbort);
    try {
      if (lease) await this.cleanUpPublishIntent(recordId, capture, lease);
      this.failureReason = null;
      let outcome: 'published' | 'held' | 'failed';
      try {
        outcome = await this.processSession(recordId, capture, rawFile, lease);
      } catch (error) {
        const interrupted = this.stopRequested || lease?.signal.aborted;
        const reason = lease?.abortReason;
        if (interrupted && !(reason instanceof InsufficientStorageError)) {
          logger.info('redaction interrupted — will resume', {
            operation: 'broadcast-box:redaction:interrupted',
            recordId,
          });
          await lease?.defer(0, 'interrupted; resumed on the next run');
          return 'deferred';
        }
        const cause = reason instanceof InsufficientStorageError ? reason : error;
        logger.error('redaction failed — will retry', {
          operation: 'broadcast-box:redaction:session-error',
          recordId,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        await this.handleFailure(
          recordId,
          capture,
          cause,
          lease,
          publicRedactionError(cause),
          clipError(cause)
        );
        return 'failed';
      }
      if (outcome === 'published') {
        await lease?.succeed();
      } else if (outcome === 'held') {
        // Re-checked on the next poll (the hold escalates on its own clock).
        await lease?.defer(0);
      } else {
        const reason = this.failureReason ?? 'redaction failed';
        await this.handleFailure(
          recordId,
          capture,
          new Error(reason),
          lease,
          reason
        );
      }
      return outcome;
    } finally {
      lease?.signal.removeEventListener('abort', onAbort);
      // Never leave a claimed job running: a path that did not settle it
      // (an unexpected throw above) gives the slot back.
      await lease?.defer(0).catch(() => {});
    }
  }

  /**
   * Settle a failed run. Transient (disk full, busy, lock timeout) backs off
   * WITHOUT using an attempt; anything else counts toward the cap (Commit G).
   * Either way the public-safe reason lands in `redaction_last_error`.
   */
  private async handleFailure(
    recordId: string,
    capture: SessionCapture,
    error: unknown,
    lease: MediaJobLease | null,
    lastError: string,
    detail: string = lastError
  ): Promise<void> {
    if (classifyJobError(error) === 'transient') {
      await lease?.fail(error, { errorClass: 'transient' });
      await this.noteTransient(recordId, capture, error, lastError);
      return;
    }
    const escalated = await this.recordFailure(
      recordId,
      capture,
      lastError,
      detail
    ).catch(() => false);
    if (escalated) await lease?.escalate(error);
    else await lease?.fail(error, { maxAttempts: Number.POSITIVE_INFINITY });
  }

  /** Persist why a session is waiting (no attempt used, no status change). */
  private async noteTransient(
    recordId: string,
    capture: SessionCapture,
    error: unknown,
    lastError: string = publicRedactionError(error)
  ): Promise<void> {
    if ((capture as Record<string, unknown>).redaction_last_error === lastError) {
      return; // unchanged: no record write (each one is a commit)
    }
    await this.opts.records
      .mergeCapture(
        recordId,
        { redaction_last_error: lastError },
        SYSTEM_USER,
        { precondition: (c) => c.redaction_status === 'pending' }
      )
      .catch(() => null);
  }

  /**
   * A publish intent left by an earlier run means it died between publishing
   * and the write-back (or its clean-up failed). If the record does not point
   * at that file, the file is an orphan: delete it before publishing again.
   */
  private async cleanUpPublishIntent(
    recordId: string,
    capture: SessionCapture,
    lease: MediaJobLease
  ): Promise<void> {
    const intent = lease.publishIntent;
    if (!intent) return;
    if (intent.fileId && capture.public_file !== intent.fileId) {
      const removed = await this.deletePublished(recordId, intent.fileId);
      if (!removed) return; // keep the intent: try again next run
    }
    await lease.setPublishIntent(null);
  }

  /**
   * Re-read the record after a failed write-back: true when it already points
   * at `fileId` (capture.public_file or an attachment). A failed re-read
   * answers false (the caller then keeps the file anyway).
   */
  private async recordReferences(
    recordId: string,
    fileId: string
  ): Promise<boolean> {
    try {
      const record = await this.opts.records.getRecord(recordId);
      if (!record) return false;
      const capture = field<SessionCapture>(record, 'capture');
      if (capture?.public_file === fileId) return true;
      const attached = (record.attachedFiles ?? record.attached_files) as
        | Array<{ id?: unknown }>
        | undefined;
      return Array.isArray(attached) && attached.some((f) => f?.id === fileId);
    } catch {
      return false;
    }
  }

  /** Delete a published file nothing points at. True when it is gone. */
  private async deletePublished(
    recordId: string,
    fileId: string
  ): Promise<boolean> {
    const { storage, logger } = this.opts;
    if (!storage.deleteFile) {
      logger.warn('redaction: orphaned public file left in storage', {
        operation: 'broadcast-box:redaction:orphan-left',
        recordId,
        fileId,
      });
      return true;
    }
    try {
      await storage.deleteFile(fileId, 'system');
      logger.warn('redaction: removed a public file the record never got', {
        operation: 'broadcast-box:redaction:orphan-removed',
        recordId,
        fileId,
      });
      return true;
    } catch (error) {
      logger.error('redaction: could not remove an orphaned public file', {
        operation: 'broadcast-box:redaction:orphan-remove-failed',
        recordId,
        fileId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async processSession(
    recordId: string,
    capture: SessionCapture,
    rawFile: RawFile | null,
    lease: MediaJobLease | null
  ): Promise<'published' | 'held' | 'failed'> {
    const { media, logger } = this.opts;

    if (!rawFile) {
      logger.error('redaction: raw A/V not found in storage — holding', {
        operation: 'broadcast-box:redaction:raw-missing',
        recordId,
        avFile: capture.av_file,
      });
      this.failureReason = 'the raw recording is not in storage';
      return 'failed';
    }
    // Operate on the provider's local path, in place — a multi-hour
    // recording is never copied or loaded into a Buffer. (Remote providers
    // need a streamed temp; deferred until a non-local provider carries
    // recordings.)
    const rawPath = rawFile.provider_path;
    try {
      await fs.access(rawPath);
    } catch {
      logger.error('redaction: raw A/V provider_path not readable — holding', {
        operation: 'broadcast-box:redaction:raw-unreadable',
        recordId,
        rawPath,
      });
      this.failureReason = 'the raw recording file cannot be read';
      return 'failed';
    }

    const probe = await media.probe(rawPath);
    const decision = resolveVisibility(capture, {
      leadPadS: this.opts.leadPadS,
      trailPadS: this.opts.trailPadS,
      mediaDurationS: probe.durationS,
    });

    if (decision.kind === 'hold') {
      logger.info('redaction: visibility unknown — holding (no publish)', {
        operation: 'broadcast-box:redaction:hold',
        recordId,
        reason: decision.reason,
      });
      await this.trackHold(recordId, capture);
      return 'held';
    }

    if (decision.kind === 'none_public') {
      // Fully closed: publishes nothing, and that IS the completed outcome.
      // A re-run that now finds nothing public withdraws an earlier variant.
      const { stale } = await this.writeBack(
        recordId,
        capture,
        (capture.public_file
          ? { redaction_status: 'complete', public_file: null }
          : { redaction_status: 'complete' }) as Partial<SessionCapture>,
        null
      );
      if (stale) return 'held'; // decided again on the next poll
      logger.info('redaction: no public content — completed without publish', {
        operation: 'broadcast-box:redaction:none-public',
        recordId,
      });
      return 'published';
    }

    const workDir = await fs.mkdtemp(
      path.join(this.opts.workDir ?? os.tmpdir(), 'redaction-')
    );
    try {
      const outPath = path.join(workDir, `redacted-${recordId}.mp4`);
      const hiddenRanges =
        decision.kind === 'partial' ? decision.hiddenRanges : [];

      if (decision.kind === 'all_public') {
        await media.copy(rawPath, outPath);
      } else {
        await media.blank(rawPath, outPath, hiddenRanges, probe);
      }

      await this.verifyOutput(outPath, hiddenRanges, probe);

      // P1-C: record the intent BEFORE publishing, so a crash between the
      // upload and the write-back leaves a trace the next run cleans up.
      await lease?.setPublishIntent({ stage: 'uploading', at: Date.now() });
      const publicId = await this.publish(recordId, outPath);
      await lease?.setPublishIntent({
        stage: 'uploaded',
        fileId: publicId,
        at: Date.now(),
      });
      let written: Record<string, unknown> | null;
      let stale: boolean;
      try {
        ({ merged: written, stale } = await this.writeBack(
          recordId,
          capture,
          { public_file: publicId, redaction_status: 'complete' },
          publicId
        ));
      } catch (error) {
        // A throw does NOT mean the record never got the file: for a draft
        // session, core's updateRecord commits the DB row first and only then
        // writes the YAML, audits and runs hooks — any of which can throw
        // (ENOSPC). Deleting here could leave a record that says `complete`
        // pointing at a file that is gone, with nothing left to repair it.
        if (await this.recordReferences(recordId, publicId)) {
          await lease?.setPublishIntent(null).catch(() => {});
          logger.warn('redaction: write-back reported an error after the record took the file — kept', {
            operation: 'broadcast-box:redaction:writeback-partial',
            recordId,
            publicFile: publicId,
            error: error instanceof Error ? error.message : String(error),
          });
          return 'published';
        }
        // Unknown whether the database row took it: keep the file and the
        // `uploaded` intent. If the record is still pending next run,
        // cleanUpPublishIntent removes the orphan before publishing again; if
        // the database row says complete, the scan skips it and the file the
        // row points at stays (an orphan is recoverable; a dangling public
        // file reference is not).
        throw error;
      }
      if (!written) {
        // Another run completed this record first (ours is a duplicate), or
        // what may be public changed while this one was being made.
        if (await this.deletePublished(recordId, publicId)) {
          await lease?.setPublishIntent(null).catch(() => {});
        }
        if (stale) {
          logger.warn(
            'redaction: the public parts changed meanwhile — variant discarded, made again',
            { operation: 'broadcast-box:redaction:stale', recordId }
          );
          return 'held';
        }
        logger.info('redaction: already completed elsewhere — duplicate removed', {
          operation: 'broadcast-box:redaction:duplicate',
          recordId,
        });
        return 'published';
      }
      await lease?.setPublishIntent(null);
      logger.info('redaction: verified variant published', {
        operation: 'broadcast-box:redaction:published',
        recordId,
        publicFile: publicId,
        hiddenWindows: hiddenRanges.length,
      });
      return 'published';
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Commit G: a HOLD that outlives the visibility timeout escalates to
   * `awaiting_visibility` — still unpublished (the invariant holds), but
   * surfaced for a manual, permission-gated decision instead of waiting
   * silently forever (manifest-lost case). The first hold stamps
   * `redaction_pending_since`; the escalation compares against it.
   */
  private async trackHold(
    recordId: string,
    capture: SessionCapture
  ): Promise<void> {
    const { records, logger } = this.opts;
    const timeoutMs = this.opts.visibilityTimeoutMs ?? 30 * 60 * 1000;
    const sinceIso = (capture as Record<string, unknown>)
      .redaction_pending_since as string | undefined;
    const stillPending = (c: Record<string, unknown>) =>
      c.redaction_status === 'pending';

    if (!sinceIso) {
      await records.mergeCapture(
        recordId,
        { redaction_pending_since: new Date().toISOString() },
        SYSTEM_USER,
        { precondition: stillPending }
      );
      return;
    }
    const sinceMs = Date.parse(sinceIso);
    if (Number.isFinite(sinceMs) && Date.now() - sinceMs > timeoutMs) {
      const escalated = await records.mergeCapture(
        recordId,
        {
          redaction_status: 'awaiting_visibility',
          redaction_hold_reason: 'visibility_unknown',
          redaction_escalated_at: new Date().toISOString(),
        },
        SYSTEM_USER,
        { precondition: stillPending }
      );
      if (escalated) {
        await this.opts.alerts
          ?.redactionEscalated({ recordId, reason: 'visibility_unknown' })
          .catch(() => null);
      }
      logger.warn(
        'redaction: visibility unknown past timeout — awaiting manual review',
        {
          operation: 'broadcast-box:redaction:awaiting-visibility',
          recordId,
          pendingSince: sinceIso,
        }
      );
    }
  }

  /**
   * Commit G bounded retry: count failed attempts on the capture block; at
   * the cap, escalate to `needs_attention` (D9; it used to reuse
   * `awaiting_visibility`, which reads as a review hold) instead of retrying
   * forever — and never latch a permanent 'failed'. A public-safe form of
   * the last error is kept (`redaction_last_error`) so the operator can see
   * why; `detail` (the raw text) goes only to the staff inbox.
   */
  private async recordFailure(
    recordId: string,
    capture: SessionCapture,
    lastError: string,
    detail: string = lastError
  ): Promise<boolean> {
    const { records, logger } = this.opts;
    const maxAttempts = this.opts.maxAttempts ?? 5;
    const attempts =
      (Number((capture as Record<string, unknown>).redaction_attempts) || 0) +
      1;
    const escalate = attempts >= maxAttempts;
    const merged = await records.mergeCapture(
      recordId,
      escalate
        ? {
            redaction_attempts: attempts,
            redaction_last_error: lastError,
            redaction_status: 'needs_attention',
            redaction_hold_reason: 'attempts_exhausted',
            redaction_escalated_at: new Date().toISOString(),
          }
        : { redaction_attempts: attempts, redaction_last_error: lastError },
      SYSTEM_USER,
      { precondition: (c) => c.redaction_status === 'pending' }
    );
    if (escalate && merged) {
      await this.opts.alerts
        ?.redactionEscalated({
          recordId,
          reason: 'attempts_exhausted',
          attempts,
          lastError: detail,
        })
        .catch(() => null);
    }
    if (escalate) {
      logger.warn(
        'redaction: attempt cap reached — awaiting manual review (still unpublished)',
        {
          operation: 'broadcast-box:redaction:attempts-exhausted',
          recordId,
          attempts,
        }
      );
    }
    return escalate && merged !== null;
  }

  /**
   * Post-encode verification — the encode's exit code is NOT trusted. Decode a
   * frame at SEVERAL points across EVERY hidden window (each must be black) and
   * measure the audio at each (each must be silent). Any miss throws → nothing
   * publishes. See hiddenWindowProbes for why one midpoint sample was not
   * enough.
   */
  private async verifyOutput(
    outPath: string,
    hiddenRanges: TimeRange[],
    rawProbe: MediaProbe
  ): Promise<void> {
    const { media } = this.opts;
    const outProbe = await media.probe(outPath);
    if (Math.abs(outProbe.durationS - rawProbe.durationS) > DURATION_TOLERANCE_S) {
      throw new Error(
        `verification failed: duration drifted (raw ${rawProbe.durationS}s → out ${outProbe.durationS}s)`
      );
    }
    if (rawProbe.hasAudio && !outProbe.hasAudio) {
      throw new Error('verification failed: audio stream lost in redaction');
    }
    for (const range of hiddenRanges) {
      const probes = hiddenWindowProbes(range, outProbe.durationS);
      let audioMeasured = false;

      for (const at of probes) {
        if (rawProbe.hasVideo) {
          const maxLuma = await media.frameMaxLuma(outPath, at);
          if (maxLuma > MAX_BLACK_LUMA) {
            throw new Error(
              `verification failed: frame at ${at.toFixed(1)}s inside a hidden window is not black (max luma ${maxLuma})`
            );
          }
        }
        if (rawProbe.hasAudio) {
          const width = audioProbeWidthS(range, at, outProbe.durationS);
          // width 0 means this probe sits within the codec-frame margin of an
          // edge, where a measurement would read the partly-silenced straddling
          // frame. Skip it — the other probes in this range still cover audio.
          if (width > 0) {
            audioMeasured = true;
            const meanDb = await media.meanVolumeDb(outPath, at, width);
            if (meanDb > MAX_SILENT_DB) {
              throw new Error(
                `verification failed: audio at ${at.toFixed(1)}s inside a hidden window is not silent (${meanDb} dB)`
              );
            }
          }
        }
      }

      // Fail CLOSED. If the window yielded probes but none of them could be
      // measured for audio, we have NOT verified silence — never publish on an
      // unverified window. (No probes at all means the window was clamped away
      // past EOF, so there is genuinely nothing in the file to verify.)
      if (rawProbe.hasAudio && probes.length > 0 && !audioMeasured) {
        throw new Error(
          `verification failed: hidden window ${range.start}-${range.end}s is too short to verify audio silence`
        );
      }
    }
  }

  private async publish(recordId: string, outPath: string): Promise<string> {
    const { size } = await fs.stat(outPath);
    const result = await this.opts.storage.uploadFileStream({
      stream: createReadStream(outPath),
      filename: `recording-${recordId}-public.mp4`,
      folder: 'recordings',
      size,
      contentType: 'video/mp4',
      description: `Redacted public recording for session ${recordId}`,
      uploaded_by: 'system',
    });
    if (!result.success || !result.file) {
      throw new Error(result.error ?? 'public upload failed');
    }
    return result.file.id;
  }

  /**
   * Concurrency-safe write-back via mergeCapture (FA-BB-002 E): the read and
   * write are atomic under the capture lock, so a racing manifest/finalize
   * write can't clobber the latch and vice-versa. When `publicFileId` is set,
   * the public 'Recording' attached_files entry is appended in the SAME
   * update — the ONLY place a recording is attached to the public record.
   * Precondition: never overwrite a redaction another worker completed, and
   * never publish a variant cut from segments that are no longer the
   * record's (`stale`: a manifest arrived during the encode).
   */
  private async writeBack(
    recordId: string,
    madeFrom: SessionCapture,
    capturePatch: Partial<SessionCapture>,
    publicFileId: string | null
  ): Promise<{ merged: Record<string, unknown> | null; stale: boolean }> {
    const inputs = visibilityInputs(madeFrom as Record<string, unknown>);
    let stale = false;
    // A re-run after an operator Retry on a COMPLETED record (e.g. the
    // device sent a corrected manifest) supersedes the earlier public
    // variant: it was cut from the outdated segments and may show a part
    // that is now in camera. Its attachment goes in the same update (decided
    // inside the capture lock); the file itself is deleted once the record
    // no longer points at it.
    let superseded: string | null = null;
    const merged = await this.opts.records.mergeCapture(
      recordId,
      {
        ...(capturePatch as Record<string, unknown>),
        closed_parts_rule: CLOSED_PARTS_RULE,
      },
      SYSTEM_USER,
      {
        precondition: (existing) => {
          if (existing.redaction_status === 'complete') return false;
          stale = visibilityInputs(existing) !== inputs;
          return !stale;
        },
        removeAttachedFileIds: (existing) => {
          const previous = existing.public_file;
          if (typeof previous === 'string' && previous && previous !== publicFileId) {
            superseded = previous;
            return [previous];
          }
          return [];
        },
        ...(publicFileId
          ? {
              appendAttachedFile: {
                id: publicFileId,
                path: `/api/v1/storage/files/${publicFileId}`,
                original_name: `recording-${recordId}-public.mp4`,
                description: 'Session recording (redacted public variant)',
                category: 'Recording',
              },
            }
          : {}),
      }
    );
    if (merged && superseded) {
      await this.deleteSuperseded(recordId, superseded);
    }
    return { merged, stale };
  }

  /** Remove the earlier public variant a re-run replaced (best effort). */
  private async deleteSuperseded(recordId: string, fileId: string) {
    const { storage, logger } = this.opts;
    try {
      if (!storage.deleteFile) throw new Error('storage cannot delete files');
      await storage.deleteFile(fileId, 'system');
      logger.info('redaction: removed the superseded public variant', {
        operation: 'broadcast-box:redaction:superseded-removed',
        recordId,
        fileId,
      });
    } catch (error) {
      logger.error(
        'redaction: the superseded public variant could not be removed from storage',
        {
          operation: 'broadcast-box:redaction:superseded-remove-failed',
          recordId,
          fileId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }

  /** Poll forever until stop(). */
  async start(pollIntervalMs: number): Promise<void> {
    this.running = true;
    this.stopRequested = false;
    this.pollIntervalMs = pollIntervalMs;
    this.lastBeatAt = Date.now();
    while (this.running) {
      try {
        await this.runOnce();
      } catch (error) {
        this.opts.logger.error('redaction cycle errored', {
          operation: 'broadcast-box:redaction:cycle-error',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (!this.running) break;
      await new Promise<void>((resolve) => {
        this.wakeSleep = resolve;
        this.sleepTimer = setTimeout(resolve, pollIntervalMs);
      });
      this.sleepTimer = null;
      this.wakeSleep = null;
    }
  }

  /**
   * Stop the loop and kill any running ffmpeg (P1-C): the job is deferred
   * (no attempt used) and resumes on the next start.
   */
  stop(): void {
    this.running = false;
    this.stopRequested = true;
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.wakeSleep?.();
    try {
      this.opts.media.abort?.();
    } catch {
      // best effort
    }
  }
}
