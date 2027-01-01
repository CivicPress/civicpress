/**
 * Device Command Service
 *
 * Unified command execution layer for device control.
 * Supports commands from UI, API, workflows, and future scheduler.
 */

import type { Logger, ServiceContainer } from '@civicpress/core';
import { coreDebug, coreInfo, coreWarn, coreError } from '@civicpress/core';
import { v4 as uuidv4 } from 'uuid';
import type { RoomManager } from '@civicpress/realtime';
import type { ProtocolHandler } from '../websocket/protocol.js';
import type {
  CommandMessage,
  AckMessage,
  DeviceConfig,
} from '../types/index.js';
import {
  BroadcastBoxError,
  BroadcastBoxErrorCode,
  isBroadcastBoxError,
  toStructuredError,
  inferErrorCode,
} from '../types/errors.js';
import type { DeviceManager } from './device-manager.js';
import { sessionTitleForDevice } from './display-settings.js';
import { cleanSourceOverride } from './session-controller.js';
import { switchNumber } from './device-switch.js';
import type { DeviceConnectionTracker } from './device-connection-tracker.js';
import type { DeviceEventModel } from '../models/device-event.js';
import type { BroadcastSessionModel } from '../models/broadcast-session.js';
import { carriesPicture, isCameraPreview } from '../utils/camera-preview.js';

/**
 * FA-BB-009: strip credential material from anything that gets logged or
 * persisted to `device_events`. `stream.configure` carries the RTMP
 * `stream_key`; future commands may carry other secrets — match by key name.
 */
const SECRET_PAYLOAD_KEYS =
  /^(stream_key|streamkey|token|password|secret|pin|pin_hash)$/i;

/**
 * Broadcast addresses end with the stream key (`rtmp://host/app/KEY`), and
 * boxes before 2026-12-31 answer `stream.start` with the full address.
 * The app part alone (`rtmp://host/app`) is not secret and is kept.
 */
function maskStreamKey(text: string): string {
  return text.replace(
    /(rtmps?:\/\/[^\s/"']+\/[^\s/"'?]+)[/?][^\s"']+/gi,
    '$1/***'
  );
}

export function redactSecretFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => redactSecretFields(v)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] =
        SECRET_PAYLOAD_KEYS.test(k) || k === 'jpeg'
          ? '[REDACTED]'
          : redactSecretFields(v);
    }
    return out as T;
  }
  if (typeof value === 'string') {
    return maskStreamKey(value) as T;
  }
  return value;
}

/**
 * How many outbox rows an `upload.retry` ack says were re-armed
 * (`{success:true, data:{rearmed:n}}`; the ack's payload may wrap it).
 * `null` when the ack does not say.
 */
export function rearmedCount(ack: unknown): number | null {
  const a = ack as Record<string, any> | null | undefined;
  const candidates = [
    a?.data?.rearmed,
    a?.payload?.data?.rearmed,
    a?.payload?.rearmed,
    a?.rearmed,
  ];
  for (const v of candidates) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return Math.floor(v);
    }
  }
  return null;
}

/**
 * Command source tracking for audit trail
 */
export interface CommandSource {
  type: 'user' | 'scheduler' | 'workflow' | 'api';
  userId?: number;
  schedulerId?: string;
  workflowId?: string;
  metadata?: Record<string, any>;
}

/**
 * Command execution request
 */
export interface CommandRequest {
  deviceId: string;
  action: string;
  payload: any;
  source: CommandSource;
  timeout?: number; // Optional timeout override (default: 5000ms)
}

/**
 * Command execution response.
 * On failure, error/code/type/details allow programmatic handling.
 */
export interface CommandResponse {
  success: boolean;
  commandId: string;
  ack?: AckMessage;
  error?: string;
  errorCode?: string;
  errorType?: string;
  errorDetails?: Record<string, unknown>;
  timestamp: Date;
}

/**
 * Default command timeout (5 seconds)
 * Preview commands need more time for WebRTC offer creation (20 seconds)
 * Source and camera commands can take longer on some devices (re-enumeration, driver latency)
 */
