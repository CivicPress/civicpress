/**
 * Session Controller Service
 *
 * Manages recording session lifecycle tied to CivicPress session records
 */

import type {
  Logger,
  RecordManager,
  DatabaseService,
  DraftRow,
  CreateRecordRequest,
  AuthUser,
  RecordData,
} from '@civicpress/core';
import { coreInfo, coreWarn, coreError, coreDebug } from '@civicpress/core';
import { v4 as uuidv4 } from 'uuid';
import { BroadcastSessionModel } from '../models/broadcast-session.js';
import { DeviceEventModel } from '../models/device-event.js';
import type {
  BroadcastSession,
  DeviceGap,
  DeviceRecordingActivity,
  SessionRecordingState,
  SessionStatus,
  SessionMetadata,
  SourceOverride,
  SessionVisibility,
  SourceFallback,
  StartSessionRequest,
} from '../types/index.js';
import type { DeviceManager } from './device-manager.js';
import type { DeviceConnectionTracker } from './device-connection-tracker.js';
import type { RoomManager } from '@civicpress/realtime';
import type { ProtocolHandler } from '../websocket/protocol.js';
import type { DeviceCommandService } from './device-command-service.js';
import type { MediaJobQueue } from './media-jobs.js';
import {
  hasProtocolFlag,
  MAX_CAPTURE_ALERTS,
  recordingNeedsAttentionKey,
  recordingUnconfirmedKey,
} from './recording-status.js';
import { sessionTitleForDevice } from './display-settings.js';
import {
  stuckStoppingKey,
  stopNotReceivedKey,
  recordingResumedKey,
  recordingInterruptedKey,
  recordingResumeFailedKey,
  visibilityNotAppliedKey,
  closedPartUnclearKey,
  closedPartWithdrawFailedKey,
  publicNotRecordedKey,
  recordingNotAsAskedKey,
  resumedClosedKey,
  returnedOnBoxKey,
  type BroadcastBoxAlerts,
} from './operator-alerts.js';
import { withSessionLock } from './session-metadata-lock.js';
import { canonicalJson } from './canonical-json.js';
import {
  closeAtPauses,
  closedWindows,
  closeWindows,
  declaredDuration,
  hadClosedTime,
  missingPrivateTime,
  openClose,
  settleClosePress,
  withClosePress,
  withoutClosePress,
  type ClosePress,
} from './closed-time.js';
import {
  expectedRecording,
  followSwitch,
  closedAndReturned,
  parseSwitch,
  recordingIn,
  recordsPrivately,
  type DeviceSwitch,
} from './device-switch.js';
import {
  closedGapsOf,
  deviceGaps,
  gapsOfRecord,
  listsClosedPeriods,
  publicSeconds,
} from './closed-gaps.js';
import {
  generatedFiles,
  originalInStorage,
  removeWithdrawnFiles,
  withdrawnCapture,
  withdrawnTranscript,
  minutesAfterWithdrawal,
  publishedByHand,
  hasTranscript,
  hidesShownTime,
  hidesVouchedTime,
  metadataOf,
  needsWithdrawal,
  ofCurrentRecording,
  reviewedTranscript,
  transcriptShowsHiddenTime,
} from './published-closed-parts.js';
import type { RedactionBlobStore } from './redaction-worker.js';
import {
  resolveVisibility,
  type CaptureSegment,
  type SessionCapture,
  type TimeRange,
} from '@civicpress/transcription';

export { canonicalJson };

/**
 * A recording the device still has to deliver: one of the status report's
 * `outbox` rows that is not confirmed yet.
 */
export interface PendingRecording {
  /** The device's session id (normally our broadcast session id). */
  sessionId: string;
  civicpressSessionId?: string;
}

/**
 * Is this outbox row the stopped session's recording? By session id, or —
 * the same rule `recording.status` uses — by record, when the session is not
 * already tracking a different device recording.
 */
export function isPendingFor(
  row: PendingRecording,
  session: Pick<BroadcastSession, 'id' | 'civicpressSessionId' | 'metadata'>
): boolean {
  if (row.sessionId === session.id) return true;
  if (
    !row.civicpressSessionId ||
    row.civicpressSessionId !== session.civicpressSessionId
  ) {
    return false;
  }
  const tracked = session.metadata?.deviceRecording?.deviceSessionId;
  return !tracked || tracked === row.sessionId;
}

/**
 * The device refused start_session: the chosen camera or microphone is not
 * connected (maintainer decision 2026-12-31: refuse, offer another input).
 * `details` is the device's {missing, available}; after a quick-start,
 * `civicpressSessionId` names the draft record a retry can start into.
 */
export class SourceMissingError extends Error {
  readonly code = 'ERR_SOURCE_MISSING';
  civicpressSessionId?: string;
  constructor(
    message: string,
    readonly details: unknown
  ) {
    super(message);
    this.name = 'SourceMissingError';
  }
}

/** Why a switch between public and in camera was refused. */
export type SwitchRefusal =
  /** Closed on the device since, which the person had not seen. */
  | 'ERR_CLOSED_ON_BOX'
  /** A closing arrived while the return was being made. */
  | 'ERR_SUPERSEDED'
  /** Closed again since the page that asks was shown. Nothing was sent. */
  | 'ERR_STATE_CHANGED';

const SWITCH_REFUSALS: Record<SwitchRefusal, string> = {
  ERR_CLOSED_ON_BOX:
    'Someone closed the session on the box. It is still closed.',
  ERR_SUPERSEDED:
    'The session was closed while it was returning to public. It is closed.',
  ERR_STATE_CHANGED:
    'The session has changed since this page was shown. Check its state.',
};

/** A return to public was refused: the session stays closed. */
export class SwitchRefusedError extends Error {
  constructor(
    readonly code: SwitchRefusal,
    readonly details?: unknown
  ) {
    super(SWITCH_REFUSALS[code]);
    this.name = 'SwitchRefusedError';
  }
}

/** Keep only a well-formed {video?, audio?} of device identifiers. */
export function cleanSourceOverride(raw: unknown): SourceOverride | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: SourceOverride = {};
  for (const kind of ['video', 'audio'] as const) {
    const v = (raw as Record<string, unknown>)[kind];
    if (typeof v === 'string' && v.trim() && v.trim().length <= 200) {
      out[kind] = v.trim();
    }
  }
  return out.video || out.audio ? out : undefined;
}

/** `broadcast` of a set_visibility ack: "stopped", "stopping" or absent. */
export function broadcastInAck(ackPayload: unknown): string | undefined {
  const p = ackPayload as Record<string, any> | null | undefined;
  const v = p?.broadcast ?? p?.result?.broadcast ?? p?.data?.broadcast;
  return typeof v === 'string' ? v : undefined;
}

/**
 * The device's `streaming.streaming: false` means that the broadcast has
 * ended. Without the flag it may only mean that it is being ended.
 */
const BROADCAST_PROOF_FLAG = 'broadcast_proof';

/** Without proof this long after the ack, the operator is alerted. */
export const BROADCAST_END_PROOF_MS = 15_000;
/** An alert that could not be written is tried again after this long. */
const BROADCAST_ALERT_RETRY_MS = 60_000;

/**
 * Without proof this long after a switch, the operator is alerted. One start
 * of a recording may take 20 s.
 */
export const CLOSE_PROOF_MS = 15_000;
export const RETURN_PROOF_MS = 25_000;
/** A device's last report counts for this long (they come every 30 s). */
const REPORT_RECENT_MS = 60_000;
/**
 * A report written before the device's answer to a switch arrives this soon
 * after it: both come on one connection, one right after the other.
 */
const REPORT_BEHIND_ANSWER_MS = 2_000;
/** Private recording that the declared closed parts may fall short of. */
const PRIVATE_TIME_TOLERANCE_S = 30;
/** A closing that never arrived is sent again this long after the press. */
export const CLOSE_RESEND_MS = 2 * 60_000;

/** A broadcast that has not been proven ended (metadata.broadcastEnding). */
interface EndingBroadcast {
  deviceId: string;
  civicpressSessionId?: string;
  sinceMs: number;
  timer?: NodeJS.Timeout;
}

/** The device's answer to a switch or a resume. */
interface DeviceAnswer {
  /** By the device's clock; NaN when it did not say. */
  deviceMs: number;
  receivedMs: number;
  clientId?: string;
}

/** Why a manual publish was refused; nothing was changed. */
export type PublishRefusal =
  /** The device declared the whole meeting closed. */
  | 'NOTHING_PUBLIC'
  /** Declared parts that cannot be read. */
  | 'SEGMENTS_UNREADABLE'
  /** The session had closed time, and no manifest says where. */
  | 'CLOSED_PART_UNKNOWN';

const PUBLISH_REFUSALS: Record<PublishRefusal, string> = {
  NOTHING_PUBLIC:
    'The whole meeting was closed: there is nothing to publish. Nothing was changed.',
  SEGMENTS_UNREADABLE:
    'The list of closed parts sent by the device cannot be read, so nothing can be published. Nothing was changed.',
  CLOSED_PART_UNKNOWN:
    'This session was in camera for a part of the meeting, and the device has not said which part of the recording that is. Nothing was changed. You can cut the closed part out of a copy of the original recording and add the result to the record as a file.',
};

export class PublishRefusedError extends Error {
  constructor(readonly code: PublishRefusal) {
    super(PUBLISH_REFUSALS[code]);
    this.name = 'PublishRefusedError';
  }
}

/** When the device answered, by its own clock (ms). */
const ackTime = (ack: { timestamp?: unknown } | undefined): number =>
  typeof ack?.timestamp === 'string' ? Date.parse(ack.timestamp) : NaN;

/** Is the session in camera, or kept to become so when it resumes? */
function closedOrToBe(metadata: SessionMetadata | undefined): boolean {
  return (
    (metadata?.visibilityPendingResume?.visibility ??
      metadata?.visibility?.current) === 'in_camera'
  );
}

/** What a manual publish cannot do for this capture, if anything. */
function publishRefusal(
  capture: Record<string, unknown>,
  hadClosed: boolean
): PublishRefusal | null {
  const kind = resolveVisibility({
    ...(capture as SessionCapture),
    all_public: true,
  }).kind;
  if (kind === 'none_public') return 'NOTHING_PUBLIC';
  if (kind === 'hold') return 'SEGMENTS_UNREADABLE';
  const segments = capture.segments;
  const declared = Array.isArray(segments) && segments.length > 0;
  return !declared && hadClosed ? 'CLOSED_PART_UNKNOWN' : null;
}

/** What a manifest that hides published time, or a Retry, took offline. */
interface Withdrawn {
  /** Names the original (`av_file`) the files were made from. */
  capture: Record<string, unknown>;
  files: string[];
  minutes?: 'kept' | 'removed';
  reviewed: boolean;
  vouchedTimeHidden?: boolean;
  /** Made from an earlier recording than the record's current one. */
  earlierRecording?: boolean;
}

/** The capture fields a manifest writes about one recording. */
const DECLARATION_KEYS = [
  'segments',
  'duration_s',
  'started_at',
  'ended_at',
  'manifest_digest',
  'manifest_content_digest',
  'manifest_applied_at',
] as const;

/** `segments_av_file` when a manifest does not say which recording it is of. */
const UNNAMED_RECORDING = 'unnamed';

const fileId = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v : undefined;

function declarationOf(
  capture: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    DECLARATION_KEYS.filter((k) => capture[k] != null).map((k) => [
      k,
      capture[k],
    ])
  );
}

/**
 * `capture.other_recordings`: what is known of the record's recordings that
 * are not its current `av_file`, by file id: their declaration, and the
 * public video made from them while it is still attached (with
 * `published_by_hand_at` when a manual publish made it).
 */
function otherRecordings(
  capture: Record<string, unknown>
): Record<string, Record<string, unknown>> {
  const v = capture.other_recordings;
  return v && typeof v === 'object' && !Array.isArray(v)
    ? { ...(v as Record<string, Record<string, unknown>>) }
    : {};
}

/** `others` with the declaration `capture` holds, when it is of another file. */
function keepDeclaration(
  capture: Record<string, unknown>,
  others: Record<string, Record<string, unknown>>
): void {
  const of = fileId(capture.segments_av_file) ?? fileId(capture.av_file);
  const segments = capture.segments;
  if (of && Array.isArray(segments) && segments.length > 0) {
    others[of] = { ...others[of], ...declarationOf(capture) };
  }
}

/** The time a capture declares, for comparison. */
function declaredTime(capture: Record<string, unknown>): string {
  return canonicalJson([capture.segments ?? null, capture.duration_s ?? null]);
}

/**
 * Close, in the manifest about to be stored, the time the operator asked to
 * close without a confirmation in `sessions`. Returns the time the device
 * called public that is now closed. `gaps`: the closed periods the manifest
 * lists, of the session `owner`.
 */
function closeOnRequest(
  overlay: Record<string, unknown>,
  sessions: BroadcastSession[],
  gaps: DeviceGap[],
  owner: BroadcastSession | undefined
): TimeRange[] {
  const segments = overlay.segments as CaptureSegment[] | undefined;
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const durationS = declaredDuration(segments, overlay.duration_s);
  const windows = sessions.flatMap((s) =>
    closedWindows(s, durationS, s.id === owner?.id ? gaps : [], segments)
  );
  const closed = closeWindows(segments, windows);
  overlay.segments = closeAtPauses(closed.segments, gaps);
  return closed.hidden;
}

/**
 * Does the manifest leave open where the closed parts of its session are? It
 * declares nothing although there were some, or much less than the device had
 * confirmed to record privately. Undefined: it says nothing of them.
 * `session`: its own, when known.
 */
function closedPartUnclear(
  overlay: Record<string, unknown>,
  gaps: DeviceGap[],
  session: BroadcastSession | undefined,
  sessions: BroadcastSession[]
): boolean | undefined {
  const segments = overlay.segments as CaptureSegment[] | undefined;
  if (!Array.isArray(segments)) return undefined;
  if (segments.length === 0) {
    return gaps.length > 0 || sessions.some((s) => hadClosedTime(s.metadata));
  }
  return (
    !!session &&
    missingPrivateTime(
      session,
      declaredDuration(segments, overlay.duration_s),
      gaps,
      segments,
      Date.now()
    ) > PRIVATE_TIME_TOLERANCE_S
  );
}

/** `published_by_hand_at` for a publish made before it was recorded. */
function keepPublishedByHand(
  existing: Record<string, unknown>
): Record<string, unknown> {
  return publishedByHand(existing) && !existing.published_by_hand_at
    ? { published_by_hand_at: new Date().toISOString() }
    : {};
}

/**
 * The capture fields to change when `newFile` becomes the record's recording:
 * nobody has vouched for it, and declared segments count for it only when
 * their manifest names it. What was declared for another recording is kept
 * under that recording. `shared`: other sessions record for the same record,
 * so a manifest that names no recording could be theirs. `metadata`: the
 * record's, whose transcript stays one of the earlier recording.
 */
function forRecording(
  newFile: string,
  existing: Record<string, unknown>,
  shared: boolean,
  metadata: Record<string, unknown>
): Record<string, unknown> {
  const current = fileId(existing.av_file);
  const described = fileId(existing.segments_av_file);
  const others = otherRecordings(existing);
  const patch: Record<string, unknown> = current
    ? {
        all_public: null,
        published_by_hand_at: null,
        closed_parts_rule: null,
        manifest_changed_after_redaction_at: null,
        ...(hasTranscript(metadata) && !fileId(existing.transcript_av_file)
          ? { transcript_av_file: current }
          : {}),
      }
    : {};
  if (described !== newFile && (current || described || shared)) {
    keepDeclaration(existing, others);
    const {
      public_file: _made,
      published_by_hand_at: _byHand,
      ...own
    } = others[newFile] ?? {};
    delete others[newFile];
    for (const key of DECLARATION_KEYS) {
      if (existing[key] != null) patch[key] = key === 'segments' ? [] : null;
    }
    Object.assign(patch, own);
    if (own.segments) patch.segments_av_file = newFile;
    else if (described) patch.segments_av_file = null;
  }
  if (current && fileId(existing.public_file)) {
    others[current] = {
      ...others[current],
      public_file: existing.public_file,
      ...(publishedByHand(existing)
        ? {
            published_by_hand_at:
              existing.published_by_hand_at ?? new Date().toISOString(),
          }
        : {}),
    };
  }
  if (Object.keys(others).length > 0 || existing.other_recordings) {
    patch.other_recordings = others;
  }
  return patch;
}

/**
 * The device did not confirm a visibility change: the stored visibility is
 * unchanged, and an unconfirmed switch to in camera is kept with its time
 * (`metadata.unconfirmedCloses`). The caller must tell the operator.
 */
export class VisibilityNotConfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisibilityNotConfirmedError';
  }
}

/**
 * The device says it is not recording this session (it restarted, crashed or
 * otherwise lost it). The session has been marked `failed`; retrying the
 * operation cannot succeed.
 */
export class SessionLostOnDeviceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionLostOnDeviceError';
  }
}

/** No CivicPress session record with this id (a manifest that came early). */
export class SessionRecordNotFoundError extends Error {
  constructor(recordId: string) {
    super(`Session record not found: ${recordId}`);
    this.name = 'SessionRecordNotFoundError';
  }
}

/**
 * A "nothing recorded" manifest that names no session of this record and
 * device: it is refused for good, and the device tells its operator.
 */
export class ManifestSessionMismatchError extends Error {
  constructor() {
    super('The manifest does not name a session of this record and device');
    this.name = 'ManifestSessionMismatchError';
  }
}

/** The capture block of a `session.manifest`. */
export interface ManifestCapture {
  device?: string;
  av_file?: string;
  started_at?: string;
  ended_at?: string;
  duration_s?: number;
  segments?: Array<{ start: number; end: number; visibility: string }>;
  /** The closed periods of the meeting (read through deviceGaps). */
  gaps?: unknown;
  /** The broadcast session the recording was made in. */
  device_session_id?: unknown;
  /** The whole session was closed without recording: there is no file. */
  nothing_recorded?: unknown;
}

/** P1 contract section 5, see SessionController.applySessionManifest. */
export interface ManifestApplyOptions {
  contentDigest: string;
  digest?: string;
  deviceId?: string;
}

/** Public time of an unrecorded session up to this long is not reported. */
const PUBLIC_NOT_RECORDED_S = 60;

const SYSTEM_USER = { id: 1, username: 'system', role: 'admin' } as AuthUser;

/** What applySessionManifest did (P1 contract section 5). */
export interface ManifestApplyResult {
  /** `duplicate`: the same capture block was already applied; nothing written. */
  status: 'applied' | 'duplicate';
  /** A different block arrived after redaction completed (alert raised). */
  changedAfterRedaction: boolean;
  /** A redaction held on unknown visibility went back to `pending`. */
  rearmed: boolean;
}

/**
 * How long a device must keep reporting that it is not recording a session
 * CivicPress holds as `recording` before that session is declared interrupted.
 * Devices report every 30 s, so this takes two consecutive reports: one stale
 * report (built just before `start_session` landed, delivered just after) can
 * never end a healthy recording's row.
 */
export const DEVICE_LOSS_GRACE_MS = 25_000;

/**
 * Read `config_applied.source_fallbacks` from a start acknowledgment: the
 * inputs a device is recording from in place of configured ones that are not
 * connected. Anything malformed is dropped — this only ever adds a warning.
 */
export function parseSourceFallbacks(ackPayload: unknown): SourceFallback[] {
  const list = (ackPayload as any)?.config_applied?.source_fallbacks;
  if (!Array.isArray(list)) return [];
  const out: SourceFallback[] = [];
  for (const entry of list) {
    const kind = entry?.kind;
    if (kind !== 'video' && kind !== 'audio') continue;
    if (typeof entry.configured !== 'string' || !entry.configured) continue;
    out.push({
      kind,
      configured: entry.configured,
      using: typeof entry.using === 'string' ? entry.using : null,
    });
  }
  return out;
}

/**
 * How long a stopped session's recording may be absent — the device no
 * longer holds the session and reports nothing queued or uploading — before
 * the operator is told it has not arrived. Longer than the loss grace: the
 * device finishes and hashes the file before it queues the upload.
 */
export const UPLOAD_MISSING_GRACE_MS = 60_000;
/** Error stored on a session whose capture never started on the device. */
export const NEVER_STARTED_ON_DEVICE =
  'The recording never started on the device (camera or microphone ' +
  'could not be opened); nothing was recorded.';

/**
 * The device reported `start_failed` for this session and nothing says it
 * ever captured (P2 follow-up). A start can fail and then succeed (a
 * `recovered` or `resumed` alert), or fail on a resume after parts were
 * recorded: the session has then recorded something and must not be failed
 * as "never started". Proof of capture: a `recovered`/`resumed` alert, an
 * alert naming a part (only a running capture has one), a resume counted on
 * the session, or the device holding it after an interruption. The alert
 * list keeps only the newest MAX_CAPTURE_ALERTS: a full list cannot prove
 * that nothing came before, so it does not count as "never captured".
 */
export function startNeverCaptured(
  session: Pick<BroadcastSession, 'metadata'>
): boolean {
  const meta = session.metadata;
  // The device's own word that there was nothing to record decides.
  if (meta?.nothingRecorded) return false;
  const alerts = meta?.captureAlerts ?? [];
  if (!alerts.some((a) => a?.kind === 'start_failed')) return false;
  if (alerts.length >= MAX_CAPTURE_ALERTS) return false;
  const captured = alerts.some(
    (a) =>
      a?.kind === 'recovered' ||
      a?.kind === 'resumed' ||
      typeof a?.part === 'number'
  );
  if (captured) return false;
  // A device holds (and resumes) sessions with media on disk, and also
  // sessions that were closed and not recorded. Both end another way than
  // "never started": with their recording, or with a manifest that says
  // nothing was recorded.
  if ((meta?.resumeCount ?? 0) > 0 || (meta?.resumes?.length ?? 0) > 0) {
    return false;
  }
  return !meta?.interruptedAt;
}

/**
 * Stop reconciliation (P0 contract section 7). Only for devices that
 * advertise `protocol.cmd_dedupe`: they dedupe command ids and ignore a stop
 * naming another session, so a re-sent stop is safe. Legacy devices are
 * driven exactly as before (never a second stop).
 *
 * While a `stopping` session's device still reports it as the session it is
 * capturing, stop is re-sent after these delays (then every 5 min).
 */
export const STOP_RESEND_BACKOFF_MS = [30_000, 60_000, 120_000, 240_000];
export const STOP_RESEND_MAX_MS = 5 * 60_000;
/** A `failed` session the device reports capturing is adopted if younger. */
export const ADOPT_MAX_AGE_MS = 6 * 60 * 60_000;
/** A `stopping` session with no device report for this long is stuck. */
export const STUCK_STOPPING_MS = 6 * 60 * 60_000;
/** How often the stuck-stopping sweep runs. */
export const STUCK_STOPPING_SWEEP_MS = 10 * 60_000;
/** Statuses an operator may abandon: stopped, recording not arrived. */
export const ABANDONABLE_STATUSES: SessionStatus[] = [
  'stopping',
  'encoding',
  'uploading',
];

/** Answers to a stop that mean: the session it names is not being recorded. */
const STOP_NOT_RUNNING = ['ERR_SESSION_NOT_ACTIVE', 'ERR_SESSION_MISMATCH'];

/** The device's answer to a stop, as kept in `metadata.stopResend`. */
const stopAnswer = (
  result:
    | { success?: boolean; errorCode?: string; error?: string }
    | null
    | undefined
): string =>
  result?.success
    ? 'acknowledged'
    : result?.errorCode || result?.error || 'not acknowledged';

/** Delay before the (count+1)-th re-send of stop. */
export function stopResendDelay(count: number): number {
  return count < STOP_RESEND_BACKOFF_MS.length
    ? STOP_RESEND_BACKOFF_MS[count]!
    : STOP_RESEND_MAX_MS;
}

/**
 * The device's session state says it is capturing. Older reports carry no
 * state: then the session id alone means "active", as it always has.
 */
function reportsCapturing(state: string | null | undefined): boolean {
  return state === undefined || state === null || state === 'capturing';
}

const INTERRUPTED_ON_DEVICE =
  'Recording interrupted: the device is no longer recording this session';

/**
 * P2 contract section 5: a held session is resumed only while its broadcast
 * session started less than this long ago (the device holds for 12 h too).
 */
