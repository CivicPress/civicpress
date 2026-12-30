/**
 * Recording delivery status (P0-D, platform side).
 *
 * New firmware keeps every recording in a durable outbox and tells us where
 * each one stands: the `recording.status` event on every change, and the
 * same rows repeated as `outbox: [...]` in each status report. This service
 *  - stores the latest state on the broadcast session (`metadata.deviceRecording`),
 *  - tells the operator when a recording needs attention
 *    (`bb:recording-needs-attention:<sessionId>`), or has not been confirmed
 *    1 h (warning) / 24 h (critical) after stop
 *    (`bb:recording-unconfirmed:<sessionId>`),
 *  - handles the legacy `upload.failed` event (the device gave up),
 *  - and records the `protocol` capability flags a device advertises.
 *
 * Compatibility: a device that sends no `protocol` is legacy. Nothing here
 * changes how such a device is driven; the unconfirmed sweep only looks at
 * sessions of devices that advertise `protocol.outbox` (or that reported an
 * outbox row), because a legacy device never sends `confirmed`.
 */

import { coreInfo, coreWarn } from '@civicpress/core';
import type { Logger } from '@civicpress/core';
import { v4 as uuidv4 } from 'uuid';
import type {
  BroadcastSession,
  CaptureAlertEntry,
  CaptureAlertKind,
  DeviceRecordingState,
  DeviceRecordingStatus,
  SessionMetadata,
  SessionStatus,
} from '../types/index.js';
import type { DeviceProtocolFlags } from './device-connection-tracker.js';
import { captureAlertKey } from './operator-alerts.js';
import { withSessionLock } from './session-metadata-lock.js';

/**
 * `capture.alert` kinds (P0 contract section 3, P1 section 8: `join_failed`
 * = the crash parts of a recording could not be joined, `manifest_rejected`
 * = the server refused the device's manifest for good; P2:
 * `disk_forecast_low` = at start the free disk may not last the meeting, a
 * warning, unlike `disk_low` = capture died of a full disk; `resumed` =
 * capture resumed into the same session after a device restart, info: kept
 * on the session, no inbox row — the server raises
 * `bb:recording-resumed:<sessionId>` itself); anything else is ignored.
 */
export const CAPTURE_ALERT_KINDS: readonly CaptureAlertKind[] = [
  'process_exited',
  'device_lost',
  'disk_low',
  'disk_forecast_low',
  'resumed',
  'start_failed',
  'recovered',
  'join_failed',
  'manifest_rejected',
];
/** Capture alerts kept on a session (newest last). */
export const MAX_CAPTURE_ALERTS = 20;

/** Outbox states from the contract; anything else is ignored. */
export const DEVICE_RECORDING_STATES: readonly DeviceRecordingState[] = [
  'recorded',
  'uploading',
  'finalized',
  'confirmed',
  'needs_attention',
];

/** Warn when a stopped recording is still not confirmed after this long. */
export const UNCONFIRMED_WARN_MS = 60 * 60 * 1000;
/** Escalate to critical after this long. */
export const UNCONFIRMED_CRITICAL_MS = 24 * 60 * 60 * 1000;
/** How often the unconfirmed sweep runs. */
export const UNCONFIRMED_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Most outbox rows read from one status report (the rest are ignored). */
export const MAX_OUTBOX_ROWS = 200;
const MAX_ERROR_CHARS = 500;
const MAX_ID_CHARS = 128;

/** Sessions in these statuses may have a recording still on its way. */
const UNCONFIRMED_CANDIDATE_STATUSES: SessionStatus[] = [
  'stopping',
  'encoding',
  'uploading',
  'failed',
];

export const recordingUnconfirmedKey = (sessionId: string) =>
  `bb:recording-unconfirmed:${sessionId}`;
export const recordingNeedsAttentionKey = (sessionId: string) =>
  `bb:recording-needs-attention:${sessionId}`;

// -- Capability flags ---------------------------------------------------------

const FLAG_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_FLAGS = 32;

/**
 * Read `protocol` from a `device.connected` or status payload (flat or the
 * older nested `eventData` form; `capabilities.protocol` is also accepted).
 * Returns `null` when the device sent none (legacy) or sent something that
 * is not an object. Unknown flag names are kept; malformed values dropped.
 */