const DEFAULT_COMMAND_TIMEOUT = 5000;
const PREVIEW_COMMAND_TIMEOUT = 20000; // 20 seconds for preview.start/stop (WebRTC setup + network latency)
const SOURCE_COMMAND_TIMEOUT = 15000; // 15 seconds for sources.set / switch_source / camera.controls.* (device re-enumeration)
const PREVIEW_FRAME_TIMEOUT = 8000; // the box gives up on a camera without a picture after 6 seconds

/** Asking again after this long counts as starting to watch again. */
const WATCH_PAUSE_MS = 60_000;

/**
 * A session stays `stopping` until its recording has arrived, long after the
 * camera is free, or for good when it never does. The device itself refuses for
 * as long as it really records.
 */
const JUST_STOPPED_MS = 60_000;

/** While the device has a session in one of these, no preview is asked for. */
const NO_PREVIEW_SESSION_STATUSES = [
  'pending',
  'recording',
  'stopping',
] as const;

/**
 * Device Command Service
 *
 * Provides unified command execution for all command sources.
 * Handles validation, transport, response, and audit logging.
 */
export class DeviceCommandService {
  // Map of pending commands: commandId -> { resolve, reject, timeout, action }
  private pendingCommands: Map<
    string,
    {
      resolve: (ack: AckMessage) => void;
      reject: (error: Error) => void;
      timeout: NodeJS.Timeout;
      action?: string; // Track command action for processing ACK responses
      deviceUuid?: string; // device this command targets — reject on its disconnect
      clientId?: string; // the device connection current when it was sent
    }
  > = new Map();

  // Lazy-loaded RoomManager (resolved on first use)
  private _roomManager: RoomManager | null = null;
  private _roomManagerResolved: boolean = false;

  // Who watches which camera -> time of their last frame request.
  private watching: Map<string, number> = new Map();

  constructor(
    private protocol: ProtocolHandler,
    private connectionTracker: DeviceConnectionTracker,
    private deviceEventModel: DeviceEventModel,
    private deviceManager: DeviceManager,
    private logger: Logger,
    private container: ServiceContainer | null = null,
    private sessions: Pick<BroadcastSessionModel, 'list'> | null = null
  ) {}

  /**
   * Get RoomManager, resolving it lazily on first use
   * This allows realtime server to initialize after service registration
   */
  private getRoomManager(): RoomManager | null {
    if (this._roomManagerResolved) {
      return this._roomManager;
    }

    this._roomManagerResolved = true;

    if (!this.container) {
      this.logger.warn(
        'Container not available for lazy RoomManager resolution'
      );
      return null;
    }

    try {
      this._roomManager = this.container.resolve<RoomManager>(
        'realtimeRoomManager'
      );
      this.logger.info('RoomManager resolved successfully (lazy)', {
        operation:
          'broadcast-box:services:device-command-service:room-manager-resolved',
      });
      return this._roomManager;
    } catch (e: any) {
      this.logger.error(
        'RoomManager not available for DeviceCommandService - device commands will fail',
        {
          operation:
            'broadcast-box:services:device-command-service:room-manager-unavailable',
          error: e?.message || 'unknown',
          errorCode: e?.code,
          note: 'DeviceCommandService requires RoomManager to send commands; ensure the realtime module is loaded and initialized.',
        }
      );
      return null;
    }
  }

