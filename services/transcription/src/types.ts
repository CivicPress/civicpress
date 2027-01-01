/**
 * CivicPress transcription worker (BroadcastBox W2) — contracts.
 *
 * The worker logic depends only on these interfaces, so it is pure and testable
 * with fakes. The real adapters (a RecordsGateway over @civicpress/core's
 * RecordManager + storage; a whisper.cpp TranscriptionEngine) are wired
 * separately when the worker is launched by `civic start`.
 *
 * Design: docs/specs/2026-06-20-transcription-service-design.md
 */

export type Visibility = 'public' | 'in_camera';

/** Public trust label on the transcript (broadcast-box session schema extension). */
export type TranscriptStatus = 'automated' | 'reviewed';

export interface TimeRange {
  start: number;
  end: number;
}

export interface CaptureSegment extends TimeRange {
  visibility: Visibility;
}

/** The capture provenance block contributed by the broadcast-box module. */
export interface SessionCapture {
  device?: string;
  /** Storage UUID of the RAW recorded A/V (private `recordings_raw`; FA-BB-002). */
  av_file?: string;
  /** Storage UUID of the worker-published redacted variant (public `recordings`). */
  public_file?: string;
  /** Redaction pipeline latch (FA-BB-002). */
  redaction_status?:
    | 'pending'
    | 'complete'
    | 'failed'
    | 'awaiting_visibility'
    | 'needs_attention';
  /** Failed redaction attempts (bounded retry, Commit G). */
  redaction_attempts?: number;
  /** When the pipeline first held on unknown visibility (Commit G timeout). */
  redaction_pending_since?: string;
  /**
   * A person vouched for the time nobody declared (manual publish). It never
   * overrides a declared non-public segment. Absent/false + no segments =
   * UNKNOWN → HOLD.
   */
  all_public?: boolean | null;
  duration_s?: number;
  segments?: CaptureSegment[];
  /**
   * The recording `segments` describe, as the device named it. When it is not
   * `av_file`, the segments say nothing about this recording: HOLD. Absent on
   * captures written before it was recorded.
   */
  segments_av_file?: string | null;
  /** The recording the stored transcript was made from. */
  transcript_av_file?: string | null;
}

/** The slice of a `session` record the worker cares about. */
export interface SessionForTranscription {
  id: string;
  /** Session-level visibility; an in_camera session is never transcribed. */
  visibility?: Visibility;
  capture?: SessionCapture;
  transcript_status?: TranscriptStatus;
}

export interface TranscriptSegment extends TimeRange {
  text: string;
  speaker?: string;
}

export interface TranscriptResult {
  language: string;
  text: string;
  segments: TranscriptSegment[];
}

/**
 * A meeting agenda item — the scaffold for draft minutes. The STRUCTURED agenda
 * lives on the linked `meeting` record (the core `session` schema only carries
 * `media.agenda` as a path).
 */
export interface AgendaItem {
  title: string;
  description?: string;
}

/**
 * A draft topic derived by aligning the transcript to the agenda (design §4).
 * Carries the discussion text; `votes[]`/`decisions[]` are intentionally left for
 * clerk entry, so this is a `title` + `description` only.
 */
export interface DraftTopic {
  title: string;
  description: string;
}

/** A handle to fetched A/V the engine can read (e.g. a local file path). */
export interface AudioRef {
  path: string;
  /**
   * Release whatever backing the handle needed — set by a `prepareAudio` that
   * allocated something (the core gateway stages the raw container in a temp
   * dir). The worker calls it in a `finally`, so it must be idempotent and must
   * not throw.
   *
   * This exists because the staged file is a full council recording: the
   * gateway's own comment notes single-digit GB is normal and the upload cap is
   * 16 GiB. Without a release step every completed job left one of those in
   * `os.tmpdir()` forever — the engine cleaned its own scratch dir but nothing
   * owned the container. Optional so a fake/in-memory gateway that allocates
   * nothing simply omits it.
   */
  cleanup?: () => Promise<void>;
}

/**
 * Pluggable transcription backend (whisper.cpp default; http / noop others).
 * Engine-agnostic; selected by config.
 */