export const RESUME_MAX_AGE_MS = 12 * 60 * 60_000;
/** Resume records kept on a session. */
const MAX_RESUMES = 20;
/** Retry delays for a resume that failed (review M1); then RESUME_RETRY_MAX_MS. */
export const RESUME_RETRY_BACKOFF_MS = [15_000, 30_000, 60_000];
export const RESUME_RETRY_MAX_MS = 120_000;
/** A held report counts for this long (devices report every 30 s). */
export const HELD_FRESH_MS = 2 * 60_000;

/** Delay before the (failures+1)-th resume retry. */
export function resumeRetryDelay(failures: number): number {
  return failures < RESUME_RETRY_BACKOFF_MS.length
    ? RESUME_RETRY_BACKOFF_MS[failures]!
    : RESUME_RETRY_MAX_MS;
}

/** Per-session state of the held-session decision. */
interface HeldAttempt {
  /** The connection the last attempt was made on. */
  clientId: string;
  inFlight?: Promise<HeldSessionOutcome>;
  lastOutcome?: HeldSessionOutcome;
  /** Consecutive failed resumes. */
  failures: number;
  /** A failed resume is retried on a report at or after this. */
  nextRetryAt: number;
  /** The open bb:recording-resume-failed row, dismissed on success. */
  failedAlertId?: number;
}

const ackText = (
  result: { success?: boolean; errorCode?: string; error?: string } | undefined
) =>
  result?.success
    ? 'acknowledged'
    : (result?.errorCode ?? result?.error ?? 'not acknowledged');

const labelOf = (s: BroadcastSession) =>
  s.metadata?.title ?? s.civicpressSessionId ?? s.id;

/** What the device reports as `held_session` (P2 contract section 5). */
export interface HeldSessionReport {
  session_id?: unknown;
  civicpress_session_id?: unknown;
  parts?: unknown;
  visibility?: unknown;
  interrupted_at?: unknown;
  recording?: unknown;
  record_private?: unknown;
  switch?: unknown;
}

/** What setSessionVisibility needs to know besides the visibility. */
export interface SwitchOptions {
  /** Closing: record the closed part privately. */
  recordPrivate?: boolean;
  /** Return: the switch number the person saw. Absent: our newest. */
  afterSeq?: number;
  /** Return: inputs chosen for this session after a refusal. */
  sourceOverride?: SourceOverride;
  /** Internal: applying a switch kept for a resume that just succeeded. */
  afterResume?: boolean;
  /** Internal: sending a closing again that never arrived. */
  resend?: boolean;
  pressedAt?: string;
}

/** The device's words about one session, and when they were received. */
interface SessionReport {
  /** The `session` or `held_session` block. */
  block: unknown;
  held: boolean;
  clientId?: string;
  reportedAtMs?: number | null;
  streaming?: boolean;
  now: number;
}

/** Outcome of {@link SessionController.handleHeldSession}. */
export type HeldSessionOutcome =
  | 'skipped'
  | 'resumed'
  | 'nothing_to_resume'
  | 'resume_failed'
  | 'stop_sent'
  | 'release_sent';

/** Record statuses a meeting is over in: nothing more is recorded into it. */
export const FINAL_RECORD_STATUSES = ['archived', 'expired', 'rejected'];