  /**
   * Execute a command on a device
   * Unified entry point for all command sources
   *
   * @param request - Command request. deviceId can be either UUID or database ID.
   *                  For room lookup, UUID is used. For connection checking, database ID is used.
   */
  async executeCommand(request: CommandRequest): Promise<CommandResponse> {
    const commandId = uuidv4();
    const timestamp = new Date();
    // Frames come several times per second: no log line and no audit row each.
    const quiet = isCameraPreview(request.action);

    try {
      // Validate command
      this.validateCommand(request.deviceId, request.action, request.payload);

      // Convert deviceId (could be UUID or database ID) to database ID for connection checking
      // Device rooms use UUID, but connection tracker uses database ID (which is also a UUID string)
      let device = await this.deviceManager.getDeviceByUuid(request.deviceId);

      // If not found by UUID, try by database ID (for backward compatibility)
      if (!device) {
        device = await this.deviceManager.getDevice(request.deviceId);
      }

      if (!device) {
        throw new Error(`Device not found: ${request.deviceId}`);
      }

      // Use device.id (database primary key, which is a UUID string) for connection checking
      const deviceDatabaseId = String(device.id); // Ensure string format

      // Check device connection (using database ID)
      const isConnected = this.connectionTracker.isConnected(deviceDatabaseId);
      if (!isConnected) {
        // Log for debugging - include all relevant IDs
        const connectedDevices = this.connectionTracker.getConnectedDevices();
        const connectionState =
          this.connectionTracker.getConnectionState(deviceDatabaseId);

        this.logger[quiet ? 'debug' : 'warn'](
          'Device connection check failed',
          {
            operation: 'broadcast-box:command:device-not-connected',
            requestDeviceId: request.deviceId,
            deviceUuid: device.deviceUuid,
            deviceDatabaseId,
            deviceIdType: typeof device.id,
            isConnected,
            connectionState: connectionState
              ? {
                  connected: connectionState.connected,
                  clientId: connectionState.clientId,
                  lastHeartbeat: connectionState.lastHeartbeat?.toISOString(),
                }
              : null,
            connectedDevices,
            connectedDevicesCount: connectedDevices.length,
          }
        );
        throw new Error(`Device ${request.deviceId} is not connected`);
      }

      // Sanitize payload for commands that no longer accept source fields (use sources.set instead)
      const payload = this.sanitizeCommandPayload(
        request.action,
        request.payload
      );

      // Create command message
      const command: CommandMessage = this.protocol.createCommand(
        request.action,
        payload,
        commandId
      );

      if (request.action === 'camera.preview.frame') {
        await this.refusePreviewDuringSession(deviceDatabaseId);
        await this.logWatching(
          deviceDatabaseId,
          payload.camera,
          request.source
        );
      }

      // Log command execution (audit trail). device_events references the
      // device row: callers may name the device by its UUID.
      if (!quiet) {
        await this.logCommand(
          { ...request, deviceId: deviceDatabaseId },
          commandId,
          'pending'
        );
      }

      // Determine timeout - preview and source commands may need more time
      const isPreviewCommand =
        request.action === 'preview.start' || request.action === 'preview.stop';
      const isSourceCommand =
        request.action === 'sources.set' ||
        request.action === 'switch_source' ||
        request.action.startsWith('camera.controls.');
      const commandTimeout =
        request.timeout ||
        (isPreviewCommand
          ? PREVIEW_COMMAND_TIMEOUT
          : isSourceCommand
            ? SOURCE_COMMAND_TIMEOUT
            : request.action === 'camera.preview.frame'
              ? PREVIEW_FRAME_TIMEOUT
              : DEFAULT_COMMAND_TIMEOUT);

      // Send command via WebSocket. The room is keyed by the device UUID, but
      // callers (e.g. SessionController.startSession) pass request.deviceId as the
      // DATABASE id — so route on the resolved device.deviceUuid, not the raw
      // input. Using request.deviceId built a `device:<dbId>` room that never
      // matched the connected socket (keyed by deviceUuid), so the ack-gated
      // start_session was never delivered and the session still flipped to
      // 'recording' — the exact FA-BB-008 phantom-recording failure.
      const ack = await this.sendCommandViaWebSocket(
        device.deviceUuid, // room key is always the device UUID
        command,
        commandTimeout,
        // The connection the command goes out on: its close (and only its
        // close) fails the command fast. See rejectPendingForDevice.
        this.connectionTracker.getCurrentClientId?.(deviceDatabaseId)
      );

      // A session may have started while the picture was on its way.
      if (request.action === 'camera.preview.frame') {
        await this.refusePreviewDuringSession(deviceDatabaseId);
      }

      // Log successful response (using database ID for logging)
      if (!quiet) {
        await this.logCommand(
          { ...request, deviceId: deviceDatabaseId },
          commandId,
          'success',
          ack
        );
      }

      return {
        success: true,
        commandId,
        ack,
        timestamp,
      };
    } catch (error) {
      const structured = isBroadcastBoxError(error)
        ? error.toDict()
        : toStructuredError(error);
      const errorMessage = structured.message;

      // The dialog retries every few seconds: a refused frame is no news.
      if (quiet) {
        coreDebug('Camera preview command failed', {
          operation: 'broadcast-box:command:preview-failed',
          deviceId: request.deviceId,
          action: request.action,
          errorCode: structured.code,
        });
        return {
          success: false,
          commandId,
          error: errorMessage,
          errorCode: structured.code,
          errorType: structured.type,
          errorDetails: structured.details,
          timestamp,
        };
      }

      // Try to get database ID for logging (may fail if device not found)
      let deviceDatabaseId = request.deviceId;
      try {
        const device = await this.deviceManager.getDeviceByUuid(
          request.deviceId
        );
        if (device) {
          deviceDatabaseId = device.id.toString();
        }
      } catch {
        // Ignore - use original deviceId for logging
      }

      // Log failed command (using database ID if available)
      await this.logCommand(
        { ...request, deviceId: deviceDatabaseId },
        commandId,
        'failed',
        undefined,
        errorMessage
      );

      // Publish command.error for monitoring (structured payload)
      try {
        await this.deviceEventModel.create({
          id: uuidv4(),
          deviceId: deviceDatabaseId,
          eventType: 'command.error',
          eventData: {
            commandId,
            action: request.action,
            deviceId: request.deviceId,
            code: structured.code,
            message: errorMessage,
            type: structured.type,
            details: structured.details,
            source: request.source,
            timestamp: new Date().toISOString(),
          },
        });
      } catch (publishErr) {
        coreWarn('Failed to publish command.error event', {
          operation: 'broadcast-box:command:error-publish-failed',
          deviceId: request.deviceId,
          commandId,
          error:
            publishErr instanceof Error
              ? publishErr.message
              : String(publishErr),
        });
      }

      coreError(
        'Command execution failed',
        'broadcast-box:command:execution-failed',
        errorMessage,
        {
          operation: 'broadcast-box:command:execution-failed',
          deviceId: request.deviceId,
          action: request.action,
          commandId,
          source: request.source,
          errorCode: structured.code,
        }
      );

      return {
        success: false,
        commandId,
        error: errorMessage,
        errorCode: structured.code,
        errorType: structured.type,
        errorDetails: structured.details,
        timestamp,
      };
    }
  }

