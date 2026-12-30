/**
 * Resilience P1-H (P1 contract section 9): tracker liveness.
 *
 *  - The server pings every tracked device socket; a socket that misses 2
 *    pongs in a row is TERMINATED and its entry removed (compare-and-delete
 *    on clientId), so a half-open link no longer leaves a "connected" device
 *    that cannot be commanded.
 *  - A pong, or any frame from the device, resets the count.
 *  - The stale reaper terminates the socket (not only the entry) and removes
 *    only the connection that went stale.
 *
 * Fault injection: a real `ws` server and client where the client stops
 * answering pings (`autoPong: false`, the in-process stand-in for a
 * blackholed TCP path); the device then reconnects and is commandable.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DeviceConnectionTracker,
  LIVENESS_MAX_MISSED_PONGS,
  LIVENESS_PING_INTERVAL_MS,
  STALE_CLOSE_CODE,
} from '../services/device-connection-tracker.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

function makeTracker() {
  const deviceManager = {
    updateLastSeen: vi.fn().mockResolvedValue(undefined),
    getDevice: vi.fn().mockResolvedValue(null),
  };
  const create = vi.fn().mockResolvedValue(undefined);
  return new DeviceConnectionTracker(
    deviceManager as any,
    { create } as any,
    logger
  );
}

/** A socket stub with ping/pong/terminate. */
class FakeSocket extends EventEmitter {
  pings = 0;
  close = vi.fn();
  terminate = vi.fn();
  ping() {
    this.pings += 1;
  }
  pong() {
    this.emit('pong');
  }
}

describe('DeviceConnectionTracker liveness (unit)', () => {
  it('uses the contract numbers: ping every 30 s, terminate after 2 missed pongs', () => {
    expect(LIVENESS_PING_INTERVAL_MS).toBe(30_000);
    expect(LIVENESS_MAX_MISSED_PONGS).toBe(2);
  });

  it('terminates a socket that misses 2 pongs, and removes its entry', async () => {
    const tracker = makeTracker();
    const ws = new FakeSocket();
    await tracker.registerConnection('dev-1', 'c-1', 'cloud', ws);

    expect(tracker.sweepLiveness()).toEqual([]); // ping 1
    expect(tracker.sweepLiveness()).toEqual([]); // ping 2
    expect(ws.pings).toBe(2);
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(tracker.sweepLiveness()).toEqual(['dev-1']); // 2 unanswered
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(tracker.isConnected('dev-1')).toBe(false);
  });

  it('a pong (or any message) resets the count', async () => {
    const tracker = makeTracker();
    const ws = new FakeSocket();
    await tracker.registerConnection('dev-1', 'c-1', 'cloud', ws);

    for (let i = 0; i < 10; i++) {
      tracker.sweepLiveness();
      if (i % 2 === 0) ws.pong();
      else tracker.recordMessageReceived('dev-1');
    }
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(tracker.isConnected('dev-1')).toBe(true);
    expect(ws.pings).toBe(10);
  });

  it('a pong of a superseded socket does not keep the new one alive, and the old listener is detached', async () => {
    const tracker = makeTracker();
    const oldWs = new FakeSocket();
    const newWs = new FakeSocket();
    await tracker.registerConnection('dev-1', 'c-old', 'cloud', oldWs);
    await tracker.registerConnection('dev-1', 'c-new', 'cloud', newWs);
    expect(oldWs.listenerCount('pong')).toBe(0);

    tracker.sweepLiveness();
    tracker.sweepLiveness();
    oldWs.pong();
    expect(tracker.sweepLiveness()).toEqual(['dev-1']);
    expect(newWs.terminate).toHaveBeenCalled();
    expect(oldWs.pings).toBe(0);
  });

  it('a socket stub without ping is left alone (old transports)', async () => {
    const tracker = makeTracker();
    const ws = { close: vi.fn() };
    await tracker.registerConnection('dev-1', 'c-1', 'cloud', ws);
    for (let i = 0; i < 5; i++) expect(tracker.sweepLiveness()).toEqual([]);
    expect(tracker.isConnected('dev-1')).toBe(true);
  });

  it('the stale reaper terminates the socket, and removes only the stale connection', async () => {
    const tracker = makeTracker();
    const ws = new FakeSocket();
    await tracker.registerConnection('dev-1', 'c-1', 'cloud', ws);
    const state = tracker.getConnectionState('dev-1')!;
    state.lastMessageAt = new Date(Date.now() - 120_000);

    await tracker.cleanupStaleConnections(90_000);
    expect(ws.close).toHaveBeenCalledWith(STALE_CLOSE_CODE, 'stale');
    expect(ws.terminate).toHaveBeenCalled();
    expect(tracker.isConnected('dev-1')).toBe(false);
  });

  it('reaper: a device that reconnects while an earlier eviction awaits is not removed', async () => {
    const deviceManager = {
      updateLastSeen: vi.fn().mockResolvedValue(undefined),
      getDevice: vi.fn().mockResolvedValue(null),
    };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const create = vi.fn(async (event: any) => {
      // The first eviction's disconnect write is slow.
      if (event.eventType === 'device.disconnected' && calls++ === 0) {
        await gate;
      }
    });
    const tracker = new DeviceConnectionTracker(
      deviceManager as any,
      { create } as any,
      logger
    );
    const a = new FakeSocket();
    const b = new FakeSocket();
    await tracker.registerConnection('dev-a', 'a-1', 'cloud', a);
    await tracker.registerConnection('dev-b', 'b-1', 'cloud', b);
    const old = new Date(Date.now() - 120_000);
    tracker.getConnectionState('dev-a')!.lastMessageAt = old;
    tracker.getConnectionState('dev-b')!.lastMessageAt = old;

    const sweep = tracker.cleanupStaleConnections(90_000);
    // While dev-a's eviction waits on its write, dev-b reconnects.
    await new Promise((r) => setTimeout(r, 0));
    const b2 = new FakeSocket();
    await tracker.registerConnection('dev-b', 'b-2', 'cloud', b2);
    release();
    await sweep;

    expect(tracker.getConnectionState('dev-b')?.clientId).toBe('b-2');
    expect(b2.terminate).not.toHaveBeenCalled();
    expect(b2.close).not.toHaveBeenCalled();
  });
});

