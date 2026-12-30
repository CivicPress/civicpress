/**
 * Resilience P0-A (G06, G09): a device reconnect must never leave the live
 * connection untracked, and a failed disconnect bookkeeping write must never
 * become an unhandled rejection.
 *
 *  - PP-13 / LC-04: unregisterConnection deleted by deviceId without checking
 *    the clientId, so the OLD socket's late close removed the NEW socket's
 *    entry. The device kept reporting but could not be commanded.
 *  - rejectPendingForDevice was keyed by device only, so that same late close
 *    rejected commands in flight on the new socket.
 *  - PP-04: onDisconnect called the async unregisterConnection without a
 *    .catch; a DB error (SQLITE_FULL) there killed the process.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DeviceConnectionTracker,
  SUPERSEDED_CLOSE_CODE,
  STALE_CLOSE_CODE,
} from '../services/device-connection-tracker.js';
import { DeviceCommandService } from '../services/device-command-service.js';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

function makeTracker(create = vi.fn().mockResolvedValue(undefined)) {
  const deviceManager = {
    updateLastSeen: vi.fn().mockResolvedValue(undefined),
    getDevice: vi.fn().mockResolvedValue(null),
  };
  return {
    tracker: new DeviceConnectionTracker(
      deviceManager as any,
      { create } as any,
      logger
    ),
    create,
  };
}

const socket = () => ({ close: vi.fn() });

describe('DeviceConnectionTracker takeover', () => {
  it('a late close of the old socket leaves the new connection tracked', async () => {
    const { tracker } = makeTracker();
    const oldWs = socket();
    const newWs = socket();

    await tracker.registerConnection('dev-1', 'client-A', 'cloud', oldWs);
    await tracker.registerConnection('dev-1', 'client-B', 'cloud', newWs);
    // The old socket finally closes AFTER the new one registered.
    await tracker.unregisterConnection('dev-1', 'client-A');

    expect(tracker.isConnected('dev-1')).toBe(true);
    expect(tracker.getConnectionState('dev-1')?.clientId).toBe('client-B');
    expect(tracker.getDeviceIdFromClient('client-B')).toBe('dev-1');
    expect(tracker.getDeviceIdFromClient('client-A')).toBeNull();
  });

  it('closes the superseded socket with code 4000, never the new one', async () => {
    const { tracker } = makeTracker();
    const oldWs = socket();
    const newWs = socket();

    await tracker.registerConnection('dev-1', 'client-A', 'cloud', oldWs);
    await tracker.registerConnection('dev-1', 'client-B', 'cloud', newWs);

    expect(oldWs.close).toHaveBeenCalledWith(
      SUPERSEDED_CLOSE_CODE,
      'superseded'
    );
    expect(newWs.close).not.toHaveBeenCalled();
  });

  it('race: an older registration that finishes LAST never closes the newer live socket', async () => {
    // A's onConnect is still awaiting getDevice when the device (after a
    // tunnel blip) opens B, whose lookup returns first.
    const deviceManager = {
      updateLastSeen: vi.fn().mockResolvedValue(undefined),
      getDevice: vi.fn(),
    };
    let releaseA!: (v: null) => void;
    deviceManager.getDevice
      .mockImplementationOnce(() => new Promise((r) => (releaseA = r)))
      .mockResolvedValueOnce(null);
    const tracker = new DeviceConnectionTracker(
      deviceManager as any,
      { create: vi.fn().mockResolvedValue(undefined) } as any,
      logger
    );
    const wsA = socket();
    const wsB = socket();

    const regA = tracker.registerConnection('dev-1', 'client-A', 'cloud', wsA);
    await tracker.registerConnection('dev-1', 'client-B', 'cloud', wsB);
    releaseA(null);
    await regA;

    expect(wsB.close).not.toHaveBeenCalled();
    expect(wsA.close).toHaveBeenCalledWith(SUPERSEDED_CLOSE_CODE, 'superseded');
    expect(tracker.getConnectionState('dev-1')?.clientId).toBe('client-B');
    expect(tracker.getDeviceIdFromClient('client-A')).toBeNull();
    expect(tracker.getDeviceIdFromClient('client-B')).toBe('dev-1');
  });

  it('the close of the current socket still unregisters it', async () => {
    const { tracker } = makeTracker();
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', socket());
    await tracker.unregisterConnection('dev-1', 'client-A');
    expect(tracker.isConnected('dev-1')).toBe(false);
  });

  it('the stale reaper terminates the evicted socket so the device reconnects', async () => {
    const { tracker } = makeTracker();
    const ws = socket();
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', ws);
    const state = tracker.getConnectionState('dev-1')!;
    state.lastMessageAt = new Date(Date.now() - 10 * 60_000);
    state.lastHeartbeat = state.lastMessageAt;

    await tracker.cleanupStaleConnections(90_000);

    expect(tracker.isConnected('dev-1')).toBe(false);
    expect(ws.close).toHaveBeenCalledWith(STALE_CLOSE_CODE, 'stale');
  });
});

describe('stale reaper with a failing disconnect insert', () => {
  it('still evicts and closes every stale socket', async () => {
    const full = Object.assign(new Error('database or disk is full'), {
      code: 'SQLITE_FULL',
    });
    const { tracker } = makeTracker();
    const a = socket();
    const b = socket();
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', a);
    await tracker.registerConnection('dev-2', 'client-B', 'cloud', b);
    for (const id of ['dev-1', 'dev-2']) {
      const st = tracker.getConnectionState(id)!;
      st.lastMessageAt = new Date(Date.now() - 10 * 60_000);
      st.lastHeartbeat = st.lastMessageAt;
    }
    (tracker as any).deviceEventModel = {
      create: vi.fn().mockRejectedValue(full),
    };

    await expect(
      tracker.cleanupStaleConnections(90_000)
    ).resolves.toBeUndefined();

    expect(tracker.isConnected('dev-1')).toBe(false);
    expect(tracker.isConnected('dev-2')).toBe(false);
    expect(a.close).toHaveBeenCalledWith(STALE_CLOSE_CODE, 'stale');
    expect(b.close).toHaveBeenCalledWith(STALE_CLOSE_CODE, 'stale');
  });
});

describe('rejectPendingForDevice is scoped to the closing client', () => {
  function makeService() {
    const svc = new DeviceCommandService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      logger
    );
    const pending = (svc as any).pendingCommands as Map<string, any>;
    const add = (id: string, clientId?: string) => {
      const reject = vi.fn(() => pending.delete(id));
      pending.set(id, {
        resolve: vi.fn(),
        reject,
        timeout: setTimeout(() => {}, 0),
        deviceUuid: 'uuid-1',
        clientId,
      });
      return reject;
    };
    return { svc, add };
  }

  it('rejects only the commands sent on the closing socket', () => {
    const { svc, add } = makeService();
    const onOld = add('c1', 'client-A');
    const onNew = add('c2', 'client-B');

    expect(svc.rejectPendingForDevice('uuid-1', 'client-A')).toBe(1);
    expect(onOld).toHaveBeenCalledTimes(1);
    expect(onNew).not.toHaveBeenCalled();
  });

  it('without a clientId rejects every command for the device (old behaviour)', () => {
    const { svc, add } = makeService();
    const a = add('c1', 'client-A');
    const b = add('c2', 'client-B');
    expect(svc.rejectPendingForDevice('uuid-1')).toBe(2);
    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });
});

describe('DeviceRoomHandler.onDisconnect never leaves a rejection floating', () => {
  let unhandled: unknown[];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it('a failing DB insert in unregisterConnection is caught and logged', async () => {
    const full = Object.assign(new Error('database or disk is full'), {
      code: 'SQLITE_FULL',
    });
    const { tracker } = makeTracker(vi.fn().mockRejectedValue(full));
    // Register directly with a working insert, then make the disconnect
    // insert fail.
    (tracker as any).deviceEventModel = {
      create: vi.fn().mockResolvedValue(undefined),
    };
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', socket());
    (tracker as any).deviceEventModel = {
      create: vi.fn().mockRejectedValue(full),
    };

    const rejectPendingForDevice = vi.fn().mockReturnValue(0);
    const handler = createDeviceRoomHandler({
      logger,
      connectionTracker: tracker,
      deviceCommandService: { rejectPendingForDevice },
    } as any);

    handler.onDisconnect!({
      clientId: 'client-A',
      auth: {
        success: true,
        clientMetadata: { isDevice: true },
        deviceAuth: { deviceId: 'dev-1', deviceUuid: 'uuid-1' },
      },
      room: { getState: () => ({ participants: [] }) },
    } as any);

    // Let the rejected insert settle and Node's unhandled-rejection check run.
    await new Promise((r) => setTimeout(r, 20));

    expect(unhandled).toEqual([]);
    expect(rejectPendingForDevice).toHaveBeenCalledWith('uuid-1', 'client-A');
  });
});