  /**
   * Send command via WebSocket and wait for ack response
   */
  private async sendCommandViaWebSocket(
    deviceId: string,
    command: CommandMessage,
    timeout: number,
    clientId?: string
  ): Promise<AckMessage> {
    const roomManager = this.getRoomManager();
    if (!roomManager) {
      throw new Error(
        'RoomManager not available - realtime module required for device commands'
      );
    }

    // Get or create device room (room is created when device connects; create on demand if missing)
    const roomId = `device:${deviceId}`;
    const room =
      roomManager.getRoom(roomId) ??
      roomManager.getOrCreateRoom(roomId, 'device', {});

    // Set up promise for ack response
    return new Promise<AckMessage>((resolve, reject) => {
      // Set up timeout
      const timeoutHandle = setTimeout(() => {
        this.pendingCommands.delete(command.id);
        reject(
          new Error(`Command timeout after ${timeout}ms: ${command.action}`)
        );
      }, timeout);

      // Store promise resolvers using command.id as key.
      // FA-BB-009: never serialize the raw command here — stream.configure
      // carries the RTMP stream_key and this line logged it at INFO.
      const log = isCameraPreview(command.action) ? coreDebug : coreInfo;
      log('Storing pending command', {
        operation: 'broadcast-box:command:store-pending',
        commandId: command.id,
        action: command.action,
        commandKeys: Object.keys(command),
      });

      this.pendingCommands.set(command.id, {
        resolve: (ack: AckMessage) => {
          clearTimeout(timeoutHandle);
          this.pendingCommands.delete(command.id);
          resolve(ack);
        },
        reject: (error: Error) => {
          clearTimeout(timeoutHandle);
          this.pendingCommands.delete(command.id);
          reject(error);
        },
        timeout: timeoutHandle,
        action: command.action, // Store action for ACK processing
        deviceUuid: deviceId, // room key == device UUID; used by reject-on-disconnect
        clientId,
      });

      // Send command directly to device only (not to observers)
      // Commands should only go to the device, not be broadcast to all clients
      try {
        // Check if room has sendToDevice method (DeviceRoom implementation)
        if (typeof (room as any).sendToDevice === 'function') {
          const sent = (room as any).sendToDevice(command);
          if (!sent) {
            throw new Error(`Failed to send command to device ${deviceId}`);
          }
        } else {
          // Fallback to broadcast if sendToDevice not available (shouldn't happen)
          coreWarn(
            'Room does not support sendToDevice, falling back to broadcast',
            {
              operation: 'broadcast-box:command:fallback-broadcast',
              deviceId,
              roomType: (room as any).roomType,
            }
          );
          room.broadcast(command);
        }

        // Command will be logged in DeviceRoom.sendToDevice() when actually sent via WebSocket
        // No need to log here - the actual send happens in DeviceRoom
      } catch (error) {
        clearTimeout(timeoutHandle);
        this.pendingCommands.delete(command.id);
        throw error;
      }
    });
  }

