/**
 * Resilience P1-E (P1 contract section 7): device auth tells a BAD credential
 * from a check that COULD NOT BE MADE.
 *
 *  - 401 TOKEN_EXPIRED / TOKEN_REVOKED / TOKEN_INVALID / UNAUTHENTICATED for
 *    refused credentials (the device goes dormant only on REVOKED/INVALID).
 *  - 503 AUTH_UNAVAILABLE + Retry-After when the database cannot be read or
 *    the check times out — before this, a locked database answered
 *    AUTH_FAILED and sent the box dormant until someone re-paired it.
 *  - The WebSocket join path answers with the same codes.
 *
 * Fault injection: a real DeviceAuthService + DeviceTokenDenylist over a
 * fake database adapter that throws SQLITE_BUSY on demand, a device lookup
 * that throws or never settles, and a real Express app over HTTP.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  DeviceAuthService,
  DeviceAuthUnavailableError,
} from '../services/device-auth.js';
import { DeviceTokenDenylist } from '../services/device-token-denylist.js';
import { authenticateDeviceToken } from '../services/device-websocket-auth.js';
import { deviceAuthMiddleware } from '../middleware/device-auth.js';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const secrets = {
  deriveKey: () => Buffer.from('p1e-test-secret-key', 'utf-8'),
} as any;

/** A database whose reads fail while `locked` is set. */
function fakeDb() {
  const state = { locked: false, revoked: new Set<string>(), queries: 0 };
  const adapter = {
    async query(_sql: string, params: unknown[]) {
      state.queries += 1;
      if (state.locked) {
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return state.revoked.has(String(params[0])) ? [{ jti: params[0] }] : [];
    },
    async execute() {
      return { changes: 0 };
    },
  };
  return { state, db: { getAdapter: () => adapter } as any };
}

const row = {
  id: 'dev-1',
  deviceUuid: 'uuid-1',
  organizationId: 'org-1',
  status: 'active',
};

const identity = {
  deviceId: row.id,
  deviceUuid: row.deviceUuid,
  organizationId: row.organizationId,
};

function jtiOf(token: string): string {
  return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString())
    .jti;
}