export function parseProtocolFlags(
  payload: unknown
): DeviceProtocolFlags | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const body =
    p.eventData && typeof p.eventData === 'object'
      ? (p.eventData as Record<string, unknown>)
      : p;
  const raw =
    body.protocol ??
    (body.capabilities && typeof body.capabilities === 'object'
      ? (body.capabilities as Record<string, unknown>).protocol
      : undefined);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const flags: DeviceProtocolFlags = {};
  let n = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_FLAGS) break;
    if (!FLAG_NAME.test(key)) continue;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 1000
    ) {
      continue;
    }
    flags[key] = value;
    n++;
  }
  return flags;
}

/** True when `flags` advertises feature `name` (any version >= 1). */
export function hasProtocolFlag(
  flags: DeviceProtocolFlags | null | undefined,
  name: string
): boolean {
  const v = flags?.[name];
  return typeof v === 'number' && v >= 1;
}

// -- Outbox rows ----------------------------------------------------------------

/** One outbox row as the device sends it, validated. */
export interface RecordingStatusReport {
  sessionId: string;
  civicpressSessionId: string;
  state: DeviceRecordingState;
  attempts: number;
  lastError: string;
  nextAttemptAt: string;
  fileSize: number;
  updatedAt: string;
}

function shortString(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/**
 * Validate one `recording.status` payload / outbox row. Returns null for
 * anything without a usable `session_id` or a known `state`.
 */
export function parseRecordingStatus(
  raw: unknown
): RecordingStatusReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const body =
    r.eventData && typeof r.eventData === 'object'
      ? (r.eventData as Record<string, unknown>)
      : r;
  const sessionId = body.session_id;
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    sessionId.length > MAX_ID_CHARS
  ) {
    return null;
  }
  const state = body.state;
  if (
    typeof state !== 'string' ||
    !DEVICE_RECORDING_STATES.includes(state as DeviceRecordingState)
  ) {
    return null;
  }
  return {
    sessionId,
    civicpressSessionId: shortString(body.civicpress_session_id, 256),
    state: state as DeviceRecordingState,
    attempts: nonNegativeInt(body.attempts),
    lastError: shortString(body.last_error, MAX_ERROR_CHARS),
    nextAttemptAt: shortString(body.next_attempt_at, 64),
    fileSize: nonNegativeInt(body.file_size),
    updatedAt: shortString(body.updated_at, 64),
  };
}