  /**
   * Handle ack response from device
   * Called by WebSocket message handler when ack is received
   */
  handleAckResponse(ack: AckMessage): void {
    // Debug: log all pending command IDs and the received ack
    const pendingCommandIds = Array.from(this.pendingCommands.keys());
    const pending = this.pendingCommands.get(ack.commandId);
    const log =
      isCameraPreview(pending?.action) || carriesPicture(ack)
        ? coreDebug
        : coreInfo;
    log('Handling ack response', {
      operation: 'broadcast-box:command:ack-received',
      ackCommandId: ack.commandId,
      pendingCommandIds,
      pendingCount: this.pendingCommands.size,
      ackSuccess: ack.success,
    });

    if (pending) {
      if (ack.success) {
        pending.resolve(ack);
      } else {
        const code =
          (ack.errorCode as BroadcastBoxErrorCode) ||
          inferErrorCode(ack.error || '');
        pending.reject(
          new BroadcastBoxError(
            code,
            ack.error || 'Command failed on device',
            ack.errorDetails
          )
        );
      }
    } else {
      coreWarn('Received ack for unknown command', {
        operation: 'broadcast-box:command:unknown-ack',
        commandId: ack.commandId,
        pendingCommandIds,
        pendingCount: this.pendingCommands.size,
        // Redact before logging — an ack payload can carry a stream_key or other
        // secret (FA-BB-009), and an unknown/unmatched ack is exactly the path a
        // malformed or spoofed device frame takes.
        ackMessage: JSON.stringify(redactSecretFields(ack)),
      });
    }
  }

  /**
   * Reject every in-flight command awaiting an ack from `deviceUuid`. Called when
   * the device's socket drops so callers fail fast (→ {success:false}) instead of
   * blocking for the full command timeout on a device that is already gone.
   *
   * With `clientId` (the closing socket), only commands sent on THAT connection
   * are rejected: when a device reconnects and the old socket closes late, the
   * commands in flight on the new socket must survive. A command whose
   * connection was not recorded is treated as belonging to any socket (the
   * previous behaviour). Without `clientId`, every command for the device is
   * rejected. Returns the number of commands rejected.
   */
  rejectPendingForDevice(deviceUuid: string, clientId?: string): number {
    // Snapshot first — pending.reject() deletes from the map as it runs.
    const toReject = Array.from(this.pendingCommands.values()).filter(
      (p) =>
        p.deviceUuid === deviceUuid &&
        (clientId === undefined ||
          p.clientId === undefined ||
          p.clientId === clientId)
    );
    for (const pending of toReject) {
      pending.reject(
        new BroadcastBoxError(
          BroadcastBoxErrorCode.DEVICE_NOT_CONNECTED,
          'Device disconnected before acknowledging the command'
        )
      );
    }
    if (toReject.length > 0) {
      coreWarn('Rejected in-flight commands on device disconnect', {
        operation: 'broadcast-box:command:reject-on-disconnect',
        deviceUuid,
        clientId,
        rejected: toReject.length,
      });
    }
    return toReject.length;
  }