describe('P1-E device auth resilience', () => {
  let db: ReturnType<typeof fakeDb>;
  let auth: DeviceAuthService;
  let deviceManager: { getDeviceByUuid: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    db = fakeDb();
    auth = new DeviceAuthService(
      logger,
      secrets,
      new DeviceTokenDenylist(db.db, logger)
    );
    deviceManager = { getDeviceByUuid: vi.fn().mockResolvedValue(row) };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('checkToken', () => {
    it('names the refusal: invalid, expired, revoked', async () => {
      const { token, expiresAt } = await auth.generateToken(identity);
      expect(await auth.checkToken('garbage')).toEqual({
        ok: false,
        code: 'TOKEN_INVALID',
      });
      const [p, sig] = token.split('.');
      expect(
        await auth.checkToken(
          `${p}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`
        )
      ).toEqual({ ok: false, code: 'TOKEN_INVALID' });

      db.state.revoked.add(jtiOf(token));
      expect(await auth.checkToken(token)).toEqual({
        ok: false,
        code: 'TOKEN_REVOKED',
      });
      db.state.revoked.clear();
      expect((await auth.checkToken(token)).ok).toBe(true);

      vi.useFakeTimers();
      vi.setSystemTime(new Date(expiresAt.getTime() + 1000));
      expect(await auth.checkToken(token)).toMatchObject({
        ok: false,
        code: 'TOKEN_EXPIRED',
        // the genuine payload, so the caller can check the row (P2 §4)
        expiredPayload: { deviceUuid: identity.deviceUuid },
      });

      // P2 contract section 4: revocation is checked before expiry.
      db.state.revoked.add(jtiOf(token));
      expect(await auth.checkToken(token)).toEqual({
        ok: false,
        code: 'TOKEN_REVOKED',
      });
    });

    it('a locked database is "unavailable", never "revoked"', async () => {
      const { token } = await auth.generateToken(identity);
      db.state.locked = true;
      await expect(auth.checkToken(token)).rejects.toBeInstanceOf(
        DeviceAuthUnavailableError
      );
      // validateToken (the old null-or-payload API) still fails closed.
      expect(await auth.validateToken(token)).toBeNull();
    });

    it('a missing signing secret is "unavailable"', async () => {
      const bare = new DeviceAuthService(logger);
      await expect(bare.checkToken('a.b')).rejects.toBeInstanceOf(
        DeviceAuthUnavailableError
      );
    });
  });

  describe('authenticateDeviceToken', () => {
    it('a device lookup that throws is "unavailable"', async () => {
      const { token } = await auth.generateToken(identity);
      deviceManager.getDeviceByUuid.mockRejectedValue(
        new Error('SQLITE_IOERR: disk I/O error')
      );
      await expect(
        authenticateDeviceToken(token, auth, deviceManager as any, logger)
      ).rejects.toMatchObject({
        code: 'AUTH_UNAVAILABLE',
        retryAfterSeconds: 30,
      });
    });

    it('a check that never finishes times out as "unavailable"', async () => {
      const { token } = await auth.generateToken(identity);
      deviceManager.getDeviceByUuid.mockReturnValue(new Promise(() => {}));
      const started = Date.now();
      await expect(
        authenticateDeviceToken(token, auth, deviceManager as any, logger, {
          timeoutMs: 50,
        })
      ).rejects.toBeInstanceOf(DeviceAuthUnavailableError);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('a revoked device row is TOKEN_REVOKED', async () => {
      const { token } = await auth.generateToken(identity);
      deviceManager.getDeviceByUuid.mockResolvedValue({
        ...row,
        status: 'revoked',
      });
      await expect(
        authenticateDeviceToken(token, auth, deviceManager as any, logger)
      ).rejects.toMatchObject({ code: 'TOKEN_REVOKED' });
    });
  });

  describe('HTTP device auth (real Express app)', () => {
    let server: Server;
    let base: string;

    beforeEach(async () => {
      const app = express();
      app.get(
        '/probe',
        deviceAuthMiddleware(auth, deviceManager as any, logger),
        (req: any, res) => {
          res.json({ success: true, deviceId: req.device.deviceId });
        }
      );
      server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const probe = (token?: string) =>
      fetch(`${base}/probe`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });

    it('DB locked during validation: 503 AUTH_UNAVAILABLE + Retry-After, then recovers', async () => {
      const { token } = await auth.generateToken(identity);
      db.state.locked = true;

      const refused = await probe(token);
      expect(refused.status).toBe(503);
      expect(refused.headers.get('retry-after')).toBe('30');
      expect(await refused.json()).toEqual({
        success: false,
        error: {
          message: 'Device authentication is temporarily unavailable',
          code: 'AUTH_UNAVAILABLE',
          retryAfter: 30,
        },
      });

      // The device backs off and tries again once the database is back.
      db.state.locked = false;
      const ok = await probe(token);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true, deviceId: 'dev-1' });
    });

    it('device lookup failing is a 503, not a 500 or a 401', async () => {
      const { token } = await auth.generateToken(identity);
      deviceManager.getDeviceByUuid.mockRejectedValueOnce(
        new Error('SQLITE_BUSY: database is locked')
      );
      const res = await probe(token);
      expect(res.status).toBe(503);
      expect((await res.json()).error.code).toBe('AUTH_UNAVAILABLE');
    });

    it('401 codes: UNAUTHENTICATED, TOKEN_INVALID, TOKEN_REVOKED, TOKEN_EXPIRED', async () => {
      const { token, expiresAt } = await auth.generateToken(identity);

      const none = await probe();
      expect(none.status).toBe(401);
      expect((await none.json()).error.code).toBe('UNAUTHENTICATED');

      const bad = await probe('not-a-token');
      expect(bad.status).toBe(401);
      expect((await bad.json()).error.code).toBe('TOKEN_INVALID');

      db.state.revoked.add(jtiOf(token));
      const revoked = await probe(token);
      expect(revoked.status).toBe(401);
      expect((await revoked.json()).error.code).toBe('TOKEN_REVOKED');
      db.state.revoked.clear();

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(expiresAt.getTime() + 1000));
      const expired = await probe(token);
      expect(expired.status).toBe(401);
      expect((await expired.json()).error.code).toBe('TOKEN_EXPIRED');
    });
  });

  describe('WebSocket join (DeviceRoomHandler.onConnect)', () => {
    function makeHandler(authService: any) {
      return createDeviceRoomHandler({
        deviceAuthService: auth,
        deviceManager,
        connectionTracker: {
          registerConnection: vi.fn().mockResolvedValue(undefined),
        },
        deviceCommandService: {},
        deviceEventModel: {},
        authService,
        logger,
      } as any);
    }
    const connect = (handler: any, token: string) =>
      handler.onConnect({
        clientId: 'c-1',
        clientIp: '192.0.2.1',
        token,
        roomId: row.deviceUuid,
        fullRoomId: `device:${row.deviceUuid}`,
      });

    it('DB locked: AUTH_UNAVAILABLE with retryAfter, and the user path is not tried', async () => {
      const { token } = await auth.generateToken(identity);
      db.state.locked = true;
      const authService = { validateSession: vi.fn().mockResolvedValue(null) };
      const result = await connect(makeHandler(authService), token);
      expect(result).toEqual({
        success: false,
        error: 'Device authentication is temporarily unavailable',
        errorCode: 'AUTH_UNAVAILABLE',
        retryAfter: 30,
      });
      expect(authService.validateSession).not.toHaveBeenCalled();

      // Recovery: the next join succeeds.
      db.state.locked = false;
      const again = await connect(makeHandler(authService), token);
      expect(again.success).toBe(true);
    });

    it('expired and revoked tokens are named', async () => {
      const { token, expiresAt } = await auth.generateToken(identity);
      const authService = { validateSession: vi.fn().mockResolvedValue(null) };

      db.state.revoked.add(jtiOf(token));
      expect(await connect(makeHandler(authService), token)).toMatchObject({
        success: false,
        errorCode: 'TOKEN_REVOKED',
      });
      db.state.revoked.clear();

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(expiresAt.getTime() + 1000));
      expect(await connect(makeHandler(authService), token)).toMatchObject({
        success: false,
        errorCode: 'TOKEN_EXPIRED',
      });
      expect(authService.validateSession).not.toHaveBeenCalled();
    });

    it('a token that is neither a device token nor a session is TOKEN_INVALID', async () => {
      const authService = { validateSession: vi.fn().mockResolvedValue(null) };
      expect(await connect(makeHandler(authService), 'junk')).toMatchObject({
        success: false,
        errorCode: 'TOKEN_INVALID',
      });
      // The observer path was still tried (it could have been a user).
      expect(authService.validateSession).toHaveBeenCalledWith('junk');
    });
  });
});