/** A broadcast session in one of these still owns its record's recording. */
const IN_FLIGHT_SESSION_STATUSES: SessionStatus[] = [
  'pending',
  'recording',
  'stopping',
  'encoding',
  'uploading',
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- stored JSON, shape varies by column
function parseJson(value: string | null | undefined): any {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export class SessionController {
  private sessionModel: BroadcastSessionModel;
  private deviceEventModel: DeviceEventModel;
  /** Record ids a startSession is checking and creating a session for. */
  private startingRecords = new Set<string>();
  /** Session id → when the device was first seen NOT recording it. */
  private missingOnDeviceSince = new Map<string, number>();
  /** sessionId → when the device first reported a different visibility. */
  private visibilityDisagreesSince = new Map<string, number>();
  /** sessionId → when the device first had nothing left to send for it. */
  private uploadAbsentSince = new Map<string, number>();
  /** sessionId → stop re-send bookkeeping (contract section 7). */
  private stopResends = new Map<
    string,
    {
      count: number;
      lastSentAt: number;
      /** The device has not acknowledged the last one sent. */
      unheard?: boolean;
      /** The connection it was sent on; unknown after a server start. */
      clientId?: string;
      inFlight?: Promise<void>;
    }
  >();
  /** Stopped sessions whose `stop-not-received` notice is known to be closed. */
  private stopNoticeClosed = new Set<string>();
  /** sessionId → when its device last reported it as its active session. */
  private lastActiveReport = new Map<string, number>();
  /**
   * P2 section 5: held-session decisions, by session id. One in flight per
   * session; a finished attempt is not repeated on the same connection
   * (clientId) — status frames repeat the held session every cycle — only
   * on the next connect.
   */
  private heldAttempts = new Map<string, HeldAttempt>();
  /** sessionId → the device that last reported holding it, and when. */
  private heldSeen = new Map<string, { deviceId: string; at: number }>();
  private stuckSweepTimer?: NodeJS.Timeout;
  private stuckSweepBootTimer?: NodeJS.Timeout;
  private stuckSweeping = false;
  /** Sessions with `metadata.broadcastEnding`. */
  private endingBroadcasts = new Map<string, EndingBroadcast>();
  /** Last `streaming.rtmp.stopped` per device, for one that beats our write. */
  private lastBroadcastStop = new Map<
    string,
    { at: number; sessionId?: string }
  >();
  /** Is the device broadcasting, as its last status report says? */
  private lastStreaming = new Map<string, boolean>();
  /** sessionId → the device's last answer to a switch or a resume. */
  private lastAnswer = new Map<string, DeviceAnswer>();
  /** Sessions with a switch on its way to the device, and how many. */
  private switching = new Map<string, number>();
  /** sessionId → the connection of its last report. */
  private reportedOn = new Map<string, string>();
  /** sessionId → the newest report of what is recorded. */
  private lastRecording = new Map<
    string,
    {
      recording: DeviceRecordingActivity;
      seq?: number;
      reportedAtMs: number;
      receivedMs: number;
    }
  >();
  /** sessionId → alert when the recording is not proven to be as asked. */
  private recordingTimers = new Map<string, NodeJS.Timeout>();
  private broadcastRestoreTimer?: NodeJS.Timeout;
  private publicFiles?: Pick<RedactionBlobStore, 'getFileById' | 'deleteFile'>;

  constructor(
    private deviceManager: DeviceManager,
    private connectionTracker: DeviceConnectionTracker,
    private roomManager: RoomManager | null,
    private protocol: ProtocolHandler,
    private recordManager: RecordManager,
    private db: DatabaseService,
    private logger: Logger,
    // FA-BB-008: when present, start_session is delivered via the ack-gated
    // command service so the session only becomes 'recording' once the device
    // confirms it. Optional so existing constructors keep working.
    private deviceCommandService?: DeviceCommandService,
    // P0-E: operator inbox (stuck `stopping` sessions). Optional.
    private alerts?: Pick<BroadcastBoxAlerts, 'raise'> &
      Partial<
        Pick<
          BroadcastBoxAlerts,
          | 'manifestChangedAfterRedaction'
          | 'dismiss'
          | 'dismissKey'
          | 'closedPartWithdrawn'
          | 'closedOnRequest'
          | 'stopNotReceived'
          | 'closedPartUnclear'
          | 'manifestOfOtherRecording'
          | 'broadcastNotEnded'
          | 'reopenedBeforeProof'
          | 'recordingNotAsAsked'
          | 'closeNeverArrived'
        >
      >
  ) {
    this.sessionModel = new BroadcastSessionModel(db, logger);
    this.deviceEventModel = new DeviceEventModel(db, logger);
  }

  /**
   * Deliver a command to a device's room. Two things matter here, both of which
   * were silently broken before (the room only ever exists with a live device,
   * so unit tests with a mocked room never noticed):
   *  - the device room is keyed by the device UUID (the device connects to
   *    /realtime/devices/<uuid>), NOT the database id — keying by db id targets
   *    an empty room, so the command never arrives;
   *  - prefer the device-specific sendToDevice (resolves the device's own live
   *    socket via the server's clientToDevice map) over broadcast, which fans
   *    out to observers and depends on the room's client map.
   *
   * @param deviceId the device's DATABASE id (resolved to its UUID here).
   */
  private async deliverToDevice(
    deviceId: string,
    command: unknown
  ): Promise<void> {
    if (!this.roomManager) {
      throw new Error(
        'RoomManager not available - realtime module required for session control'
      );
    }
    const device = await this.deviceManager.getDevice(deviceId);
    const deviceUuid = device?.deviceUuid ?? deviceId;
    const roomId = `device:${deviceUuid}`;
    const room =
      this.roomManager.getRoom(roomId) ??
      this.roomManager.getOrCreateRoom(roomId, 'device', {});
    const deviceRoom = room as unknown as {
      sendToDevice?: (m: unknown) => boolean;
    };
    if (typeof deviceRoom.sendToDevice === 'function') {
      deviceRoom.sendToDevice(command);
    } else {
      room.broadcast(command);
    }
  }

  /**
   * Create-on-demand: draft a CivicPress `session` record, then start recording
   * against it — so an operator can "start recording this meeting" without
   * pre-creating the record. The record is created as a DRAFT (a clerk curates +
   * publishes later). Its recording, transcript and attachments reach guests
   * only once the clerk makes the record public (S4, 2026-12-28; this replaced
   * the earlier "A/V is public regardless" rule). Optionally links the session
   * to a `meeting` record (via `linked_records`) so a meeting owns its recordings.
   */
  async quickStartSession(request: {
    deviceId: string;
    title?: string;
    meetingId?: string;
    user?: { id: number; username: string; role: string };
    /** This session's own camera/microphone (see SourceOverride). */
    sourceOverride?: SourceOverride;
  }): Promise<{ session: BroadcastSession; civicpressSessionId: string }> {
    // Pre-flight the device BEFORE creating the record so an offline/busy device
    // doesn't leave an orphan draft (startSession re-checks authoritatively).
    const device = await this.deviceManager.getDevice(request.deviceId);
    if (!device) {
      throw new Error(`Device not found: ${request.deviceId}`);
    }
    if (!this.connectionTracker.isConnected(request.deviceId)) {
      throw new Error(`Device ${request.deviceId} is not connected`);
    }
    const cs = this.connectionTracker.getConnectionState(request.deviceId);
    if (cs?.state?.status === 'recording') {
      throw new Error(`Device ${request.deviceId} is already recording`);
    }

    // Validate the optional meeting linkage before creating anything. A
    // client-supplied meetingId was previously spread into linked_records
    // unchecked, so a caller could link a session draft to any arbitrary or
    // nonexistent id (polluting getSessionsForMeeting). Require it to resolve
    // to a real `meeting` record; the API handler maps 'not found' to 404.
    if (request.meetingId) {
      const meeting = await this.recordManager.getRecord(request.meetingId);
      if (!meeting || meeting.type !== 'meeting') {
        throw new Error(`Meeting not found: ${request.meetingId}`);
      }
    }

    const user = request.user ?? {
      id: 1,
      username: 'broadcast-box',
      role: 'clerk',
    };
    const title =
      request.title?.trim() ||
      `Recording ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;

    const record = await this.recordManager.createRecord(
      {
        title,
        type: 'session',
        // A clerk reviews + publishes later; until then guests get none of
        // its files (S4: the storage read gate follows the record's status).
        status: 'draft',
        content: `# ${title}\n`,
        metadata: {},
        ...(request.meetingId
          ? {
              linkedRecords: [
                {
                  id: request.meetingId,
                  type: 'meeting',
                  description: 'Session recording for this meeting',
                },
              ],
            }
          : {}),
      } as any,
      user as any
    );

    coreInfo('Quick-start created a draft session record', {
      operation: 'broadcast-box:session:quick-start',
      civicpressSessionId: record.id,
      deviceId: request.deviceId,
      meetingId: request.meetingId,
    });

    const sourceOverride = cleanSourceOverride(request.sourceOverride);
    let session: BroadcastSession;
    try {
      session = await this.startSession({
        deviceId: request.deviceId,
        civicpressSessionId: record.id,
        // Kept on the session too, so lists of sessions can show a name
        // instead of the record id without reading every record.
        metadata: { title, ...(sourceOverride ? { sourceOverride } : {}) },
      });
    } catch (error) {
      // Whatever stopped the start, the draft exists now: a retry starts into
      // it instead of making a second one (the caller reads this id).
      if (error instanceof Error) {
        (
          error as Error & { civicpressSessionId?: string }
        ).civicpressSessionId = record.id;
      }
      throw error;
    }
    return { session, civicpressSessionId: record.id };
  }

  /**
   * The session recordings that belong to a meeting — found by scanning the
   * broadcast_sessions rows and keeping those whose CivicPress `session` record
   * links to this meeting via `linked_records` (covers draft + published records).
   * Scaffold-grade (a small scan, no index); a dedicated meeting↔session index is
   * a follow-on.
   */
  async getSessionsForMeeting(meetingId: string): Promise<BroadcastSession[]> {
    const rows = await this.sessionModel.list({});
    const out: BroadcastSession[] = [];
    for (const row of rows) {
      const rec =
        (await this.recordManager
          .getRecord(row.civicpressSessionId)
          .catch(() => null)) ??
        (await this.db.getDraft(row.civicpressSessionId).catch(() => null));
      // Published records expose parsed `linkedRecords`; draft rows store
      // `linked_records` as a JSON string — handle both.
      let raw: unknown =
        (rec as any)?.linkedRecords ?? (rec as any)?.linked_records ?? [];
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw);
        } catch {
          raw = [];
        }
      }
      const links = Array.isArray(raw) ? (raw as Array<{ id?: string }>) : [];
      if (links.some((l) => l?.id === meetingId)) {
        out.push(row);
      }
    }
    return out;
  }

  /**
   * Start a recording session into an existing CivicPress `session` record
   * (published, or a draft that was never published).
   *
   * Refused when the record is not a session, its status is final, another
   * recording of it is still in flight, or — with `refuseIfRecorded` — it
   * already has a recording.
   */
  async startSession(
    request: StartSessionRequest,
    options: { refuseIfRecorded?: boolean } = {}
  ): Promise<BroadcastSession> {
    // Verify device exists and is active
    const device = await this.deviceManager.getDevice(request.deviceId);
    if (!device) {
      throw new Error(`Device not found: ${request.deviceId}`);
    }

    if (device.status !== 'active') {
      throw new Error(
        `Device ${request.deviceId} is not active. Current status: ${device.status}`
      );
    }

    // Check if device is connected
    if (!this.connectionTracker.isConnected(request.deviceId)) {
      throw new Error(`Device ${request.deviceId} is not connected`);
    }

    // Check if device is already recording
    const connectionState = this.connectionTracker.getConnectionState(
      request.deviceId
    );
    if (connectionState?.state.status === 'recording') {
      throw new Error(
        `Device ${request.deviceId} is already recording session: ${connectionState.state.activeSessionId}`
      );
    }

    // Verify CivicPress session record exists (published record or draft)
    const recordId = request.civicpressSessionId;
    // From here to the session row the checks and the draft move are not one
    // atomic step: a second start on the same record (two clicks, two
    // operators) would pass the in-flight check too. One at a time.
    if (this.startingRecords.has(recordId)) {
      throw new Error(
        `Record ${recordId} is already being recorded (a start is under way)`
      );
    }
    this.startingRecords.add(recordId);
    let created: BroadcastSession;
    try {
      created = await this.createSessionForRecord(request, recordId, options);
    } finally {
      this.startingRecords.delete(recordId);
    }

    return this.startOnDevice(request, created);
  }

  /** The record checks, the draft move and the session row of startSession. */
  private async createSessionForRecord(
    request: StartSessionRequest,
    recordId: string,
    options: { refuseIfRecorded?: boolean }
  ): Promise<BroadcastSession> {
    const found = await this.recordManager.getRecord(recordId);
    // A record written in the editor and never published exists only in
    // `record_drafts` (the agenda a clerk writes before the meeting).
    const draftOnly = found ? null : await this.db.getDraft(recordId);
    const sessionRecord: Pick<
      RecordData,
      'type' | 'status' | 'title' | 'metadata'
    > | null = found
      ? found
      : draftOnly
        ? {
            type: draftOnly.type,
            status: draftOnly.status || 'draft',
            title: draftOnly.title,
            metadata: parseJson(draftOnly.metadata) ?? {},
          }
        : null;
    if (!sessionRecord) {
      throw new Error(`CivicPress session record not found: ${recordId}`);
    }

    if (sessionRecord.type !== 'session') {
      throw new Error(
        `Record ${recordId} is not a session record (type: ${sessionRecord.type})`
      );
    }

    // A record that is over is not recorded into.
    const status = sessionRecord.status || 'draft';
    if (FINAL_RECORD_STATUSES.includes(status)) {
      throw new Error(
        `Record ${recordId} cannot be recorded: its status is ${status}`
      );
    }

    // Recording again replaces the record's recording (linkFileToSession
    // clears the public variant). Only on purpose: the operator routes ask
    // for a record that has none.
    if (options.refuseIfRecorded && sessionRecord.metadata?.capture?.av_file) {
      throw new Error(`Record ${recordId} already has a recording`);
    }

    // One recording per record at a time: two would overwrite each other's
    // `capture`. A stopped one counts until its upload has landed.
    const inFlight = (
      (await this.sessionModel.list({ civicpressSessionId: recordId })) ?? []
    ).find((s) => IN_FLIGHT_SESSION_STATUSES.includes(s.status));
    if (inFlight) {
      throw new Error(
        `Record ${recordId} is already being recorded (broadcast session ${inFlight.id})`
      );
    }

    // Everything that writes the recording onto the record (upload finalize,
    // the device manifest, redaction, transcription) reads the `records`
    // table, so a draft-only record never received its video. Give it a row
    // there now, as quick-start does for the record it creates.
    if (draftOnly) {
      await this.moveDraftToRecords(draftOnly);
    }

    // Create broadcast session
    const sessionId = uuidv4();
    const title = request.metadata?.title ?? sessionRecord.title;
    const session: Omit<BroadcastSession, 'createdAt' | 'updatedAt'> = {
      id: sessionId,
      deviceId: request.deviceId,
      civicpressSessionId: recordId,
      status: 'pending',
      // The title is kept on the session so lists can name it.
      metadata: { ...(request.metadata || {}), ...(title ? { title } : {}) },
    };

    return this.sessionModel.create(session);
  }

  /** Deliver start_session for a created session and record the outcome. */
  private async startOnDevice(
    request: StartSessionRequest,
    created: BroadcastSession
  ): Promise<BroadcastSession> {
    // FA-BB-008: deliver start_session and only advance the FSM to 'recording'
    // once the device has actually confirmed it. Previously the row was flipped
    // to 'recording' immediately after a fire-and-forget send, so a dead socket
    // or a device that never processed the command left the FSM lying about the
    // device's real state.
    const title = sessionTitleForDevice(created.metadata?.title);
    const sourceOverride = cleanSourceOverride(
      created.metadata?.sourceOverride
    );
    const startPayload = {
      sessionId: created.id,
      civicpressSessionId: created.civicpressSessionId,
      // For the room screen: the session's own title, nothing else.
      ...(title ? { title } : {}),
      ...(sourceOverride ? { source_override: sourceOverride } : {}),
      config: {
        quality: request.metadata?.quality,
        pip: request.metadata?.pip,
      },
    };

    // Inputs the device said it is recording from INSTEAD of the configured
    // ones (the configured camera or microphone is not connected).
    let sourceFallbacks: SourceFallback[] = [];
    try {
      if (this.deviceCommandService) {
        // executeCommand does NOT throw on a failed send — on disconnect /
        // timeout / nack it RESOLVES with { success: false, error }. Inspect the
        // result and fail closed: a false ack must never advance the FSM to
        // 'recording' (the FA-BB-008 invariant — otherwise the row lies about
        // the device's real state).
        const result = await this.deviceCommandService.executeCommand({
          deviceId: request.deviceId,
          action: 'start_session',
          payload: startPayload,
          source: { type: 'api' },
        });
        if (!result?.success) {
          if (result?.errorCode === 'ERR_SOURCE_MISSING') {
            throw new SourceMissingError(
              result.error ||
                'The chosen camera or microphone is not connected',
              result.errorDetails ?? null
            );
          }
          throw new Error(
            result?.error || 'Device did not acknowledge start_session'
          );
        }
        sourceFallbacks = parseSourceFallbacks(result.ack?.payload);
      } else {
        // Legacy path (no command service injected): best-effort delivery.
        const command = this.protocol.createCommand(
          'start_session',
          startPayload
        );
        await this.deliverToDevice(request.deviceId, command);
      }
    } catch (error) {
      // The device never confirmed — mark the session failed and surface the
      // error rather than reporting a recording that isn't happening. The
      // device's reason (e.g. the chosen camera is not connected) is kept.
      await this.sessionModel.update(created.id, {
        status: 'failed',
        error: (error instanceof Error ? error.message : String(error)).slice(
          0,
          500
        ),
      });
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId: request.deviceId,
        eventType: 'session.failed',
        eventData: {
          sessionId: created.id,
          civicpressSessionId: created.civicpressSessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      coreError(
        `start_session was not acknowledged by device ${request.deviceId}`,
        'BROADCAST_START_SESSION_UNACKED',
        { sessionId: created.id },
        { operation: 'broadcast-box:session:start' }
      );
      throw error;
    }

    // Update session status to recording (device confirmed).
    const updated = await this.sessionModel.update(created.id, {
      status: 'recording',
      startedAt: new Date(),
      ...(sourceFallbacks.length
        ? { metadata: { ...created.metadata, sourceFallbacks } }
        : {}),
    });
    if (sourceFallbacks.length) {
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId: request.deviceId,
        eventType: 'session.source_fallback',
        eventData: { sessionId: created.id, sourceFallbacks },
      });
      coreWarn('Session is recording from a different input than configured', {
        operation: 'broadcast-box:session:source-fallback',
        sessionId: created.id,
        sourceFallbacks,
      });
    }

    // Update device state
    this.connectionTracker.updateDeviceState(request.deviceId, {
      status: 'recording',
      activeSessionId: created.id,
    });

    // Log event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: request.deviceId,
      eventType: 'session.started',
      eventData: {
        sessionId: created.id,
        civicpressSessionId: created.civicpressSessionId,
      },
    });

    coreInfo('Session started', {
      operation: 'broadcast-box:session:started',
      sessionId: created.id,
      deviceId: request.deviceId,
      civicpressSessionId: request.civicpressSessionId,
    });

    return updated;
  }

  /**
   * Who wrote a draft: the editor stores the user id in `created_by` and the
   * username in `author`. An account that cannot be found (deleted) gives a
   * user with id 0 and no role, never a made-up one.
   */
  private async draftAuthor(draft: DraftRow): Promise<AuthUser> {
    const username = draft.author || draft.created_by || 'unknown';
    try {
      const byId = /^\d+$/.test(draft.created_by ?? '')
        ? await this.db.getUserById(Number(draft.created_by))
        : null;
      const row = byId ?? (await this.db.getUserByUsername(username));
      if (row) {
        return {
          id: row.id,
          username: row.username,
          role: row.role,
          name: row.name,
          email: row.email,
        };
      }
    } catch (error) {
      coreWarn('Could not look up the author of a draft session record', {
        operation: 'broadcast-box:session:draft-author',
        civicpressSessionId: draft.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { id: 0, username, role: '' };
  }

  /**
   * Give a record that exists only in `record_drafts` its row in `records`,
   * with the draft's own title, body, status and links, then remove the draft
   * row. Publishing that draft later would replace the record's metadata with
   * the draft's — which has no `capture` — so it must not stay behind. The
   * record keeps its status (a draft stays a draft, invisible to the public).
   */
  private async moveDraftToRecords(draft: DraftRow): Promise<void> {
    const metadata = parseJson(draft.metadata) ?? {};
    const request: CreateRecordRequest = {
      title: draft.title,
      type: draft.type,
      status: draft.status || 'draft',
      workflowState: draft.workflow_state || 'draft',
      content: draft.markdown_body ?? '',
      metadata,
      geography: parseJson(draft.geography),
      attachedFiles: parseJson(draft.attached_files),
      linkedRecords: parseJson(draft.linked_records),
      linkedGeographyFiles: parseJson(draft.linked_geography_files),
      createdAt: draft.created_at,
    };
    // The draft's author stays the record's author.
    const author = await this.draftAuthor(draft);
    if (author.id === 0) {
      // No account to take a role, name or email from: say only who wrote
      // it (createRecordWithId writes authorId only for a real id).
      request.authors = [{ name: author.username, username: author.username }];
    }
    await this.recordManager.createRecordWithId(draft.id, request, author);
    await this.db.deleteDraft(draft.id);
    coreInfo('Draft session record moved to records for recording', {
      operation: 'broadcast-box:session:draft-moved',
      civicpressSessionId: draft.id,
    });
  }

  /**
   * Stop a recording session
   */
  async stopSession(sessionId: string): Promise<BroadcastSession> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    // A Stop press on a `stopping` session re-sends stop to a device that
    // dedupes commands (contract section 7): the first stop may never have
    // arrived. Legacy devices: idempotent, nothing is sent, as before.
    if (session.status === 'stopping') {
      if (
        this.deviceCommandService &&
        (await this.supportsCmdDedupe(session.deviceId))
      ) {
        await this.resendStop(session, 'operator');
        return (await this.sessionModel.getById(sessionId)) ?? session;
      }
      return session;
    }
    // Idempotent: already complete (e.g. user clicked Stop again)
    if (session.status === 'complete') {
      return session;
    }
    // Session was never recording or already failed: mark complete so UI can recover (no device command)
    if (session.status === 'pending' || session.status === 'failed') {
      const now = new Date();
      const updated = await this.sessionModel.update(sessionId, {
        status: 'complete',
        stoppedAt: now,
        completedAt: now,
      });
      this.connectionTracker.updateDeviceState(session.deviceId, {
        status: 'idle',
        activeSessionId: undefined,
      });
      return updated;
    }
    if (session.status !== 'recording') {
      throw new Error(
        `Session ${sessionId} is not recording. Current status: ${session.status}`
      );
    }

    // Send stop_session command to device
    const command = this.protocol.createCommand('stop_session', {
      sessionId: session.id,
    });

    // Send stop_session to the device. With a command service the send is
    // acknowledged, which is the only way to learn the one answer that changes
    // what happens next: "I have no such session". That recording is gone —
    // there is nothing to encode or upload, so the session must not be parked
    // in `stopping` for ever waiting for an upload that will never come.
    // Every other outcome (acknowledged, timed out, device unreachable) is
    // treated as before: the stop is recorded and the upload decides the rest.
    let unheard: string | undefined;
    const clientId = this.connectionTracker.getCurrentClientId?.(
      session.deviceId
    );
    if (this.deviceCommandService) {
      const result = await this.deviceCommandService.executeCommand({
        deviceId: session.deviceId,
        action: 'stop_session',
        payload: { sessionId: session.id },
        source: { type: 'api' },
      });
      if (
        !result?.success &&
        !STOP_NOT_RUNNING.includes(result?.errorCode ?? '') &&
        (await this.supportsCmdDedupe(session.deviceId))
      ) {
        unheard = stopAnswer(result);
      }
      if (!result?.success && result?.errorCode === 'ERR_SESSION_NOT_ACTIVE') {
        // P1 contract section 8: a device that dedupes commands checks the
        // session id, so "not active" for the session being stopped means
        // it has ALREADY stopped (an earlier stop arrived, its ack was
        // lost). That is a successful stop: the recording goes on to the
        // upload path. Legacy devices: the recording is gone, as before.
        if (await this.supportsCmdDedupe(session.deviceId)) {
          coreInfo(
            'Device had already stopped the session; treating as stopped',
            {
              operation: 'broadcast-box:session:stop-already-stopped',
              sessionId: session.id,
              deviceId: session.deviceId,
            }
          );
        } else {
          await this.markInterruptedOnDevice(session);
          return (await this.sessionModel.getById(sessionId)) ?? session;
        }
      }
    } else {
      await this.deliverToDevice(session.deviceId, command);
    }

    // Truthful FSM (audit broadcast-box-009): the device is still encoding +
    // uploading, so the session is `stopping`, NOT `complete`. It moves to
    // `complete` only when the upload finalizes (the
    // `broadcast-box:recording:complete` hook → handleSessionComplete). A recording
    // whose upload never lands stays `stopping`, which is honest — it never completed.
    // Compare-and-set on `recording`: the status check above ran before the
    // command round-trip, and a device that had already stopped may have
    // delivered its upload meanwhile (handleSessionComplete -> complete).
    // Overwriting that with `stopping` would make the stuck-stopping sweep
    // raise a false alert for a recording that was delivered.
    const now = new Date();
    if (unheard !== undefined) {
      // Before the status: the next report may come at once.
      this.stopResends.set(sessionId, {
        count: 0,
        lastSentAt: now.getTime(),
        unheard: true,
        clientId,
      });
    }
    const updated = await withSessionLock(sessionId, async () => {
      const fresh =
        unheard !== undefined
          ? await this.sessionModel.getById(sessionId)
          : null;
      return this.sessionModel.update(
        sessionId,
        {
          status: 'stopping',
          stoppedAt: now,
          ...(fresh
            ? {
                metadata: {
                  ...(fresh.metadata ?? {}),
                  stopResend: {
                    count: 0,
                    lastSentAt: now.toISOString(),
                    lastResult: unheard,
                  },
                },
              }
            : {}),
        },
        { expectStatus: 'recording' }
      );
    });
    if (updated.status !== 'stopping') {
      this.stopResends.delete(sessionId);
      coreInfo('Session moved on while the stop was in flight; left as is', {
        operation: 'broadcast-box:session:stop-raced',
        sessionId: session.id,
        status: updated.status,
      });
      return updated;
    }

    // Update device state
    this.connectionTracker.updateDeviceState(session.deviceId, {
      status: 'idle',
      activeSessionId: undefined,
    });

    // Log event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.stopped',
      eventData: {
        sessionId: session.id,
      },
    });

    coreInfo('Session stopped', {
      operation: 'broadcast-box:session:stopped',
      sessionId: session.id,
      deviceId: session.deviceId,
    });

    if (unheard !== undefined) {
      await this.alerts?.stopNotReceived?.({
        sessionId,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
        label: labelOf(session),
        at: now.toISOString(),
      });
      this.stopNoticeClosed.delete(sessionId);
    }

    return updated;
  }

  /**
   * Switch a RECORDING session between public and in-camera (closed session).
   *
   * Fail-closed, like start (FA-BB-008): the row's `metadata.visibility` moves
   * only after the device ACKS `set_visibility`. An operator who is told
   * "in camera" while the device is still recording publicly is the worst
   * outcome this control can have, so an unconfirmed change throws
   * (`VisibilityNotConfirmedError`) and leaves the stored visibility untouched.
   * There is deliberately no best-effort fallback when the command service is
   * absent.
   *
   * The time of a press on "in camera" is kept from the start, so that an
   * unconfirmed one still closes the recording from there (closed-time.ts).
   * An ack that says the live broadcast is still ending sets
   * `metadata.broadcastEnding`, removed only on proof.
   *
   * The choice to record a closed part belongs to the press and travels with
   * it. A return names the closure the person saw: refused
   * (`SwitchRefusedError`) when there is a newer one.
   */
  async setSessionVisibility(
    sessionId: string,
    visibility: SessionVisibility,
    userId?: number,
    options: SwitchOptions = {}
  ): Promise<BroadcastSession> {
    this.switching.set(sessionId, (this.switching.get(sessionId) ?? 0) + 1);
    try {
      return await this.sendVisibility(sessionId, visibility, userId, options);
    } finally {
      const left = (this.switching.get(sessionId) ?? 1) - 1;
      if (left > 0) this.switching.set(sessionId, left);
      else this.switching.delete(sessionId);
    }
  }

  private async sendVisibility(
    sessionId: string,
    visibility: SessionVisibility,
    userId: number | undefined,
    options: SwitchOptions
  ): Promise<BroadcastSession> {
    const sentAt = Date.now();
    const pressedAt = options.pressedAt ?? new Date(sentAt).toISOString();
    const session = await this.sessionModel.getById(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status !== 'recording') {
      throw new Error(
        `Session ${sessionId} is not recording. Current status: ${session.status}`
      );
    }
    const lost = openClose(session.metadata);
    if (options.resend && (!lost || lost.returnAskedAt)) return session;
    const closing = visibility === 'in_camera';
    const recordPrivate = closing && options.recordPrivate === true;
    const seenSeq = options.afterSeq ?? session.metadata?.switchSeq;
    const press: ClosePress = { recordPrivate, seenSeq };
    if (
      !closing &&
      session.metadata?.visibility?.current === 'in_camera' &&
      seenSeq !== undefined &&
      seenSeq < (session.metadata.switchSeq ?? 0)
    ) {
      if (options.afterResume) await this.forgetReturn(sessionId);
      throw new SwitchRefusedError('ERR_STATE_CHANGED');
    }
    if (!this.deviceCommandService) {
      if (closing) await this.noteClosePress(sessionId, pressedAt, press);
      throw new VisibilityNotConfirmedError(
        'Device command service not available — cannot confirm the change'
      );
    }

    // P2 section 5 (review M3): the device restarted and holds the session,
    // or its resume is on the way. The device has no session to switch right
    // now; the switch is kept and the resume carries it.
    if (!options.afterResume && this.isHeldOrResuming(sessionId)) {
      return this.keepVisibilityForResume(
        session,
        visibility,
        pressedAt,
        userId,
        press,
        options.sourceOverride
      );
    }

    // Written while the command is on its way: it must not wait for the
    // database, and the press must not be lost with this process.
    const noted =
      closing && !options.resend
        ? this.noteClosePress(sessionId, pressedAt, press)
        : undefined;
    // Written first: a closing that never arrived is not sent again once a
    // return was asked for.
    if (!closing) await this.noteReturnAsked(sessionId, pressedAt);
    const sourceOverride =
      !closing && options.sourceOverride
        ? cleanSourceOverride({
            ...session.metadata?.sourceOverride,
            ...options.sourceOverride,
          })
        : undefined;
    const result = await this.deviceCommandService.executeCommand({
      deviceId: session.deviceId,
      action: 'set_visibility',
      payload: {
        sessionId,
        visibility,
        ...(closing
          ? { record_private: recordPrivate }
          : {
              ...(seenSeq !== undefined ? { after_seq: seenSeq } : {}),
              ...(sourceOverride ? { source_override: sourceOverride } : {}),
            }),
      },
      source: userId !== undefined ? { type: 'user', userId } : { type: 'api' },
    });
    await noted;
    if (!result?.success) {
      // Held after a restart (reported while the switch was on its way):
      // not lost — kept for the resume.
      if (
        result?.errorCode === 'ERR_SESSION_NOT_ACTIVE' &&
        !options.afterResume &&
        this.isHeldOrResuming(sessionId)
      ) {
        return this.keepVisibilityForResume(
          session,
          visibility,
          pressedAt,
          userId,
          press,
          options.sourceOverride
        );
      }
      // The device answered, and its answer is that it has no such session.
      // That is not "try again" — the recording is gone. Say so, and stop
      // showing a recording that is not happening.
      if (result?.errorCode === 'ERR_SESSION_NOT_ACTIVE') {
        await this.markInterruptedOnDevice(session);
        throw new SessionLostOnDeviceError(INTERRUPTED_ON_DEVICE);
      }
      const refused = await this.returnRefused(session, result);
      if (refused) throw refused;
      throw new VisibilityNotConfirmedError(
        result?.error || 'Device did not acknowledge set_visibility'
      );
    }

    const at = new Date().toISOString();
    const said = recordingIn(result.ack?.payload);
    let overtaken = false;
    // A switch the device has just confirmed supersedes any earlier
    // disagreement between its reports and our record.
    this.visibilityDisagreesSince.delete(sessionId);
    // ... and a switch kept for a resume (now confirmed or superseded).
    const updated = await withSessionLock(sessionId, async () => {
      const fresh = (await this.sessionModel.getById(sessionId)) ?? session;
      const {
        visibilityMismatch: _superseded,
        visibilityPendingResume: _pending,
        ...kept
      } = fresh.metadata ?? {};
      let metadata: SessionMetadata = kept;
      if (closing && !options.afterResume && !options.resend) {
        // Confirmed at once: the device's own record of the switch is exact.
        metadata = withoutClosePress(metadata, pressedAt);
      }
      const prev = metadata.visibility;
      const newest = metadata.switchSeq;
      if (
        said.seq !== undefined &&
        newest !== undefined &&
        said.seq < newest &&
        (prev?.current ?? 'public') !== visibility
      ) {
        // A report already told of a newer switch, the other way.
        overtaken = true;
        if (closing && prev && openClose(metadata)) {
          const open = openClose(metadata)!;
          metadata = settleClosePress(
            settleClosePress(metadata, 'in_camera', at),
            'public',
            prev.changedAt > open.at ? prev.changedAt : at,
            open.at
          );
        }
        return this.sessionModel.update(sessionId, { metadata });
      }
      metadata = settleClosePress(metadata, visibility, at, pressedAt);
      // The report of this very switch may have come first.
      const known =
        !!prev &&
        prev.current === visibility &&
        said.seq !== undefined &&
        said.seq <= (newest ?? -1);
      const choice = closing
        ? this.choiceConfirmed(recordPrivate, said)
        : undefined;
      const chosen = choice === undefined ? {} : { recordPrivate: choice };
      metadata.visibility = {
        current: visibility,
        changedAt: known ? prev.changedAt : at,
        requestedAt: pressedAt,
        ...chosen,
        transitions: known
          ? prev.transitions
          : [...(prev?.transitions ?? []), { visibility, at, ...chosen }],
      };
      if (said.seq !== undefined) {
        metadata.switchSeq = Math.max(said.seq, newest ?? 0);
      }
      if (sourceOverride) metadata.sourceOverride = sourceOverride;
      this.applyRecordingAck(session, metadata, said, result.ack, at, sentAt);
      if (visibility === 'in_camera') {
        this.applyBroadcastAck(session, metadata, result, sentAt, at);
      } else if (metadata.broadcastEnding) {
        await this.reopenBeforeProof(session, metadata, at);
      }
      return this.sessionModel.update(sessionId, { metadata });
    });
    if (overtaken) {
      if (!closing) throw new SwitchRefusedError('ERR_SUPERSEDED');
      return updated;
    }

    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.visibility_changed',
      eventData: {
        sessionId: session.id,
        visibility,
        userId,
        ...(closing ? { recordPrivate } : {}),
      },
    });

    coreInfo('Session visibility changed', {
      operation: 'broadcast-box:session:visibility-changed',
      sessionId: session.id,
      deviceId: session.deviceId,
      visibility,
    });

    return updated;
  }

  /**
   * Keep a visibility switch for a session held after a device restart: the
   * resume sends it (it wins over the fail-closed default), and it is
   * confirmed only when the resume is acked. Returns the session with
   * `metadata.visibilityPendingResume` set — "will apply when the recording
   * resumes" — never failed. A live broadcast does not wait for the resume:
   * the device is told to end it now.
   */
  private async keepVisibilityForResume(
    session: BroadcastSession,
    visibility: SessionVisibility,
    at: string,
    userId: number | undefined,
    press: ClosePress,
    sourceOverride?: SourceOverride
  ): Promise<BroadcastSession> {
    const updated = await withSessionLock(session.id, async () => {
      const fresh = (await this.sessionModel.getById(session.id)) ?? session;
      const metadata: SessionMetadata = {
        // The device records nothing while it holds the session.
        ...withoutClosePress(fresh.metadata ?? {}, at),
        visibilityPendingResume: {
          visibility,
          at,
          userId,
          ...(press.recordPrivate ? { recordPrivate: true } : {}),
          ...(press.seenSeq !== undefined ? { seenSeq: press.seenSeq } : {}),
        },
      };
      // The resume sends the session's own inputs.
      if (visibility === 'public' && sourceOverride) {
        metadata.sourceOverride = cleanSourceOverride({
          ...metadata.sourceOverride,
          ...sourceOverride,
        });
      }
      if (
        visibility === 'in_camera' &&
        this.lastStreaming.get(session.deviceId) === true
      ) {
        this.markBroadcastEnding(session, metadata, at);
      }
      return this.sessionModel.update(session.id, { metadata });
    });
    if (visibility === 'in_camera') void this.endBroadcastNow(updated);
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.visibility_pending_resume',
      eventData: { sessionId: session.id, visibility, userId },
    });
    coreInfo('Visibility switch kept until the recording resumes', {
      operation: 'broadcast-box:session:visibility-pending-resume',
      sessionId: session.id,
      visibility,
    });
    return updated;
  }

  /** Keep a press on "in camera": its time and choice. Never throws. */
  private async noteClosePress(
    sessionId: string,
    at: string,
    press: ClosePress
  ): Promise<void> {
    try {
      await withSessionLock(sessionId, async () => {
        const fresh = await this.sessionModel.getById(sessionId);
        if (!fresh) return;
        await this.sessionModel.update(sessionId, {
          metadata: withClosePress(fresh.metadata ?? {}, at, press),
        });
      });
    } catch (error) {
      coreError(
        'The time of a switch to in camera could not be stored',
        'BROADCAST_CLOSE_PRESS_NOT_STORED',
        {
          sessionId,
          at,
          error: error instanceof Error ? error.message : String(error),
        },
        { operation: 'broadcast-box:session:close-press-store' }
      );
    }
  }

  /** Keep that a return to public was asked for after an open press. */
  private async noteReturnAsked(sessionId: string, at: string): Promise<void> {
    await withSessionLock(sessionId, async () => {
      const fresh = await this.sessionModel.getById(sessionId);
      const open = openClose(fresh?.metadata);
      if (!fresh || !open || at <= (open.lastPressAt ?? open.at)) return;
      await this.sessionModel.update(sessionId, {
        metadata: {
          ...fresh.metadata,
          unconfirmedCloses: fresh.metadata!.unconfirmedCloses!.map((c) =>
            c === open ? { ...c, returnAskedAt: at } : c
          ),
        },
      });
    });
  }

  /**
   * The return to public was refused: only a new press may return. `sw`: the
   * closure the device names.
   */
  private async forgetReturn(
    sessionId: string,
    sw?: DeviceSwitch
  ): Promise<void> {
    const followed = await withSessionLock(sessionId, async () => {
      const fresh = await this.sessionModel.getById(sessionId);
      if (!fresh) return null;
      let metadata: SessionMetadata = { ...fresh.metadata };
      if (metadata.visibilityPendingResume?.visibility === 'public') {
        delete metadata.visibilityPendingResume;
      }
      const open = openClose(metadata);
      if (open?.returnAskedAt) {
        metadata.unconfirmedCloses = metadata.unconfirmedCloses!.map((c) => {
          const { returnAskedAt: _refused, ...press } = c;
          return c === open ? press : c;
        });
      }
      const newer =
        sw?.visibility === 'in_camera' &&
        (sw.seq > (metadata.switchSeq ?? -1) ||
          metadata.visibility?.current !== 'in_camera');
      if (newer) metadata = followSwitch(metadata, sw, undefined);
      await this.sessionModel.update(sessionId, { metadata });
      return newer ? fresh : null;
    });
    if (followed && sw) await this.announceSwitch(followed, sw);
  }

  /** The device's refusal of a return to public, if that is what it is. */
  private async returnRefused(
    session: BroadcastSession,
    result: { error?: string; errorCode?: string; errorDetails?: unknown }
  ): Promise<SwitchRefusedError | SourceMissingError | null> {
    const details = result?.errorDetails as { switch?: unknown } | undefined;
    switch (result?.errorCode) {
      case 'ERR_SOURCE_MISSING':
        await this.forgetReturn(session.id);
        return new SourceMissingError(
          result.error || 'The chosen camera or microphone is not connected',
          details ?? null
        );
      case 'ERR_CLOSED_ON_BOX': {
        const now = Date.now();
        await this.forgetReturn(
          session.id,
          parseSwitch(details?.switch, now) ?? {
            seq: session.metadata?.switchSeq ?? 0,
            visibility: 'in_camera',
            by: 'box',
            atMs: now,
          }
        );
        return new SwitchRefusedError('ERR_CLOSED_ON_BOX', details);
      }
      case 'ERR_SUPERSEDED':
        await this.forgetReturn(session.id);
        return new SwitchRefusedError('ERR_SUPERSEDED', details);
      default:
        return null;
    }
  }

  // -- Is the device recording as asked? ---------------------------------------

  /**
   * The choice as the device took it. Undefined: an older device, which
   * always records, and of which "not recorded" must never be said.
   */
  private choiceConfirmed(
    asked: boolean,
    said: ReturnType<typeof recordingIn>
  ): boolean | undefined {
    if (!said.recording) return asked ? true : undefined;
    return asked && said.recordPrivate !== false;
  }

  private noteAnswer(
    session: BroadcastSession,
    ack: { timestamp?: unknown } | undefined
  ): void {
    this.lastAnswer.set(session.id, {
      deviceMs: ackTime(ack),
      receivedMs: Date.now(),
      clientId: this.connectionTracker.getConnectionState?.(session.deviceId)
        ?.clientId,
    });
  }

  /**
   * Was this report written before the device's last answer, and came in just
   * after it? Later, or on another connection, it is the newer one whatever
   * its time says: the device's clock may have been set back.
   */
  private isBehindAnswer(
    sessionId: string,
    reportedAtMs: number | null | undefined,
    receivedMs: number,
    clientId: string | undefined
  ): boolean {
    const answer = this.lastAnswer.get(sessionId);
    return (
      !!answer &&
      typeof reportedAtMs === 'number' &&
      reportedAtMs <= answer.deviceMs && // false when the answer had no time
      receivedMs - answer.receivedMs <= REPORT_BEHIND_ANSWER_MS &&
      (!clientId || !answer.clientId || clientId === answer.clientId)
    );
  }

  /**
   * What the ack of a switch says is recorded; proof may have come first.
   * `sentMs`: when it was asked for. No report from before that is proof.
   */
  private applyRecordingAck(
    session: BroadcastSession,
    metadata: SessionMetadata,
    said: ReturnType<typeof recordingIn>,
    ack: { timestamp?: unknown } | undefined,
    at: string,
    sentMs: number
  ): void {
    this.noteAnswer(session, ack);
    if (!said.recording) {
      this.setRecordingState(session, metadata, undefined);
      return;
    }
    const last = this.lastRecording.get(session.id);
    const newer =
      !!last &&
      last.receivedMs >= sentMs &&
      last.reportedAtMs > ackTime(ack) &&
      (last.seq ?? 0) >= (said.seq ?? 0);
    this.setRecordingState(session, metadata, {
      reported: newer ? last.recording : said.recording,
      since: at,
      expected: expectedRecording(metadata),
    });
  }

  /** What a report says is recorded, unless it is older than our record. */
  private applyRecordingReport(
    session: BroadcastSession,
    metadata: SessionMetadata,
    said: ReturnType<typeof recordingIn>,
    report: SessionReport,
    by: DeviceSwitch['by']
  ): void {
    const reported = said.recording;
    const state = metadata.recordingState;
    if (
      !reported ||
      (said.seq !== undefined && said.seq < (metadata.switchSeq ?? 0)) ||
      this.isBehindAnswer(
        session.id,
        report.reportedAtMs,
        report.now,
        report.clientId
      )
    ) {
      return;
    }
    this.lastRecording.set(session.id, {
      recording: reported,
      seq: said.seq,
      reportedAtMs: report.reportedAtMs ?? NaN,
      receivedMs: report.now,
    });
    const closed = metadata.visibility;
    if (closed?.current === 'in_camera') {
      // A closing on the device brings the choice made there. Otherwise the
      // device can only end a private recording, never start one.
      const choice = closed.recordPrivate ?? by === 'box';
      const recordPrivate = choice && said.recordPrivate === true;
      if (closed.recordPrivate !== recordPrivate) {
        metadata.visibility = { ...closed, recordPrivate };
      }
    }
    const expected = expectedRecording(metadata);
    if (
      state?.expected === expected &&
      state.reported === reported &&
      !state.unheard
    ) {
      return;
    }
    const sameWait =
      state?.expected === expected && state.reported !== state.expected;
    this.setRecordingState(session, metadata, {
      ...(state?.expected === expected ? state : {}),
      unheard: undefined,
      reported,
      expected,
      since: sameWait ? state.since : new Date(report.now).toISOString(),
    });
  }

  /** Store the state, watch it until there is proof, and end its alert. */
  private setRecordingState(
    session: BroadcastSession,
    metadata: SessionMetadata,
    next: SessionRecordingState | undefined
  ): void {
    const prev = metadata.recordingState;
    const proven = next?.reported === next?.expected;
    if (prev?.alertedAt && (proven || next?.since !== prev.since)) {
      void this.alerts?.dismissKey?.(
        recordingNotAsAskedKey(session.id, prev.since)
      );
      delete next?.alertedAt;
    }
    if (next) metadata.recordingState = next;
    else delete metadata.recordingState;
    this.watchRecording(session.id, next);
  }

  private watchRecording(
    sessionId: string,
    state: SessionRecordingState | undefined,
    delayMs?: number
  ): void {
    this.forgetRecordingWatch(sessionId);
    if (!state || state.reported === state.expected || state.alertedAt) return;
    const limit = state.expected === 'on' ? RETURN_PROOF_MS : CLOSE_PROOF_MS;
    const timer = setTimeout(
      () => {
        void this.checkRecording(sessionId).then((again) => {
          if (again && this.recordingTimers.get(sessionId) === timer) {
            this.watchRecording(sessionId, again, BROADCAST_ALERT_RETRY_MS);
          }
        });
      },
      delayMs ?? Math.max(0, Date.parse(state.since) + limit - Date.now())
    );
    timer.unref?.();
    this.recordingTimers.set(sessionId, timer);
  }

  private forgetRecordingWatch(sessionId: string): void {
    clearTimeout(this.recordingTimers.get(sessionId));
    this.recordingTimers.delete(sessionId);
  }

  /** No proof in time: one critical alert. The state when to try again. */
  private async checkRecording(
    sessionId: string
  ): Promise<SessionRecordingState | null> {
    let state: SessionRecordingState | undefined;
    try {
      return await withSessionLock(sessionId, async () => {
        const session = await this.sessionModel.getById(sessionId);
        state = session?.metadata?.recordingState;
        if (
          session?.status !== 'recording' ||
          !state ||
          state.alertedAt ||
          state.reported === state.expected
        ) {
          return null;
        }
        // Held after a restart: the resume has its own alerts.
        if (this.isHeldOrResuming(sessionId)) return state;
        const last = this.lastRecording.get(sessionId);
        const reportedSince =
          !!last && last.receivedMs >= Date.parse(state.since);
        // What it said counts only while it is connected and still reporting.
        const heard =
          reportedSince &&
          Date.now() - last.receivedMs <= REPORT_RECENT_MS &&
          this.connectionTracker.getConnectionState?.(session.deviceId)
            ?.connected === true;
        const id = await this.alerts?.recordingNotAsAsked?.({
          sessionId,
          deviceId: session.deviceId,
          civicpressSessionId: session.civicpressSessionId,
          label: labelOf(session),
          since: state.since,
          expected: state.expected,
          reported: state.reported,
          heard,
          reportedSince,
        });
        if (id === null) return state;
        await this.sessionModel.update(sessionId, {
          metadata: {
            ...session.metadata,
            recordingState: {
              ...state,
              alertedAt: new Date().toISOString(),
              ...(heard ? {} : { unheard: true }),
            },
          },
        });
        return null;
      });
    } catch (error) {
      coreWarn('Could not check whether a session is recorded as asked', {
        operation: 'broadcast-box:session:recording-check-error',
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return state ?? null;
    }
  }

  /** After a server start: watch again what was not proven. */
  async restoreRecordingWatches(): Promise<number> {
    let restored = 0;
    const running =
      (await this.sessionModel.list({ status: 'recording' })) ?? [];
    for (const session of running) {
      if (this.recordingTimers.has(session.id)) continue;
      this.watchRecording(session.id, session.metadata?.recordingState);
      if (this.recordingTimers.has(session.id)) restored++;
    }
    return restored;
  }

  // -- Switches the device reports ---------------------------------------------

  /**
   * Take over what the device says of a session it runs or holds: its latest
   * switch, whoever made it, and what it records. Nothing for an older device
   * (no `switch`). Of a session that is stopping, only a newer switch. Returns
   * the session as it is now. Never throws.
   */
  private async followDevice(
    session: BroadcastSession,
    report: SessionReport
  ): Promise<BroadcastSession> {
    const block = report.block as Record<string, unknown> | null | undefined;
    const connection = this.connectionTracker.getConnectionState?.(
      session.deviceId
    );
    const sw = parseSwitch(
      block?.switch,
      report.now,
      connection?.clientId === report.clientId
        ? connection?.connectedAt?.getTime()
        : undefined
    );
    if (!sw) return session;
    const said = recordingIn(block);
    const client = report.clientId ?? '';
    const first = this.reportedOn.get(session.id) !== client;
    this.reportedOn.set(session.id, client);
    try {
      let followed = false;
      // A press that never arrived and that the device's own return ended.
      let ended: string | undefined;
      let wronglyTold = false;
      const updated = await withSessionLock(session.id, async () => {
        const fresh = await this.sessionModel.getById(session.id);
        if (!fresh) return fresh;
        const before = fresh.metadata ?? {};
        if (fresh.status === 'stopping') {
          // Made while there was no link, before the stop.
          if (sw.seq <= (before.switchSeq ?? 0)) return fresh;
          followed = true;
          const atMs = Math.min(sw.atMs, fresh.stoppedAt?.getTime() ?? sw.atMs);
          return this.sessionModel.update(session.id, {
            metadata: followSwitch(before, { ...sw, atMs }, said.recordPrivate),
          });
        }
        if (fresh.status !== 'recording') return fresh;
        let metadata: SessionMetadata = { ...before };
        const current = metadata.visibility?.current ?? 'public';
        const open = openClose(metadata);
        const closing = sw.visibility === 'in_camera';
        const resync =
          metadata.switchSeq === undefined &&
          sw.visibility === current &&
          !open &&
          !metadata.visibilityPendingResume;
        if (
          resync ||
          (sw.by === null && sw.seq === 0 && metadata.switchSeq === undefined)
        ) {
          metadata.switchSeq = sw.seq;
        } else if (sw.seq > (metadata.switchSeq ?? -1)) {
          followed = true;
        }
        // Not a newer switch: closed on either side is closed, when the
        // device reports again, or when that confirms an open press.
        if (!followed && closing && current === 'public') {
          followed = first || (!!open && !open.confirmedAt);
        }
        if (followed) {
          metadata = followSwitch(metadata, sw, said.recordPrivate);
          this.visibilityDisagreesSince.delete(session.id);
          wronglyTold =
            !closing && before.visibilityMismatch?.returnNotApplied === true;
          const kept = before.visibilityPendingResume;
          if (sw.by === 'box' && !openClose(metadata)) {
            if (open && !open.confirmedAt) ended = open.lastPressAt ?? open.at;
            else if (
              kept?.visibility === 'in_camera' &&
              !metadata.visibilityPendingResume
            ) {
              ended = kept.at;
            }
          }
          const at = metadata.visibility!.changedAt;
          if (closing && report.streaming && !metadata.broadcastEnding) {
            this.markBroadcastEnding(
              fresh,
              metadata,
              new Date(report.now).toISOString()
            );
          } else if (!closing && metadata.broadcastEnding) {
            await this.reopenBeforeProof(fresh, metadata, at);
          }
        } else if (closing && open && !open.confirmedAt) {
          // Pressed again while closed, perhaps to stop the recording.
          const choice = recordsPrivately(metadata);
          metadata = settleClosePress(
            metadata,
            'in_camera',
            new Date(report.now).toISOString()
          );
          metadata.visibility = {
            ...metadata.visibility!,
            recordPrivate: choice && said.recordPrivate === true,
          };
        }
        if (!report.held) {
          metadata = this.settleKept(session.id, metadata, sw, report.now);
        }
        this.applyRecordingReport(fresh, metadata, said, report, sw.by);
        if (canonicalJson(metadata) === canonicalJson(before)) return fresh;
        return this.sessionModel.update(session.id, { metadata });
      });
      if (followed) await this.announceSwitch(session, sw, ended);
      if (!updated) return session;
      if (wronglyTold) {
        // The return did take effect: the alert said that it had not.
        await this.alerts?.dismissKey?.(visibilityNotAppliedKey(session.id));
      }
      if (report.held) {
        const kept = updated.metadata?.visibilityPendingResume;
        if (
          updated.status !== 'recording' ||
          kept?.visibility !== 'public' ||
          !kept.sentAt ||
          this.switching.has(session.id)
        ) {
          return updated;
        }
        // Sent once before, and nobody knows what became of it.
        await this.flagVisibilityNotApplied(
          updated,
          kept,
          'in_camera',
          'the device restarted again'
        );
        return (await this.sessionModel.getById(session.id)) ?? updated;
      }
      await this.sendKeptReturn(updated, sw, report.now);
      return await this.settleLostClose(
        updated,
        sw,
        said.recordPrivate,
        report
      );
    } catch (error) {
      coreWarn('Could not take over what the device reports of a session', {
        operation: 'broadcast-box:session:follow-device-error',
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return session;
    }
  }

  /**
   * The device runs the session again although we did not see it resume (a
   * return on the device): a closing kept for the resume becomes an open
   * press, and a return that has happened is done.
   */
  private settleKept(
    sessionId: string,
    metadata: SessionMetadata,
    sw: DeviceSwitch,
    now: number
  ): SessionMetadata {
    const kept = metadata.visibilityPendingResume;
    if (
      !kept ||
      this.switching.has(sessionId) ||
      this.heldAttempts.get(sessionId)?.inFlight
    ) {
      return metadata;
    }
    const { visibilityPendingResume: _kept, ...rest } = metadata;
    if (kept.visibility === 'public') {
      return sw.visibility === 'public' ? rest : metadata;
    }
    const open = withClosePress(rest, kept.at, kept);
    return sw.visibility === 'in_camera'
      ? settleClosePress(open, 'in_camera', new Date(now).toISOString())
      : open;
  }

  /**
   * The device runs the session closed although a return was pressed while it
   * was being resumed (the answer to the resume was lost): the return is sent
   * once, or the operator is told when that is too late.
   */
  private async sendKeptReturn(
    session: BroadcastSession,
    sw: DeviceSwitch,
    now: number
  ): Promise<void> {
    const waiting = (s: BroadcastSession | null) => {
      const kept = s?.metadata?.visibilityPendingResume;
      return s?.status === 'recording' &&
        kept?.visibility === 'public' &&
        kept.seenSeq !== undefined &&
        kept.seenSeq >= sw.seq &&
        !kept.sentAt
        ? kept
        : undefined;
    };
    if (
      sw.visibility !== 'in_camera' ||
      !waiting(session) ||
      this.switching.has(session.id) ||
      this.heldAttempts.get(session.id)?.inFlight
    ) {
      return;
    }
    const kept = await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      const found = waiting(fresh);
      if (!found) return undefined;
      await this.sessionModel.update(session.id, {
        metadata: {
          ...fresh!.metadata,
          visibilityPendingResume: {
            ...found,
            sentAt: new Date(now).toISOString(),
          },
        },
      });
      return found;
    });
    if (!kept) return;
    if (now - Date.parse(kept.at) > CLOSE_RESEND_MS) {
      await this.flagVisibilityNotApplied(
        session,
        kept,
        'in_camera',
        'it was asked for too long ago'
      );
      return;
    }
    // Not awaited: the ack arrives on the socket this report came from.
    void this.applyKeptSwitch(session, kept, 'in_camera');
  }

  private async announceSwitch(
    session: BroadcastSession,
    sw: DeviceSwitch,
    /** When "close" was pressed here, if this return ended that press. */
    endedPress?: string
  ): Promise<void> {
    const at = new Date(sw.atMs).toISOString();
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.visibility_changed',
      eventData: {
        sessionId: session.id,
        visibility: sw.visibility,
        source: sw.by === 'box' ? 'box' : 'device-report',
        at,
      },
    });
    if (sw.by !== 'box' || sw.visibility !== 'public') return;
    await this.alerts?.raise({
      title: `Returned to public on the box at ${at}: ${labelOf(session)}`,
      body:
        `Someone at the box ended the closed session. CivicPress shows the ` +
        `session as public from that time.` +
        (endedPress
          ? ` Close was pressed in CivicPress at ${endedPress}, but the box ` +
            `did not get it. It is not sent again, because the return was ` +
            `made later. What was recorded between the press and the return ` +
            `stays hidden in the public video and transcript. If the session ` +
            `must be closed now, press Close again.`
          : ''),
      data: {
        sessionId: session.id,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
        at,
        ...(endedPress ? { endedPress } : {}),
      },
      dedupeKey: returnedOnBoxKey(session.id, sw.seq),
      severity: 'warning',
    });
  }

  /**
   * A closing was pressed and the device, running the session, is still
   * public. Sent again shortly after the press; later only a person knows
   * whether the closed discussion is still going on. Once a return was asked
   * for, nothing is sent: the device was public all along. Nor once people at
   * the device closed it and returned themselves: the session is not closed
   * again behind their back, and a person is asked at once.
   */
  private async settleLostClose(
    session: BroadcastSession,
    sw: DeviceSwitch,
    devicePrivate: boolean | undefined,
    report: SessionReport
  ): Promise<BroadcastSession> {
    const id = session.id;
    const open = openClose(session.metadata);
    if (
      !open ||
      session.status !== 'recording' ||
      this.switching.has(id) ||
      this.heldAttempts.get(id)?.inFlight
    ) {
      return session;
    }
    const lost = sw.visibility === 'public' && !open.confirmedAt;
    // Closed, but the choice not to record did not arrive.
    const choiceLost =
      sw.visibility === 'in_camera' &&
      devicePrivate === true &&
      session.metadata?.visibility?.recordPrivate === false;
    if (!lost && !choiceLost) return session;
    if (lost && open.returnAskedAt) {
      const at = new Date(report.now).toISOString();
      return withSessionLock(id, async () => {
        const fresh = await this.sessionModel.getById(id);
        const press = openClose(fresh?.metadata);
        if (!fresh || !press?.returnAskedAt || press.confirmedAt) {
          return fresh ?? session;
        }
        const metadata = settleClosePress(fresh.metadata!, 'public', at);
        if (metadata.broadcastEnding) {
          await this.reopenBeforeProof(fresh, metadata, at);
        }
        return this.sessionModel.update(id, { metadata });
      });
    }
    const pressedAt = open.lastPressAt ?? open.at;
    const returned = lost && closedAndReturned(open, sw);
    if (!returned && report.now - Date.parse(pressedAt) <= CLOSE_RESEND_MS) {
      // Not awaited: the ack arrives on the socket this report came from.
      void this.setSessionVisibility(id, 'in_camera', undefined, {
        resend: true,
        pressedAt: open.at,
        recordPrivate: open.recordPrivate,
      }).catch((error: unknown) => {
        coreWarn('A closing sent again was not confirmed', {
          operation: 'broadcast-box:session:close-resend',
          sessionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return session;
    }
    if (!lost) return session;
    if (report.streaming) {
      void this.deviceCommandService
        ?.executeCommand({
          deviceId: session.deviceId,
          action: 'stream.stop',
          payload: {},
          source: { type: 'api' },
        })
        .catch(() => null);
    }
    if (open.lostAlertedAt) return session;
    const alerted = await this.alerts?.closeNeverArrived?.({
      sessionId: id,
      deviceId: session.deviceId,
      civicpressSessionId: session.civicpressSessionId,
      label: labelOf(session),
      at: pressedAt,
      ...(returned ? { returnedAt: new Date(sw.atMs).toISOString() } : {}),
    });
    if (alerted === null) return session;
    return withSessionLock(id, async () => {
      const fresh = await this.sessionModel.getById(id);
      const press = openClose(fresh?.metadata);
      if (!fresh || !press) return fresh ?? session;
      return this.sessionModel.update(id, {
        metadata: {
          ...fresh.metadata,
          unconfirmedCloses: fresh.metadata!.unconfirmedCloses!.map((c) =>
            c === press
              ? { ...c, lostAlertedAt: new Date(report.now).toISOString() }
              : c
          ),
        },
      });
    });
  }

  /** The session was closed only because the device did not say. */
  private async alertResumedClosed(
    session: BroadcastSession,
    now: number
  ): Promise<void> {
    await this.alerts?.raise({
      title: `Resumed closed after a device restart: ${labelOf(session)}`,
      body:
        `The box restarted and did not say whether the session was public. ` +
        `CivicPress resumed it closed. If the meeting is public, press ` +
        `Return to public now.`,
      data: {
        sessionId: session.id,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
      },
      dedupeKey: resumedClosedKey(session.id, new Date(now).toISOString()),
    });
  }

  // -- The live broadcast of a closed session ---------------------------------

  /** Set or remove `broadcastEnding` as the in-camera ack says. */
  private applyBroadcastAck(
    session: BroadcastSession,
    metadata: SessionMetadata,
    result: { ack?: { payload?: unknown; timestamp?: unknown } },
    sentAt: number,
    at: string
  ): void {
    const deviceAckAt = result.ack?.timestamp;
    this.noteAnswer(session, result.ack);
    const broadcast = broadcastInAck(result.ack?.payload);
    if (broadcast === undefined) {
      // An older device does not say; its reports may.
      if (this.lastStreaming.get(session.deviceId) === true) {
        this.markBroadcastEnding(session, metadata, at);
      }
      return;
    }
    const stop = this.lastBroadcastStop.get(session.deviceId);
    const proven =
      broadcast === 'stopped' ||
      (!!stop && stop.at >= sentAt && this.stopIsFor(stop, session));
    if (proven) {
      delete metadata.broadcastEnding;
      this.forgetEndingBroadcast(session.id);
      return;
    }
    this.markBroadcastEnding(
      session,
      metadata,
      at,
      typeof deviceAckAt === 'string' ? deviceAckAt : undefined
    );
  }

  /** Set `metadata.broadcastEnding` and watch it until there is proof. */
  private markBroadcastEnding(
    session: BroadcastSession,
    metadata: SessionMetadata,
    at: string,
    deviceAckAt?: string
  ): void {
    metadata.broadcastEnding = {
      ...(metadata.broadcastEnding ?? { since: at }),
      ...(deviceAckAt ? { deviceAckAt } : {}),
    };
    this.watchEndingBroadcast(session, metadata.broadcastEnding);
    coreWarn('Session is in camera; its live broadcast may still be on', {
      operation: 'broadcast-box:session:broadcast-ending',
      sessionId: session.id,
      deviceId: session.deviceId,
    });
  }

  /**
   * Tell the device to end its live broadcast now, whatever becomes of the
   * recording: by closing the session it runs or holds, else by a plain stop.
   * Only the answer to the first says whether it has ended. Never throws.
   */
  private async endBroadcastNow(session: BroadcastSession): Promise<void> {
    const send = (action: 'set_visibility' | 'stream.stop', payload: object) =>
      this.deviceCommandService!.executeCommand({
        deviceId: session.deviceId,
        action,
        payload: payload as Record<string, unknown>,
        source: { type: 'api' },
      });
    try {
      const sentAt = Date.now();
      const result = await send('set_visibility', {
        sessionId: session.id,
        visibility: 'in_camera',
        record_private: recordsPrivately(session.metadata),
      });
      const answered =
        result?.success && broadcastInAck(result.ack?.payload) !== undefined;
      // Known not to broadcast: nothing to end, and nothing to warn about.
      if (!answered && this.lastStreaming.get(session.deviceId) === false) {
        return;
      }
      const closed = await withSessionLock(session.id, async () => {
        const fresh = await this.sessionModel.getById(session.id);
        if (!fresh || !closedOrToBe(fresh.metadata)) return false;
        const metadata: SessionMetadata = { ...fresh.metadata };
        const at = new Date().toISOString();
        if (answered) {
          this.applyBroadcastAck(fresh, metadata, result, sentAt, at);
        } else {
          this.markBroadcastEnding(fresh, metadata, at);
        }
        await this.sessionModel.update(session.id, { metadata });
        return true;
      });
      if (closed && !answered) await send('stream.stop', {});
    } catch (error) {
      coreWarn('Could not end the broadcast of a session being closed', {
        operation: 'broadcast-box:session:broadcast-end-error',
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Public again before it was proven that the broadcast had stopped: nothing
   * is closed any more, but something may have gone out in between.
   */
  private async reopenBeforeProof(
    session: BroadcastSession,
    metadata: SessionMetadata,
    at: string
  ): Promise<void> {
    const ending = metadata.broadcastEnding!;
    delete metadata.broadcastEnding;
    this.forgetEndingBroadcast(session.id);
    if (ending.alertedAt) return;
    await this.alerts
      ?.reopenedBeforeProof?.({
        sessionId: session.id,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
        label: labelOf(session),
        since: ending.since,
        until: at,
      })
      .catch(() => null);
  }

  /**
   * A report says that the device broadcasts, and the session is in camera
   * (or was asked to be): mark it, unless the report is older than the
   * device's own confirmation of the switch.
   */
  private async noteStillStreaming(
    session: BroadcastSession,
    reportedAtMs: number | null | undefined,
    now: number,
    clientId: string | undefined
  ): Promise<void> {
    if (
      !closedOrToBe(session.metadata) ||
      session.metadata?.broadcastEnding ||
      this.isBehindAnswer(session.id, reportedAtMs, now, clientId)
    ) {
      return;
    }
    await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      if (!fresh || !closedOrToBe(fresh.metadata)) return;
      if (fresh.metadata?.broadcastEnding) return;
      const metadata: SessionMetadata = { ...fresh.metadata };
      this.markBroadcastEnding(fresh, metadata, new Date(now).toISOString());
      await this.sessionModel.update(session.id, { metadata });
    });
  }

  private stopIsFor(
    stop: { sessionId?: string },
    session: { id?: string; civicpressSessionId?: string }
  ): boolean {
    return (
      !stop.sessionId ||
      stop.sessionId === session.id ||
      stop.sessionId === session.civicpressSessionId
    );
  }

  private watchEndingBroadcast(
    session: Pick<BroadcastSession, 'id' | 'deviceId' | 'civicpressSessionId'>,
    ending: NonNullable<SessionMetadata['broadcastEnding']>
  ): void {
    this.forgetEndingBroadcast(session.id);
    const sinceMs = Date.parse(ending.since);
    const entry: EndingBroadcast = {
      deviceId: session.deviceId,
      civicpressSessionId: session.civicpressSessionId,
      sinceMs,
    };
    this.endingBroadcasts.set(session.id, entry);
    if (!ending.alertedAt) {
      this.scheduleBroadcastAlert(
        session.id,
        entry,
        Math.max(0, sinceMs + BROADCAST_END_PROOF_MS - Date.now())
      );
    }
  }

  private scheduleBroadcastAlert(
    sessionId: string,
    entry: EndingBroadcast,
    delayMs: number
  ): void {
    entry.timer = setTimeout(() => {
      void this.checkEndingBroadcast(sessionId).then((settled) => {
        if (!settled && this.endingBroadcasts.get(sessionId) === entry) {
          this.scheduleBroadcastAlert(
            sessionId,
            entry,
            BROADCAST_ALERT_RETRY_MS
          );
        }
      });
    }, delayMs);
    entry.timer.unref?.();
  }

  private forgetEndingBroadcast(sessionId: string): void {
    clearTimeout(this.endingBroadcasts.get(sessionId)?.timer);
    this.endingBroadcasts.delete(sessionId);
  }

  /** No proof in time: one critical alert. False when to try again. */
  private async checkEndingBroadcast(sessionId: string): Promise<boolean> {
    try {
      return await withSessionLock(sessionId, async () => {
        const session = await this.sessionModel.getById(sessionId);
        const ending = session?.metadata?.broadcastEnding;
        if (!session || !ending) {
          this.forgetEndingBroadcast(sessionId);
          return true;
        }
        if (ending.alertedAt) return true;
        if (!(await this.alertBroadcastNotEnded(session, ending))) return false;
        await this.sessionModel.update(sessionId, {
          metadata: {
            ...session.metadata,
            broadcastEnding: {
              ...ending,
              alertedAt: new Date().toISOString(),
            },
          },
        });
        return true;
      });
    } catch (error) {
      coreWarn('Could not check whether a broadcast has ended', {
        operation: 'broadcast-box:session:broadcast-check-error',
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Alert unless it was done. False when the inbox did not take it. */
  private async alertBroadcastNotEnded(
    session: BroadcastSession,
    ending: NonNullable<SessionMetadata['broadcastEnding']>
  ): Promise<boolean> {
    if (ending.alertedAt || !this.alerts?.broadcastNotEnded) return true;
    const id = await this.alerts
      .broadcastNotEnded({
        sessionId: session.id,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
        label: labelOf(session),
        since: ending.since,
        canConfirm: await this.supportsFlag(
          session.deviceId,
          BROADCAST_PROOF_FLAG
        ),
      })
      .catch(() => null);
    return id !== null;
  }

  /** Proof that the broadcast of a closed session has ended. */
  private async settleEndingBroadcast(sessionId: string): Promise<void> {
    try {
      await withSessionLock(sessionId, async () => {
        const session = await this.sessionModel.getById(sessionId);
        if (session?.metadata?.broadcastEnding) {
          const { broadcastEnding: _proven, ...metadata } = session.metadata;
          await this.sessionModel.update(sessionId, { metadata });
        }
        this.forgetEndingBroadcast(sessionId);
      });
      coreInfo('The live broadcast of a closed session has ended', {
        operation: 'broadcast-box:session:broadcast-ended',
        sessionId,
      });
    } catch (error) {
      // The warning stays until the next proof.
      coreWarn('Could not record that a broadcast has ended', {
        operation: 'broadcast-box:session:broadcast-ended-error',
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The device's `streaming.rtmp.stopped`. Call it as soon as the event is
   * received: it may arrive before our own write of the ack.
   */
  async noteBroadcastStopped(
    deviceId: string,
    stoppedSessionId?: string
  ): Promise<void> {
    const stop = { at: Date.now(), sessionId: stoppedSessionId };
    this.lastBroadcastStop.set(deviceId, stop);
    for (const [id, e] of [...this.endingBroadcasts]) {
      if (
        e.deviceId === deviceId &&
        this.stopIsFor(stop, { id, civicpressSessionId: e.civicpressSessionId })
      ) {
        await this.settleEndingBroadcast(id);
      }
    }
  }

  /**
   * A status report's `streaming.streaming`. Only `false`, in a report newer
   * than the ack, from a device that says it means it (`broadcast_proof`),
   * proves anything. Call it as soon as the report is received.
   */
  async noteBroadcastStatus(
    deviceId: string,
    streaming: unknown,
    /** The report's own time (device clock, ms), when it has one. */
    reportedAtMs?: number,
    /** The capability flags in the report itself. */
    flags?: Record<string, number> | null,
    clientId?: string
  ): Promise<void> {
    if (typeof streaming === 'boolean') {
      this.lastStreaming.set(deviceId, streaming);
    }
    if (streaming !== false) return;
    const receivedAt = Date.now();
    if (this.endingBroadcasts.size === 0) return;
    const proof = flags
      ? hasProtocolFlag(flags, BROADCAST_PROOF_FLAG)
      : await this.supportsFlag(deviceId, BROADCAST_PROOF_FLAG);
    if (!proof) return;
    for (const [id, e] of [...this.endingBroadcasts]) {
      if (e.deviceId !== deviceId || receivedAt < e.sinceMs) continue;
      if (this.isBehindAnswer(id, reportedAtMs, receivedAt, clientId)) continue;
      await this.settleEndingBroadcast(id);
    }
  }

  /** A new connection: what the device said before may no longer be true. */
  noteDeviceConnected(deviceId: string): void {
    this.lastStreaming.delete(deviceId);
  }

  /**
   * After a server start: watch again every broadcast that was not proven
   * ended. One past its time is alerted at once.
   */
  async restoreEndingBroadcasts(): Promise<number> {
    let restored = 0;
    for (const session of (await this.sessionModel.list()) ?? []) {
      const ending = session.metadata?.broadcastEnding;
      if (!ending || this.endingBroadcasts.has(session.id)) continue;
      this.watchEndingBroadcast(session, ending);
      restored++;
    }
    return restored;
  }

  startBroadcastWatch(retryMs = 60_000): void {
    clearTimeout(this.broadcastRestoreTimer);
    Promise.all([
      this.restoreEndingBroadcasts(),
      this.restoreRecordingWatches(),
    ]).catch((error) => {
      coreWarn('Could not look for broadcasts that were still ending', {
        operation: 'broadcast-box:session:broadcast-restore-error',
        error: error instanceof Error ? error.message : String(error),
      });
      this.broadcastRestoreTimer = setTimeout(
        () => this.startBroadcastWatch(retryMs),
        retryMs
      );
      this.broadcastRestoreTimer.unref?.();
    });
  }

  stopBroadcastWatch(): void {
    clearTimeout(this.broadcastRestoreTimer);
    for (const id of [...this.endingBroadcasts.keys()]) {
      this.forgetEndingBroadcast(id);
    }
    for (const id of [...this.recordingTimers.keys()]) {
      this.forgetRecordingWatch(id);
    }
  }

  /**
   * Compare what a device says it is recording (from its periodic status
   * report) with the sessions CivicPress holds as `recording` for it, and mark
   * as failed any the device has kept disowning for DEVICE_LOSS_GRACE_MS.
   *
   * Deliberately one-directional and slow to act: it only ever ends the ROW of
   * a session the device itself reports it is not recording — it never sends
   * the device a command — and never on a single report.
   *
   * @param deviceId the device's database id or its UUID.
   * @param report   `sessionId`: the session the device says is active, if any.
   * @returns the sessions marked interrupted by this call.
   */
  async reconcileWithDeviceReport(
    deviceId: string,
    report: {
      sessionId?: string | null;
      visibility?: string | null;
      /** The device says it is broadcasting live. */
      streaming?: boolean | null;
      /** The report's own time (device clock, ms), when it has one. */
      reportedAtMs?: number | null;
      /** Recordings the device still has queued or is uploading. */
      uploadsPending?: number | null;
      /**
       * Which recordings those are: the report's `outbox` rows not yet
       * confirmed. Null when the report has no outbox list (older firmware):
       * then only the count above is known.
       */
      pendingRecordings?: PendingRecording[] | null;
      /** The device's session state (`capturing`, `idle`, …), when sent. */
      state?: string | null;
      /**
       * P2 section 5: the session the device HOLDS after a restart (its
       * parts are on disk, a resume may be on its way). Not lost.
       */
      heldSessionId?: string | null;
      /** The report's `session` and `held_session` blocks, and connection. */
      session?: unknown;
      held?: unknown;
      clientId?: string;
    },
    now: number = Date.now()
  ): Promise<BroadcastSession[]> {
    const device =
      (await this.deviceManager.getDevice(deviceId)) ??
      (await this.deviceManager.getDeviceByUuid?.(deviceId)) ??
      null;
    const recording = await this.sessionModel.list({
      deviceId: device?.id ?? deviceId,
      status: 'recording',
    });

    const interrupted: BroadcastSession[] = [];
    for (const listed of recording) {
      let session = listed;
      const held = report.heldSessionId === session.id;
      if (held || report.sessionId === session.id) {
        session = await this.followDevice(session, {
          block: held ? report.held : report.session,
          held,
          clientId: report.clientId,
          reportedAtMs: report.reportedAtMs,
          streaming: report.streaming === true,
          now,
        });
      }
      if (
        report.streaming === true &&
        (report.sessionId === session.id || report.heldSessionId === session.id)
      ) {
        await this.noteStillStreaming(
          session,
          report.reportedAtMs,
          now,
          report.clientId
        );
      }
      if (report.sessionId === session.id) {
        this.missingOnDeviceSince.delete(session.id);
        if (
          session.metadata?.interruptedAt &&
          report.heldSessionId !== session.id &&
          reportsCapturing(report.state)
        ) {
          // It captures again, and nothing told us since when.
          await withSessionLock(session.id, async () => {
            const fresh = await this.sessionModel.getById(session.id);
            if (!fresh?.metadata?.interruptedAt) return;
            const { interruptedAt: _over, ...metadata } = fresh.metadata;
            await this.sessionModel.update(session.id, { metadata });
          });
        }
        await this.reconcileVisibility(
          session,
          report.visibility,
          now,
          report.streaming === true
        );
        const attempt = this.heldAttempts.get(session.id);
        if (attempt && !attempt.inFlight && reportsCapturing(report.state)) {
          // Resumed some other way (on the device itself).
          await this.dismissResumeFailed(attempt);
        }
        continue;
      }
      // Held by the restarted device, or a resume decision is still on its
      // way: never declared interrupted for that (P2 section 5).
      if (
        report.heldSessionId === session.id ||
        this.isHeldOrResuming(session.id, now)
      ) {
        this.missingOnDeviceSince.delete(session.id);
        continue;
      }
      // The device said it could not start this session (capture.alert
      // start_failed) and no longer has it: no grace, and the real reason.
      if (await this.failStartFailedOnDevice(session)) {
        interrupted.push(session);
        continue;
      }
      const firstSeen = this.missingOnDeviceSince.get(session.id);
      if (firstSeen === undefined) {
        this.missingOnDeviceSince.set(session.id, now);
        continue;
      }
      if (now - firstSeen < DEVICE_LOSS_GRACE_MS) continue;

      await this.markInterruptedOnDevice(session);
      interrupted.push(session);
    }

    const running = report.sessionId
      ? await this.sessionModel.getById(report.sessionId)
      : null;
    if (
      running?.status === 'stopping' &&
      running.deviceId === (device?.id ?? deviceId)
    ) {
      await this.followDevice(running, {
        block: report.session,
        held: false,
        clientId: report.clientId,
        now,
      });
    }
    await this.reconcileStoppedSessions(device?.id ?? deviceId, report, now);

    const devId = device?.id ?? deviceId;
    if (report.sessionId) this.lastActiveReport.set(report.sessionId, now);
    if (report.heldSessionId) {
      this.lastActiveReport.set(report.heldSessionId, now);
    }
    this.noteHeldReport(devId, report.heldSessionId, now);
    if (
      report.sessionId &&
      reportsCapturing(report.state) &&
      this.deviceCommandService &&
      (await this.supportsCmdDedupe(devId, device))
    ) {
      await this.reconcileActiveOnDevice(devId, report.sessionId, now);
    }
    return interrupted;
  }

  // -- Resume capture after a device restart (P2 contract section 5) ---------

  /** The device advertises `protocol.<flag>` (live flags, else stored). */
  private async supportsFlag(deviceId: string, flag: string): Promise<boolean> {
    const live = this.connectionTracker.getProtocol?.(deviceId);
    if (live !== undefined) return hasProtocolFlag(live, flag);
    try {
      const device = await this.deviceManager.getDevice(deviceId);
      const stored = (
        device?.capabilities as
          | { protocol?: Record<string, number> }
          | undefined
      )?.protocol;
      return hasProtocolFlag(stored, flag);
    } catch {
      return false;
    }
  }

  /**
   * The device holds this session after a restart (reported within
   * HELD_FRESH_MS), or a resume decision for it is in flight. Such a session
   * is not lost: nothing fails it, and a visibility switch waits for the
   * resume.
   */
  isHeldOrResuming(sessionId: string, now: number = Date.now()): boolean {
    if (this.heldAttempts.get(sessionId)?.inFlight) return true;
    const seen = this.heldSeen.get(sessionId);
    return !!seen && now - seen.at <= HELD_FRESH_MS;
  }

  /** A report from `deviceId` that holds `heldId` (or nothing). */
  private noteHeldReport(
    deviceId: string,
    heldId: string | null | undefined,
    now: number
  ): void {
    for (const [id, seen] of this.heldSeen) {
      if (seen.deviceId === deviceId && id !== heldId) this.heldSeen.delete(id);
    }
    if (heldId) this.heldSeen.set(heldId, { deviceId, at: now });
  }

  /**
   * A `resume_capture` device reports `held_session` (in `device.connected`
   * and its status) after a restart, while not capturing. The server decides:
   *  - the session is `recording` on this device and started < 12 h ago:
   *    `start_session` again with the same ids and config, `resume: true` and
   *    the visibility (see resumeVisibility); the session stays `recording`;
   *    operator alert `bb:recording-resumed:<id>` with the gap. An ack error
   *    `ERR_NOTHING_TO_RESUME` raises `bb:recording-interrupted:<id>` and
   *    nothing else is done. Any OTHER failure (no video source yet after
   *    boot, disk refusal, ack timeout, a DB error) raises
   *    `bb:recording-resume-failed:<id>` and is retried on later reports
   *    while the device still holds the session (15 s, 30 s, 60 s, then every
   *    120 s), and at once on a new connection;
   *  - `stopping` on this device: `stop_session` (the device finalises it);
   *  - anything else: `session.release`. That includes `pending`: this
   *    codebase has no "start sent" status — a session is `pending` until its
   *    start is ACKED, then `recording` — so a pending one is a start that
   *    was never confirmed, and there is nothing to resume into.
   * One attempt in flight per session; a settled decision is not repeated on
   * the same connection. Legacy devices: nothing. Never throws.
   */
  async handleHeldSession(
    deviceId: string,
    held: HeldSessionReport | null | undefined,
    context: { clientId?: string; capturing?: boolean; now?: number } = {}
  ): Promise<HeldSessionOutcome> {
    const sessionId =
      held && typeof held.session_id === 'string' && held.session_id
        ? held.session_id
        : null;
    if (!sessionId || context.capturing || !this.deviceCommandService) {
      return 'skipped';
    }
    const now = context.now ?? Date.now();
    try {
      if (!(await this.supportsFlag(deviceId, 'resume_capture'))) {
        return 'skipped';
      }
    } catch {
      return 'skipped';
    }
    this.lastActiveReport.set(sessionId, now);
    this.noteHeldReport(deviceId, sessionId, now);
    const clientId = context.clientId ?? '';
    const prior = this.heldAttempts.get(sessionId);
    if (prior?.inFlight) return 'skipped';
    if (prior && prior.clientId === clientId) {
      const retry =
        prior.lastOutcome === 'resume_failed' && now >= prior.nextRetryAt;
      if (!retry) return 'skipped';
    }
    const attempt: HeldAttempt = prior ?? {
      clientId,
      failures: 0,
      nextRetryAt: 0,
    };
    attempt.clientId = clientId;
    const run = this.decideHeldSession(deviceId, sessionId, held!, now, attempt)
      .catch(async (error): Promise<HeldSessionOutcome> => {
        const message = error instanceof Error ? error.message : String(error);
        coreWarn('Held-session decision failed', {
          operation: 'broadcast-box:session:held-error',
          deviceId,
          sessionId,
          error: message,
        });
        await this.raiseResumeFailed(sessionId, deviceId, message, attempt);
        return 'resume_failed';
      })
      .then((outcome) => {
        attempt.lastOutcome = outcome;
        if (outcome === 'resume_failed') {
          attempt.failures += 1;
          attempt.nextRetryAt = now + resumeRetryDelay(attempt.failures - 1);
        } else {
          attempt.failures = 0;
          attempt.nextRetryAt = 0;
        }
        if (
          outcome === 'resumed' ||
          outcome === 'stop_sent' ||
          outcome === 'release_sent' ||
          outcome === 'nothing_to_resume'
        ) {
          this.heldSeen.delete(sessionId);
        }
        return outcome;
      })
      .finally(() => {
        attempt.inFlight = undefined;
      });
    attempt.inFlight = run;
    this.heldAttempts.set(sessionId, attempt);
    return run;
  }

  /** Wait for the held-session decisions in flight (tests, shutdown). */
  async settleHeldSessions(): Promise<void> {
    await Promise.all(
      [...this.heldAttempts.values()].map((a) => a.inFlight ?? undefined)
    );
  }

  private async decideHeldSession(
    deviceId: string,
    sessionId: string,
    held: HeldSessionReport,
    now: number,
    attempt: HeldAttempt
  ): Promise<HeldSessionOutcome> {
    const session = await this.sessionModel.getById(sessionId);
    const mine = !!session && session.deviceId === deviceId;
    const startedAt = (session?.startedAt ?? session?.createdAt)?.getTime?.();
    const young =
      typeof startedAt === 'number' &&
      Number.isFinite(startedAt) &&
      now - startedAt < RESUME_MAX_AGE_MS;
    if (mine) await this.noteInterruption(sessionId, held, now);
    const current = mine
      ? await this.followDevice(session!, {
          block: held,
          held: true,
          clientId: attempt.clientId,
          now,
        })
      : session;

    if (
      mine &&
      session!.status === 'recording' &&
      young &&
      !session!.metadata?.abandoned
    ) {
      return this.resumeHeldSession(current!, held, now, attempt);
    }
    if (mine && session!.status === 'stopping') {
      await this.sendHeldStop(deviceId, sessionId, 'session.held_stop_sent');
      return 'stop_sent';
    }
    const result = await this.deviceCommandService!.executeCommand({
      deviceId,
      action: 'session.release',
      payload: { sessionId },
      source: { type: 'api' },
    });
    await this.logHeld(deviceId, 'session.held_released', sessionId, {
      status: session ? (mine ? session.status : 'other-device') : 'unknown',
      result: ackText(result),
    });
    return 'release_sent';
  }

  /**
   * Keep when the device stopped capturing (its held report), until it
   * captures again: a visibility switch asked for later closes nothing
   * recorded before. Never throws: the recording must resume in any case.
   */
  private async noteInterruption(
    sessionId: string,
    held: HeldSessionReport,
    now: number
  ): Promise<void> {
    const ms =
      typeof held.interrupted_at === 'string'
        ? Date.parse(held.interrupted_at)
        : NaN;
    if (!Number.isFinite(ms)) return;
    try {
      await withSessionLock(sessionId, async () => {
        const fresh = await this.sessionModel.getById(sessionId);
        if (!fresh || fresh.metadata?.interruptedAt) return;
        await this.sessionModel.update(sessionId, {
          metadata: {
            ...fresh.metadata,
            interruptedAt: new Date(Math.min(ms, now)).toISOString(),
          },
        });
      });
    } catch (error) {
      coreWarn('The time a recording was interrupted could not be stored', {
        operation: 'broadcast-box:session:interruption-store',
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async sendHeldStop(
    deviceId: string,
    sessionId: string,
    eventType: string
  ): Promise<void> {
    const result = await this.deviceCommandService!.executeCommand({
      deviceId,
      action: 'stop_session',
      payload: { sessionId },
      source: { type: 'api' },
    });
    await this.logHeld(deviceId, eventType, sessionId, {
      result: ackText(result),
    });
  }

  /**
   * The visibility a resume asks for. An operator switch made while the
   * session was held (`visibilityPendingResume`) is an explicit, newer
   * decision and wins. Otherwise fail closed: `in_camera` if our record says
   * in camera, OR in camera was asked for and never confirmed (and no return
   * was asked for since), OR a visibility disagreement with the device is
   * flagged, OR the device's held report does not say public; `public` only
   * when all agree. `unsure`: closed only because the report does not say.
   */
  private resumeVisibility(
    session: BroadcastSession,
    held: HeldSessionReport
  ): { visibility: SessionVisibility; unsure?: boolean } {
    const pending = session.metadata?.visibilityPendingResume?.visibility;
    if (pending === 'public' || pending === 'in_camera') {
      return { visibility: pending };
    }
    const open = openClose(session.metadata);
    if (
      session.metadata?.visibility?.current === 'in_camera' ||
      (open && !open.returnAskedAt) ||
      session.metadata?.visibilityMismatch ||
      held.visibility === 'in_camera'
    ) {
      return { visibility: 'in_camera' };
    }
    return held.visibility === 'public'
      ? { visibility: 'public' }
      : { visibility: 'in_camera', unsure: true };
  }

  private async resumeHeldSession(
    session: BroadcastSession,
    held: HeldSessionReport,
    now: number,
    attempt: HeldAttempt
  ): Promise<HeldSessionOutcome> {
    const { visibility, unsure } = this.resumeVisibility(session, held);
    const kept = session.metadata?.visibilityPendingResume;
    const afterSeq = kept ? kept.seenSeq : session.metadata?.switchSeq;
    const recordPrivate =
      visibility === 'in_camera' && recordsPrivately(session.metadata);
    const title = sessionTitleForDevice(session.metadata?.title);
    const result = await this.deviceCommandService!.executeCommand({
      deviceId: session.deviceId,
      action: 'start_session',
      payload: {
        sessionId: session.id,
        civicpressSessionId: session.civicpressSessionId,
        ...(title ? { title } : {}),
        config: {
          quality: session.metadata?.quality,
          pip: session.metadata?.pip,
        },
        ...(cleanSourceOverride(session.metadata?.sourceOverride)
          ? {
              source_override: cleanSourceOverride(
                session.metadata?.sourceOverride
              ),
            }
          : {}),
        resume: true,
        visibility,
        ...(visibility === 'in_camera'
          ? { record_private: recordPrivate }
          : {}),
        ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
      },
      source: { type: 'api' },
    });
    const interruptedAt =
      typeof held.interrupted_at === 'string' &&
      Number.isFinite(Date.parse(held.interrupted_at))
        ? held.interrupted_at
        : null;
    const gapSeconds =
      interruptedAt !== null
        ? Math.max(0, Math.round((now - Date.parse(interruptedAt)) / 1000))
        : null;

    // Re-read after the ack: an operator may have stopped or abandoned the
    // session while the resume was on its way (review M2).
    const fresh = await this.sessionModel.getById(session.id);
    const stillRecording =
      !!fresh && fresh.status === 'recording' && !fresh.metadata?.abandoned;

    if (!result?.success) {
      const code = result?.errorCode;
      if (code === 'ERR_NOTHING_TO_RESUME') {
        await this.logHeld(
          session.deviceId,
          'session.resume_refused',
          session.id,
          { errorCode: code }
        );
        await this.dismissResumeFailed(attempt);
        // "Press Start" only for a meeting we still hold as recording.
        if (stillRecording) {
          await this.alerts?.raise({
            title: `Recording stopped after a device restart: ${labelOf(fresh!)}`,
            body:
              'The recording stopped after a box restart and could not be ' +
              'resumed (the device no longer had it). Press Start for a new ' +
              'recording.',
            data: {
              sessionId: session.id,
              deviceId: session.deviceId,
              civicpressSessionId: session.civicpressSessionId,
              interruptedAt,
            },
            dedupeKey: recordingInterruptedKey(session.id),
            severity: 'warning',
          });
        }
        return 'nothing_to_resume';
      }
      const error = String(result?.error ?? code ?? 'not acknowledged').slice(
        0,
        200
      );
      await this.logHeld(
        session.deviceId,
        'session.resume_unacked',
        session.id,
        { error, errorCode: code }
      );
      // Closed meanwhile: the next attempt resumes closed. A return refused
      // for a missing input is kept and tried again.
      const refused =
        visibility === 'public' &&
        code !== 'ERR_SOURCE_MISSING' &&
        (await this.returnRefused(session, result)) !== null;
      if (stillRecording && !refused) {
        await this.raiseResumeFailed(
          session.id,
          session.deviceId,
          error,
          attempt,
          fresh!
        );
      }
      return 'resume_failed';
    }

    if (!stillRecording) {
      // The device is capturing again into a session that is no longer
      // recording here: stop it, so it does not record the room for nothing.
      await this.logHeld(
        session.deviceId,
        'session.resume_superseded',
        session.id,
        { status: fresh?.status ?? 'deleted' }
      );
      await this.dismissResumeFailed(attempt);
      await this.sendHeldStop(
        session.deviceId,
        session.id,
        'session.resume_stop_sent'
      );
      return 'stop_sent';
    }

    await this.recordResume(fresh!, {
      now,
      interruptedAt,
      gapSeconds,
      visibility,
      recordPrivate,
      ack: result.ack,
      attempt,
      source: 'ack',
    });
    if (unsure) await this.alertResumedClosed(fresh!, now);
    return 'resumed';
  }

  /**
   * Record a confirmed resume: metadata.resumes, the visibility the device
   * now records with, tracker, event, and the resumed alert (which
   * supersedes an open resume-failed one). Then apply an operator switch
   * made while the resume was on its way.
   */
  private async recordResume(
    session: BroadcastSession,
    input: {
      now: number;
      interruptedAt: string | null;
      gapSeconds: number | null;
      visibility: SessionVisibility | null;
      recordPrivate?: boolean;
      ack?: { payload?: unknown; timestamp?: unknown };
      attempt?: HeldAttempt;
      source: 'ack' | 'capture.alert';
    }
  ): Promise<void> {
    const at = new Date(input.now).toISOString();
    const said = recordingIn(input.ack?.payload);
    let late: SessionMetadata['visibilityPendingResume'];
    let notRecorded = false;
    let resumeNumber = 1;
    let stillStreaming = false;
    await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      if (!fresh) return;
      const { interruptedAt: notedAt, ...rest } = fresh.metadata ?? {};
      let metadata: SessionMetadata = rest;
      resumeNumber =
        Math.max(metadata.resumeCount ?? 0, metadata.resumes?.length ?? 0) + 1;
      metadata.resumeCount = resumeNumber;
      metadata.resumes = [
        ...(metadata.resumes ?? []),
        {
          at,
          interruptedAt: input.interruptedAt ?? notedAt ?? null,
          gapSeconds: input.gapSeconds,
        },
      ].slice(-MAX_RESUMES);
      const kept = metadata.visibilityPendingResume;
      if (!input.visibility && kept?.visibility === 'in_camera') {
        // Resumed without telling us how: closed since the press.
        metadata = withClosePress(metadata, kept.at, kept);
      }
      // A report may already have told of a newer switch.
      const overtaken =
        said.seq !== undefined && said.seq < (metadata.switchSeq ?? 0);
      const returnAsked = openClose(metadata)?.returnAskedAt;
      if (!overtaken && input.visibility === 'in_camera') {
        metadata = settleClosePress(metadata, 'in_camera', at, kept?.at);
      } else if (
        !overtaken &&
        input.visibility === 'public' &&
        (kept?.visibility === 'public' || returnAsked)
      ) {
        metadata = settleClosePress(
          metadata,
          'public',
          at,
          kept?.visibility === 'public' ? kept.at : returnAsked
        );
      }
      if (input.visibility) {
        // The device acked recording with this visibility.
        const prev = metadata.visibility;
        const choice =
          input.visibility === 'in_camera'
            ? this.choiceConfirmed(input.recordPrivate === true, said)
            : undefined;
        const chosen = choice === undefined ? {} : { recordPrivate: choice };
        if (overtaken) {
          // Our record is newer than this answer.
        } else if ((prev?.current ?? 'public') !== input.visibility) {
          metadata.visibility = {
            current: input.visibility,
            changedAt: at,
            ...(kept?.visibility === input.visibility
              ? { requestedAt: kept.at }
              : {}),
            ...chosen,
            transitions: [
              ...(prev?.transitions ?? []),
              { visibility: input.visibility, at, ...chosen },
            ],
          };
        } else if (prev && choice !== undefined) {
          metadata.visibility = { ...prev, ...chosen };
        }
        if (!overtaken) {
          if (said.seq !== undefined) metadata.switchSeq = said.seq;
          this.applyRecordingAck(
            fresh,
            metadata,
            said,
            input.ack,
            at,
            input.now
          );
        }
        if (
          input.visibility === 'public' ||
          !metadata.visibilityMismatch?.returnNotApplied
        ) {
          delete metadata.visibilityMismatch;
        }
        this.visibilityDisagreesSince.delete(session.id);
        if (kept && kept.visibility !== input.visibility) {
          // Kept until the device confirms it (set_visibility below).
          late = kept;
        } else {
          delete metadata.visibilityPendingResume;
        }
      }
      // Known only of a device that can leave a closed part unrecorded.
      // Its own `resumed` alert means that it records again: closed here only
      // until a report tells of the return made on the device.
      notRecorded =
        input.source === 'ack' &&
        metadata.visibility?.current === 'in_camera' &&
        metadata.visibility.recordPrivate === false;
      if (
        input.visibility === 'in_camera' &&
        this.lastStreaming.get(fresh.deviceId) === true
      ) {
        this.markBroadcastEnding(fresh, metadata, at);
        stillStreaming = true;
      } else if (input.visibility === 'public' && metadata.broadcastEnding) {
        await this.reopenBeforeProof(fresh, metadata, at);
      }
      await this.sessionModel.update(session.id, { metadata });
    });
    if (stillStreaming) {
      void this.endBroadcastNow(
        (await this.sessionModel.getById(session.id)) ?? session
      );
    }
    this.missingOnDeviceSince.delete(session.id);
    this.heldSeen.delete(session.id);
    this.connectionTracker.updateDeviceState(session.deviceId, {
      status: 'recording',
      activeSessionId: session.id,
    });
    await this.logHeld(session.deviceId, 'session.resumed', session.id, {
      gapSeconds: input.gapSeconds,
      interruptedAt: input.interruptedAt,
      visibility: input.visibility,
      source: input.source,
    });
    if (input.attempt) await this.dismissResumeFailed(input.attempt);
    await this.alerts?.raise({
      title:
        (notRecorded
          ? `The box restarted; the session is still closed`
          : `Recording resumed after a device restart`) +
        (resumeNumber > 1 ? ` (restart ${resumeNumber} in this meeting)` : '') +
        `: ${labelOf(session)}`,
      body: notRecorded
        ? `The box restarted. The session is still closed and nothing is ` +
          `being recorded.`
        : `The device restarted during the meeting; recording continues in ` +
          `the same session` +
          (input.gapSeconds !== null
            ? ` after a gap of about ${input.gapSeconds} s`
            : '') +
          `. The recording will be missing that part.`,
      data: {
        sessionId: session.id,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
        interruptedAt: input.interruptedAt,
        gapSeconds: input.gapSeconds,
        visibility: input.visibility,
        resume: resumeNumber,
      },
      dedupeKey: recordingResumedKey(session.id, resumeNumber),
      severity: 'warning',
    });
    coreInfo('Recording resumed after a device restart', {
      operation: 'broadcast-box:session:resumed',
      sessionId: session.id,
      deviceId: session.deviceId,
      gapSeconds: input.gapSeconds,
      source: input.source,
    });
    if (late) {
      await this.applyKeptSwitch(session, late, input.visibility ?? 'public');
    }
  }

  /**
   * Send a switch that was kept for a resume. `recording`: the visibility the
   * device records with now. Never throws.
   */
  private async applyKeptSwitch(
    session: BroadcastSession,
    kept: NonNullable<SessionMetadata['visibilityPendingResume']>,
    recording: SessionVisibility
  ): Promise<void> {
    try {
      await this.setSessionVisibility(
        session.id,
        kept.visibility,
        kept.userId,
        {
          afterResume: true,
          pressedAt: kept.at,
          recordPrivate: kept.recordPrivate,
          afterSeq: kept.seenSeq,
        }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      coreWarn('Visibility switch made during the resume was not applied', {
        operation: 'broadcast-box:session:resume-visibility-late',
        sessionId: session.id,
        visibility: kept.visibility,
        error: message,
      });
      // A recording the device lost is failed by that path; anything else
      // means the device records with the resume's visibility, not the one
      // asked for.
      // A refused return leaves the session closed, as the record says.
      if (
        !(error instanceof SessionLostOnDeviceError) &&
        !(error instanceof SwitchRefusedError)
      ) {
        await this.flagVisibilityNotApplied(session, kept, recording, message);
      }
    }
  }

  /**
   * The switch asked for while the session was held could not be applied
   * after the resume: the device records with `recording`. CRITICAL alert
   * `bb:visibility-not-applied:<id>`; `visibilityPendingResume` stays until
   * the device confirms a switch, and `visibilityMismatch` is set so the
   * reconcile path (which compares with the pending switch) keeps it
   * visible. A return to public does not stay: a later resume must not open
   * what was declared closed. `visibilityMismatch.returnNotApplied` keeps it
   * visible. A session that is public by now has had its return: nothing is
   * flagged. Never throws.
   */
  private async flagVisibilityNotApplied(
    session: BroadcastSession,
    kept: NonNullable<SessionMetadata['visibilityPendingResume']>,
    recording: SessionVisibility,
    error: string
  ): Promise<void> {
    const since = new Date().toISOString();
    const requested = kept.visibility;
    const keptAt = kept.at;
    const reopening = requested === 'public';
    try {
      const applied = await withSessionLock(session.id, async () => {
        const fresh = await this.sessionModel.getById(session.id);
        if (!fresh) return false;
        const returned =
          reopening && fresh.metadata?.visibility?.current === 'public';
        const metadata: SessionMetadata = { ...fresh.metadata };
        if (!returned) {
          metadata.visibilityMismatch = {
            deviceReports: recording,
            since,
            ...(reopening ? { returnNotApplied: true } : {}),
          };
        }
        if (reopening && metadata.visibilityPendingResume?.at === keptAt) {
          delete metadata.visibilityPendingResume;
        }
        await this.sessionModel.update(session.id, { metadata });
        return returned;
      });
      if (applied) return;
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId: session.deviceId,
        eventType: 'session.visibility_not_applied',
        eventData: { sessionId: session.id, requested, recording, error },
      });
    } catch (e) {
      coreWarn('Could not flag a visibility switch that was not applied', {
        operation: 'broadcast-box:session:visibility-not-applied-store',
        sessionId: session.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    await this.alerts?.raise({
      title: reopening
        ? `Return to public was NOT applied after a device restart — the ` +
          `session is still closed: ${labelOf(session)}`
        : `Requested visibility (IN CAMERA) was NOT applied after a device ` +
          `restart — the recording may be public: ${labelOf(session)}`,
      body: reopening
        ? `The return to public asked for while the device was restarting ` +
          `could not be applied (${error}). The session is still closed, and ` +
          `the return is not tried again. If the meeting is public, press ` +
          `Return to public again and check that the device confirms it.`
        : `The switch to IN CAMERA asked for while the device was restarting ` +
          `could not be applied after the recording resumed (${error}). The ` +
          `device is recording ${recording === 'in_camera' ? 'in camera' : 'IN PUBLIC'}. ` +
          `Switch the visibility again and check that the device confirms it.`,
      data: {
        sessionId: session.id,
        deviceId: session.deviceId,
        civicpressSessionId: session.civicpressSessionId,
        requested,
        recording,
        error,
      },
      dedupeKey: visibilityNotAppliedKey(session.id),
      severity: 'critical',
    });
  }

  /**
   * The device says (capture.alert kind `resumed`) that it resumed this
   * session. When the server did not see the resume succeed (its ack timed
   * out, or the server restarted meanwhile), record it and raise the resumed
   * alert from here (review L2). Never throws.
   */
  async noteDeviceResumed(
    deviceId: string,
    sessionId: string,
    entry: { detail?: string; at?: string },
    now: number = Date.now()
  ): Promise<boolean> {
    try {
      const attempt = this.heldAttempts.get(sessionId);
      if (attempt?.inFlight) await attempt.inFlight;
      if (attempt?.lastOutcome === 'resumed') return false;
      const session = await this.sessionModel.getById(sessionId);
      if (
        !session ||
        session.deviceId !== deviceId ||
        session.status !== 'recording' ||
        session.metadata?.abandoned
      ) {
        return false;
      }
      const m = /(\d+)/.exec(entry.detail ?? '');
      await this.recordResume(session, {
        now,
        interruptedAt: null,
        gapSeconds: m ? Number(m[1]) : null,
        visibility: null,
        attempt,
        source: 'capture.alert',
      });
      if (attempt) {
        attempt.lastOutcome = 'resumed';
        attempt.failures = 0;
        attempt.nextRetryAt = 0;
      }
      return true;
    } catch (error) {
      coreWarn('Could not record a device-reported resume', {
        operation: 'broadcast-box:session:device-resumed-error',
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async raiseResumeFailed(
    sessionId: string,
    deviceId: string,
    error: string,
    attempt: HeldAttempt,
    session?: BroadcastSession
  ): Promise<void> {
    const s =
      session ?? (await this.sessionModel.getById(sessionId).catch(() => null));
    const id = await this.alerts?.raise({
      title: `Recording could not resume after a device restart: ${
        s ? labelOf(s) : sessionId
      }`,
      body:
        `The device restarted during the meeting and still holds the ` +
        `recording, but resuming it failed: ${error}. CivicPress keeps trying ` +
        `while the device holds it. Check the device (camera, disk).`,
      data: { sessionId, deviceId, error },
      dedupeKey: recordingResumeFailedKey(sessionId),
      severity: 'warning',
    });
    if (typeof id === 'number') attempt.failedAlertId = id;
  }

  private async dismissResumeFailed(attempt: HeldAttempt): Promise<void> {
    const id = attempt.failedAlertId;
    attempt.failedAlertId = undefined;
    if (typeof id !== 'number' || !this.alerts?.dismiss) return;
    await this.alerts.dismiss(id);
  }

  private async logHeld(
    deviceId: string,
    eventType: string,
    sessionId: string,
    data: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId,
        eventType,
        eventData: { sessionId, ...data },
      });
    } catch (error) {
      coreWarn('Could not record a held-session event', {
        operation: 'broadcast-box:session:held-event-error',
        sessionId,
        eventType,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // -- Stop reconciliation (P0 contract section 7) ----------------------------

  /** The device advertises `protocol.cmd_dedupe` (live flags, else stored). */
  private async supportsCmdDedupe(
    deviceId: string,
    known?: unknown
  ): Promise<boolean> {
    const live = this.connectionTracker.getProtocol?.(deviceId);
    if (live !== undefined) return hasProtocolFlag(live, 'cmd_dedupe');
    try {
      const device =
        (known as { capabilities?: unknown } | null | undefined) ??
        (await this.deviceManager.getDevice(deviceId));
      const stored = (
        device?.capabilities as
          | { protocol?: Record<string, number> }
          | undefined
      )?.protocol;
      return hasProtocolFlag(stored, 'cmd_dedupe');
    } catch {
      return false;
    }
  }

  /**
   * The device (cmd_dedupe) reports `sessionId` as the session it is
   * capturing. A `stopping` one gets stop again on the backoff; a `failed`
   * one is adopted back to `recording` when it started less than 6 h ago
   * (a start acked after its timeout, a loss the device recovered from), and
   * otherwise stopped.
   */
  private async reconcileActiveOnDevice(
    deviceId: string,
    sessionId: string,
    now: number
  ): Promise<void> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session || session.deviceId !== deviceId) return;

    if (session.status === 'stopping') {
      this.maybeResendStop(session, now);
      return;
    }
    if (session.status !== 'failed') {
      this.stopResends.delete(session.id);
      return;
    }

    const startedAt = (session.startedAt ?? session.createdAt)?.getTime?.();
    const young =
      typeof startedAt === 'number' &&
      Number.isFinite(startedAt) &&
      now - startedAt < ADOPT_MAX_AGE_MS;
    // Two in-flight sessions on one record would overwrite each other's
    // capture: then the device is told to stop instead.
    const rivals = young
      ? (
          (await this.sessionModel.list({
            civicpressSessionId: session.civicpressSessionId,
          })) ?? []
        ).filter(
          (s) =>
            s.id !== session.id && IN_FLIGHT_SESSION_STATUSES.includes(s.status)
        )
      : [];
    if (young && !session.metadata?.abandoned && rivals.length === 0) {
      await this.adoptSession(session, now);
      return;
    }
    this.maybeResendStop(session, now);
  }

  /** A failed session the device is in fact recording: back to `recording`. */
  private async adoptSession(
    session: BroadcastSession,
    now: number
  ): Promise<void> {
    const at = new Date(now).toISOString();
    // Re-read under the shared session lock: the copy we decided on was read
    // before an awaited list(), and a status report may have written since.
    const adopted = await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      if (!fresh || fresh.status !== 'failed' || fresh.metadata?.abandoned) {
        return false;
      }
      await this.sessionModel.update(session.id, {
        status: 'recording',
        error: '',
        ...(fresh.startedAt ? {} : { startedAt: fresh.createdAt }),
        metadata: { ...(fresh.metadata ?? {}), adoptedAt: at },
      });
      return true;
    });
    if (!adopted) return;
    this.stopResends.delete(session.id);
    this.missingOnDeviceSince.delete(session.id);
    this.connectionTracker.updateDeviceState(session.deviceId, {
      status: 'recording',
      activeSessionId: session.id,
    });
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.adopted',
      eventData: { sessionId: session.id, previousError: session.error },
    });
    coreWarn('Device is recording a session marked failed: adopted it back', {
      operation: 'broadcast-box:session:adopted',
      sessionId: session.id,
      deviceId: session.deviceId,
      previousError: session.error,
    });
  }

  /**
   * Re-send stop if the backoff since the last send has elapsed, or at once
   * on a new connection when the device has not acknowledged the last one.
   */
  private maybeResendStop(session: BroadcastSession, now: number): void {
    let state = this.stopResends.get(session.id);
    if (!state) {
      const persisted = session.metadata?.stopResend;
      const last =
        (persisted?.lastSentAt ? Date.parse(persisted.lastSentAt) : NaN) ||
        session.stoppedAt?.getTime() ||
        // A failed session was never stopped by us: the first stop goes now.
        now - STOP_RESEND_MAX_MS;
      state = {
        count: persisted?.count ?? 0,
        lastSentAt: last,
        unheard:
          !!persisted?.lastResult && persisted.lastResult !== 'acknowledged',
      };
      this.stopResends.set(session.id, state);
    }
    if (state.inFlight) return;
    const clientId = this.connectionTracker.getCurrentClientId?.(
      session.deviceId
    );
    const reconnected =
      state.unheard && clientId !== undefined && clientId !== state.clientId;
    if (!reconnected && now - state.lastSentAt < stopResendDelay(state.count)) {
      return;
    }
    const entry = state;
    entry.inFlight = this.resendStop(session, 'still-capturing', now).finally(
      () => {
        entry.inFlight = undefined;
      }
    );
  }

  /** Resolves when every stop re-send started by a report has finished. */
  async settleStopResends(): Promise<void> {
    await Promise.all(
      [...this.stopResends.values()].map((s) => s.inFlight ?? undefined)
    );
  }

  /**
   * Send stop_session again for `session` and record it. Never throws: a
   * re-send is best effort and the next report or press tries again.
   */
  private async resendStop(
    session: BroadcastSession,
    reason: 'operator' | 'still-capturing',
    now: number = Date.now()
  ): Promise<void> {
    if (!this.deviceCommandService) return;
    const state = this.stopResends.get(session.id) ?? {
      count: session.metadata?.stopResend?.count ?? 0,
      lastSentAt: now,
    };
    state.count += 1;
    state.lastSentAt = now;
    state.clientId = this.connectionTracker.getCurrentClientId?.(
      session.deviceId
    );
    this.stopResends.set(session.id, state);

    let lastResult = 'sent';
    try {
      const result = await this.deviceCommandService.executeCommand({
        deviceId: session.deviceId,
        action: 'stop_session',
        payload: { sessionId: session.id },
        source: { type: 'api' },
      });
      lastResult = stopAnswer(result);
      if (
        result?.success ||
        STOP_NOT_RUNNING.includes(result?.errorCode ?? '')
      ) {
        await this.closeStopNotice(session);
      }
    } catch (error) {
      lastResult = error instanceof Error ? error.message : String(error);
    }
    lastResult = lastResult.slice(0, 200);
    state.unheard = lastResult !== 'acknowledged';

    try {
      await withSessionLock(session.id, async () => {
        const fresh = await this.sessionModel.getById(session.id);
        if (!fresh) return;
        await this.sessionModel.update(session.id, {
          metadata: {
            ...(fresh.metadata ?? {}),
            stopResend: {
              count: state.count,
              lastSentAt: new Date(state.lastSentAt).toISOString(),
              lastResult,
            },
          },
        });
      });
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId: session.deviceId,
        eventType: 'session.stop_resent',
        eventData: {
          sessionId: session.id,
          reason,
          count: state.count,
          result: lastResult,
        },
      });
    } catch (error) {
      coreWarn('Could not record a stop re-send', {
        operation: 'broadcast-box:session:stop-resend-record-error',
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    coreWarn('Stop re-sent: the device still reports the session active', {
      operation: 'broadcast-box:session:stop-resent',
      sessionId: session.id,
      deviceId: session.deviceId,
      reason,
      count: state.count,
      result: lastResult,
    });
  }

  /** The device has stopped: a stop it had not confirmed is no news any more. */
  private async closeStopNotice(session: BroadcastSession): Promise<void> {
    if (!session.metadata?.stopResend || this.stopNoticeClosed.has(session.id))
      return;
    this.stopNoticeClosed.add(session.id);
    await this.alerts?.dismissKey?.(stopNotReceivedKey(session.id));
  }

  // -- Stuck `stopping` sweep + abandon (contract section 7) -------------------

  /**
   * Alert on `stopping` sessions of cmd_dedupe devices that have had no
   * device report for STUCK_STOPPING_MS: the device does not hold the
   * session, has not reported its recording, and nothing arrived. Raised once
   * per session (`metadata.stuckStoppingAlert`); the operator may then
   * abandon it. Returns the alerts raised.
   */
  async sweepStuckStopping(now: number = Date.now()): Promise<number> {
    if (this.stuckSweeping) return 0;
    this.stuckSweeping = true;
    let raised = 0;
    const dedupeCache = new Map<string, boolean>();
    try {
      let stopping: BroadcastSession[] = [];
      try {
        stopping = await this.sessionModel.list({ status: 'stopping' });
      } catch (error) {
        coreWarn('Stuck-stopping sweep could not list sessions', {
          operation: 'broadcast-box:session:stuck-sweep-list-error',
          error: error instanceof Error ? error.message : String(error),
        });
        return 0;
      }
      for (const session of stopping) {
        try {
          if (session.metadata?.stuckStoppingAlert) continue;
          let dedupe = dedupeCache.get(session.deviceId);
          if (dedupe === undefined) {
            dedupe = await this.supportsCmdDedupe(session.deviceId);
            dedupeCache.set(session.deviceId, dedupe);
          }
          if (!dedupe) continue;
          const last = this.lastDeviceReportAt(session);
          if (last === null || now - last <= STUCK_STOPPING_MS) continue;
          // Its recording arrived and waits only for the link (P1-G), which
          // has its own retry and alert.
          if (await this.hasStoredRecording(session.id)) continue;
          if (await this.alertStuckStopping(session, now, last)) raised++;
        } catch (error) {
          coreWarn('Stuck-stopping sweep failed for a session', {
            operation: 'broadcast-box:session:stuck-sweep-session-error',
            sessionId: session.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.stuckSweeping = false;
    }
    return raised;
  }

  /**
   * True when an upload of this session is stored (`complete`) AND the link
   * reconciler (P1-G) is tracking its link (`link_status = 'pending'`): the
   * session is `stopping` only until that retry links it, and the
   * reconciler alerts on repeated failure itself. An untracked row (pre-P1,
   * or the reconciler switched off) or a permanently failed link is NOT
   * skipped, so the sweeps still alert. Unknown counts as false.
   */
  private async hasStoredRecording(sessionId: string): Promise<boolean> {
    try {
      const rows = await this.db
        .getAdapter()
        .query(
          `SELECT 1 AS found FROM broadcast_uploads WHERE session_id = ? AND status = 'complete' AND link_status = 'pending' LIMIT 1`,
          [sessionId]
        );
      return Array.isArray(rows) && rows.length > 0;
    } catch {
      return false;
    }
  }

  /** The latest time the device said anything about this session. */
  private lastDeviceReportAt(session: BroadcastSession): number | null {
    const times = [
      session.stoppedAt?.getTime(),
      this.lastActiveReport.get(session.id),
      session.metadata?.deviceRecording?.receivedAt
        ? Date.parse(session.metadata.deviceRecording.receivedAt)
        : undefined,
    ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
    return times.length ? Math.max(...times) : null;
  }

  private async alertStuckStopping(
    session: BroadcastSession,
    now: number,
    last: number
  ): Promise<boolean> {
    if (!this.alerts) return false;
    const hours = Math.floor((now - last) / 3_600_000);
    const title = session.metadata?.title
      ? `"${session.metadata.title}"`
      : `session ${session.civicpressSessionId || session.id}`;
    const id = await this.alerts.raise({
      title: `Stopped recording has not arrived: ${title}`,
      body:
        `This recording was stopped, but for ${hours} h the device has not ` +
        `reported it and nothing has been uploaded. If the device is gone or ` +
        `the recording is lost, abandon the session from the Broadcast Box ` +
        `page (any file that still arrives is kept).`,
      data: {
        sessionId: session.id,
        civicpressSessionId: session.civicpressSessionId,
        deviceId: session.deviceId,
        lastReportAt: new Date(last).toISOString(),
        hours,
      },
      dedupeKey: stuckStoppingKey(session.id),
      severity: 'warning',
    });
    if (id === null) return false; // retried next sweep
    await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      if (!fresh) return;
      await this.sessionModel.update(session.id, {
        metadata: {
          ...(fresh.metadata ?? {}),
          stuckStoppingAlert: { at: new Date(now).toISOString() },
        },
      });
    });
    coreWarn('Stopping session has had no device report', {
      operation: 'broadcast-box:session:stuck-stopping',
      sessionId: session.id,
      deviceId: session.deviceId,
      hours,
    });
    return true;
  }

  /** Run the stuck-stopping sweep on a timer (unref'd). */
  startStuckStoppingSweep(
    intervalMs: number = STUCK_STOPPING_SWEEP_MS,
    bootDelayMs = 60_000
  ): void {
    this.stopStuckStoppingSweep();
    const run = () => {
      this.sweepStuckStopping().catch((error) => {
        coreWarn('Stuck-stopping sweep failed', {
          operation: 'broadcast-box:session:stuck-sweep-error',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    this.stuckSweepBootTimer = setTimeout(run, bootDelayMs);
    this.stuckSweepBootTimer.unref?.();
    this.stuckSweepTimer = setInterval(run, intervalMs);
    this.stuckSweepTimer.unref?.();
  }

  stopStuckStoppingSweep(): void {
    if (this.stuckSweepBootTimer) clearTimeout(this.stuckSweepBootTimer);
    if (this.stuckSweepTimer) clearInterval(this.stuckSweepTimer);
    this.stuckSweepBootTimer = undefined;
    this.stuckSweepTimer = undefined;
  }

  /**
   * The operator gives up on a stopped session whose recording never
   * arrived: it becomes `failed`. Nothing is deleted — a recording that still
   * arrives is linked as usual (finalize does not look at the status). Only
   * from a stopped-not-arrived status; no device command is sent.
   */
  async abandonSession(
    sessionId: string,
    actor: string
  ): Promise<BroadcastSession> {
    const at = new Date().toISOString();
    const { session, updated } = await withSessionLock(sessionId, async () => {
      const session = await this.sessionModel.getById(sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (!ABANDONABLE_STATUSES.includes(session.status)) {
        throw new Error(
          `Session ${sessionId} cannot be abandoned: its status is ${session.status}`
        );
      }
      const updated = await this.sessionModel.update(sessionId, {
        status: 'failed',
        error: 'Abandoned by an operator: the recording did not arrive',
        metadata: {
          ...(session.metadata ?? {}),
          abandoned: { at, by: actor, previousStatus: session.status },
        },
      });
      return { session, updated };
    });
    this.stopResends.delete(sessionId);
    this.uploadAbsentSince.delete(sessionId);
    this.lastActiveReport.delete(sessionId);
    const cs = this.connectionTracker.getConnectionState(session.deviceId);
    if (cs?.state?.activeSessionId === sessionId) {
      this.connectionTracker.updateDeviceState(session.deviceId, {
        status: 'idle',
        activeSessionId: undefined,
      });
    }
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.abandoned',
      eventData: { sessionId, by: actor, previousStatus: session.status },
    });
    coreWarn('Session abandoned by an operator', {
      operation: 'broadcast-box:session:abandoned',
      sessionId,
      deviceId: session.deviceId,
      by: actor,
      previousStatus: session.status,
    });
    return updated;
  }

  /**
   * A stopped session waits at `stopping` for the device to deliver its
   * recording. If the device no longer holds the session and has nothing
   * queued or uploading, that recording is not on its way (the device
   * restarted, or its upload failed for good) and the page would say
   * "finishing" for ever. Flag it — `metadata.uploadMissing` — so the
   * operator is told; the session is NOT failed, because the file may still
   * be on the device and a late upload must still be accepted. Appliances
   * that do not report their upload queue are left alone.
   */
  private async reconcileStoppedSessions(
    deviceId: string,
    report: {
      sessionId?: string | null;
      uploadsPending?: number | null;
      pendingRecordings?: PendingRecording[] | null;
      heldSessionId?: string | null;
    },
    now: number
  ): Promise<void> {
    const pending = Array.isArray(report.pendingRecordings)
      ? report.pendingRecordings
      : null;
    if (pending === null && typeof report.uploadsPending !== 'number') return;
    const stopping = await this.sessionModel.list({
      deviceId,
      status: 'stopping',
    });
    for (const session of stopping) {
      if (
        report.sessionId !== session.id &&
        report.heldSessionId !== session.id
      ) {
        await this.closeStopNotice(session);
      }
      const onItsWay =
        report.sessionId === session.id ||
        report.heldSessionId === session.id ||
        (pending
          ? pending.some((row) => isPendingFor(row, session))
          : (report.uploadsPending ?? 0) > 0);
      const flagged = session.metadata?.uploadMissing;
      if (onItsWay) {
        this.uploadAbsentSince.delete(session.id);
        if (flagged) {
          const { uploadMissing: _cleared, ...metadata } =
            session.metadata ?? {};
          await this.sessionModel.update(session.id, { metadata });
        }
        continue;
      }
      if (flagged) {
        // Flagged earlier; the device also said it never started: done.
        if (startNeverCaptured(session)) {
          await this.failNeverStarted(session);
        }
        continue;
      }
      if (await this.hasStoredRecording(session.id)) continue; // P1-G
      const firstSeen = this.uploadAbsentSince.get(session.id);
      if (firstSeen === undefined) {
        this.uploadAbsentSince.set(session.id, now);
        continue;
      }
      if (now - firstSeen < UPLOAD_MISSING_GRACE_MS) continue;

      this.uploadAbsentSince.delete(session.id);
      if (startNeverCaptured(session)) {
        // Nothing is coming AND the device reported the capture never
        // started: say so (failed) instead of "finishing" for ever.
        await this.failNeverStarted(session);
        continue;
      }
      await this.sessionModel.update(session.id, {
        metadata: {
          ...session.metadata,
          uploadMissing: { since: new Date(firstSeen).toISOString() },
        },
      });
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId: session.deviceId,
        eventType: 'session.upload_missing',
        eventData: { sessionId: session.id },
      });
      coreWarn('Stopped session: the device has no recording left to send', {
        operation: 'broadcast-box:session:upload-missing',
        sessionId: session.id,
      });
    }
  }

  /**
   * Compare what the device says about public / in camera with our record.
   *
   * Our record moves only on a device ack, so the two should always agree;
   * if they do not (an appliance restart mid-session, a switch made by other
   * means), the operator is looking at the wrong state. The device is what
   * records, so we flag the disagreement rather than "correct" either side.
   * One exception: "in camera" that was asked for and not confirmed. A report
   * of it is that confirmation.
   * Older appliances do not report visibility: then there is nothing to say.
   */
  private async reconcileVisibility(
    session: BroadcastSession,
    reported: string | null | undefined,
    now: number,
    streaming = false
  ): Promise<void> {
    if (reported !== 'public' && reported !== 'in_camera') return;
    const open = openClose(session.metadata);
    if (reported === 'in_camera' && open && !open.confirmedAt) {
      await this.confirmCloseFromReport(session, now, streaming);
      return;
    }
    // A switch kept for a resume that could not be applied is what the
    // operator asked for: compare with it, so the disagreement stays flagged.
    const recorded =
      session.metadata?.visibilityPendingResume?.visibility ??
      session.metadata?.visibility?.current ??
      'public';
    const flagged = session.metadata?.visibilityMismatch;

    if (reported === recorded) {
      this.visibilityDisagreesSince.delete(session.id);
      // A return that failed: shown until the next switch.
      if (flagged?.returnNotApplied && reported === 'in_camera') return;
      if (flagged) {
        await withSessionLock(session.id, async () => {
          const fresh =
            (await this.sessionModel.getById(session.id)) ?? session;
          const { visibilityMismatch: _cleared, ...metadata } =
            fresh.metadata ?? {};
          await this.sessionModel.update(session.id, { metadata });
        });
      }
      return;
    }

    if (flagged?.deviceReports === reported) return;
    const firstSeen = this.visibilityDisagreesSince.get(session.id);
    if (firstSeen === undefined) {
      this.visibilityDisagreesSince.set(session.id, now);
      return;
    }
    if (now - firstSeen < DEVICE_LOSS_GRACE_MS) return;

    await withSessionLock(session.id, async () => {
      const fresh = (await this.sessionModel.getById(session.id)) ?? session;
      await this.sessionModel.update(session.id, {
        metadata: {
          ...fresh.metadata,
          visibilityMismatch: {
            deviceReports: reported,
            since: new Date(firstSeen).toISOString(),
          },
        },
      });
    });
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.visibility_mismatch',
      eventData: { sessionId: session.id, recorded, deviceReports: reported },
    });
    coreWarn('Device reports a different visibility than recorded', {
      operation: 'broadcast-box:session:visibility-mismatch',
      sessionId: session.id,
      recorded,
      deviceReports: reported,
    });
  }

  /**
   * The device reports in camera after a press it had not confirmed: our
   * record follows. The time since the press stays closed.
   */
  private async confirmCloseFromReport(
    session: BroadcastSession,
    now: number,
    streaming: boolean
  ): Promise<void> {
    const at = new Date(now).toISOString();
    const confirmed = await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      const open = openClose(fresh?.metadata);
      if (!fresh || !open || open.confirmedAt) return false;
      const { visibilityMismatch: _agrees, ...kept } = fresh.metadata!;
      const metadata = settleClosePress(kept, 'in_camera', at);
      if (metadata.visibility?.current !== 'in_camera') {
        metadata.visibility = {
          current: 'in_camera',
          changedAt: at,
          transitions: [
            ...(metadata.visibility?.transitions ?? []),
            { visibility: 'in_camera', at },
          ],
        };
      }
      if (streaming && !metadata.broadcastEnding) {
        metadata.broadcastEnding = { since: at };
        this.watchEndingBroadcast(fresh, metadata.broadcastEnding);
      }
      await this.sessionModel.update(session.id, { metadata });
      return true;
    });
    if (!confirmed) return;
    this.visibilityDisagreesSince.delete(session.id);
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.visibility_changed',
      eventData: {
        sessionId: session.id,
        visibility: 'in_camera',
        source: 'device-report',
      },
    });
  }

  /**
   * A stopped session whose capture never started on the device (it sent
   * `capture.alert start_failed`) and that has nothing left to send: failed,
   * with the reason. The operator already got the "could not start" alert.
   * A late upload is still accepted (handleSessionComplete ignores status).
   */
  private async failNeverStarted(session: BroadcastSession): Promise<void> {
    const failed = await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      if (!fresh || fresh.status !== 'stopping') return false;
      if (await this.hasStoredRecording(fresh.id)) return false;
      // Not handleSessionFailed: that also marks the device idle, and the
      // device may already be recording the next session.
      const { uploadMissing: _cleared, ...metadata } = fresh.metadata ?? {};
      await this.sessionModel.update(fresh.id, {
        status: 'failed',
        error: NEVER_STARTED_ON_DEVICE,
        metadata,
      });
      return true;
    });
    if (!failed) return;
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.never_started',
      eventData: { sessionId: session.id },
    });
    coreWarn('Stopped session: the device never started capturing it', {
      operation: 'broadcast-box:session:never-started',
      sessionId: session.id,
    });
  }

  /**
   * A `recording` session the device reported `start_failed` for and no
   * longer holds: failed at once with the device's reason, instead of
   * "recording" for DEVICE_LOSS_GRACE_MS and then "interrupted". Returns
   * whether it was failed. A session with a stored recording is left to
   * the normal path.
   */
  private async failStartFailedOnDevice(
    session: BroadcastSession
  ): Promise<boolean> {
    const alert = [...(session.metadata?.captureAlerts ?? [])]
      .reverse()
      .find((a) => a?.kind === 'start_failed');
    // A start that failed and then captured after all is not "never started".
    if (!alert || !startNeverCaptured(session)) return false;
    const failed = await withSessionLock(session.id, async () => {
      const fresh = await this.sessionModel.getById(session.id);
      if (!fresh || fresh.status !== 'recording') return false;
      if (await this.hasStoredRecording(fresh.id)) return false;
      return true;
    });
    if (!failed) return false;
    this.missingOnDeviceSince.delete(session.id);
    this.visibilityDisagreesSince.delete(session.id);
    const detail = (alert.detail ?? '').trim().slice(0, 300);
    await this.handleSessionFailed(
      session.id,
      detail
        ? `${NEVER_STARTED_ON_DEVICE} Device: ${detail}`
        : NEVER_STARTED_ON_DEVICE
    );
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.never_started',
      eventData: { sessionId: session.id },
    });
    return true;
  }

  /** Mark a session the device has lost as failed, and record why. */
  private async markInterruptedOnDevice(
    session: BroadcastSession
  ): Promise<void> {
    this.missingOnDeviceSince.delete(session.id);
    this.visibilityDisagreesSince.delete(session.id);
    await this.handleSessionFailed(session.id, INTERRUPTED_ON_DEVICE);
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.interrupted',
      eventData: { sessionId: session.id },
    });
  }

  /**
   * Get session by ID
   */
  async getSession(sessionId: string): Promise<BroadcastSession | null> {
    return this.sessionModel.getById(sessionId);
  }

  /**
   * Get session by CivicPress session ID
   */
  async getSessionByCivicPressId(
    civicpressSessionId: string
  ): Promise<BroadcastSession | null> {
    return this.sessionModel.getByCivicPressSessionId(civicpressSessionId);
  }

  /**
   * List sessions with filters
   */
  async listSessions(filters?: {
    deviceId?: string;
    civicpressSessionId?: string;
    status?: SessionStatus;
    limit?: number;
    offset?: number;
  }): Promise<BroadcastSession[]> {
    return this.sessionModel.list(filters);
  }

  /**
   * Delete a broadcast session (removes from list; clears device state if it was this session)
   */
  async deleteSession(sessionId: string): Promise<void> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const connectionState = this.connectionTracker.getConnectionState(
      session.deviceId
    );
    if (connectionState?.state?.activeSessionId === sessionId) {
      this.connectionTracker.updateDeviceState(session.deviceId, {
        status: 'idle',
        activeSessionId: undefined,
      });
    }
    await this.sessionModel.delete(sessionId);
  }

  /**
   * Mark a recording session `complete` once its A/V upload has finalized. Wired to
   * the `broadcast-box:recording:complete` hook (via the workflow triggers), this is
   * what truthfully moves a session out of `stopping` (see stopSession + the
   * broadcast-box-009 FSM fix). Idempotent + tolerant of an unknown/cleaned-up session.
   */
  async handleSessionComplete(sessionId: string): Promise<void> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session || session.status === 'complete') {
      return;
    }

    await this.sessionModel.update(sessionId, {
      status: 'complete',
      completedAt: new Date(),
    });
    await this.closeStopNotice(session);

    this.connectionTracker.updateDeviceState(session.deviceId, {
      status: 'idle',
      activeSessionId: undefined,
    });

    coreInfo('Session completed', {
      operation: 'broadcast-box:session:completed',
      sessionId: session.id,
      deviceId: session.deviceId,
    });
  }

  /**
   * Link uploaded file to session record
   */
  async linkFileToSession(
    sessionId: string,
    storageFileId: string,
    // P1-F: the upload was flagged `recovered` (finalised after a device
    // crash) — copied as `recording_recovered: true`.
    options: { recovered?: boolean } = {}
  ): Promise<void> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    // Get session record
    const sessionRecord = await this.recordManager.getRecord(
      session.civicpressSessionId
    );
    if (!sessionRecord) {
      throw new Error(
        `Session record not found: ${session.civicpressSessionId}`
      );
    }

    // FA-BB-002 fail-closed: the uploaded file is the RAW original (private
    // recordings_raw folder) and may contain in-camera content, so it is NOT
    // attached to the public record here. The redaction worker appends the
    // public 'Recording' attached_files entry at `capture.public_file` only
    // after post-encode verification. This write latches
    // `redaction_status: 'pending'` so the worker picks the session up.
    //
    // mergeCapture (FA-BB-002 E) field-merges onto any existing capture (the
    // device's `session.manifest` may have already written segments/timing —
    // see applySessionManifest) under the capture lock, so a racing writer's
    // fields are never clobbered. The capture block is also what the
    // transcription service (W2) scans for — `capture.av_file` present and no
    // `transcript_status`. Precondition = idempotency: the raw is linked
    // exactly once per file.
    const patch: Record<string, unknown> = {
      device: session.deviceId,
      av_file: storageFileId,
      redaction_status: 'pending',
      // Re-audit (FA-BB-002 invariant): a new av_file means the previously
      // published public variant no longer corresponds to the current
      // recording. Clear it (and the retry counter) so nothing public is
      // served until the worker verifies a redacted variant of THIS file —
      // otherwise a re-recorded session kept serving the OLD recording.
      public_file: null,
      redaction_attempts: 0,
      ...(options.recovered ? { recording_recovered: true } : {}),
    };
    const shared = (
      (await this.sessionModel.list({
        civicpressSessionId: session.civicpressSessionId,
      })) ?? []
    ).some((s) => s.id !== session.id);
    let withdrawn: Withdrawn | null = null;
    const merged = await this.recordManager.mergeCapture(
      session.civicpressSessionId,
      patch,
      {
        id: 1, // System user
        username: 'system',
        role: 'admin',
      } as any,
      {
        // What was made from the earlier recording stays public, and is kept
        // under that recording so that a later manifest still finds it. What
        // is not known to leave its closed parts out goes offline now.
        precondition: (existing, current) => {
          if (existing.av_file === storageFileId) return false;
          const metadata = ofCurrentRecording(
            existing,
            metadataOf(current as unknown as Record<string, unknown>)
          );
          if (needsWithdrawal(existing, metadata)) {
            withdrawn = {
              capture: existing,
              files: generatedFiles(existing, metadata),
              minutes: minutesAfterWithdrawal(metadata),
              reviewed: reviewedTranscript(metadata),
              earlierRecording: true,
            };
          }
          Object.assign(
            patch,
            withdrawn
              ? forRecording(
                  storageFileId,
                  { ...existing, public_file: null },
                  shared,
                  {}
                )
              : forRecording(storageFileId, existing, shared, metadata)
          );
          return true;
        },
        removeAttachedFileIds: (existing) =>
          withdrawn && fileId(existing.public_file)
            ? [existing.public_file as string]
            : [],
        patchMetadata: (current) =>
          withdrawn &&
          ofCurrentRecording(withdrawn.capture, current) === current
            ? withdrawnTranscript(current, withdrawn.capture.segments)
            : {},
      }
    );
    if (withdrawn) {
      await this.finishWithdrawal(
        session.civicpressSessionId,
        sessionRecord.title,
        withdrawn
      );
    }

    // `merged` is false when the record already pointed at this file: a
    // retried link (P1-G) whose earlier attempt stopped after the record
    // write still has to finish the session metadata.
    const linkedFileId = (
      session.metadata as { recording?: { fileId?: string } } | undefined
    )?.recording?.fileId;
    if (merged || linkedFileId !== storageFileId) {
      // Update session metadata with media reference (the raw — private;
      // serving it requires storage:read_private)
      // Read again: the manifest may have been applied meanwhile.
      await withSessionLock(sessionId, async () => {
        const fresh = (await this.sessionModel.getById(sessionId)) ?? session;
        const { nothingRecorded: _there, ...known } = fresh.metadata ?? {};
        const metadata = {
          ...known,
          recording: {
            fileId: storageFileId,
            filePath: `/api/v1/storage/files/${storageFileId}`,
          },
          ...(options.recovered ? { recording_recovered: true } : {}),
        };
        await this.sessionModel.update(sessionId, { metadata });
      });

      coreInfo('File linked to session record', {
        operation: 'broadcast-box:session:file-linked',
        sessionId: session.id,
        civicpressSessionId: session.civicpressSessionId,
        storageFileId,
      });
    }
  }

  /**
   * Apply a device `session.manifest` to its CivicPress session record.
   *
   * The manifest binds the recording to the session and — crucially —
   * carries the segment-level visibility (`capture.segments`) the transcription
   * worker uses to exclude in-camera portions. `session_id` is the CivicPress
   * session record id (the same id pushed to the device via the schedule).
   *
   * We MERGE onto any existing capture block (the A/V upload finalize writes
   * `device` + `av_file` independently — see linkFileToSession) since the
   * records write path shallow-merges `metadata` per key.
   *
   * The closed periods of the meeting (`capture.gaps` on the record) are
   * written after that, at every delivery, a repeated one too: one that was
   * interrupted in between is completed by the next.
   */
  async applySessionManifest(
    civicpressSessionId: string,
    capture: ManifestCapture,
    /**
     * P1 contract section 5 (idempotent apply). `contentDigest`: the
     * server's own digest of the capture block (manifestContentDigest);
     * `digest`: the one the device sent, echoed in its ack. Without options
     * the manifest is applied exactly as before (no digest bookkeeping).
     */
    options?: ManifestApplyOptions
  ): Promise<ManifestApplyResult> {
    if (capture.nothing_recorded === true && !fileId(capture.av_file)) {
      return this.applyNothingRecorded(civicpressSessionId, capture, options);
    }
    // Reading the sessions may fail: then the manifest is not applied and the
    // device sends it again.
    const sessions =
      (await this.sessionModel.list({ civicpressSessionId })) ?? [];
    const named = fileId(capture.device_session_id);
    const ofRecording = await this.sessionsOfRecording(
      sessions,
      fileId(capture.av_file)
    );
    const owners = named
      ? sessions.filter(
          (s) =>
            s.id === named &&
            (!options?.deviceId || s.deviceId === options.deviceId)
        )
      : ofRecording;
    const result = await this.applyCaptureBlock(
      civicpressSessionId,
      capture,
      options,
      sessions,
      ofRecording,
      owners.length === 1 ? owners[0] : undefined
    );
    await this.storeClosedGaps(civicpressSessionId, capture, owners);
    return result;
  }

  private async applyCaptureBlock(
    civicpressSessionId: string,
    capture: ManifestCapture,
    options: ManifestApplyOptions | undefined,
    sessions: BroadcastSession[],
    /** The session of this recording, or every session it may be of. */
    ofRecording: BroadcastSession[],
    /** The session the listed closed periods belong to, when known. */
    owner: BroadcastSession | undefined
  ): Promise<ManifestApplyResult> {
    const record = await this.recordManager.getRecord(civicpressSessionId);
    if (!record) {
      throw new SessionRecordNotFoundError(civicpressSessionId);
    }

    // Overlay: only keys the manifest actually provided, field-merged onto the
    // existing capture under the capture lock (mergeCapture, FA-BB-002 E) so a
    // racing finalize/redaction write is never clobbered.
    // FA-BB-013: `capture.av_file` is deliberately NOT overlaid — it is written
    // only by upload-finalize (linkFileToSession), which binds it to the bytes
    // that were actually uploaded. A manifest that could repoint av_file would
    // let a device swap which file the transcription/redaction pipeline treats
    // as the session recording.
    const overlay: Record<string, unknown> = {};
    if (capture.device !== undefined) overlay.device = capture.device;
    if (capture.started_at !== undefined)
      overlay.started_at = capture.started_at;
    if (capture.ended_at !== undefined) overlay.ended_at = capture.ended_at;
    if (capture.duration_s !== undefined)
      overlay.duration_s = capture.duration_s;
    if (capture.segments !== undefined) overlay.segments = capture.segments;
    // Which recording the segments describe. The device names it; it never
    // changes the record's own `av_file` (above).
    const named = fileId(capture.av_file);
    if (capture.segments !== undefined) {
      overlay.segments_av_file =
        named ?? (sessions.length > 1 ? UNNAMED_RECORDING : null);
    }
    const gaps = deviceGaps(capture.gaps);
    const mine =
      owner ?? (ofRecording.length === 1 ? ofRecording[0] : undefined);
    const unclear = closedPartUnclear(overlay, gaps, mine, ofRecording);
    // No position can be relied on: nothing is published from this.
    if (unclear) overlay.segments = [];
    const closedOnRequest = closeOnRequest(overlay, ofRecording, gaps, owner);

    const systemUser = {
      id: 1,
      username: 'system',
      role: 'admin',
    } as any;

    if (!options) {
      await this.recordManager.mergeCapture(
        civicpressSessionId,
        overlay,
        systemUser
      );
      coreInfo('Session manifest applied to record', {
        operation: 'broadcast-box:session:manifest-applied',
        civicpressSessionId,
        segments: capture.segments?.length ?? 0,
      });
      await this.alertClosedOnRequest(
        civicpressSessionId,
        closedOnRequest,
        overlay
      );
      await this.alertClosedPartUnclear(record, unclear);
      return {
        status: 'applied',
        changedAfterRedaction: false,
        rearmed: false,
      };
    }

    const digest = options.digest ?? options.contentDigest;
    overlay.manifest_digest = digest;
    overlay.manifest_content_digest = options.contentDigest;
    overlay.manifest_applied_at = new Date().toISOString();

    // Decided INSIDE the capture lock, against the capture as it is now
    // (mergeCapture runs the precondition there and merges `overlay` after
    // it, so the additions below are written in the same update).
    let duplicate = false;
    let changedAfterRedaction = false;
    let rearmed = false;
    let previousDigest: string | null = null;
    // Something public shows time this manifest hides: it goes offline.
    let reopened = false;
    let withdrawn: Withdrawn | null = null;
    // The manifest is of another recording than the record's current one.
    let ofOther = false;
    const removeAttached: string[] = [];
    // The segments that decide what a withdrawn transcript hides.
    let hiding: unknown;
    let latest: Record<string, unknown> = {};
    await this.recordManager.mergeCapture(
      civicpressSessionId,
      overlay,
      systemUser,
      {
        precondition: (existing, current) => {
          const metadata = metadataOf(
            current as unknown as Record<string, unknown> | undefined
          );
          latest = existing;
          const linked = fileId(existing.av_file);
          const others = otherRecordings(existing);
          if (named && linked && named !== linked) {
            ofOther = true;
            const {
              public_file: made,
              published_by_hand_at: byHandAt,
              ...before
            } = others[named] ?? {};
            if (before.manifest_content_digest === options.contentDigest) {
              duplicate = true;
              return false;
            }
            // Nothing here describes the current recording. It is kept for
            // its own, and hides what was made public from that one.
            const declared = declarationOf(overlay);
            const files: string[] = [];
            const vouched = byHandAt ? { all_public: true } : {};
            if (
              fileId(made) &&
              hidesShownTime(
                { ...before, ...vouched },
                { ...declared, ...vouched }
              )
            ) {
              files.push(made as string);
              removeAttached.push(made as string);
            }
            reopened =
              (fileId(existing.transcript_av_file) ?? named) === named &&
              transcriptShowsHiddenTime(declared, metadata);
            if (reopened) files.push(...generatedFiles({}, metadata));
            if (reopened || removeAttached.length > 0) {
              withdrawn = {
                capture: { av_file: named },
                files,
                minutes: reopened
                  ? minutesAfterWithdrawal(metadata)
                  : undefined,
                reviewed: reopened && reviewedTranscript(metadata),
                earlierRecording: true,
              };
            }
            for (const key of Object.keys(overlay)) delete overlay[key];
            others[named] = {
              ...declared,
              ...(made && removeAttached.length === 0
                ? {
                    public_file: made,
                    ...(byHandAt ? { published_by_hand_at: byHandAt } : {}),
                  }
                : {}),
            };
            overlay.other_recordings = others;
            hiding = declared.segments;
            return true;
          }
          if (
            named &&
            fileId(existing.segments_av_file) &&
            existing.segments_av_file !== named
          ) {
            keepDeclaration(existing, others);
            overlay.other_recordings = others;
          }
          const stored = existing.manifest_content_digest;
          previousDigest =
            typeof existing.manifest_digest === 'string'
              ? existing.manifest_digest
              : null;
          if (stored === options.contentDigest) {
            duplicate = true;
            return false;
          }
          // What is public goes offline, whoever published it, when this
          // manifest hides time it shows (or cannot be read), or when it is
          // not known to leave the closed parts out. A manual publish counts
          // for time nobody declared; a Retry since then does not change what
          // it made. The same description again changes nothing. A transcript
          // of an earlier recording is not this manifest's concern.
          const own = ofCurrentRecording(existing, metadata);
          const byHand = publishedByHand(existing);
          const vouched = byHand ? { all_public: true } : {};
          const before: Record<string, unknown> = { ...existing, ...vouched };
          const after: Record<string, unknown> = {
            ...existing,
            ...overlay,
            ...vouched,
          };
          hiding = after.segments;
          reopened =
            (byHand || !!existing.public_file || hasTranscript(own)) &&
            ((declaredTime(before) !== declaredTime(after) &&
              hidesShownTime(before, after)) ||
              needsWithdrawal(after, own));
          if (reopened) {
            if (existing.public_file || hasTranscript(own)) {
              withdrawn = {
                capture: existing,
                files: generatedFiles(existing, own),
                minutes: minutesAfterWithdrawal(own),
                reviewed: reviewedTranscript(own),
                vouchedTimeHidden: hidesVouchedTime(after),
              };
            }
            if (fileId(existing.public_file)) {
              removeAttached.push(existing.public_file as string);
            }
            Object.assign(overlay, withdrawnCapture());
            return true;
          }
          // Otherwise a completed redaction is never reset or redone by a
          // manifest: nothing here touches redaction_status, public_file or
          // the attachment. A DIFFERENT block after it is worth a person's look.
          // (Without a stored digest — applied before digests existed — only
          // a change of segments counts.)
          if (existing.redaction_status === 'complete') {
            changedAfterRedaction =
              typeof stored === 'string'
                ? true
                : 'segments' in overlay &&
                  canonicalJson(existing.segments ?? null) !==
                    canonicalJson(overlay.segments ?? null);
            // Marks the record for staff: the UI offers "produce the public
            // version again" while it is set; an override Retry clears it.
            if (changedAfterRedaction) {
              overlay.manifest_changed_after_redaction_at =
                new Date().toISOString();
            }
          }
          // The manifest the redaction worker gave up waiting for has
          // arrived: back to the automatic path, no operator action needed.
          if (
            existing.redaction_status === 'awaiting_visibility' &&
            existing.redaction_hold_reason === 'visibility_unknown' &&
            Array.isArray(overlay.segments) &&
            overlay.segments.length > 0
          ) {
            Object.assign(overlay, {
              redaction_status: 'pending',
              redaction_hold_reason: null,
              redaction_escalated_at: null,
              redaction_pending_since: null,
            });
            rearmed = true;
          }
          return true;
        },
        removeAttachedFileIds: () => removeAttached,
        patchMetadata: (current) =>
          reopened &&
          (ofOther || ofCurrentRecording(latest, current) === current)
            ? withdrawnTranscript(current, hiding)
            : {},
      }
    );

    if (duplicate) {
      coreDebug('Session manifest already applied (same digest)', {
        operation: 'broadcast-box:session:manifest-duplicate',
        civicpressSessionId,
      });
      return {
        status: 'duplicate',
        changedAfterRedaction: false,
        rearmed: false,
      };
    }

    coreInfo('Session manifest applied to record', {
      operation: 'broadcast-box:session:manifest-applied',
      civicpressSessionId,
      segments: capture.segments?.length ?? 0,
      changedAfterRedaction,
      rearmed,
    });
    if (withdrawn) {
      await this.finishWithdrawal(civicpressSessionId, record.title, withdrawn);
    }
    await this.alertClosedOnRequest(
      civicpressSessionId,
      closedOnRequest,
      overlay
    );
    if (!ofOther) await this.alertClosedPartUnclear(record, unclear);
    if (ofOther) {
      coreWarn('Manifest of another recording than the current one', {
        operation: 'broadcast-box:session:manifest-other-recording',
        civicpressSessionId,
      });
      await this.alerts
        ?.manifestOfOtherRecording?.({
          recordId: civicpressSessionId,
          title: record.title,
          recording: named!,
        })
        .catch(() => null);
    }
    if (rearmed) {
      coreInfo(
        'Manifest arrived for a recording held on unknown visibility: redaction re-queued',
        {
          operation: 'broadcast-box:session:manifest-rearmed-redaction',
          civicpressSessionId,
        }
      );
    }
    if (changedAfterRedaction) {
      coreWarn('Manifest changed after the public recording was produced', {
        operation: 'broadcast-box:session:manifest-changed-after-redaction',
        civicpressSessionId,
      });
      const alerts = this.alerts as
        | Partial<Pick<BroadcastBoxAlerts, 'manifestChangedAfterRedaction'>>
        | undefined;
      await alerts
        ?.manifestChangedAfterRedaction?.({
          recordId: civicpressSessionId,
          deviceId: options.deviceId,
          previousDigest,
          digest,
        })
        .catch(() => null);
    }
    return { status: 'applied', changedAfterRedaction, rearmed };
  }

  /**
   * The device says that `capture.device_session_id` was closed without
   * recording from start to end: the session is over and no file will come.
   * What the record holds of another session's recording is left alone.
   */
  private async applyNothingRecorded(
    recordId: string,
    capture: ManifestCapture,
    options?: ManifestApplyOptions
  ): Promise<ManifestApplyResult> {
    if (!(await this.recordManager.getRecord(recordId))) {
      throw new SessionRecordNotFoundError(recordId);
    }
    const id = fileId(capture.device_session_id);
    const session = id ? await this.sessionModel.getById(id) : null;
    if (
      !session ||
      session.civicpressSessionId !== recordId ||
      session.deviceId !== options?.deviceId
    ) {
      throw new ManifestSessionMismatchError();
    }
    const hasFile =
      !!(session.metadata as { recording?: unknown } | undefined)?.recording ||
      (await this.hasStoredRecording(session.id));
    const first = !session.metadata?.nothingRecorded;
    if (hasFile) {
      coreWarn('The device says nothing was recorded, but a file arrived', {
        operation: 'broadcast-box:session:nothing-recorded-with-file',
        sessionId: session.id,
      });
    } else {
      if (first) await this.alertPublicNotRecorded(session);
      await this.completeNothingRecorded(session.id);
    }
    const changed = await this.storeClosedGaps(recordId, capture, [session]);
    return {
      status: changed || (first && !hasFile) ? 'applied' : 'duplicate',
      changedAfterRedaction: false,
      rearmed: false,
    };
  }

  /** A meeting must not go unrecorded in public without a word. */
  private async alertPublicNotRecorded(
    session: BroadcastSession
  ): Promise<void> {
    const seconds = publicSeconds(session, Date.now());
    if (seconds <= PUBLIC_NOT_RECORDED_S) return;
    coreError(
      'Nothing was recorded of a session that was public for a while',
      'BROADCAST_PUBLIC_NOT_RECORDED',
      { sessionId: session.id, publicSeconds: Math.round(seconds) },
      { operation: 'broadcast-box:session:public-not-recorded' }
    );
    await this.alerts?.raise({
      title: `A public meeting was not recorded: ${labelOf(session)}`,
      body:
        `The device says that the whole session was closed and that nothing ` +
        `was recorded. By CivicPress's own account the session was public ` +
        `for about ${Math.round(seconds / 60)} min. Check the device before ` +
        `the next meeting.`,
      data: {
        sessionId: session.id,
        civicpressSessionId: session.civicpressSessionId,
        deviceId: session.deviceId,
        publicSeconds: Math.round(seconds),
      },
      dedupeKey: publicNotRecordedKey(session.id),
    });
  }

  private async completeNothingRecorded(sessionId: string): Promise<void> {
    const completed = await withSessionLock(sessionId, async () => {
      const fresh = await this.sessionModel.getById(sessionId);
      if (!fresh) return null;
      if (fresh.status === 'complete' && fresh.metadata?.nothingRecorded) {
        return null;
      }
      const now = new Date();
      const { uploadMissing: _explained, ...metadata } = fresh.metadata ?? {};
      return this.sessionModel.update(sessionId, {
        status: 'complete',
        error: '',
        ...(fresh.stoppedAt ? {} : { stoppedAt: now }),
        completedAt: now,
        metadata: {
          ...metadata,
          nothingRecorded: { at: now.toISOString() },
        },
      });
    });
    for (const key of [
      stuckStoppingKey(sessionId),
      stopNotReceivedKey(sessionId),
      recordingUnconfirmedKey(sessionId),
      recordingNeedsAttentionKey(sessionId),
    ]) {
      await this.alerts?.dismissKey?.(key);
    }
    if (!completed) return;
    this.uploadAbsentSince.delete(sessionId);
    this.stopResends.delete(sessionId);
    this.lastActiveReport.delete(sessionId);
    this.missingOnDeviceSince.delete(sessionId);
    // The device may already be in its next session.
    const state = this.connectionTracker.getConnectionState(completed.deviceId);
    if (state?.state?.activeSessionId === sessionId) {
      this.connectionTracker.updateDeviceState(completed.deviceId, {
        status: 'idle',
        activeSessionId: undefined,
      });
    }
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: completed.deviceId,
      eventType: 'session.nothing_recorded',
      eventData: { sessionId },
    });
    coreInfo('Session closed from start to end: nothing was recorded', {
      operation: 'broadcast-box:session:nothing-recorded',
      sessionId,
      deviceId: completed.deviceId,
    });
  }

  /**
   * Store the closed periods of `owners` (the session of the manifest, or
   * every session it may be of) and rebuild the record's list from all its
   * sessions. Returns whether the record changed.
   */
  private async storeClosedGaps(
    recordId: string,
    capture: ManifestCapture,
    owners: BroadcastSession[]
  ): Promise<boolean> {
    const listed = listsClosedPeriods(capture)
      ? deviceGaps(capture.gaps)
      : null;
    if (listed && owners.length !== 1) {
      coreWarn('Closed periods of an unknown session are not shown', {
        operation: 'broadcast-box:session:gaps-unknown-session',
        recordId,
      });
      return false;
    }
    return withSessionLock(`closed-gaps:${recordId}`, async () => {
      for (const { id } of owners) {
        await withSessionLock(id, async () => {
          const fresh = await this.sessionModel.getById(id);
          if (!fresh) return;
          // Another session of the record that is still going on.
          if (
            owners.length > 1 &&
            (fresh.status === 'pending' || fresh.status === 'recording')
          ) {
            return;
          }
          const closedGaps = closedGapsOf(
            fresh,
            listed,
            Date.parse(capture.ended_at ?? '') || Date.now()
          );
          if (
            canonicalJson(closedGaps) ===
            canonicalJson(fresh.metadata?.closedGaps ?? [])
          ) {
            return;
          }
          await this.sessionModel.update(id, {
            metadata: { ...fresh.metadata, closedGaps },
          });
        });
      }
      const gaps = gapsOfRecord(
        (await this.sessionModel.list({ civicpressSessionId: recordId })) ?? []
      );
      const record = await this.recordManager.getRecord(recordId);
      const stored = metadataOf(
        record as unknown as Record<string, unknown> | null
      ).capture as Record<string, unknown> | undefined;
      if (canonicalJson(stored?.gaps ?? []) === canonicalJson(gaps)) {
        return false;
      }
      await this.recordManager.mergeCapture(
        recordId,
        {
          gaps,
          ...(stored?.device ? {} : { device: owners[0]?.deviceId }),
        },
        SYSTEM_USER
      );
      return true;
    });
  }

  /**
   * The session `recording` was made in, or, when that is not known, every
   * session of the record: a manifest does not say whose it is, and closed
   * time must not be missed.
   */
  private async sessionsOfRecording(
    sessions: BroadcastSession[],
    recording: string | undefined
  ): Promise<BroadcastSession[]> {
    if (!recording || sessions.length < 2) return sessions;
    let own = sessions.find(
      (s) =>
        (s.metadata as { recording?: { fileId?: string } } | undefined)
          ?.recording?.fileId === recording
    );
    if (!own) {
      try {
        // Stored, and not linked to its session yet.
        const rows = await this.db.getAdapter().query<{
          session_id: string;
        }>('SELECT session_id FROM broadcast_uploads WHERE storage_location = ?', [recording]);
        own = sessions.find((s) => rows.some((r) => r.session_id === s.id));
      } catch (error) {
        coreWarn('The session of a recording could not be looked up', {
          operation: 'broadcast-box:session:recording-session-unknown',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return own ? [own] : sessions;
  }

  private async alertClosedOnRequest(
    recordId: string,
    windows: TimeRange[],
    /** The declaration with them closed. */
    declared: Record<string, unknown>
  ): Promise<void> {
    if (windows.length === 0) return;
    const { segments, duration_s } = declared as SessionCapture;
    const nothingPublic =
      resolveVisibility({ segments, duration_s }).kind === 'none_public';
    coreWarn('Part of a recording is kept closed: asked for, not confirmed', {
      operation: 'broadcast-box:session:closed-on-request',
      recordId,
      windows,
    });
    await this.alerts
      ?.closedOnRequest?.({ recordId, windows, nothingPublic })
      .catch(() => null);
  }

  /** Held because nobody can say where the closed part is, or no longer. */
  private async alertClosedPartUnclear(
    record: { id: string; title?: string },
    unclear: boolean | undefined
  ): Promise<void> {
    if (unclear === undefined) return;
    if (!unclear) {
      await this.alerts?.dismissKey?.(closedPartUnclearKey(record.id));
      return;
    }
    coreWarn('A recording is held: its closed parts are not accounted for', {
      operation: 'broadcast-box:session:closed-part-unclear',
      recordId: record.id,
    });
    await this.alerts
      ?.closedPartUnclear?.({ recordId: record.id, title: record.title })
      .catch(() => null);
  }

  /** The storage holding the published files (service wiring). */
  setPublicFiles(
    storage: Pick<RedactionBlobStore, 'getFileById' | 'deleteFile'>
  ): void {
    this.publicFiles = storage;
  }

  /** The record no longer refers to them: tell staff, then delete the files. */
  private async finishWithdrawal(
    recordId: string,
    title: string | undefined,
    withdrawn: Withdrawn
  ): Promise<void> {
    const { capture } = withdrawn;
    coreWarn('Published recording taken offline: a closed part was declared', {
      operation: 'broadcast-box:session:manifest-withdrew-public',
      recordId,
    });
    await this.alerts
      ?.closedPartWithdrawn?.({
        recordId,
        title,
        original: this.publicFiles
          ? await originalInStorage(this.publicFiles, capture)
          : 'unknown',
        minutes: withdrawn.minutes,
        reviewed: withdrawn.reviewed,
        vouchedTimeHidden: withdrawn.vouchedTimeHidden,
        earlierRecording: withdrawn.earlierRecording,
      })
      .catch(() => null);
    await this.alerts?.dismissKey?.(closedPartWithdrawFailedKey(recordId));
    if (this.publicFiles) {
      await removeWithdrawnFiles(
        this.publicFiles,
        recordId,
        capture,
        withdrawn.files
      );
    }
  }

  /**
   * Manual redaction override (FA-BB-002 G) — the `storage:manage`-gated
   * escape hatch for sessions stuck `awaiting_visibility` (manifest lost,
   * attempts exhausted).
   *
   * - `retry`: re-queue the session (`pending`, attempts reset); the worker
   *   re-redacts from the declared segments alone; an earlier manual publish
   *   (`all_public`) no longer counts.
   * - `publish_public`: a HUMAN with authority vouches for the time nobody
   *   declared (`all_public: true`) and re-queues it. Every segment declared
   *   closed stays hidden, padding included (resolveVisibility), and
   *   publishing still flows ONLY through the worker's verified path. Refused
   *   (PublishRefusedError, nothing changed) when it could publish nothing,
   *   or when closed time is known but not where it is.
   */
  async overrideRedaction(
    recordId: string,
    action: 'retry' | 'publish_public',
    actor: string
  ): Promise<Record<string, unknown>> {
    const record = await this.recordManager.getRecord(recordId);
    if (!record) {
      throw new Error(`Session record not found: ${recordId}`);
    }
    const capture =
      ((record.metadata as Record<string, any> | undefined)?.capture as
        | Record<string, unknown>
        | undefined) ??
      ((record as Record<string, any>).capture as
        | Record<string, unknown>
        | undefined) ??
      {};
    if (!capture.av_file) {
      throw new Error(
        `Session ${recordId} has no captured recording (capture.av_file)`
      );
    }

    const patch: Record<string, unknown> = {
      redaction_status: 'pending',
      redaction_attempts: 0,
      redaction_pending_since: new Date().toISOString(),
      // Back on the automatic path: the hold and its reason no longer apply.
      redaction_hold_reason: null,
      redaction_last_error: null,
      redaction_escalated_at: null,
      // A Retry after a corrected manifest: the re-run replaces the variant.
      manifest_changed_after_redaction_at: null,
      all_public: action === 'publish_public' ? true : null,
      ...(action === 'publish_public'
        ? { published_by_hand_at: new Date().toISOString() }
        : {}),
    };
    const systemUser = { id: 1, username: 'system', role: 'admin' } as any;
    let merged: Record<string, unknown> | null;
    if (action === 'publish_public') {
      const sessions =
        (await this.sessionModel.list({ civicpressSessionId: recordId })) ?? [];
      const closedIn = (list: BroadcastSession[]) =>
        list.some((s) => hadClosedTime(s.metadata));
      const own = closedIn(
        await this.sessionsOfRecording(sessions, fileId(capture.av_file))
      );
      const refusalFor = (current: Record<string, unknown>) =>
        publishRefusal(
          current,
          current.av_file === capture.av_file ? own : closedIn(sessions)
        );
      let refusal = refusalFor(capture);
      if (refusal) throw new PublishRefusedError(refusal);
      merged = await this.recordManager.mergeCapture(
        recordId,
        patch,
        systemUser,
        {
          // Again inside the lock: a manifest may have arrived meanwhile.
          precondition: (existing) => {
            refusal = refusalFor(existing);
            return refusal === null;
          },
        }
      );
      if (refusal) throw new PublishRefusedError(refusal);
    } else {
      let withdrawn: Withdrawn | null = null;
      merged = await this.recordManager.mergeCapture(
        recordId,
        patch,
        systemUser,
        {
          // The public video stays until a new variant replaces it (remember
          // when a manual publish made it), unless it is not known to leave
          // the closed parts out or the transcript shows time that is hidden:
          // then both go offline and both are made again.
          precondition: (existing, current) => {
            const metadata = ofCurrentRecording(
              existing,
              metadataOf(
                current as unknown as Record<string, unknown> | undefined
              )
            );
            if (
              needsWithdrawal(existing, metadata) ||
              transcriptShowsHiddenTime(existing, metadata)
            ) {
              withdrawn = {
                capture: existing,
                files: generatedFiles(existing, metadata),
                minutes: minutesAfterWithdrawal(metadata),
                reviewed: reviewedTranscript(metadata),
                vouchedTimeHidden: hidesVouchedTime(existing),
              };
              Object.assign(patch, withdrawnCapture());
            } else {
              Object.assign(patch, keepPublishedByHand(existing));
            }
            return true;
          },
          removeAttachedFileIds: (existing) =>
            withdrawn && fileId(existing.public_file)
              ? [existing.public_file as string]
              : [],
          patchMetadata: (current) =>
            withdrawn &&
            ofCurrentRecording(withdrawn.capture, current) === current
              ? withdrawnTranscript(current, withdrawn.capture.segments)
              : {},
        }
      );
      if (withdrawn) {
        await this.finishWithdrawal(recordId, record.title, withdrawn);
      }
    }

    coreInfo('Redaction override applied', {
      operation: 'broadcast-box:redaction:override',
      recordId,
      action,
      actor,
    });
    return merged ?? {};
  }

  /**
   * P1-C: the media-job queue, for the staff transcription Retry. Set by the
   * service wiring; without it those calls answer "unavailable".
   */
  private mediaJobs?: Pick<MediaJobQueue, 'list' | 'rearm'> | null;

  setMediaJobs(queue: Pick<MediaJobQueue, 'list' | 'rearm'> | null): void {
    this.mediaJobs = queue;
  }

  /**
   * The record's media jobs (redaction, transcription), for staff. Only the
   * state and counters: `lastError` can carry paths and stays in the inbox.
   * Null when the queue is not available.
   */
  async getMediaJobStates(recordId: string): Promise<Array<{
    kind: string;
    state: string;
    attempts: number;
    nextRunAt: number;
    updatedAt: number;
  }> | null> {
    if (!this.mediaJobs) return null;
    const jobs = await this.mediaJobs.list({ recordId });
    return jobs.map((j) => ({
      kind: j.kind,
      state: j.state,
      attempts: j.attempts,
      nextRunAt: j.nextRunAt,
      updatedAt: j.updatedAt,
    }));
  }

  /**
   * Staff Retry for a transcription that ran out of attempts
   * (needs_attention): a fresh attempt budget, picked up on the next cycle.
   * Throws 'unavailable' without a queue, 'not retryable' when the job is
   * not finished/escalated (running or still queued).
   */
  async retryTranscription(recordId: string, actor: string): Promise<number> {
    if (!this.mediaJobs) {
      throw new Error('Media-job queue unavailable');
    }
    const record = await this.recordManager.getRecord(recordId);
    if (!record) {
      throw new Error(`Session record not found: ${recordId}`);
    }
    const jobs = await this.mediaJobs.list({ recordId });
    const job = jobs.find((j) => j.kind === 'transcription');
    if (!job || job.state !== 'needs_attention') {
      throw new Error(
        `Transcription for ${recordId} is not retryable (state: ${job?.state ?? 'none'})`
      );
    }
    const n = await this.mediaJobs.rearm(recordId, 'transcription');
    coreInfo('Transcription retry applied', {
      operation: 'broadcast-box:transcription:retry',
      recordId,
      actor,
      rearmed: n,
    });
    return n;
  }

  /**
   * Handle session failure (called by event handler)
   */
  async handleSessionFailed(sessionId: string, error: string): Promise<void> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    // Update session status
    await this.sessionModel.update(sessionId, {
      status: 'failed',
      error,
    });

    // Update device state
    this.connectionTracker.updateDeviceState(session.deviceId, {
      status: 'idle',
      activeSessionId: undefined,
    });

    coreWarn('Session failed', {
      operation: 'broadcast-box:session:failed',
      sessionId: session.id,
      deviceId: session.deviceId,
      error,
    });
  }
}
