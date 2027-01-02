/**
 * Device Connection Tracker
 *
 * Tracks device WebSocket connections and connection state
 */

import type { Logger } from '@civicpress/core';
import { coreInfo, coreWarn } from '@civicpress/core';
import type { DeviceManager } from './device-manager.js';
import type { DeviceEventModel } from '../models/device-event.js';
import type { DeviceDisplayStatus } from './display-settings.js';
import type { SourceReadiness } from './source-readiness.js';
import type { ControlPageStatus } from './control-page.js';
import { v4 as uuidv4 } from 'uuid';

export type ConnectionHealthState = 'online' | 'degraded' | 'offline';

export interface DeviceConnectionState {
  deviceId: string;
  connected: boolean;
  clientId?: string;
  endpoint?: 'cloud' | 'local';
  lastHeartbeat?: Date;
  connectedAt?: Date;
  connectionHealth: ConnectionHealthState;
  lastMessageAt?: Date;
  consecutiveStatusFailures: number;
  state: {
    status: 'idle' | 'recording' | 'encoding' | 'uploading';
    activeSessionId?: string;
    health?: any;
  };
  storage?: Record<string, unknown>;
  upload?: Record<string, unknown>;
  connectionInfo?: Record<string, unknown>;
  streaming?: Record<string, unknown>;
  /** Whether the chosen camera/microphone is connected; null = not known. */
  sourceReadiness?: SourceReadiness | null;
  /** The control page on the device; null = not known. */
  control?: ControlPageStatus | null;
  /**
   * Capability flags the device advertised on THIS connection (P0 contract
   * section 1). `undefined`: nothing heard yet on this connection. `null`:
   * the device reported without `protocol`, so it is legacy and must get
   * exactly the old behaviour. Reset on every new connection.
   */
  protocol?: DeviceProtocolFlags | null;
  /**
   * Version of the room screen capability (`capabilities.display`) heard on
   * THIS connection; 0 = the device reported its capabilities without it.
   * `undefined`: nothing heard yet.
   */
  displayCapability?: number;
  /** The room screen, as last reported on this connection. */
  display?: DeviceDisplayStatus;
}

/**
 * Capability flags a device advertises as `payload.protocol`, e.g.
 * `{ outbox: 1, cmd_dedupe: 1, capture_alert: 1 }`. A flag is on when its
 * value is >= 1; the number is the feature's version.
 */
export type DeviceProtocolFlags = Record<string, number>;

/**
 * The part of a device's socket the tracker needs: closing a superseded
 * connection, and terminating one the stale reaper evicts. Structural so tests
 * (and non-`ws` transports) can pass a stub.
 */
export interface TrackedSocket {
  close(code?: number, reason?: string): void;
  /**
   * Liveness (P1 contract section 9), all optional so stubs and other
   * transports keep working: `ping` sends a WebSocket ping frame (the device
   * library answers it with a pong on its own), `terminate` drops the TCP
   * connection at once (a half-open socket never completes a close
   * handshake), `on`/`off` subscribe to 'pong'.
   */
  ping?(): void;
  terminate?(): void;
  on?(event: 'pong', listener: () => void): unknown;
  off?(event: 'pong', listener: () => void): unknown;
}

/** Close code sent to a device socket that a newer connection replaced. */
export const SUPERSEDED_CLOSE_CODE = 4000;
/** Close code sent to a device socket the stale reaper evicted. */
export const STALE_CLOSE_CODE = 4008;
/**
 * Close code of a revoked (or deleted) device's socket (P2 contract section
 * 4), with the P1 close-reason format of a refused join:
 * `{"code":"PERMISSION_DENIED","errorCode":"TOKEN_REVOKED"}`.
 */
export const REVOKED_CLOSE_CODE = 4003;

/**
 * Closes a device's sockets at the realtime layer (teardown first, then the
 * error frame + 4003 close). Returns how many it closed.
 */
export type DeviceConnectionCloser = (
  deviceId: string,
  errorCode: string
) => number;

/** How often the server pings each device socket (P1 contract section 9). */
export const LIVENESS_PING_INTERVAL_MS = 30_000;
/** Pings in a row without a pong before the socket is terminated. */
export const LIVENESS_MAX_MISSED_PONGS = 2;

