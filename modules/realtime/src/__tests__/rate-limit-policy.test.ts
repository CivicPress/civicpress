/**
 * Resilience P2 (P2 contract sections 3-4), realtime side, over a real `ws`
 * listener:
 *  - a room handler's `onRateLimited` decides what happens to a JSON frame
 *    over the per-connection message rate limit: 'drop' keeps the socket
 *    open and discards the frame, 'process' keeps the socket and still
 *    handles the frame (up to a hard ceiling), and a handler without the hook
 *    (or answering 'close') keeps today's rule: error frame + close 1008;
 *  - `revokeDeviceConnections` closes a device's sockets with 4003 and the
 *    P1 close-reason format `{"code":"PERMISSION_DENIED","errorCode":...}`,
 *    after the teardown (so a frame still in flight is not handled).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Capture the server's warn lines (the drop / control-drop logs) while
// keeping the rest of core real.
const warns = vi.hoisted(() => [] as Array<{ msg: string; ctx: any }>);
vi.mock('@civicpress/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@civicpress/core')>();
  return {
    ...actual,
    coreWarn: (msg: string, ctx?: unknown) => {
      warns.push({ msg, ctx });
    },
  };
});
import { WebSocket } from 'ws';
import { createTestServer, type TestServerCtx } from './test-utils.js';
import type {
  RoomTypeHandler,
  AuthResult,
  RateLimitDecision,
} from '../types/handler-registry.types.js';
import { RATE_LIMIT_PROCESS_CEILING } from '../types/handler-registry.types.js';

const LIMIT = 5;

/**
 * Device-room-like handler: a `dev-<id>` token is a device, anything else a
 * user. Devices: 'control' frames are processed, others dropped. Users: no
 * keep-alive (close).
 */
function policyHandler(handled: Array<Record<string, any>>): RoomTypeHandler {
  return {
    roomType: 'records',
    authenticatesConnection: true,
    async onConnect(ctx): Promise<AuthResult> {
      if (ctx.token.startsWith('dev-')) {
        const id = ctx.token.slice(4);
        return {
          success: true,
          deviceAuth: {
            deviceId: id,
            deviceUuid: `uuid-${id}`,
            organizationId: 'o',
          },
          clientMetadata: { isDevice: true },
        };
      }
      return {
        success: true,
        userAuth: {
          userId: 7,
          username: 'u',
          role: 'admin',
          permissions: { canView: true, canEdit: true },
        },
        clientMetadata: { isDevice: false },
      };
    },
    async onMessage(ctx) {
      handled.push(ctx.message as Record<string, any>);
    },
    onRateLimited(ctx): RateLimitDecision {
      if (ctx.auth.clientMetadata?.isDevice !== true) return 'close';
      return (ctx.message as any)?.type === 'control-frame'
        ? 'process'
        : 'drop';
    },
  };
}

function open(ctx: TestServerCtx, token: string, room = 'r1') {
  return new Promise<{
    ws: WebSocket;
    frames: Array<Record<string, any>>;
    closed: Promise<{ code: number; reason: string }>;
  }>((resolve, reject) => {
    const frames: Array<Record<string, any>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${ctx.port}/realtime/records/${room}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    const closed = new Promise<{ code: number; reason: string }>((r) =>
      ws.on('close', (code, reason) => r({ code, reason: String(reason) }))
    );
    const timer = setTimeout(
      () => reject(new Error('no connection.ack')),
      4000
    );
    ws.on('message', (data) => {
      let f: any;
      try {
        f = JSON.parse(String(data));
      } catch {
        return; // binary (Yjs) frames are not part of this test
      }
      frames.push(f);
      if (f.event === 'connection.ack') {
        clearTimeout(timer);
        resolve({ ws, frames, closed });
      }
    });
    ws.on('error', () => {});
  });
}

