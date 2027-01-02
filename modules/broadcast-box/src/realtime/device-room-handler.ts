/**
 * Device Room Handler
 *
 * Implements the RoomTypeHandler interface for device WebSocket connections.
 * This handler manages authentication, message routing, and connection tracking
 * for Broadcast Box device connections.
 *
 * This decouples device-specific logic from the realtime server, allowing
 * the broadcast-box module to fully own device connection handling.
 */

import type { Logger, AuthService } from '@civicpress/core';
import { coreInfo, coreWarn, coreError, coreDebug } from '@civicpress/core';
import type {
  RoomTypeHandler,
  ConnectionContext,
  MessageContext,
  DisconnectContext,
  AuthResult,
  RateLimitContext,
  RateLimitDecision,
} from '@civicpress/realtime';
import type { DeviceAuthService } from '../services/device-auth.js';
import type { DeviceManager } from '../services/device-manager.js';
import type { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import type { DeviceCommandService } from '../services/device-command-service.js';
import type { SessionController } from '../services/session-controller.js';
import type { RecordingStatusService } from '../services/recording-status.js';
import type { DisplayService } from '../services/display-service.js';
import {
  processSessionManifest,
  type ManifestIntakeOutcome,
} from '../services/manifest-intake.js';
import {
  hasProtocolFlag,
  parseProtocolFlags,
  parseRecordingStatus,
} from '../services/recording-status.js';
import { DeviceEventModel } from '../models/device-event.js';
import { carriesPicture } from '../utils/camera-preview.js';
import {
  authenticateDeviceConnection,
  authenticateUserObservingDevice,
  DeviceAuthenticationError,
  DeviceAuthUnavailableError,
  DevicePermissionError,
} from '../services/device-websocket-auth.js';
import {
  EventHandlerRegistry,
  createDefaultEventHandlers,
} from '../websocket/event-handlers.js';

/**
 * Configuration for the device room handler
 */
export interface DeviceRoomHandlerConfig {
  /**
   * Device authentication service
   */
  deviceAuthService: DeviceAuthService;

  /**
   * Device manager service
   */
  deviceManager: DeviceManager;

  /**
   * Device connection tracker
   */
  connectionTracker: DeviceConnectionTracker;

  /**
   * Device command service (for handling ack responses)
   */
  deviceCommandService: DeviceCommandService;

  /**
   * Device event model (for logging events)
   */
  deviceEventModel: DeviceEventModel;

  /**
   * Auth service for user authentication
   */
  authService: AuthService;

  /**
   * Session controller — applies device `session.manifest` frames (capture
   * block + segment-level visibility) to the CivicPress session record.
   * Optional: when absent, manifests are accepted but not persisted.
   */
  sessionController?: SessionController;

  /**
   * Delivery status of recordings in the device outbox (P0-D): `protocol`
   * flags, `recording.status`, status-report `outbox`, `upload.failed`.
   * Optional: without it those are logged and dropped.
   */
  recordingStatus?: RecordingStatusService;

  /**
   * Room screen settings: told of each connect and status report, so a box
   * that is behind gets them again. Optional.
   */
  displayService?: Pick<DisplayService, 'onConnected' | 'onStatus'>;

  /**
   * Logger instance
   */
  logger: Logger;
}

/**
 * Device Room Handler
 *
 * Handles device connections to the realtime server.
 */
/**
 * Device `event` frames that are telemetry / preview state: dropped over
 * the rate limit. Every other event is a lifecycle or alert event and is
 * kept (the contract's recording.status and capture.alert among them).
 */
const DROPPABLE_DEVICE_EVENTS = new Set([
  'health.update',
  'upload.progress',
  'preview.started',
  'preview.stopped',
]);

/** Frame types (besides acks and events) handled over the rate limit. */
const CONTROL_FRAME_TYPES = new Set(['ack', 'status', 'session.manifest']);

/**
 * A control frame of a device (P2 contract section 3): an ack (also the
 * legacy ack shape: a commandId with a success flag), `status`,
 * `session.manifest`, or an `event` that is not telemetry.
 */
export function isDeviceControlFrame(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const m = message as Record<string, any>;
  if (typeof m.type === 'string' && CONTROL_FRAME_TYPES.has(m.type)) {
    return true;
  }
  if (
    m.commandId &&
    (m.success !== undefined || m.payload?.success !== undefined)
  ) {
    return true;
  }
  if (m.type === 'event' && typeof m.event === 'string') {
    return !DROPPABLE_DEVICE_EVENTS.has(m.event);
  }
  return false;
}

export class DeviceRoomHandler implements RoomTypeHandler {
  public readonly roomType = 'device';
  // Devices authenticate with device tokens (not user sessions), so onConnect
  // is the authoritative auth — the realtime server skips its user-session gate.
  public readonly authenticatesConnection = true;

  private eventHandlerRegistry: EventHandlerRegistry;

  constructor(private config: DeviceRoomHandlerConfig) {
    // Initialize event handlers
    this.eventHandlerRegistry = createDefaultEventHandlers(config.logger);
  }

  /**
   * Authenticate device or user connection
   */
  async onConnect(context: ConnectionContext): Promise<AuthResult> {
    const {
      clientId,
      clientIp,
      token,
      roomId: deviceUuid,
      fullRoomId,
    } = context;

    coreInfo('Device room connection attempt', {
      operation: 'broadcast-box:device-handler:connect:attempt',
      clientId,
      deviceUuid,
      fullRoomId,
    });

    // Try device authentication first
    try {
      coreDebug('Attempting device authentication', {
        operation: 'broadcast-box:device-handler:device-auth:attempt',
        clientId,
        deviceUuid,
      });

      const deviceAuth = await authenticateDeviceConnection(
        token,
        deviceUuid,
        this.config.deviceAuthService,
        this.config.deviceManager,
        this.config.logger
      );

      // Register connection in tracker
      await this.config.connectionTracker.registerConnection(
        String(deviceAuth.deviceId),
        clientId,
        'cloud', // TODO: determine endpoint type
        // The socket lets the tracker close it once a newer connection from
        // the same device supersedes it (or the stale reaper evicts it).
        context.ws
      );

      coreInfo('Device authenticated successfully', {
        operation: 'broadcast-box:device-handler:device-auth:success',
        clientId,
        deviceId: deviceAuth.deviceId,
        deviceUuid: deviceAuth.deviceUuid,
      });

      return {
        success: true,
        deviceAuth: {
          deviceId: String(deviceAuth.deviceId),
          deviceUuid: deviceAuth.deviceUuid,
          organizationId: deviceAuth.organizationId,
        },
        clientMetadata: {
          isDevice: true,
          deviceId: deviceAuth.deviceId,
          deviceUuid: deviceAuth.deviceUuid,
          organizationId: deviceAuth.organizationId,
          connectedAt: Date.now(),
        },
      };
    } catch (deviceAuthError: any) {
      // P1 contract section 7: the credential could not be CHECKED (database
      // error, timeout). Say so — the device backs off and retries — and do
      // not fall through to the user path, whose failure would read as a bad
      // token and send the device dormant.
      if (deviceAuthError instanceof DeviceAuthUnavailableError) {
        coreWarn('Device authentication unavailable', {
          operation: 'broadcast-box:device-handler:device-auth:unavailable',
          clientId,
          deviceUuid,
          error: deviceAuthError.message,
        });
        return {
          success: false,
          error: 'Device authentication is temporarily unavailable',
          errorCode: 'AUTH_UNAVAILABLE',
          retryAfter: deviceAuthError.retryAfterSeconds,
        };
      }
      const deviceCode: string | undefined =
        deviceAuthError instanceof DeviceAuthenticationError
          ? deviceAuthError.code
          : undefined;
      // An expired or revoked token carried a VALID device signature: it is
      // a device's token, not a user session, so there is no observer to try.
      if (deviceCode === 'TOKEN_EXPIRED' || deviceCode === 'TOKEN_REVOKED') {
        return {
          success: false,
          error: deviceAuthError.message,
          errorCode: deviceCode,
        };
      }

      // If device authentication fails, try user authentication
      // This allows users to observe device rooms
      if (
        deviceAuthError instanceof DeviceAuthenticationError ||
        deviceAuthError?.code === 'AUTH_FAILED' ||
        deviceAuthError?.message?.includes('authentication') ||
        deviceAuthError?.message?.includes('not found')
      ) {
        coreInfo(
          'Device auth failed, trying user authentication for observation',
          {
            operation: 'broadcast-box:device-handler:user-auth:attempt',
            clientId,
            deviceUuid,
            deviceAuthError: deviceAuthError.message,
          }
        );

        try {
          const userAuth = await authenticateUserObservingDevice(
            token,
            deviceUuid,
            this.config.authService,
            this.config.deviceManager,
            this.config.logger
          );

          coreInfo('User authenticated for device observation', {
            operation: 'broadcast-box:device-handler:user-auth:success',
            clientId,
            userId: userAuth.user.id,
            deviceUuid,
          });

          return {
            success: true,
            userAuth: {
              userId: userAuth.user.id,
              username:
                userAuth.user.username || userAuth.user.name || 'Unknown',
              role: userAuth.user.role,
              permissions: userAuth.permissions,
            },
            clientMetadata: {
              isDevice: false,
              isObserver: true,
              userId: userAuth.user.id,
              username:
                userAuth.user.username || userAuth.user.name || 'Unknown',
              deviceUuid,
              connectedAt: Date.now(),
            },
          };
        } catch (userAuthError: any) {
          coreWarn('User authentication also failed', {
            operation: 'broadcast-box:device-handler:auth:failed',
            clientId,
            deviceUuid,
            deviceAuthError: deviceAuthError.message,
            userAuthError: userAuthError.message,
          });

          // Neither a device token nor a user session. A token that is not
          // a valid device token at all is TOKEN_INVALID (the device goes
          // dormant only on that or TOKEN_REVOKED); the other device refusals
          // (unknown device, status, UUID mismatch) keep the old answer.
          return {
            success: false,
            error: userAuthError.message || 'Authentication failed',
            errorCode:
              deviceCode === 'TOKEN_INVALID'
                ? 'TOKEN_INVALID'
                : userAuthError.code || 'AUTH_FAILED',
          };
        }
      }

      // Non-authentication error, re-throw
      throw deviceAuthError;
    }
  }

  /**
   * Handle post-connection setup
   */
  async onPostConnect(
    context: ConnectionContext,
    auth: AuthResult
  ): Promise<void> {
    const { clientId, fullRoomId } = context;
    const isDevice = auth.clientMetadata?.isDevice === true;

    if (isDevice && auth.deviceAuth) {
      // P1 contract section 5: the server's clock, right after the join, so
      // the device can sign manifests with local time + offset and a device
      // clock that is off no longer gets its manifests refused as stale.
      // Devices that do not know the frame ignore it.
      try {
        context.ws?.send?.(
          JSON.stringify({
            type: 'server.time',
            payload: { now: new Date().toISOString() },
          })
        );
      } catch (error) {
        coreWarn('Could not send server.time to the device', {
          operation: 'broadcast-box:device-handler:server-time-failed',
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // Send connection acknowledgment for device
      coreInfo('Device connection established', {
        operation: 'broadcast-box:device-handler:device:connected',
        clientId,
        deviceId: auth.deviceAuth.deviceId,
        deviceUuid: auth.deviceAuth.deviceUuid,
        roomId: fullRoomId,
      });
    } else if (auth.userAuth) {
      // User observer connected
      coreInfo('User observer connected to device room', {
        operation: 'broadcast-box:device-handler:observer:connected',
        clientId,
        userId: auth.userAuth.userId,
        roomId: fullRoomId,
      });
    }
  }

  /**
   * P2 contract section 3: a device socket is never closed for exceeding the
   * per-connection message rate limit. Over the limit its control frames
   * are still handled and everything else (preview signalling, telemetry,
   * anything unrecognised) is dropped; the realtime server logs the drops
   * at most once per window. Observer (user) sockets keep the close rule.
   */
  onRateLimited(context: RateLimitContext): RateLimitDecision {
    if (context.auth.clientMetadata?.isDevice !== true) return 'close';
    return isDeviceControlFrame(context.message) ? 'process' : 'drop';
  }

  /**
   * Handle incoming messages
   */
  async onMessage(context: MessageContext): Promise<void> {
    const { clientId, message, auth, sendError, broadcastToRoom } = context;
    const isDevice = auth.clientMetadata?.isDevice === true;

    try {
      const msg = message as any;

      // Handle ping/pong (exempt from rate limiting)
      if (msg.type === 'ping') {
        // Realtime server handles ping/pong
        return;
      }

      if (isDevice) {
        await this.handleDeviceMessage(context, msg);
      } else {
        await this.handleObserverMessage(context, msg);
      }
    } catch (error) {
      coreError(
        error instanceof Error ? error : new Error(String(error)),
        'DEVICE_MESSAGE_ERROR',
        { error: error instanceof Error ? error.message : String(error) },
        {
          operation: 'broadcast-box:device-handler:message:error',
          clientId,
          isDevice,
        }
      );
      sendError(
        error instanceof Error ? error : new Error('Message processing failed')
      );
    }
  }

  /**
   * Handle device disconnect
   */
  onDisconnect(context: DisconnectContext): void {
    const { clientId, auth, room } = context;
    const isDevice = auth.clientMetadata?.isDevice === true;

    if (isDevice && auth.deviceAuth) {
      // Unregister device connection. onDisconnect is synchronous and the
      // unregister awaits a DB insert (the device.disconnected event): when
      // that insert failed (SQLITE_FULL on a full disk) the rejection floated
      // and took the whole API process down. Never leave it floating.
      const deviceId = auth.deviceAuth.deviceId;
      try {
        void Promise.resolve(
          this.config.connectionTracker.unregisterConnection(deviceId, clientId)
        ).catch((error: unknown) => {
          coreWarn('Failed to unregister device connection', {
            operation: 'broadcast-box:device-handler:unregister-failed',
            clientId,
            deviceId,
            error,
          });
        });
      } catch (error) {
        coreWarn('Failed to unregister device connection', {
          operation: 'broadcast-box:device-handler:unregister-failed',
          clientId,
          deviceId,
          error,
        });
      }

      // Fail fast any command still awaiting an ack on THIS socket — it is
      // gone, so it can never ack; without this the caller blocks for the full
      // command timeout. Scoped to the closing clientId: a late close of a
      // superseded socket must not reject commands in flight on the device's
      // new connection.
      if (
        typeof this.config.deviceCommandService?.rejectPendingForDevice ===
        'function'
      ) {
        this.config.deviceCommandService.rejectPendingForDevice(
          auth.deviceAuth.deviceUuid,
          clientId
        );
      }

      // Broadcast disconnect to observers
      const disconnectMessage = {
        type: 'control',
        event: 'device.disconnected',
        deviceId: auth.deviceAuth.deviceId,
        deviceUuid: auth.deviceAuth.deviceUuid,
        timestamp: Date.now(),
      };

      // Get room participants and notify observers
      const state = room.getState();
      for (const participant of state.participants) {
        if (participant.id !== clientId) {
          // This will be handled by the realtime server's connection map
          // We just need to log it here
        }
      }

      coreInfo('Device disconnected', {
        operation: 'broadcast-box:device-handler:device:disconnected',
        clientId,
        deviceId: auth.deviceAuth.deviceId,
        deviceUuid: auth.deviceAuth.deviceUuid,
      });
    } else if (auth.userAuth) {
      coreInfo('User observer disconnected', {
        operation: 'broadcast-box:device-handler:observer:disconnected',
        clientId,
        userId: auth.userAuth.userId,
      });
    }
  }

  /**
   * Handle messages from devices
   */
  private async handleDeviceMessage(
    context: MessageContext,
    message: any
  ): Promise<void> {
    const { clientId, auth, broadcastToRoom } = context;
    const deviceAuth = auth.deviceAuth!;

    // Handle ack messages - route to DeviceCommandService
    const isAckMessage =
      message.type === 'ack' ||
      (message.commandId &&
        (message.success !== undefined ||
          message.payload?.success !== undefined));

    if (isAckMessage) {
      await this.handleAckMessage(message, deviceAuth);
    }

    // Handle status messages
    if (message.type === 'status' && message.payload) {
      await this.handleStatusMessage(message, clientId, deviceAuth);
    }

    // Handle event messages
    if (message.type === 'event' && message.event) {
      await this.handleEventMessage(message, clientId, deviceAuth);
    }

    // Handle session.manifest — binds the recording to its CivicPress session
    // record and carries segment-level visibility (in-camera exclusion).
    if (message.type === 'session.manifest' && message.payload) {
      await this.handleManifestMessage(message, deviceAuth, (frame) =>
        context.ws.send(JSON.stringify(frame))
      );
    }

    // A camera picture is only for the command that asked for it (handled
    // above), never for observers.
    if (carriesPicture(message)) return;

    // Handle preview WebRTC messages
    if (
      message.type === 'preview.offer' ||
      message.type === 'preview.ice_candidate'
    ) {
      // These are routed to observers by the realtime server
      broadcastToRoom(message, clientId);
      return;
    }

    // Broadcast other messages to room (including observers)
    broadcastToRoom(message, clientId);
  }

  /**
   * Handle messages from observers (users)
   */
  private async handleObserverMessage(
    context: MessageContext,
    message: any
  ): Promise<void> {
    const { broadcastToRoom, clientId } = context;

    // Observers can send preview.answer and preview.ice_candidate
    if (
      message.type === 'preview.answer' ||
      message.type === 'preview.ice_candidate'
    ) {
      // Route to device
      broadcastToRoom(message, clientId);
      return;
    }

    // Observers are read-only for all other message types
    coreDebug('Observer message ignored (read-only)', {
      operation: 'broadcast-box:device-handler:observer:message-ignored',
      clientId,
      messageType: message.type,
    });
  }

  /**
   * Handle ack messages from devices
   */
  private async handleAckMessage(
    message: any,
    deviceAuth: NonNullable<AuthResult['deviceAuth']>
  ): Promise<void> {
    try {
      // Normalize ack message format
      const commandId =
        message.commandId ||
        message.payload?.commandId ||
        message.payload?.command_id;

      let success: boolean;
      if (message.status !== undefined) {
        success = message.status === 'success';
      } else if (message.success !== undefined) {
        success = Boolean(message.success);
      } else if (message.payload?.success !== undefined) {
        success = message.payload.success;
      } else {
        success = true;
      }

      const payload =
        message.result ||
        message.payload?.result ||
        message.payload?.payload ||
        message.payload;

      const ackMessage = {
        type: 'ack',
        id: message.id || message.payload?.id,
        timestamp: message.timestamp || message.payload?.timestamp,
        commandId,
        success,
        error:
          message.error?.message ||
          message.error ||
          message.payload?.error ||
          message.payload?.message,
        errorCode:
          message.error?.code ||
          message.errorCode ||
          message.payload?.errorCode ||
          message.payload?.error_code,
        // What the error is about, e.g. the inputs missing from a refused start.
        errorDetails:
          message.error?.details ||
          message.errorDetails ||
          message.payload?.errorDetails,
        payload,
      };

      // Route to command service
      if (
        commandId &&
        typeof this.config.deviceCommandService.handleAckResponse === 'function'
      ) {
        this.config.deviceCommandService.handleAckResponse(ackMessage as any);
      }

      coreDebug('Ack message processed', {
        operation: 'broadcast-box:device-handler:ack:processed',
        deviceId: deviceAuth.deviceId,
        commandId,
        success,
      });
    } catch (error) {
      coreWarn('Failed to process ack message', {
        operation: 'broadcast-box:device-handler:ack:error',
        deviceId: deviceAuth.deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Handle status messages from devices
   */
  private async handleStatusMessage(
    message: any,
    clientId: string,
    deviceAuth: NonNullable<AuthResult['deviceAuth']>
  ): Promise<void> {
    const payload = message.payload;
    const status = payload?.eventData ?? payload;
    const reportedAt = Number(status?.timestamp) * 1000;
    void this.config.sessionController?.noteBroadcastStatus?.(
      deviceAuth.deviceId,
      status?.streaming?.streaming,
      Number.isFinite(reportedAt) ? reportedAt : undefined,
      parseProtocolFlags(payload),
      clientId
    );

    // Create event context for the status handler
    const eventContext = {
      deviceId: deviceAuth.deviceId,
      clientId,
      connectionTracker: this.config.connectionTracker,
      deviceManager: this.config.deviceManager,
      deviceEventModel: this.config.deviceEventModel,
      logger: this.config.logger,
      recordingStatus: this.config.recordingStatus,
    };

    // Process status through event handler registry
    await this.eventHandlerRegistry.handleEvent(
      {
        type: 'event',
        id: message.id || `status-${Date.now()}`,
        event: 'status',
        payload,
        timestamp: message.timestamp || new Date().toISOString(),
      } as any,
      eventContext
    );

    this.reportDisplay(
      deviceAuth.deviceId,
      'onStatus',
      payload?.eventData ?? payload
    );

    // The report says which session (if any) the device is recording. Use it
    // to catch a recording the device has lost — otherwise the session would
    // sit at `recording` forever. Only when the report carries a session
    // section at all: a report without one says nothing either way.
    const body = payload?.eventData ?? payload;
    const reported = body?.session;
    const held = heldSessionOf(body);
    if (this.config.sessionController && held) {
      this.resumeHeldSession(
        deviceAuth.deviceId,
        clientId,
        held,
        isCapturing(body)
      );
    }
    if (this.config.sessionController && reported) {
      try {
        await this.config.sessionController.reconcileWithDeviceReport(
          deviceAuth.deviceId,
          {
            sessionId: reported.session_id ?? null,
            visibility: reported.visibility ?? null,
            state: typeof reported.state === 'string' ? reported.state : null,
            streaming: body?.streaming?.streaming === true,
            reportedAtMs: Number.isFinite(reportedAt) ? reportedAt : null,
            heldSessionId:
              typeof held?.session_id === 'string' ? held.session_id : null,
            session: reported,
            held,
            clientId,
            uploadsPending: pendingUploads(
              (payload?.eventData ?? payload)?.upload
            ),
            pendingRecordings: pendingRecordings(body?.outbox),
          }
        );
      } catch (error) {
        this.config.logger.warn('Session reconciliation failed', {
          operation: 'broadcast-box:device-room:reconcile-sessions',
          deviceId: deviceAuth.deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Handle event messages from devices
   */
  private async handleEventMessage(
    message: any,
    clientId: string,
    deviceAuth: NonNullable<AuthResult['deviceAuth']>
  ): Promise<void> {
    if (message?.event === 'device.connected') {
      this.config.sessionController?.noteDeviceConnected?.(deviceAuth.deviceId);
    }
    if (message?.event === 'streaming.rtmp.stopped') {
      const body = message.payload?.eventData ?? message.payload;
      const id = body?.session_id ?? body?.sessionId;
      void this.config.sessionController?.noteBroadcastStopped?.(
        deviceAuth.deviceId,
        typeof id === 'string' && id ? id : undefined
      );
    }
    const eventContext = {
      deviceId: deviceAuth.deviceId,
      clientId,
      connectionTracker: this.config.connectionTracker,
      deviceManager: this.config.deviceManager,
      deviceEventModel: this.config.deviceEventModel,
      logger: this.config.logger,
      recordingStatus: this.config.recordingStatus,
    };

    await this.eventHandlerRegistry.handleEvent(message, eventContext);

    if (message?.event === 'device.connected') {
      this.reportDisplay(
        deviceAuth.deviceId,
        'onConnected',
        message.payload?.eventData ?? message.payload
      );
    }

    // P2 section 5: a restarted device reports the session it holds in
    // device.connected (after the handler above recorded its protocol flags).
    if (
      message?.event === 'device.connected' &&
      this.config.sessionController
    ) {
      const body = message.payload?.eventData ?? message.payload;
      const held = heldSessionOf(body);
      if (held) {
        this.resumeHeldSession(
          deviceAuth.deviceId,
          clientId,
          held,
          isCapturing(body)
        );
      }
    }
  }

  /**
   * Tell the room screen service what the device reported. NOT awaited: it
   * may send settings and wait for an ack that arrives on this same socket.
   */
  private reportDisplay(
    deviceId: string,
    kind: 'onConnected' | 'onStatus',
    body: unknown
  ): void {
    void this.config.displayService?.[kind](deviceId, body).catch(
      (error: unknown) => {
        this.config.logger.warn('Room screen report not handled', {
          operation: 'broadcast-box:device-room:display',
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    );
  }

  /**
   * Hand a reported held session to the controller WITHOUT awaiting it: the
   * decision waits for the device's ack, which arrives on this same socket.
   * The controller keeps one decision in flight per session.
   */
  private resumeHeldSession(
    deviceId: string,
    clientId: string,
    held: Record<string, unknown>,
    capturing: boolean
  ): void {
    void this.config
      .sessionController!.handleHeldSession(deviceId, held, {
        clientId,
        capturing,
      })
      .catch((error: unknown) => {
        this.config.logger.warn('Held-session handling failed', {
          operation: 'broadcast-box:device-room:held-session',
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /**
   * Handle a device `session.manifest`: validate and apply it through the
   * shared intake (services/manifest-intake.ts, also behind the HTTP
   * fallback route), then — for a device advertising `protocol.manifest_ack`
   * only — answer `session.manifest.ack` / `session.manifest.nack` (P1
   * contract section 5). Older devices get no answer, as before. Never
   * throws: a manifest must not drop the connection.
   */
  private async handleManifestMessage(
    message: any,
    deviceAuth: NonNullable<AuthResult['deviceAuth']>,
    reply?: (frame: unknown) => void
  ): Promise<void> {
    let outcome: ManifestIntakeOutcome;
    try {
      outcome = await processSessionManifest(
        message?.payload,
        deviceAuth.deviceId,
        {
          sessionController: this.config.sessionController,
          deviceManager: this.config.deviceManager,
        }
      );
    } catch (error) {
      // processSessionManifest does not throw; this is belt and braces.
      coreError(
        error instanceof Error ? error : new Error(String(error)),
        'SESSION_MANIFEST_ERROR',
        { error: error instanceof Error ? error.message : String(error) },
        {
          operation: 'broadcast-box:device-handler:manifest:error',
          deviceId: deviceAuth.deviceId,
        }
      );
      return;
    }

    if (!reply || !this.wantsManifestAck(deviceAuth.deviceId, message?.payload))
      return;
    const frame = outcome.ok
      ? {
          type: 'session.manifest.ack',
          payload: {
            session_id: outcome.sessionId,
            digest: outcome.digest,
            status: outcome.status,
            server_time: outcome.serverTime,
          },
        }
      : {
          type: 'session.manifest.nack',
          payload: {
            session_id: outcome.sessionId,
            digest: outcome.digest,
            code: outcome.code,
            retryable: outcome.retryable,
            server_time: outcome.serverTime,
          },
        };
    try {
      reply(frame);
    } catch (error) {
      coreWarn('Could not answer a session.manifest', {
        operation: 'broadcast-box:device-handler:manifest:reply-failed',
        deviceId: deviceAuth.deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The device advertised `protocol.manifest_ack` on this connection — or
   * the frame carries a `digest`, which only a manifest_ack emitter adds
   * (P1 contract section 5). The flags arrive with the first status/connected
   * event, but a P1 device resends unacked manifests on connect and on
   * `server.time`, before that; without the digest check those resends got
   * no answer and burned the device's WS-send budget toward HTTP fallback.
   * Legacy firmware never sends `digest` (and ignores unknown frames).
   */
  private wantsManifestAck(deviceId: string, payload?: unknown): boolean {
    const flags = this.config.connectionTracker?.getProtocol?.(deviceId);
    if (hasProtocolFlag(flags, 'manifest_ack')) return true;
    const digest =
      payload && typeof payload === 'object'
        ? (payload as { digest?: unknown }).digest
        : undefined;
    return typeof digest === 'string' && digest.length > 0;
  }
}

/**
 * Create a device room handler instance
 */
export function createDeviceRoomHandler(
  config: DeviceRoomHandlerConfig
): DeviceRoomHandler {
  return new DeviceRoomHandler(config);
}

/**
 * Recordings the device still has to deliver, from its status report's
 * `upload` block; null when the device does not report one.
 */
/** The `held_session` a P2 device reports (top level, or in `session`). */
export function heldSessionOf(body: unknown): Record<string, unknown> | null {
  const b = body as
    | { held_session?: unknown; session?: { held_session?: unknown } }
    | null
    | undefined;
  const held = b?.held_session ?? b?.session?.held_session;
  return held && typeof held === 'object' && !Array.isArray(held)
    ? (held as Record<string, unknown>)
    : null;
}

/** The report says the device is capturing right now. */
export function isCapturing(body: unknown): boolean {
  const b = body as
    | { state?: unknown; session?: { state?: unknown } }
    | null
    | undefined;
  return b?.state === 'capturing' || b?.session?.state === 'capturing';
}

/**
 * The recordings a status report's `outbox` list says are still on their way
 * (every row not yet confirmed). Null when the report carries no list.
 */
export function pendingRecordings(
  outbox: unknown
): { sessionId: string; civicpressSessionId?: string }[] | null {
  if (!Array.isArray(outbox)) return null;
  const out: { sessionId: string; civicpressSessionId?: string }[] = [];
  for (const raw of outbox) {
    const row = parseRecordingStatus(raw);
    if (!row || row.state === 'confirmed') continue;
    out.push({
      sessionId: row.sessionId,
      ...(row.civicpressSessionId
        ? { civicpressSessionId: row.civicpressSessionId }
        : {}),
    });
  }
  return out;
}

export function pendingUploads(upload: unknown): number | null {
  if (!upload || typeof upload !== 'object') return null;
  const { queue_size: queued, active_uploads: active } = upload as {
    queue_size?: unknown;
    active_uploads?: unknown;
  };
  if (typeof queued !== 'number' && typeof active !== 'number') return null;
  return (
    (typeof queued === 'number' ? queued : 0) +
    (typeof active === 'number' ? active : 0)
  );
}
