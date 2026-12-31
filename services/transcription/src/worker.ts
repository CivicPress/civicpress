/**
 * The transcription worker loop (BroadcastBox W2, transcript-only MVP).
 *
 * One cycle: if the engine is available, scan for sessions needing
 * transcription, and for each: exclude in-camera content, transcribe the public
 * audio, then atomically write `media.transcript` + `transcript_status:
 * automated` — guarded so re-runs are idempotent (design §10.4).
 */

import { tmpdir } from 'node:os';
import type {
  DraftTopic,
  Logger,
  MediaJobLeasePort,
  MediaJobsPort,
  RecordsGateway,
  RunSummary,
  SessionCapture,
  SessionForTranscription,
  TimeRange,
  TranscriptCheckpointStore,
  TranscriptionEngine,
  TranscriptResult,
} from './types.js';
import { deriveTopics } from './structuring.js';
import {
  mergeRanges,
  resolveVisibility,
  type VisibilityDecision,
} from './visibility.js';
import { transcriptFingerprint } from './checkpoints.js';

export interface WorkerOptions {
  records: RecordsGateway;
  engine: TranscriptionEngine;
  logger: Logger;
  /** Transcription language hint. Defaults to fr-CA (the pilot data). */
  language?: string;
  /** Clock-skew padding on hidden windows (seconds; defaults 3 lead / 5 trail). */
  leadPadS?: number;
  trailPadS?: number;
  /**
   * Operator inbox (resilience P0-E). When a session keeps failing
   * (`failureAlertAfter` cycles in a row) the operator is told once, under
   * `bb:transcription-failing:<recordId>`. Optional; failure-isolated.
   */
  notifier?: TranscriptionAlertNotifier | null;
  /** Consecutive failures of one session before the alert (default 3). */
  failureAlertAfter?: number;
  /**
   * The durable media-job queue (P1-C), resolved on every cycle because the
   * broadcast-box module registers it after this worker starts. With it the
   * worker shares the ONE heavy-job slot with redaction, waits for a
   * record's redaction to finish, backs off disk/lock errors without using
   * attempts, and stops at `needs_attention`. Without it: today's behaviour.
   */
  jobs?: () => MediaJobsPort | null | undefined;
  /** Saves the transcript before write-back, so a failed write-back is not recomputed. */
  checkpoints?: TranscriptCheckpointStore | null;
  /** Where the engine writes its scratch WAV (checked against the disk watermark). */
  scratchDir?: string;
}

/**
 * What the engine may read. The whole file (`null`) only when a person vouched
 * for the time nobody declared: this worker does not know how long the file
 * really is, so otherwise it reads what the device declared public, no more.
 */
function rangesToTranscribe(
  capture: SessionCapture | undefined,
  decision: Extract<VisibilityDecision, { kind: 'all_public' | 'partial' }>
): TimeRange[] | null {
  if (decision.kind === 'partial') return decision.publicRanges;
  if (capture?.all_public === true) return null;
  return mergeRanges(
    (capture?.segments ?? []).map(({ start, end }) => ({ start, end }))
  );
}

/** The slice of core's OperatorNotifier the worker uses. */
export interface TranscriptionAlertNotifier {
  systemError(input: {
    title: string;
    body?: string;
    data?: Record<string, unknown>;
    dedupeKey?: string;
    severity?: 'warning' | 'critical';
  }): Promise<number | null>;
}

export const transcriptionFailingKey = (recordId: string) =>
  `bb:transcription-failing:${recordId}`;

/** Liveness of the poll loop, for the API's /health/detailed. */
export interface TranscriptionHeartbeat {
  running: boolean;
  /** A cycle is in progress (a long transcription is not a hang). */
  busy: boolean;
  /** When the last cycle finished, or the loop started (ms epoch). */
  lastBeatAt: number | null;
  pollIntervalMs: number | null;
}

/** busy = the heavy slot is taken: stop scanning this cycle. */
/**
 * `waiting`: nothing ran because the job is backing off, waiting for its
 * redaction or for disk, or was interrupted. Counted as skipped, but it does
 * not reset the consecutive-failure count (with the queue, every failure is
 * followed by back-off cycles; resetting there meant the "keeps failing"
 * warning never fired).
 */
type Outcome = 'written' | 'skipped' | 'waiting' | 'failed' | 'busy';

/** Bytes per second of the 16 kHz mono s16 WAV the engine decodes to. */
const WAV_BYTES_PER_S = 32_000;