const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe('RealtimeServer: rate-limit policy + device revocation (P2)', () => {
  let ctx: TestServerCtx;
  let handled: Array<Record<string, any>>;

  beforeEach(async () => {
    ctx = await createTestServer({
      connectionLimits: { messagesPerSecond: LIMIT },
    });
    handled = [];
    ctx.server.registerRoomTypeHandler(policyHandler(handled));
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('a device flooding frames is NOT disconnected: extra telemetry dropped, control frames still handled', async () => {
    const dev = await open(ctx, 'dev-1');
    for (let i = 0; i < 60; i++) {
      dev.ws.send(JSON.stringify({ type: 'preview.offer', n: i }));
    }
    dev.ws.send(JSON.stringify({ type: 'control-frame', n: 'ack-1' }));
    await settle();
    expect(dev.ws.readyState).toBe(WebSocket.OPEN);
    // LIMIT frames fit in the window; the rest of the previews were dropped
    const previews = handled.filter((m) => m.type === 'preview.offer');
    expect(previews.length).toBeGreaterThanOrEqual(LIMIT);
    expect(previews.length).toBeLessThan(60);
    // the control frame sent after the flood was handled
    expect(handled.some((m) => m.n === 'ack-1')).toBe(true);
    // no rate-limit error frame was sent to the device
    expect(dev.frames.some((f) => f.event === 'error')).toBe(false);
    dev.ws.close();
  });

  it('a user socket over the limit is still closed (1008), as today', async () => {
    const user = await open(ctx, 'user-token');
    for (let i = 0; i < 30; i++) {
      user.ws.send(JSON.stringify({ type: 'preview.answer', n: i }));
    }
    const { code, reason } = await user.closed;
    expect(code).toBe(1008);
    expect(reason).toBe('Rate limit exceeded');
  });

  it('a user and a device side by side: only the user is closed', async () => {
    const dev = await open(ctx, 'dev-2', 'r2');
    const user = await open(ctx, 'user-token', 'r3');
    for (let i = 0; i < 30; i++) {
      dev.ws.send(JSON.stringify({ type: 'telemetry', n: i }));
      user.ws.send(JSON.stringify({ type: 'telemetry', n: i }));
    }
    expect((await user.closed).code).toBe(1008);
    await settle();
    expect(dev.ws.readyState).toBe(WebSocket.OPEN);
    dev.ws.close();
  });

  it('control frames over the limit are processed exactly up to the hard ceiling in one window, never closed; the control drop is logged once', async () => {
    const dev = await open(ctx, 'dev-3');
    const clientId = dev.frames.find((f) => f.event === 'connection.ack')
      ?.clientId as string;
    expect(clientId).toBeTruthy();
    // Pin ONE long window that is already at the limit, so every frame
    // below is "over the limit" and the count is deterministic.
    (ctx.server as any).messageRateLimits.set(clientId, {
      count: LIMIT,
      resetTime: Date.now() + 60_000,
      warned: false,
      over: 0,
      ceilingWarned: false,
    });
    warns.length = 0;
    const ceiling = LIMIT * RATE_LIMIT_PROCESS_CEILING;
    const total = ceiling + 40;
    for (let i = 0; i < total; i++) {
      dev.ws.send(JSON.stringify({ type: 'control-frame', n: i }));
    }
    const deadline = Date.now() + 3000;
    while (
      handled.filter((m) => m.type === 'control-frame').length < ceiling &&
      Date.now() < deadline
    ) {
      await settle(25);
    }
    await settle(200);
    expect(dev.ws.readyState).toBe(WebSocket.OPEN);
    const got = handled.filter((m) => m.type === 'control-frame');
    expect(got).toHaveLength(ceiling);
    // the first `ceiling` frames went through, the rest were dropped
    expect(got.map((m) => m.n)).toEqual([...Array(ceiling).keys()]);
    const controlDrops = warns.filter(
      (w) => w.ctx?.operation === 'realtime:server:rate_limit:control-drop'
    );
    expect(controlDrops).toHaveLength(1);
    expect(controlDrops[0].ctx).toMatchObject({
      clientId,
      messageType: 'control-frame',
      ceiling,
    });
    // ... distinct from the ordinary (preview) drop line
    expect(
      warns.some((w) => w.ctx?.operation === 'realtime:server:rate_limit:drop')
    ).toBe(false);
    dev.ws.send(JSON.stringify({ type: 'preview.offer' }));
    await settle(150);
    expect(
      warns.filter(
        (w) => w.ctx?.operation === 'realtime:server:rate_limit:drop'
      )
    ).toHaveLength(1);
    dev.ws.close();
  });

  it('the ceiling: past RATE_LIMIT_PROCESS_CEILING x limit processed frames in one window, drop (never close)', () => {
    const server = ctx.server as any;
    server.messageRateLimits.set('c-ceil', {
      count: LIMIT,
      resetTime: Date.now() + 60_000,
      warned: false,
      over: 0,
    });
    const h = policyHandler(handled);
    const decide = (type: string) =>
      server.rateLimitDecision(
        h,
        'c-ceil',
        { type },
        { success: true, clientMetadata: { isDevice: true } },
        'records'
      );
    // dropped telemetry does not use up the ceiling
    for (let i = 0; i < 1000; i++) expect(decide('preview.offer')).toBe('drop');
    for (let i = 0; i < LIMIT * RATE_LIMIT_PROCESS_CEILING; i++) {
      expect(decide('control-frame')).toBe('process');
    }
    expect(decide('control-frame')).toBe('drop');
    // a user (close) is unaffected by the ceiling
    expect(
      server.rateLimitDecision(
        h,
        'c-ceil',
        { type: 'x' },
        { success: true, clientMetadata: { isDevice: false } },
        'records'
      )
    ).toBe('close');
  });

  it('a handler without onRateLimited keeps the close rule for every socket', async () => {
    const plain = policyHandler(handled);
    delete (plain as any).onRateLimited;
    ctx.server.registerRoomTypeHandler(plain);
    const dev = await open(ctx, 'dev-4');
    for (let i = 0; i < 30; i++) {
      dev.ws.send(JSON.stringify({ type: 'control-frame', n: i }));
    }
    expect((await dev.closed).code).toBe(1008);
  });

  it('a throwing onRateLimited counts as close', async () => {
    const bad = policyHandler(handled);
    bad.onRateLimited = () => {
      throw new Error('boom');
    };
    ctx.server.registerRoomTypeHandler(bad);
    const dev = await open(ctx, 'dev-5');
    for (let i = 0; i < 30; i++) dev.ws.send(JSON.stringify({ type: 'x' }));
    expect((await dev.closed).code).toBe(1008);
  });

  it('revokeDeviceConnections closes the device with 4003 TOKEN_REVOKED; other sockets stay', async () => {
    const dev = await open(ctx, 'dev-9');
    const other = await open(ctx, 'dev-10', 'r2');
    const user = await open(ctx, 'user-token', 'r3');
    expect(ctx.server.revokeDeviceConnections('9')).toBe(1);
    // a frame still in flight after the revocation is not handled
    dev.ws.send(JSON.stringify({ type: 'control-frame', n: 'late' }));
    const { code, reason } = await dev.closed;
    expect(code).toBe(4003);
    expect(JSON.parse(reason)).toEqual({
      code: 'PERMISSION_DENIED',
      errorCode: 'TOKEN_REVOKED',
    });
    const err = dev.frames.find((f) => f.event === 'error');
    expect(err?.error).toMatchObject({
      code: 'TOKEN_REVOKED',
      errorCode: 'TOKEN_REVOKED',
    });
    expect(handled.some((m) => m.n === 'late')).toBe(false);
    await settle(100);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
    expect(user.ws.readyState).toBe(WebSocket.OPEN);
    // unknown device: nothing to close
    expect(ctx.server.revokeDeviceConnections('nope')).toBe(0);
    other.ws.close();
    user.ws.close();
  });
});
