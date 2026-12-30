/**
 * Resilience P1-E (P1 contract section 7): a room handler that authenticates
 * the connection itself (device rooms) names WHY it refused a connection
 * (TOKEN_EXPIRED, AUTH_UNAVAILABLE, ...). The client needs that code to tell
 * "stop" from "retry later", so the realtime server carries it in the error
 * frame and the close reason. Other handlers keep the generic AUTH_FAILED.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer, type TestServerCtx } from './test-utils.js';
import type {
  RoomTypeHandler,
  AuthResult,
} from '../types/handler-registry.types.js';

interface Rejection {
  frames: Array<Record<string, any>>;
  closeCode: number;
  closeReason: string;
}

function connectAndCollect(
  ctx: TestServerCtx,
  roomPath: string,
  token: string
): Promise<Rejection> {
  return new Promise((resolve, reject) => {
    const frames: Array<Record<string, any>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/realtime/${roomPath}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const timer = setTimeout(() => reject(new Error('no close')), 4000);
    ws.on('message', (data) => {
      try {
        frames.push(JSON.parse(String(data)));
      } catch {
        // binary frames are not part of this test
      }
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ frames, closeCode: code, closeReason: String(reason) });
    });
    ws.on('error', () => {
      // a close follows
    });
  });
}

function refusingHandler(
  result: AuthResult,
  authenticatesConnection: boolean
): RoomTypeHandler {
  return {
    roomType: 'records',
    authenticatesConnection,
    async onConnect(): Promise<AuthResult> {
      return result;
    },
  };
}

describe('RealtimeServer: handler auth refusal codes reach the client', () => {
  let ctx: TestServerCtx;

  beforeEach(async () => {
    ctx = await createTestServer({});
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('carries AUTH_UNAVAILABLE and retryAfter in the error frame and close reason', async () => {
    ctx.server.registerRoomTypeHandler(
      refusingHandler(
        {
          success: false,
          error: 'Device authentication is temporarily unavailable',
          errorCode: 'AUTH_UNAVAILABLE',
          retryAfter: 30,
        },
        true
      )
    );

    const r = await connectAndCollect(ctx, 'records/r1', 'device-token');

    const error = r.frames.find((f) => f.event === 'error');
    expect(error?.error).toMatchObject({
      code: 'AUTH_UNAVAILABLE',
      errorCode: 'AUTH_UNAVAILABLE',
      retryAfter: 30,
    });
    expect(r.closeCode).toBe(4003);
    expect(JSON.parse(r.closeReason)).toEqual({
      code: 'PERMISSION_DENIED',
      errorCode: 'AUTH_UNAVAILABLE',
      retryAfter: 30,
    });
  });

  it.each(['TOKEN_EXPIRED', 'TOKEN_REVOKED', 'TOKEN_INVALID'])(
    'carries %s without a retryAfter',
    async (code) => {
      ctx.server.registerRoomTypeHandler(
        refusingHandler(
          { success: false, error: 'refused', errorCode: code },
          true
        )
      );
      const r = await connectAndCollect(ctx, 'records/r1', 'device-token');
      const error = r.frames.find((f) => f.event === 'error');
      expect(error?.error).toEqual({
        code,
        errorCode: code,
        message: 'refused',
      });
      expect(JSON.parse(r.closeReason)).toEqual({
        code: 'PERMISSION_DENIED',
        errorCode: code,
      });
    }
  );

  it('a handler that does not authenticate the connection keeps AUTH_FAILED', async () => {
    ctx.server.registerRoomTypeHandler(
      refusingHandler(
        { success: false, error: 'no access', errorCode: 'SOMETHING' },
        false
      )
    );
    const userToken = ctx.makeToken({ userId: 'user-a' });
    const r = await connectAndCollect(ctx, 'records/r1', userToken);
    const error = r.frames.find((f) => f.event === 'error');
    expect(error?.error?.code).toBe('AUTH_FAILED');
    expect(error?.error?.errorCode).toBeUndefined();
    expect(r.closeCode).toBe(4003);
    expect(JSON.parse(r.closeReason)).toEqual({ code: 'PERMISSION_DENIED' });
  });
});