export interface TranscriptionEngine {
  readonly name: string;
  /** Health/precondition probe; false → the worker stays idle (A/V still public). */
  available(): Promise<boolean>;
  transcribe(input: {
    audio: AudioRef;
    language?: string;
    /**
     * Public time ranges to transcribe. `null` = the whole recording is public
     * (no segments declared). A non-empty list excludes in-camera segments.
     */
    publicRanges: TimeRange[] | null;
  }): Promise<TranscriptResult>;
  /**
   * Kill whatever child processes a running transcribe() started (P1-C:
   * worker stop, lost lease, disk past the heavy watermark). The pending
   * transcribe() rejects. Optional: an in-process engine has nothing to kill.
   */
  abort?(): void;
}

/**
 * The durable media-job queue as the worker sees it (P1-C). Implemented by
 * the broadcast-box module (its `broadcast_media_jobs` table) and handed in
 * by the API wiring; this package does not depend on it.
 */
export interface MediaJobLeasePort {
  /** Aborts on stop, a lost lease, or the disk crossing the heavy watermark. */
  readonly signal: AbortSignal;
  /** Why `signal` fired (an error whose code is ERR_INSUFFICIENT_STORAGE for disk). */
  readonly abortReason?: unknown;
  succeed(): Promise<void>;
  /** Back in the queue, no attempt used. */
  defer(delayMs?: number, lastError?: string | null): Promise<void>;
  /** Classify + record a failure; `needs_attention` once attempts run out. */
  fail(error: unknown): Promise<{ state: string; attempts: number }>;
}

export type MediaJobClaimPort =
  | { ok: true; lease: MediaJobLeasePort }
  | {
      ok: false;
      reason: 'busy' | 'not_due' | 'needs_attention' | 'done' | 'disk';
      detail?: string;
    };

export interface MediaJobsPort {
  /** Take the ONE global heavy-job slot (shared with redaction) for a job. */
  claim(
    kind: 'transcription',
    recordId: string,
    subject: string | null,
    options?: { diskPaths?: string[]; neededBytes?: number }
  ): Promise<MediaJobClaimPort>;
  /** Fresh attempt budget for a record's job (finished/escalated → queued). */
  rearm?(recordId: string, kind?: 'transcription'): Promise<number>;
  /**
   * True while a redaction worker runs in this process: transcription then
   * waits until the record's redaction has left `pending`.
   */
  redactionEnabled?(): boolean;
}

/** A transcript computed but not yet written back (P1-C checkpoint). */
export interface TranscriptCheckpoint {
  /** Hash of what it was computed from (A/V file, public ranges, language). */
  fingerprint: string;
  transcript: TranscriptResult;
  savedAt: string;
}

export interface TranscriptCheckpointStore {
  load(recordId: string): Promise<TranscriptCheckpoint | null>;
  save(recordId: string, checkpoint: TranscriptCheckpoint): Promise<void>;
  clear(recordId: string): Promise<void>;
}

/**
 * The worker's view of the records API (validation + Git + audit live behind it,
 * never the DB directly). Implemented for real over @civicpress/core; faked in
 * tests.
 */
export interface RecordsGateway {
  /** Derived scan: sessions with `capture.av_file` present and no `transcript_status`. */
  findNeedingTranscription(): Promise<SessionForTranscription[]>;
  /** Re-fetch a single session (used by the re-read-before-write idempotency guard). */
  getSession(id: string): Promise<SessionForTranscription | null>;
  /** Fetch the session's A/V into a local handle the engine can read. */
  prepareAudio(session: SessionForTranscription): Promise<AudioRef>;
  /**
   * The structured agenda items for a session — resolved from its linked `meeting`
   * record. Optional (older gateways/fakes omit it); absent or unresolvable → the
   * worker derives no topics and just writes the transcript.
   */
  getAgenda?(session: SessionForTranscription): Promise<AgendaItem[]>;
  /**
   * Atomic write-back, serialized with every other writer of the recording's
   * public parts: `payload.allow` is asked about the session as it is at that
   * moment. When it declines, nothing is written and the answer is false.
   * Writes `transcript_status` (the idempotency latch) + the
   * structured transcript + optional draft `topics[]` in one records-API update.
   * NB core `media.transcript` is string-typed (a path/URL), so the adapter writes
   * the structured result to `media.transcript_data` — see the CoreRecordsGateway
   * + design §10.5. When `topics` are present, `minutes_status: draft` is set
   * too, unless a clerk has adopted the minutes: those are left as they are.
   */
  writeTranscript(
    id: string,
    payload: {
      transcript: TranscriptResult;
      status: 'automated';
      topics?: DraftTopic[];
      allow?: (current: SessionForTranscription) => boolean;
    }
  ): Promise<boolean>;
}

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface RunSummary {
  processed: number;
  skipped: number;
  failed: number;
}