export class DeviceConnectionTracker {
  private connections: Map<string, DeviceConnectionState> = new Map();
  // Map clientId to deviceId for quick lookup
  private clientToDevice: Map<string, string> = new Map();
  // clientId -> its socket, when the caller supplied one. Used to close the
  // older socket when a device reconnects (MQTT-style client takeover).
  private sockets: Map<string, TrackedSocket> = new Map();
  // deviceId -> sequence of the latest registerConnection CALL. Taken before
  // the first await, so registrations are ordered by when their sockets
  // connected, not by which getDevice() lookup happened to finish first.
  private registerSeq: Map<string, number> = new Map();
  // clientId -> pings sent since the last pong, and the pong listener to
  // detach when the connection goes away.
  private liveness: Map<string, { missed: number; onPong: () => void }> =
    new Map();
  /** Realtime-layer closer (set when a realtime server is wired). */
  private connectionCloser: DeviceConnectionCloser | null = null;
  private revokedSweepRunning = false;
  /** Told of each report about a control page. */
  private controlListener:
    | ((deviceId: string, control: ControlPageStatus) => void)
    | null = null;

  constructor(
    private deviceManager: DeviceManager,
    private deviceEventModel: DeviceEventModel,
    private logger: Logger
  ) {}

  /**
   * Register device connection
   */
  async registerConnection(
    deviceId: string,
    clientId: string,
    endpoint?: 'cloud' | 'local',
    socket?: TrackedSocket
  ): Promise<void> {
    const now = new Date();
    const seq = (this.registerSeq.get(deviceId) ?? 0) + 1;
    this.registerSeq.set(deviceId, seq);

    // Check if this is the first connection (device is enrolled but not active)
    const device = await this.deviceManager.getDevice(deviceId);
    const isFirstConnection = device && device.status === 'enrolled';

    // A newer socket of this device started registering while we awaited:
    // THIS socket is the older one. Installing it now would supersede (close)
    // the newer, live socket and leave the entry on a dead one.
    if (this.registerSeq.get(deviceId) !== seq) {
      coreInfo('Device registration overtaken by a newer connection', {
        operation: 'broadcast-box:connection:register-overtaken',
        deviceId,
        clientId,
      });
      if (socket) {
        try {
          socket.close(SUPERSEDED_CLOSE_CODE, 'superseded');
        } catch {
          // already closing
        }
      }
      return;
    }

    // P2 contract section 4: revoked while this join was still in device
    // auth (the revocation found no connection to close yet). Never install
    // it: close the socket like a revoked device's (4003 TOKEN_REVOKED).
    if (device && device.status === 'revoked') {
      coreWarn('Device revoked during its join; closing the new connection', {
        operation: 'broadcast-box:connection:register-revoked',
        deviceId,
        clientId,
      });
      if (socket) {
        try {
          socket.close(
            REVOKED_CLOSE_CODE,
            JSON.stringify({
              code: 'PERMISSION_DENIED',
              errorCode: 'TOKEN_REVOKED',
            })
          );
        } catch {
          // already closing
        }
      }
      return;
    }

    const connectionState: DeviceConnectionState = {
      deviceId,
      connected: true,
      clientId,
      endpoint,
      lastHeartbeat: now,
      connectedAt: now,
      connectionHealth: 'online',
      lastMessageAt: now,
      consecutiveStatusFailures: 0,
      state: {
        status: 'idle',
      },
    };

    // A device has ONE live connection. If an older socket is still tracked
    // (the device reconnected before the server saw the old one close — a
    // half-open link, a tunnel restart), it is superseded: close it so it
    // cannot linger, and so its late close can't be mistaken for this one's.
    const previous = this.connections.get(deviceId);
    this.connections.set(deviceId, connectionState);
    this.clientToDevice.set(clientId, deviceId);
    if (socket) {
      this.sockets.set(clientId, socket);
      this.watchLiveness(clientId, socket);
    }
    if (previous?.clientId && previous.clientId !== clientId) {
      this.closeSuperseded(deviceId, previous.clientId);
    }

    // Activate device on first connection (if enrolled)
    if (isFirstConnection) {
      try {
        await this.deviceManager.activateDevice(deviceId);
        coreInfo('Device activated on first connection', {
          operation: 'broadcast-box:connection:activated',
          deviceId,
          clientId,
        });
      } catch (error) {
        coreWarn('Failed to activate device on first connection', {
          operation: 'broadcast-box:connection:activation-failed',
          deviceId,
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
        // Continue with connection registration even if activation fails
      }
    }

    // Update device last seen
    await this.deviceManager.updateLastSeen(deviceId);

    // Log connection event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId,
      eventType: 'device.connected',
      eventData: {
        clientId,
        endpoint,
        connectedAt: now.toISOString(),
        activated: isFirstConnection,
      },
    });

    coreInfo('Device connection registered', {
      operation: 'broadcast-box:connection:registered',
      deviceId,
      clientId,
      activated: isFirstConnection,
    });
  }

