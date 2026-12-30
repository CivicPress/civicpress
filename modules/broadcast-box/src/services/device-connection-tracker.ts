/**
 * Device Connection Tracker
 *
 * Tracks device WebSocket connections and connection state
 */

import type { Logger } from '@civicpress/core';
import { coreInfo, coreWarn } from '@civicpress/core';
import type { DeviceManager } from './device-manager.js';
import type { DeviceEventModel } from '../models/device-event.js';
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
  /**
   * Capability flags the device advertised on THIS connection (P0 contract
   * section 1). `undefined`: nothing heard yet on this connection. `null`:
   * the device reported without `protocol`, so it is legacy and must get
   * exactly the old behaviour. Reset on every new connection.
   */
  protocol?: DeviceProtocolFlags | null;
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
}

/** Close code sent to a device socket that a newer connection replaced. */
export const SUPERSEDED_CLOSE_CODE = 4000;
/** Close code sent to a device socket the stale reaper evicted. */
export const STALE_CLOSE_CODE = 4008;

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
      this.sockets.delete(clientId);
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
      this.sockets.delete(connection.clientId);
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
    this.sockets.delete(oldClientId);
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
   * Update extended status sections (storage, upload, connection info, streaming).
   */
  updateExtendedStatus(
    deviceId: string,
    sections: {
      storage?: Record<string, unknown>;
      upload?: Record<string, unknown>;
      connectionInfo?: Record<string, unknown>;
      streaming?: Record<string, unknown>;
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
    this.connections.set(deviceId, connection);
  }

  private healthMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private staleReaperInterval: ReturnType<typeof setInterval> | null = null;

  /**
   * Start BOTH the health monitor and the stale-connection reaper. These were
   * implemented but never wired, so a device that dropped without a clean
   * disconnect stayed `connected=true` forever — blocking new sessions on
   * that device. Pair with stop() at shutdown (the timers are not unref'd).
   */
  start(
    healthIntervalMs = 15000,
    reapIntervalMs = 60000,
    staleTimeoutMs = 90000
  ): void {
    this.startHealthMonitor(healthIntervalMs);
    this.stopStaleReaper();
    this.staleReaperInterval = setInterval(() => {
      void this.cleanupStaleConnections(staleTimeoutMs).catch((error) => {
        coreWarn('Stale-connection reaper failed', {
          operation: 'broadcast-box:connection:reaper',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, reapIntervalMs);
  }

  /** Stop both periodic tasks. */
  stop(): void {
    this.stopHealthMonitor();
    this.stopStaleReaper();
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

    for (const [deviceId, connection] of this.connections.entries()) {
      const lastActivity = connection.lastMessageAt ?? connection.lastHeartbeat;
      if (!lastActivity) {
        continue;
      }

      const timeSinceActivity = now - lastActivity.getTime();
      if (timeSinceActivity > timeoutMs) {
        staleDevices.push(deviceId);
      }
    }

    for (const deviceId of staleDevices) {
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
        await this.unregisterConnection(deviceId);
      } catch (error) {
        coreWarn('Failed to record stale device disconnect', {
          operation: 'broadcast-box:connection:stale-unregister-failed',
          deviceId,
          error,
        });
      } finally {
        if (socket) {
          try {
            socket.close(STALE_CLOSE_CODE, 'stale');
          } catch {
            // already closing — nothing to do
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
