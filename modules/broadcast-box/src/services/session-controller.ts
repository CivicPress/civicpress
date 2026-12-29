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
import { coreInfo, coreWarn, coreError } from '@civicpress/core';
import { v4 as uuidv4 } from 'uuid';
import { BroadcastSessionModel } from '../models/broadcast-session.js';
import { DeviceEventModel } from '../models/device-event.js';
import type {
  BroadcastSession,
  SessionStatus,
  SessionMetadata,
  SessionVisibility,
  SourceFallback,
  StartSessionRequest,
} from '../types/index.js';
import type { DeviceManager } from './device-manager.js';
import type { DeviceConnectionTracker } from './device-connection-tracker.js';
import type { RoomManager } from '@civicpress/realtime';
import type { ProtocolHandler } from '../websocket/protocol.js';
import type { DeviceCommandService } from './device-command-service.js';

/**
 * The device did not confirm a visibility change. The stored state was NOT
 * changed; the caller must tell the operator the switch did not happen.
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

const INTERRUPTED_ON_DEVICE =
  'Recording interrupted: the device is no longer recording this session';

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
    private deviceCommandService?: DeviceCommandService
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

    const session = await this.startSession({
      deviceId: request.deviceId,
      civicpressSessionId: record.id,
      // Kept on the session too, so lists of sessions can show a name
      // instead of the record id without reading every record.
      metadata: { title },
    });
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
    const startPayload = {
      sessionId: created.id,
      civicpressSessionId: created.civicpressSessionId,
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
      // error rather than reporting a recording that isn't happening.
      await this.sessionModel.update(created.id, { status: 'failed' });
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

    // Idempotent: if already stopping or complete, return current session (e.g. user clicked Stop again)
    if (session.status === 'stopping' || session.status === 'complete') {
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
    if (this.deviceCommandService) {
      const result = await this.deviceCommandService.executeCommand({
        deviceId: session.deviceId,
        action: 'stop_session',
        payload: { sessionId: session.id },
        source: { type: 'api' },
      });
      if (!result?.success && result?.errorCode === 'ERR_SESSION_NOT_ACTIVE') {
        await this.markInterruptedOnDevice(session);
        return (await this.sessionModel.getById(sessionId)) ?? session;
      }
    } else {
      await this.deliverToDevice(session.deviceId, command);
    }

    // Truthful FSM (audit broadcast-box-009): the device is still encoding +
    // uploading, so the session is `stopping`, NOT `complete`. It moves to
    // `complete` only when the upload finalizes (the
    // `broadcast-box:recording:complete` hook → handleSessionComplete). A recording
    // whose upload never lands stays `stopping`, which is honest — it never completed.
    const now = new Date();
    const updated = await this.sessionModel.update(sessionId, {
      status: 'stopping',
      stoppedAt: now,
    });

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

    return updated;
  }

  /**
   * Switch a RECORDING session between public and in-camera (closed session).
   *
   * Fail-closed, like start (FA-BB-008): the row's `metadata.visibility` moves
   * only after the device ACKS `set_visibility`. An operator who is told
   * "in camera" while the device is still recording publicly is the worst
   * outcome this control can have, so an unconfirmed change throws
   * (`VisibilityNotConfirmedError`) and leaves the stored state untouched.
   * There is deliberately no best-effort fallback when the command service is
   * absent.
   */
  async setSessionVisibility(
    sessionId: string,
    visibility: SessionVisibility,
    userId?: number
  ): Promise<BroadcastSession> {
    const session = await this.sessionModel.getById(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status !== 'recording') {
      throw new Error(
        `Session ${sessionId} is not recording. Current status: ${session.status}`
      );
    }
    if (!this.deviceCommandService) {
      throw new VisibilityNotConfirmedError(
        'Device command service not available — cannot confirm the change'
      );
    }

    const result = await this.deviceCommandService.executeCommand({
      deviceId: session.deviceId,
      action: 'set_visibility',
      payload: { visibility },
      source: userId !== undefined ? { type: 'user', userId } : { type: 'api' },
    });
    if (!result?.success) {
      // The device answered, and its answer is that it has no such session.
      // That is not "try again" — the recording is gone. Say so, and stop
      // showing a recording that is not happening.
      if (result?.errorCode === 'ERR_SESSION_NOT_ACTIVE') {
        await this.markInterruptedOnDevice(session);
        throw new SessionLostOnDeviceError(INTERRUPTED_ON_DEVICE);
      }
      throw new VisibilityNotConfirmedError(
        result?.error || 'Device did not acknowledge set_visibility'
      );
    }

    const at = new Date().toISOString();
    const previous = session.metadata?.visibility;
    // A switch the device has just confirmed supersedes any earlier
    // disagreement between its reports and our record.
    this.visibilityDisagreesSince.delete(sessionId);
    const { visibilityMismatch: _superseded, ...keptMetadata } =
      session.metadata ?? {};
    const updated = await this.sessionModel.update(sessionId, {
      metadata: {
        ...keptMetadata,
        visibility: {
          current: visibility,
          changedAt: at,
          transitions: [...(previous?.transitions ?? []), { visibility, at }],
        },
      },
    });

    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId: session.deviceId,
      eventType: 'session.visibility_changed',
      eventData: { sessionId: session.id, visibility, userId },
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
      /** Recordings the device still has queued or is uploading. */
      uploadsPending?: number | null;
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
    for (const session of recording) {
      if (report.sessionId === session.id) {
        this.missingOnDeviceSince.delete(session.id);
        await this.reconcileVisibility(session, report.visibility, now);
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

    await this.reconcileStoppedSessions(device?.id ?? deviceId, report, now);
    return interrupted;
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
    report: { sessionId?: string | null; uploadsPending?: number | null },
    now: number
  ): Promise<void> {
    if (typeof report.uploadsPending !== 'number') return;
    const stopping = await this.sessionModel.list({
      deviceId,
      status: 'stopping',
    });
    for (const session of stopping) {
      const onItsWay =
        report.sessionId === session.id || report.uploadsPending > 0;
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
      if (flagged) continue;
      const firstSeen = this.uploadAbsentSince.get(session.id);
      if (firstSeen === undefined) {
        this.uploadAbsentSince.set(session.id, now);
        continue;
      }
      if (now - firstSeen < UPLOAD_MISSING_GRACE_MS) continue;

      this.uploadAbsentSince.delete(session.id);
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
   * Older appliances do not report visibility: then there is nothing to say.
   */
  private async reconcileVisibility(
    session: BroadcastSession,
    reported: string | null | undefined,
    now: number
  ): Promise<void> {
    if (reported !== 'public' && reported !== 'in_camera') return;
    const recorded = session.metadata?.visibility?.current ?? 'public';
    const flagged = session.metadata?.visibilityMismatch;

    if (reported === recorded) {
      this.visibilityDisagreesSince.delete(session.id);
      if (flagged) {
        const { visibilityMismatch: _cleared, ...metadata } =
          session.metadata ?? {};
        await this.sessionModel.update(session.id, { metadata });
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

    await this.sessionModel.update(session.id, {
      metadata: {
        ...session.metadata,
        visibilityMismatch: {
          deviceReports: reported,
          since: new Date(firstSeen).toISOString(),
        },
      },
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
    storageFileId: string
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
    const merged = await this.recordManager.mergeCapture(
      session.civicpressSessionId,
      {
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
      },
      {
        id: 1, // System user
        username: 'system',
        role: 'admin',
      } as any,
      { precondition: (c) => c.av_file !== storageFileId }
    );

    if (merged) {
      // Update session metadata with media reference (the raw — private;
      // serving it requires storage:read_private)
      const metadata = {
        ...session.metadata,
        recording: {
          fileId: storageFileId,
          filePath: `/api/v1/storage/files/${storageFileId}`,
        },
      };

      await this.sessionModel.update(sessionId, {
        metadata,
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
   */
  async applySessionManifest(
    civicpressSessionId: string,
    capture: {
      device?: string;
      av_file?: string;
      started_at?: string;
      ended_at?: string;
      duration_s?: number;
      segments?: Array<{ start: number; end: number; visibility: string }>;
    }
  ): Promise<void> {
    const record = await this.recordManager.getRecord(civicpressSessionId);
    if (!record) {
      throw new Error(`Session record not found: ${civicpressSessionId}`);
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

    await this.recordManager.mergeCapture(civicpressSessionId, overlay, {
      id: 1,
      username: 'system',
      role: 'admin',
    } as any);

    coreInfo('Session manifest applied to record', {
      operation: 'broadcast-box:session:manifest-applied',
      civicpressSessionId,
      segments: capture.segments?.length ?? 0,
    });
  }

  /**
   * Manual redaction override (FA-BB-002 G) — the `storage:manage`-gated
   * escape hatch for sessions stuck `awaiting_visibility` (manifest lost,
   * attempts exhausted).
   *
   * - `retry`: re-queue the session (`pending`, attempts reset); the worker
   *   re-redacts from the declared segments.
   * - `publish_public`: a HUMAN with authority attests the recording is fully
   *   public (`all_public: true`) and re-queues it. Publishing still flows
   *   ONLY through the worker's verified path — and if the capture carries
   *   in-camera segments, they still win over the attestation (the worker
   *   blanks them regardless). There is no bypass that ships raw bytes.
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
    };
    if (action === 'publish_public') {
      patch.all_public = true;
    }
    const merged = await this.recordManager.mergeCapture(recordId, patch, {
      id: 1,
      username: 'system',
      role: 'admin',
    } as any);

    coreInfo('Redaction override applied', {
      operation: 'broadcast-box:redaction:override',
      recordId,
      action,
      actor,
    });
    return merged ?? {};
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