  /**
   * Unregister device connection
   */
  async unregisterConnection(
    deviceId: string,
    clientId?: string
  ): Promise<void> {
    if (clientId) {
      this.clientToDevice.delete(clientId);
      this.forgetSocket(clientId);
    }

    const connection = this.connections.get(deviceId);
    if (!connection) {
      return;
    }

    // Compare-and-delete: a late close from an OLD socket must not remove the
    // device's CURRENT connection. Without this check a reconnect followed by
    // the old socket's close left a live, reporting device that could not be
    // commanded ("not connected") until it happened to reconnect again.
    if (clientId && connection.clientId && connection.clientId !== clientId) {
      coreInfo('Ignoring close of a superseded device connection', {
        operation: 'broadcast-box:connection:superseded-close',
        deviceId,
        closedClientId: clientId,
        currentClientId: connection.clientId,
      });
      return;
    }

    // Remove from maps
    this.connections.delete(deviceId);
    if (connection.clientId) {
      this.clientToDevice.delete(connection.clientId);
      this.forgetSocket(connection.clientId);
    }

    // Log disconnection event
    await this.deviceEventModel.create({
      id: uuidv4(),
      deviceId,
      eventType: 'device.disconnected',
      eventData: {
        clientId: clientId || connection.clientId,
        disconnectedAt: new Date().toISOString(),
        duration: connection.connectedAt
          ? Math.floor((Date.now() - connection.connectedAt.getTime()) / 1000)
          : undefined,
      },
    });

    coreInfo('Device connection unregistered', {
      operation: 'broadcast-box:connection:unregistered',
      deviceId,
      clientId: clientId || connection.clientId,
    });
  }

  /** The clientId of the device's current connection, if any. */
  getCurrentClientId(deviceId: string): string | undefined {
    return this.connections.get(deviceId)?.clientId;
  }

  /**
   * Close the socket of a connection that a newer one replaced. Best-effort:
   * the socket may already be closing. Its eventual close event reaches
   * unregisterConnection with the OLD clientId, which the compare-and-delete
   * above turns into a no-op for the live entry.
   */
  private closeSuperseded(deviceId: string, oldClientId: string): void {
    const socket = this.sockets.get(oldClientId);
    this.forgetSocket(oldClientId);
    coreInfo('Device reconnected; closing the superseded connection', {
      operation: 'broadcast-box:connection:superseded',
      deviceId,
      oldClientId,
      hasSocket: Boolean(socket),
    });
    if (!socket) return;
    try {
      socket.close(SUPERSEDED_CLOSE_CODE, 'superseded');
    } catch (error) {
      coreWarn('Failed to close superseded device socket', {
        operation: 'broadcast-box:connection:superseded-close-failed',
        deviceId,
        oldClientId,
        error,
      });
    }
  }

  /**
   * Update device heartbeat
   */
  async updateHeartbeat(deviceId: string): Promise<void> {
    const connection = this.connections.get(deviceId);
    if (!connection) {
      coreWarn('Heartbeat received for unregistered device', {
        operation: 'broadcast-box:connection:heartbeat-unknown',
        deviceId,
      });
      return;
    }

    connection.lastHeartbeat = new Date();
    this.connections.set(deviceId, connection);

    // Update device last seen
    await this.deviceManager.updateLastSeen(deviceId);
  }

  /**
   * Update device state
   */
  updateDeviceState(
    deviceId: string,
    state: Partial<DeviceConnectionState['state']>
  ): void {
    const connection = this.connections.get(deviceId);
    if (!connection) {
      return;
    }

    connection.state = {
      ...connection.state,
      ...state,
    };

    this.connections.set(deviceId, connection);
  }