export class TranscriptionWorker {
  private running = false;
  private busy = false;
  private lastBeatAt: number | null = null;
  private pollIntervalMs: number | null = null;
  /** recordId → consecutive failed cycles (and whether the alert went out). */
  private failures = new Map<string, { count: number; alerted: boolean }>();
  private lastError: string | null = null;
  private stopRequested = false;
  private sleepTimer: NodeJS.Timeout | null = null;
  private wakeSleep: (() => void) | null = null;

  constructor(private readonly opts: WorkerOptions) {}

  heartbeat(): TranscriptionHeartbeat {
    return {
      running: this.running,
      busy: this.busy,
      lastBeatAt: this.lastBeatAt,
      pollIntervalMs: this.pollIntervalMs,
    };
  }

  /** Run a single poll cycle. Returns a summary; never throws on a per-session error. */
  async runOnce(): Promise<RunSummary> {
    this.busy = true;
    try {
      return await this.runCycle();
    } finally {
      this.busy = false;
      this.lastBeatAt = Date.now();
    }
  }

  private async runCycle(): Promise<RunSummary> {
    const { records, engine, logger } = this.opts;

    if (!(await engine.available())) {
      logger.debug(
        'transcription engine unavailable — idle this cycle (recording unaffected)',
        { engine: engine.name }
      );
      return { processed: 0, skipped: 0, failed: 0 };
    }

    const sessions = await records.findNeedingTranscription();
    const summary: RunSummary = { processed: 0, skipped: 0, failed: 0 };
    for (const session of sessions) {
      if (this.stopRequested) break;
      this.lastError = null;
      const outcome = await this.processSession(session);
      if (outcome === 'busy') break;
      if (outcome === 'written') summary.processed++;
      else if (outcome === 'skipped' || outcome === 'waiting') summary.skipped++;
      else summary.failed++;
      await this.trackFailure(session.id, outcome);
    }
    if (sessions.length > 0) {
      logger.info('transcription cycle complete', { ...summary });
    }
    return summary;
  }

  private async processSession(
    session: SessionForTranscription
  ): Promise<Outcome> {
    const { records, engine, logger } = this.opts;
    const language = this.opts.language ?? 'fr-CA';

    // In-camera exclusion (civic-critical): a closed session is never transcribed.
    if (session.visibility === 'in_camera') {
      logger.warn('session is in-camera — not transcribing', { id: session.id });
      return 'skipped';
    }
    // Fail-closed visibility (FA-BB-002): UNKNOWN segments HOLD — a session
    // with no/empty/malformed segments and no all-public attestation is never
    // transcribed whole-file. Hidden windows are skew-padded, so the public
    // ranges handed to the engine shrink at every boundary touching them.
    const decision = this.decide(session);
    if (decision.kind === 'hold') {
      logger.warn('session visibility unknown — holding, not transcribing', {
        id: session.id,
        reason: decision.reason,
      });
      return 'skipped';
    }
    if (decision.kind === 'none_public') {
      logger.warn('session has no public segments — not transcribing', {
        id: session.id,
      });
      return 'skipped';
    }
    const publicRanges = rangesToTranscribe(session.capture, decision);

    const jobs = this.resolveJobs();
    // P1-C: transcription waits for the record's redaction (never both on
    // one recording at once, and the redacted variant is what goes public).
    if (
      jobs?.redactionEnabled?.() &&
      session.capture?.redaction_status === 'pending'
    ) {
      logger.debug('redaction still pending — transcription waits', {
        id: session.id,
      });
      return 'waiting';
    }

    let lease: MediaJobLeasePort | null = null;
    if (jobs) {
      const durationS = Number(session.capture?.duration_s) || 0;
      const claimOptions = {
        diskPaths: [this.opts.scratchDir ?? tmpdir()],
        neededBytes: Math.ceil(durationS * WAV_BYTES_PER_S),
      };
      let claim = await jobs.claim(
        'transcription',
        session.id,
        session.capture?.av_file ?? null,
        claimOptions
      );
      if (!claim.ok && claim.reason === 'done' && jobs.rearm) {
        // Finished before, yet the record has no transcript again (it was
        // removed to be redone): a new run with a fresh budget.
        await jobs.rearm(session.id, 'transcription');
        claim = await jobs.claim(
          'transcription',
          session.id,
          session.capture?.av_file ?? null,
          claimOptions
        );
      }
      if (!claim.ok) {
        if (claim.reason === 'busy') return 'busy';
        if (claim.reason === 'disk') {
          logger.warn('transcription: disk past the heavy-job watermark — waiting', {
            id: session.id,
            detail: claim.detail,
          });
        }
        return 'waiting';
      }
      lease = claim.lease;
    }

    const onAbort = () => engine.abort?.();
    lease?.signal.addEventListener('abort', onAbort);
    try {
      return await this.runJob(session, publicRanges, language, lease);
    } finally {
      lease?.signal.removeEventListener('abort', onAbort);
      await lease?.defer(0).catch(() => {}); // no-op once settled
    }
  }