  /**
   * Sanitize payload for commands that no longer accept video/audio source fields.
   * Sources are set via sources.set and used by preview, record, and session.
   */
  private sanitizeCommandPayload(action: string, payload: any): any {
    if (action === 'preview.start') {
      return { quality: payload?.quality };
    }
    if (action === 'record.start') {
      return { config: { quality: payload?.config?.quality } };
    }
    if (action === 'start_session') {
      const title = sessionTitleForDevice(payload?.title);
      // The camera/microphone chosen for this session only.
      const sourceOverride = cleanSourceOverride(payload?.source_override);
      return {
        sessionId: payload?.sessionId,
        civicpressSessionId: payload?.civicpressSessionId,
        ...(title ? { title } : {}),
        ...(sourceOverride ? { source_override: sourceOverride } : {}),
        config: { quality: payload?.config?.quality },
        // P2 contract section 5: a resume of a held session carries the
        // server's current visibility. Absent on every other start.
        ...(payload?.resume === true
          ? {
              resume: true,
              // fail closed: only an explicit 'public' is public
              visibility:
                payload?.visibility === 'public' ? 'public' : 'in_camera',
              ...(payload?.record_private === true
                ? { record_private: true }
                : {}),
              ...(switchNumber(payload?.after_seq) !== undefined
                ? { after_seq: payload.after_seq }
                : {}),
            }
          : {}),
      };
    }
    if (action === 'stream.start') {
      return { quality: payload?.quality };
    }
    if (action === 'camera.preview.frame') {
      return { camera: payload?.camera };
    }
    if (action === 'camera.preview.stop') {
      return {};
    }
    return payload;
  }

  /**
   * Validate command before execution
   */
  private validateCommand(
    deviceId: string,
    action: string,
    payload: any
  ): void {
    // Validate action is not empty
    if (!action || typeof action !== 'string') {
      throw new Error('Command action is required and must be a string');
    }

    // Validate deviceId
    if (!deviceId || typeof deviceId !== 'string') {
      throw new Error('Device ID is required and must be a string');
    }

    // Validate payload is object (if provided)
    if (payload !== undefined && typeof payload !== 'object') {
      throw new Error('Command payload must be an object');
    }

    if (action === 'camera.preview.frame') {
      const camera = payload?.camera;
      if (typeof camera !== 'string' || !camera || camera.length > 256) {
        throw new BroadcastBoxError(
          BroadcastBoxErrorCode.ERR_INVALID_PAYLOAD,
          'camera must be the identifier of a camera'
        );
      }
    }

    // Additional validation can be added here based on action type
    // For now, we rely on command handlers to validate action-specific payloads
  }

  /**
   * A recording must not be disturbed, and a closed session must never be
   * visible here. The device refuses too; this does not even ask it.
   */
  private async refusePreviewDuringSession(deviceId: string): Promise<void> {
    for (const status of NO_PREVIEW_SESSION_STATUSES) {
      const found = (await this.sessions?.list({ deviceId, status })) ?? [];
      const inTheWay = found.some(
        ({ stoppedAt }) =>
          status !== 'stopping' ||
          !stoppedAt ||
          Date.now() - stoppedAt.getTime() < JUST_STOPPED_MS
      );
      if (inTheWay) {
        throw new BroadcastBoxError(
          BroadcastBoxErrorCode.ERR_PREVIEW_UNAVAILABLE
        );
      }
    }
  }