  /**
   * Record the capability flags the device advertised on its current
   * connection (`null` = it reported without any: legacy). Returns true when
   * this changes what was known for the connection. No-op (false) when the
   * device has no tracked connection.
   */
  setProtocol(deviceId: string, flags: DeviceProtocolFlags | null): boolean {
    const connection = this.connections.get(deviceId);
    if (!connection) return false;
    const before = connection.protocol;
    connection.protocol = flags;
    return (
      before === undefined || JSON.stringify(before) !== JSON.stringify(flags)
    );
  }

  /**
   * The flags the device advertised on its current connection: `undefined`
   * when it is not connected or has not reported yet, `null` when legacy.
   */
  getProtocol(deviceId: string): DeviceProtocolFlags | null | undefined {
    return this.connections.get(deviceId)?.protocol;
  }

  /** Record what the device said on this connection about its room screen. */
  setDisplay(
    deviceId: string,
    heard: { capability?: number; status?: DeviceDisplayStatus }
  ): void {
    const connection = this.connections.get(deviceId);
    if (!connection) return;
    if (heard.capability !== undefined) {
      connection.displayCapability = heard.capability;
    }
    if (heard.status) connection.display = heard.status;
  }

  /**
   * Get connection state for device
   */
  getConnectionState(deviceId: string): DeviceConnectionState | null {
    return this.connections.get(deviceId) || null;
  }

  /**
   * Get device ID from client ID
   */
  getDeviceIdFromClient(clientId: string): string | null {
    return this.clientToDevice.get(clientId) || null;
  }

  /**
   * Check if device is connected
   */
  isConnected(deviceId: string): boolean {
    const connection = this.connections.get(deviceId);
    return connection?.connected === true;
  }

  /**
   * Get all connected devices
   */
  getConnectedDevices(): string[] {
    return Array.from(this.connections.keys()).filter((deviceId) =>
      this.isConnected(deviceId)
    );
  }

  /**
   * Record that a message was received from a device (updates lastMessageAt).
   */
  recordMessageReceived(deviceId: string): void {
    const connection = this.connections.get(deviceId);
    if (!connection) return;
    connection.lastMessageAt = new Date();
    // Any frame from the current socket proves it is alive, like a pong.
    const live = connection.clientId
      ? this.liveness.get(connection.clientId)
      : undefined;
    if (live) live.missed = 0;
    if (connection.connectionHealth === 'degraded') {
      connection.connectionHealth = 'online';
    }
    this.connections.set(deviceId, connection);
  }

  /**
   * Record a status report failure (e.g. unparseable status message).
   * After 3 consecutive failures, mark connection health as offline.
   */
  recordStatusFailure(deviceId: string): void {
    const connection = this.connections.get(deviceId);
    if (!connection) return;
    connection.consecutiveStatusFailures += 1;
    if (connection.consecutiveStatusFailures >= 3) {
      connection.connectionHealth = 'offline';
    }
    this.connections.set(deviceId, connection);
  }

  /**
   * Reset status failure counter (called on successful status parse).
   */
  resetStatusFailures(deviceId: string): void {
    const connection = this.connections.get(deviceId);
    if (!connection) return;
    connection.consecutiveStatusFailures = 0;
    if (connection.connectionHealth === 'offline') {
      connection.connectionHealth = 'online';
    }
    this.connections.set(deviceId, connection);
  }

  /**
   * Update extended status sections (storage, upload, connection info, streaming,
   * source readiness, control page).
   */
  updateExtendedStatus(
    deviceId: string,
    sections: {
      storage?: Record<string, unknown>;
      upload?: Record<string, unknown>;
      connectionInfo?: Record<string, unknown>;
      streaming?: Record<string, unknown>;
      sourceReadiness?: SourceReadiness | null;
      control?: ControlPageStatus | null;
    }
  ): void {
    const connection = this.connections.get(deviceId);
    if (!connection) return;
    if (sections.storage !== undefined) connection.storage = sections.storage;
    if (sections.upload !== undefined) connection.upload = sections.upload;
    if (sections.connectionInfo !== undefined)
      connection.connectionInfo = sections.connectionInfo;
    if (sections.streaming !== undefined)
      connection.streaming = sections.streaming;
    if (sections.sourceReadiness !== undefined)
      connection.sourceReadiness = sections.sourceReadiness;
    if (sections.control !== undefined) connection.control = sections.control;
    if (sections.control) this.controlListener?.(deviceId, sections.control);
    this.connections.set(deviceId, connection);
  }