function timeOf(iso: string | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

// -- Dependencies (structural, so tests can pass small fakes) -----------------

export interface RecordingStatusSessions {
  getById(id: string): Promise<BroadcastSession | null>;
  getByCivicPressSessionId(id: string): Promise<BroadcastSession | null>;
  list(filters: {
    status?: SessionStatus;
    deviceId?: string;
  }): Promise<BroadcastSession[]>;
  update(
    id: string,
    updates: { metadata: SessionMetadata }
  ): Promise<BroadcastSession>;
}

export interface RecordingStatusDevices {
  getDevice(id: string): Promise<{
    id: string;
    name?: string;
    capabilities?: { protocol?: Record<string, number> };
  } | null>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- DeviceManager's UpdateDeviceRequest
  updateDevice(id: string, updates: { capabilities: any }): Promise<unknown>;
}

export interface RecordingStatusTracker {
  getProtocol(deviceId: string): DeviceProtocolFlags | null | undefined;
  setProtocol(deviceId: string, flags: DeviceProtocolFlags | null): boolean;
}

export interface RecordingStatusNotifier {
  systemError(input: {
    title: string;
    body?: string;
    data?: Record<string, unknown>;
    dedupeKey?: string;
    severity?: 'warning' | 'critical';
  }): Promise<number | null>;
}

/**
 * A notifier that resolves the real one on EVERY call until it succeeds, then
 * keeps it. A failed resolve (not registered yet, a transient error) is never
 * cached: caching it as null used to switch every recording-delivery alert
 * off for the life of the process after one early miss. `onUnavailable` is
 * called once per run of misses (not on every alert).
 */
export function lazyRecordingStatusNotifier(
  resolve: () => RecordingStatusNotifier | null | undefined,
  onUnavailable?: (error: unknown) => void
): RecordingStatusNotifier {
  let resolved: RecordingStatusNotifier | null = null;
  let warned = false;
  return {
    systemError: async (input) => {
      if (!resolved) {
        try {
          resolved = resolve() ?? null;
        } catch (error) {
          resolved = null;
          if (!warned) {
            warned = true;
            try {
              onUnavailable?.(error);
            } catch {
              // ignore
            }
          }
        }
        if (resolved) warned = false;
      }
      return resolved ? resolved.systemError(input) : null;
    },
  };
}

export interface RecordingStatusEvents {
  create(event: {
    id: string;
    deviceId: string;
    eventType: string;
    eventData?: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface RecordingStatusServiceDeps {
  sessions: RecordingStatusSessions;
  devices: RecordingStatusDevices;
  tracker?: RecordingStatusTracker;
  /** Operator inbox. Absent: state is still stored, nobody is told. */
  notifier?: RecordingStatusNotifier | null;
  events?: RecordingStatusEvents;
  logger?: Logger;
  warnAfterMs?: number;
  criticalAfterMs?: number;
}

export type ApplyResult =
  | { applied: true; sessionId: string; state: DeviceRecordingState }
  | {
      applied: false;
      reason:
        | 'invalid'
        | 'unknown-session'
        | 'not-owner'
        | 'stale'
        | 'unchanged';
    };

const sessionLabel = (s: BroadcastSession) =>
  s.metadata?.title
    ? `"${s.metadata.title}"`
    : `session ${s.civicpressSessionId || s.id}`;

export class RecordingStatusService {
  private readonly warnAfterMs: number;
  private readonly criticalAfterMs: number;
  private timer?: NodeJS.Timeout;
  private bootTimer?: NodeJS.Timeout;
  private sweeping = false;
  /** P2 section 5 (review L2): told of a device-reported resume. */
  private resumedListener?: (
    deviceId: string,
    sessionId: string,
    entry: CaptureAlertEntry
  ) => Promise<unknown>;

  /** Called for a capture.alert `resumed` of a session this device owns. */
  setResumedListener(
    fn:
      | ((
          deviceId: string,
          sessionId: string,
          entry: CaptureAlertEntry
        ) => Promise<unknown>)
      | undefined
  ): void {
    this.resumedListener = fn;
  }

  constructor(private readonly deps: RecordingStatusServiceDeps) {
    this.warnAfterMs = deps.warnAfterMs ?? UNCONFIRMED_WARN_MS;
    this.criticalAfterMs = deps.criticalAfterMs ?? UNCONFIRMED_CRITICAL_MS;
  }

  // -- Capability flags -------------------------------------------------------

  /**
   * Record the `protocol` flags from a `device.connected` or status payload:
   * per connection in the tracker, and on the device row
   * (`capabilities.protocol`) when they differ from what is stored. Cheap on
   * repeats: the device row is only read when the per-connection value
   * changes (the first report of each connection, or a real change).
   */
  async recordProtocol(
    deviceId: string,
    payload: unknown
  ): Promise<DeviceProtocolFlags | null> {
    const flags = parseProtocolFlags(payload);
    const changed = this.deps.tracker
      ? this.deps.tracker.setProtocol(deviceId, flags)
      : true;
    if (!changed) return flags;
    try {
      const device = await this.deps.devices.getDevice(deviceId);
      if (!device) return flags;
      const stored = device.capabilities?.protocol ?? null;
      if (JSON.stringify(stored) === JSON.stringify(flags)) return flags;
      const capabilities = { ...(device.capabilities ?? {}) };
      if (flags) capabilities.protocol = flags;
      else delete capabilities.protocol;
      await this.deps.devices.updateDevice(deviceId, { capabilities });
      coreInfo('Device protocol flags updated', {
        operation: 'broadcast-box:recording-status:protocol',
        deviceId,
        protocol: flags,
      });
    } catch (error) {
      coreWarn('Could not store device protocol flags', {
        operation: 'broadcast-box:recording-status:protocol-error',
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return flags;
  }

  /**
   * The device's flags: the live connection's when it has reported, else the
   * last persisted ones. `null` = legacy.
   */
  async deviceProtocol(deviceId: string): Promise<DeviceProtocolFlags | null> {
    const live = this.deps.tracker?.getProtocol(deviceId);
    if (live !== undefined) return live;
    try {
      const device = await this.deps.devices.getDevice(deviceId);
      return device?.capabilities?.protocol ?? null;
    } catch {
      return null;
    }
  }

  // -- recording.status / outbox ---------------------------------------------

  /** Apply one `recording.status` event payload or outbox row. */
  async applyStatus(
    deviceId: string,
    raw: unknown,
    now: Date = new Date()
  ): Promise<ApplyResult> {
    const report = parseRecordingStatus(raw);
    if (!report) return { applied: false, reason: 'invalid' };
    const session = await this.resolveSession(deviceId, report);
    if (!session.ok) return { applied: false, reason: session.reason };
    return this.withLock(session.id, () =>
      this.applyToSession(deviceId, session.id, report, now)
    );
  }

  /**
   * Apply the `outbox` list of a status report. Rows are independent: one bad
   * row never stops the others. Returns how many changed a session.
   */
  async applyOutbox(
    deviceId: string,
    outbox: unknown,
    now: Date = new Date()
  ): Promise<number> {
    if (!Array.isArray(outbox)) return 0;
    let applied = 0;
    for (const row of outbox.slice(0, MAX_OUTBOX_ROWS)) {
      try {
        const result = await this.applyStatus(deviceId, row, now);
        if (result.applied) applied++;
      } catch (error) {
        coreWarn('Could not apply an outbox row', {
          operation: 'broadcast-box:recording-status:outbox-row-error',
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return applied;
  }

  private async resolveSession(
    deviceId: string,
    report: RecordingStatusReport
  ): Promise<
    | { ok: true; id: string }
    | { ok: false; reason: 'unknown-session' | 'not-owner' }
  > {
    let session = await this.deps.sessions.getById(report.sessionId);
    if (!session && report.civicpressSessionId) {
      // A device session id we do not know, but a record we do: accept it
      // only if the record's latest session is this device's and is not
      // already tracking a different device recording.
      const byRecord = await this.deps.sessions.getByCivicPressSessionId(
        report.civicpressSessionId
      );
      const tracked = byRecord?.metadata?.deviceRecording?.deviceSessionId;
      if (
        byRecord &&
        byRecord.deviceId === deviceId &&
        (!tracked || tracked === report.sessionId)
      ) {
        session = byRecord;
      }
    }
    if (!session) {
      coreWarn('recording.status for an unknown session — ignored', {
        operation: 'broadcast-box:recording-status:unknown-session',
        deviceId,
        sessionId: report.sessionId,
      });
      return { ok: false, reason: 'unknown-session' };
    }
    // A device may only report on a session it owns (same rule as the
    // session manifest, FA-BB-001).
    if (session.deviceId !== deviceId) {
      coreWarn("recording.status for another device's session — ignored", {
        operation: 'broadcast-box:recording-status:forbidden',
        deviceId,
        sessionId: session.id,
        ownerDeviceId: session.deviceId,
      });
      return { ok: false, reason: 'not-owner' };
    }
    return { ok: true, id: session.id };
  }

  private async applyToSession(
    deviceId: string,
    sessionId: string,
    report: RecordingStatusReport,
    now: Date
  ): Promise<ApplyResult> {
    // Re-read inside the lock: the stored state is what we compare against.
    const session = await this.deps.sessions.getById(sessionId);
    if (!session) return { applied: false, reason: 'unknown-session' };
    const prev = session.metadata?.deviceRecording;

    // Status reports repeat the outbox every 30 s and can cross an event in
    // flight: never let an older device timestamp overwrite a newer one.
    const prevAt = timeOf(prev?.updatedAt);
    const nextAt = timeOf(report.updatedAt);
    if (prevAt !== null && nextAt !== null && nextAt < prevAt) {
      return { applied: false, reason: 'stale' };
    }

    const sameContent =
      !!prev &&
      prev.state === report.state &&
      prev.attempts === report.attempts &&
      prev.lastError === report.lastError &&
      prev.nextAttemptAt === report.nextAttemptAt &&
      prev.fileSize === report.fileSize &&
      prev.updatedAt === report.updatedAt &&
      prev.deviceSessionId === report.sessionId;
    const needsAlert =
      report.state === 'needs_attention' && !prev?.attentionAlertedAt;
    if (sameContent && !needsAlert) {
      return { applied: false, reason: 'unchanged' };
    }

    const nowIso = now.toISOString();
    const next: DeviceRecordingStatus = {
      deviceSessionId: report.sessionId,
      state: report.state,
      attempts: report.attempts,
      lastError: report.lastError,
      nextAttemptAt: report.nextAttemptAt,
      fileSize: report.fileSize,
      updatedAt: report.updatedAt || nowIso,
      firstReportedAt: prev?.firstReportedAt ?? nowIso,
      receivedAt: nowIso,
    };
    const confirmedAt =
      prev?.confirmedAt ?? (report.state === 'confirmed' ? nowIso : undefined);
    if (confirmedAt) next.confirmedAt = confirmedAt;
    // The alert marker belongs to one needs_attention episode: kept while the
    // row stays there, dropped when it leaves so a later episode alerts again.
    if (report.state === 'needs_attention' && prev?.attentionAlertedAt) {
      next.attentionAlertedAt = prev.attentionAlertedAt;
    }

    if (needsAlert) {
      const id = await this.alertNeedsAttention(session, deviceId, report);
      if (id !== null) next.attentionAlertedAt = nowIso;
    }

    await this.deps.sessions.update(session.id, {
      metadata: { ...(session.metadata ?? {}), deviceRecording: next },
    });

    if (prev?.state !== report.state) {
      await this.logEvent(deviceId, 'recording.status', {
        sessionId: session.id,
        state: report.state,
        previousState: prev?.state ?? null,
        attempts: report.attempts,
        lastError: report.lastError,
      });
      coreInfo('Device recording state changed', {
        operation: 'broadcast-box:recording-status:changed',
        deviceId,
        sessionId: session.id,
        state: report.state,
        previousState: prev?.state,
        attempts: report.attempts,
        lastError: report.lastError || undefined,
      });
    }
    return { applied: true, sessionId: session.id, state: report.state };
  }

  private async alertNeedsAttention(
    session: BroadcastSession,
    deviceId: string,
    report: RecordingStatusReport
  ): Promise<number | null> {
    if (!this.deps.notifier) return null;
    const device = await this.safeDevice(deviceId);
    const where = device?.name ? ` on ${device.name}` : '';
    return this.deps.notifier.systemError({
      title: `Recording needs attention: ${sessionLabel(session)}`,
      body:
        `The recording${where} has not reached CivicPress and the device ` +
        `cannot deliver it on its own` +
        (report.lastError ? `: ${report.lastError}.` : '.') +
        ` Attempts so far: ${report.attempts}. The file is kept on the ` +
        `device. Fix the cause, then retry the upload from the device page.`,
      data: {
        sessionId: session.id,
        civicpressSessionId: session.civicpressSessionId,
        deviceId,
        deviceSessionId: report.sessionId,
        attempts: report.attempts,
        lastError: report.lastError,
        fileSize: report.fileSize,
      },
      dedupeKey: recordingNeedsAttentionKey(session.id),
      severity: 'critical',
    });
  }

  // -- upload.failed (legacy) -------------------------------------------------

  /**
   * The device's `upload.failed` (`{session_id, error, retry_count}`). From a
   * legacy device it means it gave up for good: the file is stranded on the
   * device, so the operator is told. A device with a durable outbox never
   * gives up and reports through `recording.status`, so its `upload.failed`
   * is only recorded.
   */
  async handleUploadFailed(
    deviceId: string,
    payload: unknown,
    now: Date = new Date()
  ): Promise<boolean> {
    if (!payload || typeof payload !== 'object') return false;
    const p0 = payload as Record<string, unknown>;
    const p =
      p0.eventData && typeof p0.eventData === 'object'
        ? (p0.eventData as Record<string, unknown>)
        : p0;
    const sessionId = p.session_id ?? p.sessionId;
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      sessionId.length > MAX_ID_CHARS
    ) {
      return false;
    }
    const session = await this.deps.sessions.getById(sessionId);
    if (!session || session.deviceId !== deviceId) {
      coreWarn('upload.failed for an unknown or foreign session — ignored', {
        operation: 'broadcast-box:recording-status:upload-failed-ignored',
        deviceId,
        sessionId,
      });
      return false;
    }
    const error = shortString(p.error, MAX_ERROR_CHARS);
    const retryCount = nonNegativeInt(p.retry_count ?? p.retryCount);
    const outbox = hasProtocolFlag(
      await this.deviceProtocol(deviceId),
      'outbox'
    );

    await this.withLock(session.id, async () => {
      const fresh = (await this.deps.sessions.getById(session.id)) ?? session;
      const prior = fresh.metadata?.deviceUploadFailed;
      const record: NonNullable<SessionMetadata['deviceUploadFailed']> = {
        error,
        retryCount,
        at: now.toISOString(),
      };
      if (prior?.alertedAt) record.alertedAt = prior.alertedAt;
      if (!outbox && !prior?.alertedAt && this.deps.notifier) {
        const device = await this.safeDevice(deviceId);
        const where = device?.name ? ` on ${device.name}` : '';
        const id = await this.deps.notifier.systemError({
          title: `Recording needs attention: ${sessionLabel(fresh)}`,
          body:
            `The device${where} stopped trying to upload this recording ` +
            `after ${retryCount} attempt(s)` +
            (error ? `: ${error}.` : '.') +
            ` The file should still be on the device; it will not be sent ` +
            `again unless the device is restarted or updated.`,
          data: {
            sessionId: fresh.id,
            civicpressSessionId: fresh.civicpressSessionId,
            deviceId,
            error,
            retryCount,
          },
          dedupeKey: recordingNeedsAttentionKey(fresh.id),
          severity: 'critical',
        });
        if (id !== null) record.alertedAt = now.toISOString();
      }
      await this.deps.sessions.update(fresh.id, {
        metadata: { ...(fresh.metadata ?? {}), deviceUploadFailed: record },
      });
    });

    await this.logEvent(deviceId, 'upload.failed', {
      sessionId: session.id,
      error,
      retryCount,
      outbox,
    });
    coreWarn('Device reported upload.failed', {
      operation: 'broadcast-box:recording-status:upload-failed',
      deviceId,
      sessionId: session.id,
      error,
      retryCount,
      outbox,
    });
    return true;
  }

  // -- capture.alert -----------------------------------------------------------

  /**
   * The device's `capture.alert` (P0 contract section 3): capture died, a
   * source vanished, the device disk is low, a start failed, or capture
   * recovered into a new part. Stored on the session it names (when the
   * device owns it) and raised in the operator inbox under
   * `bb:capture-alert:<sessionId>:<kind>`, so a crash loop is one open row.
   * An alert outside any session (or for a session this device does not
   * own) is keyed by the device instead. Returns false for a malformed
   * payload. Never changes the session status.
   */
  async handleCaptureAlert(
    deviceId: string,
    payload: unknown,
    now: Date = new Date()
  ): Promise<boolean> {
    if (!payload || typeof payload !== 'object') return false;
    const p0 = payload as Record<string, unknown>;
    const p =
      p0.eventData && typeof p0.eventData === 'object'
        ? (p0.eventData as Record<string, unknown>)
        : p0;
    const kind = p.kind;
    if (
      typeof kind !== 'string' ||
      !CAPTURE_ALERT_KINDS.includes(kind as CaptureAlertKind)
    ) {
      return false;
    }
    const entry: CaptureAlertEntry = {
      kind: kind as CaptureAlertKind,
      detail: shortString(p.detail, MAX_ERROR_CHARS),
      part:
        typeof p.part === 'number' && Number.isInteger(p.part) && p.part >= 0
          ? p.part
          : null,
      at: shortString(p.at, 64) || now.toISOString(),
      receivedAt: now.toISOString(),
    };

    // Which session, if any: the device session id (= our session id), else
    // the record, and only a session this device owns.
    let session: BroadcastSession | null = null;
    const sid = shortString(p.session_id, MAX_ID_CHARS);
    const rid = shortString(p.civicpress_session_id, 256);
    try {
      if (sid) session = await this.deps.sessions.getById(sid);
      if (!session && rid) {
        session = await this.deps.sessions.getByCivicPressSessionId(rid);
      }
    } catch (error) {
      coreWarn('capture.alert: session lookup failed', {
        operation: 'broadcast-box:recording-status:capture-alert-lookup',
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
      session = null;
    }
    if (session && session.deviceId !== deviceId) {
      coreWarn("capture.alert names another device's session — not stored", {
        operation: 'broadcast-box:recording-status:capture-alert-forbidden',
        deviceId,
        sessionId: session.id,
      });
      session = null;
    }

    if (session) {
      try {
        await this.withLock(session.id, async () => {
          const fresh =
            (await this.deps.sessions.getById(session!.id)) ?? session!;
          const list = [...(fresh.metadata?.captureAlerts ?? []), entry].slice(
            -MAX_CAPTURE_ALERTS
          );
          await this.deps.sessions.update(fresh.id, {
            metadata: { ...(fresh.metadata ?? {}), captureAlerts: list },
          });
        });
      } catch (error) {
        // The inbox below matters more than the copy on the session.
        coreWarn('capture.alert could not be stored on the session', {
          operation: 'broadcast-box:recording-status:capture-alert-store',
          deviceId,
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // `resumed` is information (P2 section 5): the server raises its own
    // bb:recording-resumed alert — when it saw the resume acked, or from
    // here when it did not (an ack that timed out).
    // NOT awaited: the listener may wait for the resume's ack, which arrives
    // on this same device socket after this event.
    if (entry.kind === 'resumed' && session && this.resumedListener) {
      const sid = session.id;
      void Promise.resolve()
        .then(() => this.resumedListener!(deviceId, sid, entry))
        .catch((error: unknown) => {
          coreWarn('capture.alert resumed: listener failed', {
            operation: 'broadcast-box:recording-status:resumed-listener',
            deviceId,
            sessionId: sid,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    if (this.deps.notifier && entry.kind !== 'resumed') {
      const device = await this.safeDevice(deviceId);
      const name = device?.name ?? 'the device';
      const label = session ? sessionLabel(session) : name;
      const what: Record<CaptureAlertKind, string> = {
        process_exited: 'Recording process stopped',
        device_lost: 'Camera or microphone disconnected',
        disk_low: 'Device storage is low',
        disk_forecast_low: 'Device storage may not last the meeting',
        resumed: 'Recording resumed after a device restart',
        start_failed: 'Recording could not start',
        recovered: 'Recording recovered after an interruption',
        join_failed: 'Recording parts could not be joined',
        manifest_rejected: 'Recording visibility was refused',
      };
      const hint: Record<CaptureAlertKind, string> = {
        process_exited:
          'The device restarts capture into a new part; check the recording ' +
          'once it arrives for a gap.',
        device_lost: 'Check the cable and the input selected for this device.',
        disk_low:
          'Free space on the device (confirmed recordings can be removed) ' +
          'before the next meeting.',
        disk_forecast_low:
          'The recording is running, but the free space on the device may ' +
          'run out before the meeting ends. Free space on the device ' +
          '(confirmed recordings can be removed) if you can.',
        resumed: 'The recording will be missing the time the device was down.',
        start_failed:
          'Check the device, its camera and microphone, then start again.',
        recovered:
          'Capture continues in a new part. The recording may have a short gap.',
        join_failed:
          'The device keeps the separate parts. Check the recording once it ' +
          'arrives; parts may be missing from it.',
        manifest_rejected:
          'CivicPress refused the description of which parts were public, so ' +
          'the recording is not published automatically. Check the device ' +
          '(clock, signing key) and the session record.',
      };
      try {
        await this.deps.notifier.systemError({
          title: `${what[entry.kind]}: ${label}`,
          body:
            `${name} reported "${entry.kind}"` +
            (entry.part !== null ? ` (part ${entry.part})` : '') +
            (entry.detail ? `: ${entry.detail}` : '.') +
            ` ${hint[entry.kind]}`,
          data: {
            deviceId,
            sessionId: session?.id ?? null,
            civicpressSessionId: session?.civicpressSessionId ?? (rid || null),
            kind: entry.kind,
            part: entry.part,
            detail: entry.detail,
            at: entry.at,
          },
          dedupeKey: captureAlertKey(
            session?.id ?? `device-${deviceId}`,
            entry.kind
          ),
          severity:
            entry.kind === 'disk_low' ||
            entry.kind === 'disk_forecast_low' ||
            entry.kind === 'recovered'
              ? 'warning'
              : 'critical',
        });
      } catch (error) {
        coreWarn('capture.alert could not be raised in the inbox', {
          operation: 'broadcast-box:recording-status:capture-alert-notify',
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    await this.logEvent(deviceId, 'capture.alert', {
      sessionId: session?.id ?? null,
      kind: entry.kind,
      part: entry.part,
      detail: entry.detail,
    });
    coreWarn('Device capture alert', {
      operation: 'broadcast-box:recording-status:capture-alert',
      deviceId,
      sessionId: session?.id,
      kind: entry.kind,
      part: entry.part,
      detail: entry.detail || undefined,
    });
    return true;
  }

  // -- Unconfirmed sweep -------------------------------------------------------

  /**
   * Alert on stopped recordings that are still not confirmed: warning at 1 h,
   * critical at 24 h after stop (or, for a session the server already gave
   * up on, after the device first reported its file). Each level is raised
   * once per session (`metadata.unconfirmedAlert`). Returns the alerts raised.
   */
  async sweepUnconfirmed(now: Date = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let raised = 0;
    const protocolCache = new Map<string, boolean>();
    try {
      for (const status of UNCONFIRMED_CANDIDATE_STATUSES) {
        let sessions: BroadcastSession[] = [];
        try {
          sessions = await this.deps.sessions.list({ status });
        } catch (error) {
          coreWarn('Unconfirmed sweep could not list sessions', {
            operation: 'broadcast-box:recording-status:sweep-list-error',
            status,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        for (const session of sessions) {
          try {
            if (await this.checkUnconfirmed(session, now, protocolCache)) {
              raised++;
            }
          } catch (error) {
            coreWarn('Unconfirmed sweep failed for a session', {
              operation: 'broadcast-box:recording-status:sweep-session-error',
              sessionId: session.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    } finally {
      this.sweeping = false;
    }
    return raised;
  }

  private async checkUnconfirmed(
    candidate: BroadcastSession,
    now: Date,
    protocolCache: Map<string, boolean>
  ): Promise<boolean> {
    const rec = candidate.metadata?.deviceRecording;
    if (rec?.state === 'confirmed') return false;
    // The operator gave up on it (abandon): no more reminders.
    if (candidate.metadata?.abandoned) return false;

    // Legacy devices never send `confirmed`: leave their sessions alone
    // unless the device has reported an outbox row for this one.
    if (!rec) {
      if (candidate.status === 'failed') return false; // nothing says a file exists
      let outbox = protocolCache.get(candidate.deviceId);
      if (outbox === undefined) {
        outbox = hasProtocolFlag(
          await this.deviceProtocol(candidate.deviceId),
          'outbox'
        );
        protocolCache.set(candidate.deviceId, outbox);
      }
      if (!outbox) return false;
    }

    const since =
      candidate.stoppedAt?.getTime() ?? timeOf(rec?.firstReportedAt) ?? null;
    if (since === null) return false;
    const age = now.getTime() - since;
    const level: 'warning' | 'critical' | null =
      age >= this.criticalAfterMs
        ? 'critical'
        : age >= this.warnAfterMs
          ? 'warning'
          : null;
    if (!level) return false;
    const already = candidate.metadata?.unconfirmedAlert?.level;
    if (already === 'critical' || already === level) return false;
    if (!this.deps.notifier) return false;

    return this.withLock(candidate.id, async () => {
      const session =
        (await this.deps.sessions.getById(candidate.id)) ?? candidate;
      const current = session.metadata?.deviceRecording;
      if (current?.state === 'confirmed' || session.status === 'complete') {
        return false;
      }
      const seen = session.metadata?.unconfirmedAlert?.level;
      if (seen === 'critical' || seen === level) return false;

      const hours = Math.floor(age / 3_600_000);
      const device = await this.safeDevice(session.deviceId);
      const where = device?.name ? ` from ${device.name}` : '';
      const stateText = current
        ? ` The device reports it as "${current.state}"` +
          (current.lastError ? ` (${current.lastError})` : '') +
          `, after ${current.attempts} attempt(s).`
        : ' The device has not reported it.';
      const id = await this.deps.notifier!.systemError({
        title: `Recording not confirmed after ${hours} h: ${sessionLabel(session)}`,
        body:
          `The recording${where} stopped ${hours} h ago and CivicPress has ` +
          `not received it yet.${stateText} The device keeps the file until ` +
          `it is confirmed.`,
        data: {
          sessionId: session.id,
          civicpressSessionId: session.civicpressSessionId,
          deviceId: session.deviceId,
          sessionStatus: session.status,
          deviceState: current?.state ?? null,
          hours,
        },
        dedupeKey: recordingUnconfirmedKey(session.id),
        severity: level,
      });
      if (id === null) return false; // inbox write failed: retry next sweep
      await this.deps.sessions.update(session.id, {
        metadata: {
          ...(session.metadata ?? {}),
          unconfirmedAlert: { level, at: now.toISOString() },
        },
      });
      coreWarn('Recording not confirmed', {
        operation: 'broadcast-box:recording-status:unconfirmed',
        sessionId: session.id,
        deviceId: session.deviceId,
        level,
        hours,
      });
      return true;
    });
  }

  /** Run the sweep every `intervalMs` (first run after `bootDelayMs`). */
  start(
    intervalMs: number = UNCONFIRMED_SWEEP_INTERVAL_MS,
    bootDelayMs = 30_000
  ): void {
    this.stop();
    const run = () => {
      this.sweepUnconfirmed().catch((error) => {
        coreWarn('Unconfirmed sweep failed', {
          operation: 'broadcast-box:recording-status:sweep-error',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    this.bootTimer = setTimeout(run, bootDelayMs);
    this.bootTimer.unref?.();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.timer) clearInterval(this.timer);
    this.bootTimer = undefined;
    this.timer = undefined;
  }

  // -- helpers -------------------------------------------------------------------

  /**
   * Reports for one session apply in order, and in order with
   * SessionController's metadata writers (one process-wide lock).
   */
  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return withSessionLock(key, fn);
  }

  private async safeDevice(deviceId: string) {
    try {
      return await this.deps.devices.getDevice(deviceId);
    } catch {
      return null;
    }
  }

  private async logEvent(
    deviceId: string,
    eventType: string,
    eventData: Record<string, unknown>
  ): Promise<void> {
    if (!this.deps.events) return;
    try {
      await this.deps.events.create({
        id: uuidv4(),
        deviceId,
        eventType,
        eventData,
      });
    } catch (error) {
      this.deps.logger?.warn?.('Could not log device event', {
        operation: 'broadcast-box:recording-status:event-log-error',
        eventType,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