  private decide(session: SessionForTranscription) {
    return resolveVisibility(session.capture, {
      leadPadS: this.opts.leadPadS,
      trailPadS: this.opts.trailPadS,
    });
  }

  /**
   * True when the record still allows exactly what was transcribed: same
   * recording, same public ranges. A manifest may have declared a closed
   * part while the engine was running.
   */
  private stillAllowed(
    current: SessionForTranscription,
    fingerprint: string,
    language: string
  ): boolean {
    if (current.visibility === 'in_camera') return false;
    const decision = this.decide(current);
    if (decision.kind !== 'all_public' && decision.kind !== 'partial') {
      return false;
    }
    return (
      transcriptFingerprint({
        avFile: current.capture?.av_file,
        publicRanges: rangesToTranscribe(current.capture, decision),
        language,
        engine: this.opts.engine.name,
      }) === fingerprint
    );
  }

  /** The claimed part: transcribe (or reuse the checkpoint), then write back. */
  private async runJob(
    session: SessionForTranscription,
    publicRanges: TimeRange[] | null,
    language: string,
    lease: MediaJobLeasePort | null
  ): Promise<Outcome> {
    const { records, engine, logger } = this.opts;
    const checkpoints = this.opts.checkpoints ?? null;
    const fingerprint = transcriptFingerprint({
      avFile: session.capture?.av_file,
      publicRanges,
      language,
      engine: engine.name,
    });

    let transcript: TranscriptResult | null = null;
    try {
      const saved = await checkpoints?.load(session.id);
      if (saved && saved.fingerprint === fingerprint) {
        transcript = saved.transcript;
        logger.info('transcript checkpoint found — writing it back, not recomputing', {
          id: session.id,
        });
      }
    } catch {
      transcript = null;
    }

    if (!transcript) {
      // Declared out here so the `finally` can release it on the failure path
      // too — a job that throws mid-transcribe staged the container just the
      // same, and that is the path that repeats every cycle on a retry loop.
      let audio: Awaited<ReturnType<typeof records.prepareAudio>> | undefined;
      try {
        audio = await records.prepareAudio(session);
        if (this.stopRequested || lease?.signal.aborted) {
          // Stopped while the audio was being prepared: do not start the engine.
          throw Object.assign(new Error('stopped'), { code: 'ABORT_ERR' });
        }
        transcript = await engine.transcribe({ audio, language, publicRanges });
      } catch (error) {
        return this.failed(session.id, error, lease, 'transcription');
      } finally {
        // Drop the staged container (if the gateway staged one) as soon as
        // the engine is done with it.
        await audio?.cleanup?.();
      }
      // Checkpoint BEFORE the write-back: a write-back failure retries from
      // this file instead of running the engine again.
      try {
        await checkpoints?.save(session.id, {
          fingerprint,
          transcript,
          savedAt: new Date().toISOString(),
        });
      } catch (error) {
        logger.warn('transcript checkpoint could not be saved', {
          id: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Re-read-before-write guard (§10.4): if the session gained a
    // transcript_status while we were transcribing (another worker, a retry),
    // don't overwrite it; if its public parts changed, start again. Asked here
    // to save work, and again by the gateway together with the write itself.
    let present = false;
    const allow = (current: SessionForTranscription | null): boolean => {
      present = !current || !!current.transcript_status;
      return !present && this.stillAllowed(current!, fingerprint, language);
    };
    const declined = async (): Promise<Outcome> => {
      await checkpoints?.clear(session.id);
      if (present) {
        logger.info('transcript already present — skipping write', {
          id: session.id,
        });
        await lease?.succeed();
        return 'skipped';
      }
      logger.warn('public parts changed during transcription — discarded', {
        id: session.id,
      });
      await lease?.defer(0, 'the public parts changed; made again');
      return 'waiting';
    };
    try {
      if (!allow(await records.getSession(session.id))) return await declined();

      // Draft structured minutes (bb-002): align the transcript to the meeting's
      // agenda → draft topics[]. Best-effort — no agenda (or no getAgenda support)
      // means no topics, just the transcript. The A/V + transcript never block on it.
      let topics: DraftTopic[] = [];
      try {
        const agenda = (await records.getAgenda?.(session)) ?? [];
        topics = deriveTopics(transcript.segments, agenda);
      } catch (error) {
        logger.warn('agenda alignment failed — writing transcript without topics', {
          id: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      const written = await records.writeTranscript(session.id, {
        transcript,
        status: 'automated',
        topics,
        allow,
      });
      if (!written) return await declined();
      logger.info('transcript written', {
        id: session.id,
        language: transcript.language,
        topics: topics.length,
      });
    } catch (error) {
      return this.failed(session.id, error, lease, 'write-back');
    }
    await checkpoints?.clear(session.id);
    await lease?.succeed();
    return 'written';
  }

  /**
   * Settle a failed run. Stopping (or a lost lease) defers without using an
   * attempt; the queue classifies everything else (disk/lock errors back off
   * for free, the rest count, and at the cap the job needs attention).
   */
  private async failed(
    recordId: string,
    error: unknown,
    lease: MediaJobLeasePort | null,
    stage: 'transcription' | 'write-back'
  ): Promise<Outcome> {
    const { logger } = this.opts;
    const reason = lease?.abortReason;
    const diskAbort =
      !!reason &&
      typeof reason === 'object' &&
      (reason as { code?: unknown }).code === 'ERR_INSUFFICIENT_STORAGE';
    if ((this.stopRequested || lease?.signal.aborted) && !diskAbort) {
      logger.info('transcription interrupted — will resume', { id: recordId });
      await lease?.defer(0, 'interrupted; resumed on the next run');
      return 'waiting';
    }
    const cause = diskAbort ? reason : error;
    this.lastError = cause instanceof Error ? cause.message : String(cause);
    logger.error(`transcription ${stage} failed — will retry`, {
      id: recordId,
      error: this.lastError,
    });
    if (lease) {
      const result = await lease.fail(cause).catch(() => null);
      if (result?.state === 'needs_attention') {
        await this.alertNeedsAttention(recordId, result.attempts);
      }
    }
    return 'failed';
  }

  private resolveJobs(): MediaJobsPort | null {
    try {
      return this.opts.jobs?.() ?? null;
    } catch {
      return null;
    }
  }

  /** The job ran out of attempts: tell the operator (same dedupe key, critical). */
  private async alertNeedsAttention(recordId: string, attempts: number) {
    if (!this.opts.notifier) return;
    const error = (this.lastError ?? 'unknown error').slice(0, 500);
    try {
      await this.opts.notifier.systemError({
        title: `Transcription needs attention: ${recordId}`,
        body:
          `The transcript of this session recording failed ${attempts} ` +
          `times (last error: ${error}) and is no longer retried ` +
          `automatically. Use "Retry transcript" under the session ` +
          `record's attachments to run it again; the recording itself is ` +
          `not affected.`,
        data: { recordId, attempts, error, state: 'needs_attention' },
        dedupeKey: transcriptionFailingKey(recordId),
        severity: 'critical',
      });
    } catch {
      // best effort
    }
  }

  /**
   * Count consecutive failures per session; tell the operator once when a
   * session has failed `failureAlertAfter` cycles in a row (it is retried
   * every cycle for ever, so without this nobody would know). A success
   * resets the count.
   */
  private async trackFailure(recordId: string, outcome: Outcome) {
    if (outcome === 'waiting') return;
    if (outcome !== 'failed') {
      this.failures.delete(recordId);
      return;
    }
    const entry = this.failures.get(recordId) ?? { count: 0, alerted: false };
    entry.count += 1;
    this.failures.set(recordId, entry);
    const threshold = Math.max(1, this.opts.failureAlertAfter ?? 3);
    if (entry.alerted || entry.count < threshold || !this.opts.notifier) return;
    const error = (this.lastError ?? 'unknown error').slice(0, 500);
    try {
      const id = await this.opts.notifier.systemError({
        title: `Transcription keeps failing: ${recordId}`,
        body:
          `The transcript of this session recording failed ${entry.count} ` +
          `times in a row (last error: ${error}). It is retried ` +
          `automatically; the recording itself is not affected.`,
        data: { recordId, failures: entry.count, error },
        dedupeKey: transcriptionFailingKey(recordId),
        severity: 'warning',
      });
      if (id !== null) entry.alerted = true;
    } catch {
      // the inbox is best effort; try again next cycle
    }
  }

  /** Run cycles forever, every `pollIntervalMs`, until `stop()`. */
  async start(pollIntervalMs: number): Promise<void> {
    this.running = true;
    this.stopRequested = false;
    this.pollIntervalMs = pollIntervalMs;
    this.lastBeatAt = Date.now();
    while (this.running) {
      try {
        await this.runOnce();
      } catch (error) {
        this.opts.logger.error('transcription cycle errored', {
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
   * Stop the loop and kill a running engine child (P1-C): the job goes back
   * to the queue without using an attempt and resumes on the next start.
   */
  stop(): void {
    this.running = false;
    this.stopRequested = true;
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.wakeSleep?.();
    try {
      this.opts.engine.abort?.();
    } catch {
      // best effort
    }
  }
}