  private healthMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private staleReaperInterval: ReturnType<typeof setInterval> | null = null;
  private livenessInterval: ReturnType<typeof setInterval> | null = null;

  /**
   * Start BOTH the health monitor and the stale-connection reaper. These were
   * implemented but never wired, so a device that dropped without a clean
   * disconnect stayed `connected=true` forever — blocking new sessions on
   * that device. Pair with stop() at shutdown (the timers are not unref'd).
   */
  start(
    healthIntervalMs = 15000,
    reapIntervalMs = 60000,
    staleTimeoutMs = 90000,
    pingIntervalMs = LIVENESS_PING_INTERVAL_MS
  ): void {
    this.startHealthMonitor(healthIntervalMs);
    this.startLiveness(pingIntervalMs);
    this.stopStaleReaper();
    this.staleReaperInterval = setInterval(() => {
      void this.cleanupStaleConnections(staleTimeoutMs)
        .catch((error) => {
          coreWarn('Stale-connection reaper failed', {
            operation: 'broadcast-box:connection:reaper',
            error: error instanceof Error ? error.message : String(error),
          });
        })
        // P2: a device revoked elsewhere (or its row deleted) is closed too.
        .then(() => this.sweepRevoked())
        .catch((error) => {
          coreWarn('Revoked-device sweep failed', {
            operation: 'broadcast-box:connection:revoked-sweep',
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, reapIntervalMs);
  }

  setControlListener(
    listener: (deviceId: string, control: ControlPageStatus) => void
  ): void {
    this.controlListener = listener;
  }

  /** Use the realtime server to close sockets of revoked devices. */
  setConnectionCloser(closer: DeviceConnectionCloser | null): void {
    this.connectionCloser = closer;
  }

  /**
   * P2 contract section 4: close every open socket of `deviceId` with 4003
   * and errorCode `TOKEN_REVOKED` (the device was revoked or its row
   * deleted) and drop its entry. Through the realtime server when one is
   * wired (its teardown runs first, so frames still in flight are ignored);
   * otherwise the tracked socket is closed directly. Returns the count.
   */
  closeRevokedDevice(deviceId: string, errorCode = 'TOKEN_REVOKED'): number {
    const clientId = this.connections.get(deviceId)?.clientId;
    let closed = 0;
    if (this.connectionCloser) {
      try {
        closed = this.connectionCloser(deviceId, errorCode);
      } catch (error) {
        coreWarn('Realtime close of a revoked device failed', {
          operation: 'broadcast-box:connection:revoke-close-error',
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const socket = clientId ? this.sockets.get(clientId) : undefined;
    if (closed === 0 && socket) {
      try {
        socket.close(
          REVOKED_CLOSE_CODE,
          JSON.stringify({ code: 'PERMISSION_DENIED', errorCode })
        );
        closed = 1;
      } catch {
        // already closing
      }
    }
    if (clientId) {
      void this.unregisterConnection(deviceId, clientId).catch((error) => {
        coreWarn('Failed to record a revoked device disconnect', {
          operation: 'broadcast-box:connection:revoke-unregister-failed',
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    if (closed > 0) {
      coreWarn('Closed the connection of a revoked device', {
        operation: 'broadcast-box:connection:revoked-closed',
        deviceId,
        errorCode,
        closed,
      });
    }
    return closed;
  }

  /**
   * Close the sockets of tracked devices whose row is now revoked or gone
   * (a revocation from another process, or a row deleted by hand). A row
   * that cannot be read is left alone (a DB hiccup never disconnects a
   * device). Returns the device ids closed.
   */
  async sweepRevoked(): Promise<string[]> {
    if (this.revokedSweepRunning) return [];
    this.revokedSweepRunning = true;
    const closed: string[] = [];
    try {
      for (const deviceId of [...this.connections.keys()]) {
        let device: Awaited<ReturnType<DeviceManager['getDevice']>>;
        try {
          device = await this.deviceManager.getDevice(deviceId);
        } catch {
          continue;
        }
        if (!device || device.status === 'revoked') {
          this.closeRevokedDevice(deviceId, 'TOKEN_REVOKED');
          closed.push(deviceId);
        }
      }
    } finally {
      this.revokedSweepRunning = false;
    }
    return closed;
  }

  /** Stop the periodic tasks. */
  stop(): void {
    this.stopHealthMonitor();
    this.stopStaleReaper();
    this.stopLiveness();
  }

  /**
   * Ping every tracked device socket each `intervalMs` (P1 contract section
   * 9). A half-open TCP connection (a link that died without a FIN: a
   * pulled cable, a NAT that forgot the flow) never errors on the server
   * side; without this the device stayed "connected" and uncommandable
   * until the stale reaper noticed its silence.
   */
  startLiveness(intervalMs: number = LIVENESS_PING_INTERVAL_MS): void {
    this.stopLiveness();
    if (!(intervalMs > 0)) return;
    this.livenessInterval = setInterval(() => {
      this.sweepLiveness();
    }, intervalMs);
  }

  stopLiveness(): void {
    if (this.livenessInterval) {
      clearInterval(this.livenessInterval);
      this.livenessInterval = null;
    }
  }

  /**
   * One liveness round: a socket that has not answered the last
   * LIVENESS_MAX_MISSED_PONGS pings is terminated and its entry removed
   * (compare-and-delete on its clientId); every other socket is pinged.
   * Returns the device ids whose socket was terminated.
   */
  sweepLiveness(maxMissed: number = LIVENESS_MAX_MISSED_PONGS): string[] {
    const terminated: string[] = [];
    for (const [deviceId, connection] of this.connections.entries()) {
      const clientId = connection.clientId;
      if (!clientId) continue;
      const socket = this.sockets.get(clientId);
      const live = this.liveness.get(clientId);
      if (!socket || !live || typeof socket.ping !== 'function') continue;

      if (live.missed >= maxMissed) {
        terminated.push(deviceId);
        coreWarn('Device socket did not answer pings; terminating it', {
          operation: 'broadcast-box:connection:liveness-terminated',
          deviceId,
          clientId,
          missedPongs: live.missed,
        });
        this.terminateSocket(socket);
        // The socket's close event unregisters it too; this one covers a
        // transport that never emits it. Both are compare-and-delete.
        void this.unregisterConnection(deviceId, clientId).catch((error) => {
          coreWarn('Failed to record a terminated device connection', {
            operation: 'broadcast-box:connection:liveness-unregister-failed',
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        continue;
      }

      live.missed += 1;
      try {
        socket.ping();
      } catch {
        // A socket that cannot even send a ping is gone: the next round
        // terminates it (missed keeps counting).
      }
    }
    return terminated;
  }

  /** Track pongs for a socket that can be pinged. */
  private watchLiveness(clientId: string, socket: TrackedSocket): void {
    if (typeof socket.ping !== 'function') return;
    const entry = {
      missed: 0,
      onPong: () => {
        entry.missed = 0;
      },
    };
    this.liveness.set(clientId, entry);
    try {
      socket.on?.('pong', entry.onPong);
    } catch {
      // a transport without events: messages still reset the count
    }
  }

  /** Drop a socket and its pong listener. */
  private forgetSocket(clientId: string): void {
    const socket = this.sockets.get(clientId);
    const live = this.liveness.get(clientId);
    if (socket && live) {
      try {
        socket.off?.('pong', live.onPong);
      } catch {
        // nothing to detach
      }
    }
    this.liveness.delete(clientId);
    this.sockets.delete(clientId);
  }

  /** Drop the connection now; close() when the transport cannot terminate. */
  private terminateSocket(
    socket: TrackedSocket,
    code = STALE_CLOSE_CODE
  ): void {
    try {
      if (typeof socket.terminate === 'function') {
        socket.terminate();
      } else {
        socket.close(code, 'stale');
      }
    } catch {
      // already closed
    }
  }

  private stopStaleReaper(): void {
    if (this.staleReaperInterval) {
      clearInterval(this.staleReaperInterval);
      this.staleReaperInterval = null;
    }
  }

  /**
   * Start periodic health monitoring.
   * Checks staleness: >90s without message → offline, >60s → degraded.
   */
  startHealthMonitor(intervalMs: number = 15000): void {
    this.stopHealthMonitor();
    this.healthMonitorInterval = setInterval(() => {
      const now = Date.now();
      for (const [, connection] of this.connections.entries()) {
        if (!connection.connected) continue;
        const lastMsg = connection.lastMessageAt ?? connection.lastHeartbeat;
        if (!lastMsg) continue;
        const elapsed = now - lastMsg.getTime();
        if (elapsed > 90_000) {
          connection.connectionHealth = 'offline';
        } else if (elapsed > 60_000) {
          connection.connectionHealth = 'degraded';
        }
      }
    }, intervalMs);
  }

  /**
   * Stop periodic health monitoring.
   */
  stopHealthMonitor(): void {
    if (this.healthMonitorInterval) {
      clearInterval(this.healthMonitorInterval);
      this.healthMonitorInterval = null;
    }
  }

  /**
   * Cleanup stale connections (devices that haven't sent heartbeat in timeout period)
   */
  async cleanupStaleConnections(timeoutMs: number = 90 * 1000): Promise<void> {
    const now = Date.now();
    const staleDevices: string[] = [];
    // The clientId that went stale, taken at scan time: an eviction below
    // awaits a DB write, and a device that reconnects meanwhile has a NEW
    // clientId whose connection is not stale and must be left alone.
    const staleClient = new Map<string, string | undefined>();

    for (const [deviceId, connection] of this.connections.entries()) {
      const lastActivity = connection.lastMessageAt ?? connection.lastHeartbeat;
      if (!lastActivity) {
        continue;
      }

      const timeSinceActivity = now - lastActivity.getTime();
      if (timeSinceActivity > timeoutMs) {
        staleDevices.push(deviceId);
        staleClient.set(deviceId, connection.clientId);
      }
    }

    for (const deviceId of staleDevices) {
      const scannedClientId = staleClient.get(deviceId);
      if (this.connections.get(deviceId)?.clientId !== scannedClientId) {
        // Reconnected since the scan: the stale socket was already closed as
        // superseded, and the new connection is fresh.
        continue;
      }
      // Evicting only the entry left a still-open socket that could never be
      // commanded again (only a NEW connection re-registers). Close it so the
      // device reconnects and registers afresh.
      // Per device: one failed bookkeeping write (the disconnect event insert
      // on a full disk) must neither skip closing this socket nor abort the
      // sweep for the remaining stale devices. unregisterConnection drops the
      // in-memory entry before it writes, so the eviction itself has happened.
      const clientId = this.connections.get(deviceId)?.clientId;
      const socket = clientId ? this.sockets.get(clientId) : undefined;
      try {
        // Compare-and-delete: the device may have reconnected while an
        // earlier eviction in this sweep awaited its DB write; only the
        // connection that went stale is removed.
        await this.unregisterConnection(deviceId, clientId);
      } catch (error) {
        coreWarn('Failed to record stale device disconnect', {
          operation: 'broadcast-box:connection:stale-unregister-failed',
          deviceId,
          error,
        });
      } finally {
        if (socket) {
          // Close with the stale code (a live but silent device learns why),
          // then terminate: a half-open socket never answers the close
          // handshake and would otherwise linger until the ws close timeout.
          try {
            socket.close(STALE_CLOSE_CODE, 'stale');
          } catch {
            // already closing — nothing to do
          }
          try {
            socket.terminate?.();
          } catch {
            // already gone
          }
        }
      }
    }

    if (staleDevices.length > 0) {
      coreInfo('Cleaned up stale device connections', {
        operation: 'broadcast-box:connection:cleanup',
        count: staleDevices.length,
        devices: staleDevices,
      });
    }
  }

  /**
   * Get connection statistics
   */
  getStats(): {
    totalConnections: number;
    connectedDevices: number;
    devices: Array<{
      deviceId: string;
      connected: boolean;
      lastHeartbeat?: Date;
    }>;
  } {
    const devices = Array.from(this.connections.entries()).map(
      ([deviceId, connection]) => ({
        deviceId,
        connected: connection.connected,
        lastHeartbeat: connection.lastHeartbeat,
      })
    );

    return {
      totalConnections: this.connections.size,
      connectedDevices: devices.filter((d) => d.connected).length,
      devices,
    };
  }
}
