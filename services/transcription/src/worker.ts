/**
 * The transcription worker loop (BroadcastBox W2, transcript-only MVP).
 *
 * One cycle: if the engine is available, scan for sessions needing
 * transcription, and for each: exclude in-camera content, transcribe the public
 * audio, then atomically write `media.transcript` + `transcript_status:
 * automated` — guarded so re-runs are idempotent (design §10.4).
 */

import type {
  DraftTopic,
  Logger,
  RecordsGateway,
  RunSummary,
  SessionForTranscription,
  TimeRange,
  TranscriptionEngine,
} from './types.js';
import { deriveTopics } from './structuring.js';
import { resolveVisibility } from './visibility.js';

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

type Outcome = 'written' | 'skipped' | 'failed';

export class TranscriptionWorker {
  private running = false;
  private busy = false;
  private lastBeatAt: number | null = null;
  private pollIntervalMs: number | null = null;
  /** recordId → consecutive failed cycles (and whether the alert went out). */
  private failures = new Map<string, { count: number; alerted: boolean }>();
  private lastError: string | null = null;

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
      this.lastError = null;
      const outcome = await this.processSession(session);
      if (outcome === 'written') summary.processed++;
      else if (outcome === 'skipped') summary.skipped++;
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
    const decision = resolveVisibility(session.capture, {
      leadPadS: this.opts.leadPadS,
      trailPadS: this.opts.trailPadS,
    });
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
    const publicRanges: TimeRange[] | null =
      decision.kind === 'all_public' ? null : decision.publicRanges;

    let transcript;
    // Declared out here so the `finally` can release it on the failure path
    // too — a job that throws mid-transcribe staged the container just the
    // same, and that is the path that repeats every cycle on a retry loop.
    let audio: Awaited<ReturnType<typeof records.prepareAudio>> | undefined;
    try {
      audio = await records.prepareAudio(session);
      transcript = await engine.transcribe({ audio, language, publicRanges });
    } catch (error) {
      // Transient/unexpected failure: leave transcript_status absent so the next
      // cycle retries. (A persistent failure would loop — a `failed` operational
      // state is deferred to the multi-worker increment.)
      this.lastError = error instanceof Error ? error.message : String(error);
      logger.error('transcription failed — will retry next cycle', {
        id: session.id,
        error: this.lastError,
      });
      return 'failed';
    } finally {
      // Drop the staged container as soon as the engine is done with it. It is
      // a full meeting recording, so holding it until process exit was not an
      // option — and nothing was dropping it at all, so every completed job
      // left one in os.tmpdir() permanently.
      await audio?.cleanup?.();
    }

    // Re-read-before-write idempotency guard (§10.4): if the session gained a
    // transcript_status while we were transcribing (another worker, a retry),
    // don't overwrite it.
    const current = await records.getSession(session.id);
    if (!current || current.transcript_status) {
      logger.info('transcript already present — skipping write', {
        id: session.id,
      });
      return 'skipped';
    }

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

    await records.writeTranscript(session.id, {
      transcript,
      status: 'automated',
      topics,
    });
    logger.info('transcript written', {
      id: session.id,
      language: transcript.language,
      topics: topics.length,
    });
    return 'written';
  }

  /**
   * Count consecutive failures per session; tell the operator once when a
   * session has failed `failureAlertAfter` cycles in a row (it is retried
   * every cycle for ever, so without this nobody would know). A success
   * resets the count.
   */
  private async trackFailure(recordId: string, outcome: Outcome) {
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
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  stop(): void {
    this.running = false;
  }
}
