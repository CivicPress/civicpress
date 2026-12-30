/**
 * Resilience P2, platform side (P2 contract sections 3-4):
 *
 *  - section 3: the device room's rate-limit policy — a device socket is
 *    never closed for the message rate; over the limit its control frames
 *    (ack, status, session.manifest, lifecycle / alert events) are handled
 *    and preview / telemetry frames dropped. Observers keep the close rule.
 *  - section 4: revoking a device (or deleting its row) closes its open
 *    sockets with 4003 and errorCode TOKEN_REVOKED; auth reports a revoked
 *    device as TOKEN_REVOKED even when its token has also expired, and a
 *    token whose device row is gone as TOKEN_INVALID (also over HTTP).
 *
 * Real DeviceAuthService tokens over a fake denylist DB; a real DeviceManager
 * over a real SQLite database under os.tmpdir() for the revocation hook.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseService } from '@civicpress/core';
import { DeviceAuthService } from '../services/device-auth.js';
import { DeviceTokenDenylist } from '../services/device-token-denylist.js';
import { authenticateDeviceToken } from '../services/device-websocket-auth.js';
import { deviceAuthMiddleware } from '../middleware/device-auth.js';
import {
  DeviceConnectionTracker,
  REVOKED_CLOSE_CODE,
} from '../services/device-connection-tracker.js';
import { DeviceManager } from '../services/device-manager.js';
import {
  createDeviceRoomHandler,
  isDeviceControlFrame,
} from '../realtime/device-room-handler.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const secrets = {
  deriveKey: () => Buffer.from('p2-test-secret-key', 'utf-8'),
} as any;

function denylistDb() {
  const revoked = new Set<string>();
  const adapter = {
    async query(_sql: string, params: unknown[]) {
      return revoked.has(String(params[0])) ? [{ jti: params[0] }] : [];
    },
    async execute(_sql: string, params: unknown[]) {
      revoked.add(String(params[0]));
      return { changes: 1 };
    },
  };
  return { revoked, db: { getAdapter: () => adapter } as any };
}

const identity = {
  deviceId: 'dev-1',
  deviceUuid: 'uuid-1',
  organizationId: 'org',
};
const row = (status: string) => ({
  id: 'dev-1',
  deviceUuid: 'uuid-1',
  organizationId: 'org',
  status,
});

const REVOKED_REASON = JSON.stringify({
  code: 'PERMISSION_DENIED',
  errorCode: 'TOKEN_REVOKED',
});

// ---------------------------------------------------------------------------
describe('section 3: device-room rate-limit policy', () => {
  const handler = createDeviceRoomHandler({
    deviceAuthService: {} as any,
    deviceManager: {} as any,
    connectionTracker: {} as any,
    deviceCommandService: {} as any,
    deviceEventModel: {} as any,
    authService: {} as any,
    logger,
  } as any);
  const device = { success: true, clientMetadata: { isDevice: true } };
  const observer = { success: true, clientMetadata: { isDevice: false } };
  const decide = (message: unknown, auth: any = device) =>
    handler.onRateLimited({
      clientId: 'c',
      message,
      auth,
      roomType: 'device',
    });

  it.each([
    [{ type: 'ack', commandId: 'c1', success: true }],
    [{ commandId: 'c1', success: false }], // legacy ack shape
    [{ commandId: 'c1', payload: { success: true } }],
    [{ type: 'status', payload: {} }],
    [{ type: 'session.manifest', payload: {} }],
    [{ type: 'event', event: 'recording.status' }],
    [{ type: 'event', event: 'capture.alert' }],
    [{ type: 'event', event: 'session.failed' }],
    [{ type: 'event', event: 'upload.failed' }],
    [{ type: 'event', event: 'device.error' }],
  ])('device control frame %j is processed', (frame) => {
    expect(isDeviceControlFrame(frame)).toBe(true);
    expect(decide(frame)).toBe('process');
  });

  it.each([
    [{ type: 'preview.offer' }],
    [{ type: 'preview.ice_candidate' }],
    [{ type: 'event', event: 'health.update' }],
    [{ type: 'event', event: 'upload.progress' }],
    [{ type: 'event', event: 'preview.started' }],
    [{ type: 'telemetry' }],
    [{ type: 'something-new' }],
    [null],
    ['text'],
  ])('device non-essential frame %j is dropped (socket kept)', (frame) => {
    expect(decide(frame)).toBe('drop');
  });

  it('an observer (user) socket keeps the close rule, whatever the frame', () => {
    expect(
      decide({ type: 'ack', commandId: 'c', success: true }, observer)
    ).toBe('close');
    expect(decide({ type: 'preview.answer' }, observer)).toBe('close');
    expect(decide({ type: 'status' }, { success: true })).toBe('close');
  });
});

// ---------------------------------------------------------------------------
describe('section 4: auth codes', () => {
  let auth: DeviceAuthService;
  let deny: ReturnType<typeof denylistDb>;

  beforeEach(() => {
    deny = denylistDb();
    auth = new DeviceAuthService(
      logger,
      secrets,
      new DeviceTokenDenylist(deny.db, logger)
    );
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const managerWith = (r: any) =>
    ({ getDeviceByUuid: vi.fn().mockResolvedValue(r) }) as any;
  const expire = (expiresAt: Date) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(expiresAt.getTime() + 1000));
  };

  it('a revoked device row with an expired token is TOKEN_REVOKED (revocation first)', async () => {
    const { token, expiresAt } = await auth.generateToken(identity);
    expire(expiresAt);
    await expect(
      authenticateDeviceToken(token, auth, managerWith(row('revoked')), logger)
    ).rejects.toMatchObject({ code: 'TOKEN_REVOKED' });
  });

  it('a denylisted token that has also expired is TOKEN_REVOKED', async () => {
    const { token, expiresAt } = await auth.generateToken(identity);
    await auth.revokeToken(token);
    expire(expiresAt);
    expect(await auth.checkToken(token)).toEqual({
      ok: false,
      code: 'TOKEN_REVOKED',
    });
    await expect(
      authenticateDeviceToken(token, auth, managerWith(row('active')), logger)
    ).rejects.toMatchObject({ code: 'TOKEN_REVOKED' });
  });

  it('an expired token of an active device stays TOKEN_EXPIRED', async () => {
    const { token, expiresAt } = await auth.generateToken(identity);
    expire(expiresAt);
    await expect(
      authenticateDeviceToken(token, auth, managerWith(row('active')), logger)
    ).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
  });

  it('a deleted device row is TOKEN_INVALID, with a valid or an expired token', async () => {
    const { token, expiresAt } = await auth.generateToken(identity);
    await expect(
      authenticateDeviceToken(token, auth, managerWith(null), logger)
    ).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
    expire(expiresAt);
    await expect(
      authenticateDeviceToken(token, auth, managerWith(null), logger)
    ).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
  });

  it('an expired token whose row cannot be read is AUTH_UNAVAILABLE (never a dormancy code)', async () => {
    const { token, expiresAt } = await auth.generateToken(identity);
    expire(expiresAt);
    const manager = {
      getDeviceByUuid: vi.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
    } as any;
    await expect(
      authenticateDeviceToken(token, auth, manager, logger)
    ).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' });
  });

  describe('over HTTP (device-auth middleware)', () => {
    let server: Server;
    let base: string;
    let manager: { getDeviceByUuid: ReturnType<typeof vi.fn> };

    beforeEach(async () => {
      manager = { getDeviceByUuid: vi.fn() };
      const app = express();
      app.get(
        '/x',
        deviceAuthMiddleware(auth, manager as any, logger),
        (_req, res) => res.json({ ok: true })
      );
      await new Promise<void>((r) => {
        server = app.listen(0, '127.0.0.1', () => r());
      });
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
    });
    afterEach(async () => {
      await new Promise((r) => server.close(r));
    });

    const call = async (token: string) => {
      const r = await fetch(base, {
        headers: { authorization: `Bearer ${token}` },
      });
      return { status: r.status, body: await r.json() };
    };

    it('revoked + expired -> 401 TOKEN_REVOKED; deleted row -> 401 TOKEN_INVALID', async () => {
      const { token, expiresAt } = await auth.generateToken(identity);
      manager.getDeviceByUuid.mockResolvedValue(null);
      expect(await call(token)).toMatchObject({
        status: 401,
        body: { error: { code: 'TOKEN_INVALID' } },
      });
      // only the clock is faked; the HTTP round trip needs real timers
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(expiresAt.getTime() + 1000));
      manager.getDeviceByUuid.mockResolvedValue(row('revoked'));
      expect(await call(token)).toMatchObject({
        status: 401,
        body: { error: { code: 'TOKEN_REVOKED' } },
      });
    });
  });
});

// ---------------------------------------------------------------------------
describe('section 4: revocation closes the device sockets', () => {
  const sock = () => ({ close: vi.fn() });
  const trackerWith = (getDevice: (id: string) => Promise<any>) =>
    new DeviceConnectionTracker(
      {
        updateLastSeen: vi.fn().mockResolvedValue(undefined),
        getDevice: vi.fn(getDevice),
      } as any,
      { create: vi.fn().mockResolvedValue(undefined) } as any,
      logger
    );

  it('without a realtime closer: the tracked socket is closed 4003 TOKEN_REVOKED and untracked', async () => {
    const tracker = trackerWith(async () => row('active'));
    const ws = sock();
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', ws);
    expect(tracker.closeRevokedDevice('dev-1')).toBe(1);
    expect(REVOKED_CLOSE_CODE).toBe(4003);
    expect(ws.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
    expect(tracker.isConnected('dev-1')).toBe(false);
    // nothing tracked any more: a second call closes nothing
    expect(tracker.closeRevokedDevice('dev-1')).toBe(0);
  });

  it('with a realtime closer: it is used (teardown first), the socket is not closed twice', async () => {
    const tracker = trackerWith(async () => row('active'));
    const ws = sock();
    const closer = vi.fn().mockReturnValue(1);
    tracker.setConnectionCloser(closer);
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', ws);
    expect(tracker.closeRevokedDevice('dev-1')).toBe(1);
    expect(closer).toHaveBeenCalledWith('dev-1', 'TOKEN_REVOKED');
    expect(ws.close).not.toHaveBeenCalled();
    expect(tracker.isConnected('dev-1')).toBe(false);
  });

  it('a closer that throws or closes nothing falls back to closing the socket', async () => {
    const tracker = trackerWith(async () => row('active'));
    const ws = sock();
    tracker.setConnectionCloser(() => {
      throw new Error('realtime gone');
    });
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', ws);
    expect(tracker.closeRevokedDevice('dev-1')).toBe(1);
    expect(ws.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
  });

  it('a device revoked while its join was in device auth is closed at registration (4003 TOKEN_REVOKED), never tracked', async () => {
    // auth read the row as active; the revoke landed before registerConnection
    // re-read it (the revocation listener found nothing to close yet)
    const tracker = trackerWith(async () => row('revoked'));
    const ws = sock();
    await tracker.registerConnection('dev-1', 'client-A', 'cloud', ws);
    expect(ws.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
    expect(tracker.isConnected('dev-1')).toBe(false);
    expect(tracker.getDeviceIdFromClient('client-A')).toBeNull();
    // an active device is installed as before
    const ok = trackerWith(async () => row('active'));
    const ws2 = sock();
    await ok.registerConnection('dev-1', 'client-B', 'cloud', ws2);
    expect(ws2.close).not.toHaveBeenCalled();
    expect(ok.isConnected('dev-1')).toBe(true);
  });

  it('sweepRevoked closes revoked and deleted rows, leaves active ones and unreadable rows', async () => {
    const rows: Record<string, any> = {
      a: { ...row('active'), id: 'a' },
      // both still active while they join; revoked / deleted afterwards
      r: { ...row('active'), id: 'r' },
      gone: { ...row('active'), id: 'gone' },
    };
    let dbBusy = false;
    const tracker = trackerWith(async (id) => {
      if (dbBusy && id === 'busy') throw new Error('SQLITE_BUSY');
      return id === 'busy' ? { ...row('active'), id } : (rows[id] ?? null);
    });
    const sockets: Record<string, ReturnType<typeof sock>> = {};
    for (const id of ['a', 'r', 'gone', 'busy']) {
      sockets[id] = sock();
      await tracker.registerConnection(
        id,
        `client-${id}`,
        'cloud',
        sockets[id]
      );
    }
    dbBusy = true;
    rows.r = { ...row('revoked'), id: 'r' };
    rows.gone = null;
    const closed = await tracker.sweepRevoked();
    expect(closed.sort()).toEqual(['gone', 'r']);
    expect(sockets.r.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
    expect(sockets.gone.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
    expect(sockets.a.close).not.toHaveBeenCalled();
    expect(sockets.busy.close).not.toHaveBeenCalled();
    expect(tracker.isConnected('a')).toBe(true);
    expect(tracker.isConnected('busy')).toBe(true);
  });

  describe('DeviceManager revocation hook (real SQLite)', () => {
    let dir: string;
    let db: DatabaseService;
    let manager: DeviceManager;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'bb-revoke-'));
      expect(dir.startsWith(tmpdir())).toBe(true);
      db = new DatabaseService({
        type: 'sqlite',
        sqlite: { file: join(dir, 'r.db') },
      });
      await db.initialize();
      const sql = readFileSync(
        join(__dirname, '../storage/migrations/001_initial_schema.sql'),
        'utf-8'
      )
        .split('\n')
        .map((l) => (l.indexOf('--') >= 0 ? l.slice(0, l.indexOf('--')) : l))
        .join('\n');
      for (const stmt of sql.split(';')) {
        if (stmt.trim()) await db.getAdapter().execute(stmt);
      }
      for (const id of ['d1', 'd2']) {
        await db
          .getAdapter()
          .execute(
            `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, ?, 'Box', 'active', '{}')`,
            [id, `uuid-${id}`]
          );
      }
      manager = new DeviceManager(db, logger);
    });
    afterEach(async () => {
      await db.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });

    it('revokeDevice and updateDevice(status: revoked) close the device socket via the tracker', async () => {
      const tracker = new DeviceConnectionTracker(
        manager,
        { create: vi.fn().mockResolvedValue(undefined) } as any,
        logger
      );
      manager.onDeviceRevoked((d) => tracker.closeRevokedDevice(d.id));
      const ws1 = sock();
      const ws2 = sock();
      await tracker.registerConnection('d1', 'c1', 'cloud', ws1);
      await tracker.registerConnection('d2', 'c2', 'cloud', ws2);

      await manager.revokeDevice('d1');
      expect(ws1.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
      expect(ws2.close).not.toHaveBeenCalled();

      await manager.updateDevice('d2', { status: 'revoked' } as any);
      expect(ws2.close).toHaveBeenCalledWith(4003, REVOKED_REASON);
      // a second revoke-status write is no new revocation
      const again = vi.fn();
      manager.onDeviceRevoked(again);
      await manager.updateDevice('d2', { status: 'revoked' } as any);
      expect(again).not.toHaveBeenCalled();
    });

    it('a throwing listener never fails the revocation', async () => {
      const off = manager.onDeviceRevoked(() => {
        throw new Error('listener bug');
      });
      await expect(manager.revokeDevice('d1')).resolves.toBeUndefined();
      expect((await manager.getDevice('d1'))?.status).toBe('revoked');
      off();
    });
  });
});