  /** One audit entry when somebody starts watching a camera, not per frame. */
  private async logWatching(
    deviceId: string,
    camera: string,
    source: CommandSource
  ): Promise<void> {
    const now = Date.now();
    for (const [key, last] of this.watching) {
      if (now - last > WATCH_PAUSE_MS) this.watching.delete(key);
    }
    const who = source.userId ?? source.workflowId ?? source.type;
    const key = JSON.stringify([deviceId, camera, who]);
    const already = this.watching.has(key);
    this.watching.set(key, now);
    if (already) return;
    try {
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId,
        eventType: 'camera.preview.started',
        eventData: { camera, source, timestamp: new Date(now).toISOString() },
      });
    } catch (error) {
      // Not logged yet: the next frame tries again.
      this.watching.delete(key);
      coreWarn('Failed to log the start of a camera preview', {
        operation: 'broadcast-box:command:log-failed',
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Log command execution for audit trail
   */
  private async logCommand(
    request: CommandRequest,
    commandId: string,
    status: 'pending' | 'success' | 'failed',
    ack?: AckMessage,
    error?: string
  ): Promise<void> {
    try {
      await this.deviceEventModel.create({
        id: uuidv4(),
        deviceId: request.deviceId,
        eventType: `command.${request.action}.${status}`,
        eventData: {
          commandId,
          action: request.action,
          // FA-BB-009: device_events is a persisted audit trail — the RTMP
          // stream_key (and any other credential field) must not land in it.
          payload: redactSecretFields(request.payload),
          source: request.source,
          status,
          ack: ack
            ? {
                success: ack.success,
                error: ack.error,
                payload: redactSecretFields(ack.payload),
              }
            : undefined,
          error,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (error) {
      // Log error but don't fail command execution
      coreWarn('Failed to log command execution', {
        operation: 'broadcast-box:command:log-failed',
        deviceId: request.deviceId,
        commandId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Set active video/audio sources on device (primary API).
   * Sources persist across sessions and are used by preview, record, and session commands.
   */
  async setSources(
    deviceId: string,
    payload: { video?: string; audio?: string },
    source: CommandSource
  ): Promise<CommandResponse> {
    if (!payload.video && !payload.audio) {
      throw new Error(
        'At least one of video or audio must be provided for sources.set'
      );
    }
    return this.executeCommand({
      deviceId,
      action: 'sources.set',
      payload: { video: payload.video, audio: payload.audio },
      source,
    });
  }

  /**
   * Configure RTMP streaming destination (url, stream key, platform). Persisted on device.
   */
  async configureStream(
    deviceId: string,
    payload: { url: string; stream_key: string; platform?: string },
    source: CommandSource
  ): Promise<CommandResponse> {
    if (!payload.url || !payload.stream_key) {
      throw new Error('url and stream_key are required for stream.configure');
    }
    return this.executeCommand({
      deviceId,
      action: 'stream.configure',
      payload: {
        url: payload.url,
        stream_key: payload.stream_key,
        platform: payload.platform ?? 'generic',
      },
      source,
    });
  }

  /**
   * Start RTMP streaming (uses saved config; optional quality).
   */
  async startStream(
    deviceId: string,
    quality: string | undefined,
    source: CommandSource
  ): Promise<CommandResponse> {
    const payload = quality ? { quality } : {};
    return this.executeCommand({
      deviceId,
      action: 'stream.start',
      payload,
      source,
    });
  }

  /**
   * Stop RTMP streaming.
   */
  async stopStream(
    deviceId: string,
    source: CommandSource
  ): Promise<CommandResponse> {
    return this.executeCommand({
      deviceId,
      action: 'stream.stop',
      payload: {},
      source,
    });
  }

  /**
   * Switch video/audio source on device (deprecated: use setSources instead).
   */
  async switchSource(
    deviceId: string,
    videoSource: string | undefined,
    audioSource: string | undefined,
    source: CommandSource
  ): Promise<CommandResponse> {
    return this.executeCommand({
      deviceId,
      action: 'switch_source',
      payload: {
        videoSource,
        audioSource,
      },
      source,
    });
  }

  /**
   * Update device configuration
   */
  async updateConfig(
    deviceId: string,
    config: DeviceConfig,
    source: CommandSource
  ): Promise<CommandResponse> {
    return this.executeCommand({
      deviceId,
      action: 'update_config',
      payload: {
        config,
      },
      source,
    });
  }

  /**
   * Ask a device with a durable outbox to retry its uploads now
   * (`upload.retry`, P0 contract section 4): re-arms the matching
   * `needs_attention` rows, or all of them without `sessionId`. The ack
   * carries `data.rearmed`, read with `rearmedCount`.
   */
  async retryUploads(
    deviceId: string,
    sessionId: string | undefined,
    source: CommandSource
  ): Promise<CommandResponse> {
    return this.executeCommand({
      deviceId,
      action: 'upload.retry',
      payload: sessionId ? { session_id: sessionId } : {},
      source,
    });
  }

  /**
   * Get device status
   */
  async getStatus(
    deviceId: string,
    source: CommandSource
  ): Promise<CommandResponse> {
    return this.executeCommand({
      deviceId,
      action: 'get_status',
      payload: {},
      source,
    });
  }

  /**
   * List available sources on device
   */
  async listSources(
    deviceId: string,
    source: CommandSource
  ): Promise<CommandResponse> {
    return this.executeCommand({
      deviceId,
      action: 'list_sources',
      payload: {},
      source,
    });
  }
}