describe('DeviceConnectionTracker liveness (real ws, blackholed client)', () => {
  let wss: WebSocketServer | undefined;
  let tracker: DeviceConnectionTracker | undefined;
  const clients: WebSocket[] = [];

  afterEach(async () => {
    tracker?.stop();
    for (const c of clients) c.terminate();
    clients.length = 0;
    await new Promise<void>((resolve) =>
      wss ? wss.close(() => resolve()) : resolve()
    );
    wss = undefined;
  });

  it('terminates a socket that stops answering pings within 2 intervals; the device reconnects and is commandable', async () => {
    tracker = makeTracker();
    const t = tracker;
    let n = 0;
    const serverSockets = new Map<string, WebSocket>();
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    // The realtime server's wiring, reduced: register on connect, unregister
    // (compare-and-delete) on close.
    wss.on('connection', (ws) => {
      const clientId = `c-${++n}`;
      serverSockets.set(clientId, ws);
      ws.on('close', () => {
        void t.unregisterConnection('dev-1', clientId);
      });
      void t.registerConnection('dev-1', clientId, 'cloud', ws as any);
    });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;

    const intervalMs = 40;
    t.startLiveness(intervalMs);

    // A device whose link goes dark: it never answers a ping.
    const dark = new WebSocket(`ws://127.0.0.1:${port}`, { autoPong: false });
    clients.push(dark);
    await new Promise<void>((r) => dark.once('open', () => r()));
    await vi.waitFor(() => expect(t.isConnected('dev-1')).toBe(true));
    const darkClosed = new Promise<number>((r) =>
      dark.once('close', (code) => r(code))
    );

    const started = Date.now();
    await vi.waitFor(() => expect(t.isConnected('dev-1')).toBe(false), {
      timeout: 2000,
      interval: 5,
    });
    const elapsed = Date.now() - started;
    // Terminated after 2 unanswered pings: between 2 and 4 intervals (plus
    // scheduling slack), i.e. ~60-90 s at the 30 s production interval.
    expect(elapsed).toBeGreaterThanOrEqual(intervalMs * 2 - 10);
    expect(elapsed).toBeLessThan(intervalMs * 4 + 400);
    // terminate() drops TCP: the client sees an abnormal close (1006), no
    // close handshake.
    expect(await darkClosed).toBe(1006);

    // The device reconnects (a healthy client answers pings on its own).
    const fresh = new WebSocket(`ws://127.0.0.1:${port}`);
    clients.push(fresh);
    const received: string[] = [];
    fresh.on('message', (d) => received.push(String(d)));
    await new Promise<void>((r) => fresh.once('open', () => r()));
    await vi.waitFor(() => expect(t.isConnected('dev-1')).toBe(true));

    // Several intervals later it is still tracked: its pongs keep it alive.
    await new Promise((r) => setTimeout(r, intervalMs * 6));
    expect(t.isConnected('dev-1')).toBe(true);

    // Commandable: the current clientId resolves to the live server socket.
    const current = t.getCurrentClientId('dev-1')!;
    serverSockets.get(current)!.send('{"type":"command","id":"x"}');
    await vi.waitFor(() =>
      expect(received).toContain('{"type":"command","id":"x"}')
    );
  });
});
