/**
 * BroadcastBox device-token renewal, end to end over HTTP.
 *
 * POST /api/v1/broadcast-box/device-token/renew against the mounted module
 * (startInProcessBroadcastBox: real SQLite, real device auth, real device
 * manager), with the API's notFoundHandler appended as the real server does.
 * Only Date is faked, so token age, challenge age and the 24-hour windows are
 * driven by vi.setSystemTime.
 *
 * The wire contract is encoded here independently of the server code (the
 * proof text, the body shapes), so a change on either side shows up.
 *
 * Every test ends with a secrecy check: no 16-character run of any token,
 * signature or challenge appears in the captured log calls (message AND
 * context, of the injected logger and of every core Logger), in any device
 * event row, or in any non-success response body.
 *
 * The second describe boots the real CivicPressAPI (constructor, middleware,
 * routes, start()) to prove that a JSON body reaches the route through the
 * real application assembly, and how the general rate limiter applies.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import request from 'supertest';

import {
  AuthConfigManager,
  CivicPress,
  Logger,
  setInstanceContext,
} from '@civicpress/core';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import { startInProcessBroadcastBox } from '../../modules/api/src/broadcast-box-bootstrap.js';
import { notFoundHandler } from '../../modules/api/src/middleware/not-found.js';

const RENEW_PATH = '/api/v1/broadcast-box/device-token/renew';
const PROOF_PREFIX = 'civicpress-broadcast-box/device-token-renew/v1';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.UTC(2027, 0, 4, 9, 0, 0);
const CHALLENGE_SHAPE = /^[1-9][0-9]{0,10}\.[A-Za-z0-9_-]{43}$/;
const MOCK_ADMIN = JSON.stringify({ id: 1, username: 'admin', role: 'admin' });

/** The bytes the device signs (the wire contract, built independently). */
function proofMessage(challenge: string, token: string): Buffer {
  return Buffer.from(`${PROOF_PREFIX}\n${challenge}\n${token}`, 'utf8');
}

function newKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    privateKey,
  };
}

function sign(
  privateKey: crypto.KeyObject,
  challenge: string,
  token: string
): string {
  return crypto
    .sign(null, proofMessage(challenge, token), privateKey)
    .toString('base64');
}

function safeStringify(value: unknown): string {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, (_k, v) =>
      v instanceof Error ? { name: v.name, message: v.message } : v
    );
  } catch {
    return String(value);
  }
}

/** Every 16-character run of every secret, to search the captures for. */
function secretRuns(secrets: Iterable<string>): string[] {
  const runs = new Set<string>();
  for (const secret of secrets) {
    if (secret.length <= 16) {
      if (secret.length > 0) runs.add(secret);
      continue;
    }
    for (let i = 0; i + 16 <= secret.length; i++) {
      runs.add(secret.slice(i, i + 16));
    }
  }
  return [...runs];
}

/**
 * Shared capture: the injected logger, every core Logger instance (the gate,
 * the device manager and the token service log through coreInfo/coreWarn,
 * which reach Logger.prototype) and the console.
 */
function installLogCapture(captured: string[]) {
  const record =
    (level: string) =>
    (...args: unknown[]) => {
      captured.push(
        `${level} ${args.map((a) => (typeof a === 'string' ? a : safeStringify(a))).join(' ')}`
      );
    };
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(Logger.prototype as any, level).mockImplementation(
      record(`core.${level}`)
    );
    vi.spyOn(console, level).mockImplementation(record(`console.${level}`));
  }
  vi.spyOn(console, 'log').mockImplementation(record('console.log'));
  return {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  } as any;
}

describe('device token renewal over HTTP (mounted module, real SQLite)', () => {
  let testDir: string;
  let dataDir: string;
  let civic: any;
  let container: any;
  let app: any;
  let mount: { started: boolean; stop: () => void } | null = null;
  let captured: string[];
  let secrets: Set<string>;
  let failureBodies: unknown[];
  let errorHandlerCalls: number;
  let savedBypass: string | undefined;

  beforeEach(async () => {
    captured = [];
    secrets = new Set();
    failureBodies = [];
    errorHandlerCalls = 0;
    savedBypass = process.env.BYPASS_AUTH;
    // Operator routes (PATCH / DELETE) are driven with the API's mock-user
    // seam, which is honoured only under NODE_ENV=test.
    process.env.BYPASS_AUTH = 'true';

    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-renew-e2e-'));
    dataDir = path.join(testDir, 'data');
    await fs.mkdir(path.join(dataDir, '.civic'), { recursive: true });
    await fs.mkdir(path.join(dataDir, 'records'), { recursive: true });
    await fs.mkdir(path.join(testDir, '.system-data'), { recursive: true });
    execSync('git init', { cwd: dataDir, stdio: 'ignore' });

    const logger = installLogCapture(captured);

    civic = new CivicPress({
      dataDir,
      systemDataDir: path.join(testDir, '.system-data'),
      database: {
        type: 'sqlite',
        sqlite: { file: path.join(testDir, '.system-data', 'test.db') },
      },
    });
    await civic.initialize();
    container = civic.getContainer();

    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);

    const express = (await import('express')).default;
    app = express();
    app.use(express.json());
    mount = await startInProcessBroadcastBox(civic, app, logger, {
      enabled: true,
    });
    expect(mount.started).toBe(true);
    app.use(notFoundHandler);
    // Stands in for the API's generic error handler (which logs request
    // bodies): the renewal route must never reach it.
    app.use((err: unknown, _req: any, res: any, _next: any) => {
      errorHandlerCalls += 1;
      res.status(599).json({ reachedErrorHandler: true });
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });

  afterEach(async () => {
    vi.useRealTimers();
    try {
      // The secrecy check runs over everything the test did.
      await assertNothingSecretLeaked();
      expect(errorHandlerCalls).toBe(0);
    } finally {
      try {
        mount?.stop();
      } catch {
        /* ignore */
      }
      mount = null;
      vi.restoreAllMocks();
      if (savedBypass === undefined) delete process.env.BYPASS_AUTH;
      else process.env.BYPASS_AUTH = savedBypass;
      try {
        await civic?.shutdown();
      } catch {
        /* ignore */
      }
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function eventRows(
    deviceId?: string
  ): Promise<
    Array<{ device_id: string; event_type: string; event_data: string }>
  > {
    const db = container.resolve('database');
    const sql = deviceId
      ? 'SELECT device_id, event_type, event_data FROM broadcast_device_events WHERE device_id = ?'
      : 'SELECT device_id, event_type, event_data FROM broadcast_device_events';
    return db.getAdapter().query(sql, deviceId ? [deviceId] : []);
  }

  async function eventsOf(deviceId: string, type: string): Promise<any[]> {
    return (await eventRows(deviceId))
      .filter((r) => r.event_type === type)
      .map((r) => JSON.parse(r.event_data));
  }

  async function assertNothingSecretLeaked(): Promise<void> {
    const runs = secretRuns(secrets);
    const rows = await eventRows();
    const haystacks: Array<[string, string]> = [
      ...captured.map((c, i): [string, string] => [`log #${i}`, c]),
      ...rows.map((r, i): [string, string] => [
        `event row #${i} (${r.event_type})`,
        `${r.event_type} ${r.event_data ?? ''}`,
      ]),
      ...failureBodies.map((b, i): [string, string] => [
        `failure body #${i}`,
        safeStringify(b),
      ]),
    ];
    for (const [where, text] of haystacks) {
      for (const run of runs) {
        if (text.includes(run)) {
          throw new Error(
            `${where} contains part of a token, signature or challenge`
          );
        }
      }
    }
  }

  /** Enroll + register (with or without a key) + mint a token at "now". */
  async function onboard(
    name: string,
    opts: { publicKeyPem?: string | null } = {}
  ) {
    const deviceManager = container.resolve('broadcastBoxDeviceManager');
    const deviceAuth = container.resolve('broadcastBoxDeviceAuth');
    const keys = newKeyPair();
    const publicKey =
      opts.publicKeyPem === undefined ? keys.publicKeyPem : opts.publicKeyPem;
    const enrollment = await deviceManager.enrollDevice({ name });
    const device = await deviceManager.registerDevice({
      deviceUuid: enrollment.deviceUuid,
      enrollmentCode: enrollment.enrollmentCode,
      name,
      ...(publicKey ? { publicKey } : {}),
    });
    const { token } = await deviceAuth.generateToken({
      deviceId: device.id,
      deviceUuid: device.deviceUuid,
      organizationId: device.organizationId,
    });
    secrets.add(token);
    return { device, token, privateKey: keys.privateKey };
  }

  /** POST the renew route; remember secrets and non-success bodies. */
  async function renew(token: string | null, body: unknown = {}) {
    let req = request(app)
      .post(RENEW_PATH)
      .set('Content-Type', 'application/json');
    if (token !== null) req = req.set('Authorization', `Bearer ${token}`);
    const res = await req.send(body as any);
    if (res.body?.success !== true) failureBodies.push(res.body);
    if (typeof res.body?.challenge === 'string')
      secrets.add(res.body.challenge);
    if (typeof res.body?.credentials?.token === 'string') {
      secrets.add(res.body.credentials.token);
    }
    return res;
  }

  /** The full two-call renewal; returns both answers. */
  async function renewWithProof(token: string, privateKey: crypto.KeyObject) {
    const first = await renew(token);
    expect(first.status).toBe(200);
    expect(first.body.reason).toBe('proof_required');
    const challenge = first.body.challenge as string;
    const signature = sign(privateKey, challenge, token);
    secrets.add(signature);
    const second = await renew(token, { challenge, signature });
    return { first, second, challenge, signature };
  }

  it('answers the middleware 401s with Cache-Control: no-store and the existing codes', async () => {
    const none = await renew(null);
    expect(none.status).toBe(401);
    expect(none.headers['cache-control']).toBe('no-store');
    expect(none.body).toEqual({
      success: false,
      error: { message: expect.any(String), code: 'UNAUTHENTICATED' },
    });

    const basic = await request(app)
      .post(RENEW_PATH)
      .set('Authorization', 'Basic abc')
      .send({});
    failureBodies.push(basic.body);
    expect(basic.status).toBe(401);
    expect(basic.headers['cache-control']).toBe('no-store');
    expect(basic.body.error.code).toBe('INVALID_AUTH_SCHEME');

    const forged = 'eyJmYWtlIjoidG9rZW4ifQ.not-a-real-signature-at-all';
    secrets.add(forged);
    const bad = await renew(forged);
    expect(bad.status).toBe(401);
    expect(bad.headers['cache-control']).toBe('no-store');
    // P1 contract section 7: a token that is not a valid device token.
    expect(bad.body.error.code).toBe('TOKEN_INVALID');
  });

  it('a fresh token is not due (200, renewed false, no-store), and nothing is issued', async () => {
    const { device, token } = await onboard('Fresh');
    vi.setSystemTime(T0 + 19 * HOUR_MS + 59 * 60 * 1000);
    const res = await renew(token);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      renewed: false,
      reason: 'not_due',
    });
    expect(await eventsOf(device.id, 'device.token_issued')).toEqual([]);
  });

  it('a token aged 21 h: proof_required -> signed proof -> a new 91-day token; new AND old tokens both authenticate', async () => {
    const { device, token, privateKey } = await onboard('Renewer');
    const previousExpiry = new Date(T0 + 91 * DAY_MS).toISOString();
    const now = T0 + 21 * HOUR_MS;
    vi.setSystemTime(now);

    const { first, second } = await renewWithProof(token, privateKey);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(Object.keys(first.body).sort()).toEqual(
      ['challenge', 'reason', 'renewed', 'success'].sort()
    );
    expect(first.body.success).toBe(true);
    expect(first.body.renewed).toBe(false);
    expect(first.body.challenge).toMatch(CHALLENGE_SHAPE);

    expect(second.status).toBe(200);
    expect(second.headers['cache-control']).toBe('no-store');
    expect(second.body).toEqual({
      success: true,
      renewed: true,
      credentials: {
        token: expect.any(String),
        expiresAt: new Date(
          Math.floor(now / 1000) * 1000 + 91 * DAY_MS
        ).toISOString(),
      },
    });
    const newToken = second.body.credentials.token as string;
    expect(newToken).not.toBe(token);

    // The new token passes the device gate (fresh, so not due).
    const withNew = await renew(newToken);
    expect(withNew.status).toBe(200);
    expect(withNew.body.reason).toBe('not_due');

    // The OLD token was not retired: it still authenticates (still due).
    const withOld = await renew(token);
    expect(withOld.status).toBe(200);
    expect(withOld.body.reason).toBe('proof_required');

    // ... on the other device surface too: an upload-style gate check.
    const deviceAuth = container.resolve('broadcastBoxDeviceAuth');
    expect(await deviceAuth.validateToken(token)).not.toBeNull();

    expect(await eventsOf(device.id, 'device.token_issued')).toEqual([
      {
        expiresAt: second.body.credentials.expiresAt,
        previousExpiresAt: previousExpiry,
        reissue: false,
      },
    ]);
    expect(
      captured.some((c) =>
        c.includes(
          `Device token issued by renewal: device ${device.id.slice(0, 8)}, expires ${second.body.credentials.expiresAt}, previous token expires ${previousExpiry}, reissue no`
        )
      )
    ).toBe(true);
  });

  it('the same proof replayed after 121 s issues nothing: a new challenge instead', async () => {
    const { device, token, privateKey } = await onboard('Replay');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    const first = await renew(token);
    const challenge = first.body.challenge as string;
    const signature = sign(privateKey, challenge, token);
    secrets.add(signature);

    vi.setSystemTime(T0 + 21 * HOUR_MS + 121 * 1000);
    const replay = await renew(token, { challenge, signature });
    expect(replay.status).toBe(200);
    expect(replay.headers['cache-control']).toBe('no-store');
    expect(replay.body.renewed).toBe(false);
    expect(replay.body.reason).toBe('proof_required');
    expect(replay.body.challenge).toMatch(CHALLENGE_SHAPE);
    expect(replay.body.challenge).not.toBe(challenge);
    expect(replay.body.credentials).toBeUndefined();
    expect(await eventsOf(device.id, 'device.token_issued')).toEqual([]);
  });

  it('a row without a signing key: 403 SIGNING_KEY_REQUIRED, one refusal event per 24 h', async () => {
    const { device, token } = await onboard('NoKey', { publicKeyPem: null });
    vi.setSystemTime(T0 + 21 * HOUR_MS);

    const res = await renew(token);
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: false,
      error: { code: 'SIGNING_KEY_REQUIRED', message: expect.any(String) },
    });
    const again = await renew(token);
    expect(again.status).toBe(403);

    expect(await eventsOf(device.id, 'device.token_renewal_refused')).toEqual([
      { code: 'SIGNING_KEY_REQUIRED' },
    ]);
    expect(
      captured.filter((c) =>
        c.includes(
          `Device token renewal refused: device ${device.id.slice(0, 8)}, code SIGNING_KEY_REQUIRED`
        )
      )
    ).toHaveLength(1);
  });

  it('a proof signed with another key: 403 INVALID_PROOF, nothing issued', async () => {
    const { device, token } = await onboard('WrongKey');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    const first = await renew(token);
    const intruder = newKeyPair();
    const signature = sign(intruder.privateKey, first.body.challenge, token);
    secrets.add(signature);

    const res = await renew(token, {
      challenge: first.body.challenge,
      signature,
    });
    expect(res.status).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INVALID_PROOF', message: expect.any(String) },
    });
    expect(await eventsOf(device.id, 'device.token_issued')).toEqual([]);
    expect(await eventsOf(device.id, 'device.token_renewal_refused')).toEqual([
      { code: 'INVALID_PROOF' },
    ]);
  });

  it('the 13th issue within 24 h answers 429 RENEWAL_RATE_LIMITED; later issues are reissues', async () => {
    const { device, token, privateKey } = await onboard('Busy');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    for (let i = 0; i < 12; i++) {
      const { second } = await renewWithProof(token, privateKey);
      expect(second.status).toBe(200);
      expect(second.body.renewed).toBe(true);
    }
    const { second: thirteenth } = await renewWithProof(token, privateKey);
    expect(thirteenth.status).toBe(429);
    expect(thirteenth.headers['cache-control']).toBe('no-store');
    expect(thirteenth.body).toEqual({
      success: false,
      error: { code: 'RENEWAL_RATE_LIMITED', message: expect.any(String) },
    });

    const issued = await eventsOf(device.id, 'device.token_issued');
    expect(issued).toHaveLength(12);
    expect(issued[0].reissue).toBe(false);
    expect(issued.slice(1).every((e) => e.reissue === true)).toBe(true);
  });

  it('suspended devices get 401 INVALID_STATUS, revoked ones 401 TOKEN_REVOKED; PATCH cannot un-revoke (409 DEVICE_REVOKED)', async () => {
    const suspended = await onboard('Suspended');
    const revoked = await onboard('Revoked');
    vi.setSystemTime(T0 + 21 * HOUR_MS);

    const suspend = await request(app)
      .patch(`/api/v1/broadcast-box/devices/${suspended.device.deviceUuid}`)
      .set('X-Mock-User', MOCK_ADMIN)
      .send({ status: 'suspended' });
    expect(suspend.status).toBe(200);
    const s = await renew(suspended.token);
    expect(s.status).toBe(401);
    expect(s.headers['cache-control']).toBe('no-store');
    expect(s.body.error.code).toBe('INVALID_STATUS');

    const del = await request(app)
      .delete(`/api/v1/broadcast-box/devices/${revoked.device.deviceUuid}`)
      .set('X-Mock-User', MOCK_ADMIN);
    expect(del.status).toBe(200);
    const r = await renew(revoked.token);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('TOKEN_REVOKED');

    // D2: revoked is final.
    for (const status of ['active', 'enrolled', 'suspended']) {
      const patch = await request(app)
        .patch(`/api/v1/broadcast-box/devices/${revoked.device.deviceUuid}`)
        .set('X-Mock-User', MOCK_ADMIN)
        .send({ status });
      failureBodies.push(patch.body);
      expect(patch.status).toBe(409);
      expect(patch.body).toEqual({
        success: false,
        error: { code: 'DEVICE_REVOKED', message: expect.any(String) },
      });
    }
    const deviceManager = container.resolve('broadcastBoxDeviceManager');
    expect((await deviceManager.getDevice(revoked.device.id)).status).toBe(
      'revoked'
    );
    const after = await renew(revoked.token);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('TOKEN_REVOKED');

    // Other fields of a revoked device stay editable.
    const rename = await request(app)
      .patch(`/api/v1/broadcast-box/devices/${revoked.device.deviceUuid}`)
      .set('X-Mock-User', MOCK_ADMIN)
      .send({ name: 'Old box (revoked)' });
    expect(rename.status).toBe(200);
    expect(rename.body.device.status).toBe('revoked');
    expect(rename.body.device.name).toBe('Old box (revoked)');
  });

  it('a PATCH that read the device before a concurrent revoke cannot write its status after it (409)', async () => {
    const { device, token } = await onboard('Racing');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    const deviceManager = container.resolve('broadcastBoxDeviceManager');
    const model = (deviceManager as any).deviceModel;
    const before = { ...(await model.getById(device.id)), status: 'active' };

    // The DELETE lands between the PATCH's reads and its write: every read
    // of the PATCH still sees the row as it was before the revoke.
    const del = await request(app)
      .delete(`/api/v1/broadcast-box/devices/${device.deviceUuid}`)
      .set('X-Mock-User', MOCK_ADMIN);
    expect(del.status).toBe(200);
    const byId = vi.spyOn(model, 'getById').mockResolvedValue(before);
    const byUuid = vi.spyOn(model, 'getByDeviceUuid').mockResolvedValue(before);

    const patch = await request(app)
      .patch(`/api/v1/broadcast-box/devices/${device.deviceUuid}`)
      .set('X-Mock-User', MOCK_ADMIN)
      .send({ status: 'active' });
    failureBodies.push(patch.body);
    byId.mockRestore();
    byUuid.mockRestore();

    expect(patch.status).toBe(409);
    expect(patch.body).toEqual({
      success: false,
      error: { code: 'DEVICE_REVOKED', message: expect.any(String) },
    });
    const rows = await container
      .resolve('database')
      .getAdapter()
      .query('SELECT status FROM broadcast_devices WHERE id = ?', [device.id]);
    expect(rows).toEqual([{ status: 'revoked' }]);
    const after = await renew(token);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('TOKEN_REVOKED');
  });

  it('a revoked device is offered no new enrollment code (409 DEVICE_REVOKED)', async () => {
    const revoked = await onboard('Revoked, no code');
    const live = await onboard('Live, new code');

    const del = await request(app)
      .delete(`/api/v1/broadcast-box/devices/${revoked.device.deviceUuid}`)
      .set('X-Mock-User', MOCK_ADMIN);
    expect(del.status).toBe(200);

    const refused = await request(app)
      .post(`/api/v1/broadcast-box/devices/${revoked.device.deviceUuid}/enroll`)
      .set('X-Mock-User', MOCK_ADMIN)
      .send({});
    failureBodies.push(refused.body);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      success: false,
      error: { code: 'DEVICE_REVOKED', message: expect.any(String) },
    });

    // A device that is not revoked still gets one.
    const issued = await request(app)
      .post(`/api/v1/broadcast-box/devices/${live.device.deviceUuid}/enroll`)
      .set('X-Mock-User', MOCK_ADMIN)
      .send({});
    expect(issued.status).toBe(200);
    expect(typeof issued.body.enrollment.enrollmentCode).toBe('string');
  });

  it('only POST /renew exists under /device-token: other paths and methods get the JSON 404', async () => {
    const { token } = await onboard('Paths');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    const probes = [
      request(app).post('/api/v1/broadcast-box/device-token/rotate').send({}),
      request(app).post('/api/v1/broadcast-box/device-token').send({}),
      request(app).get(RENEW_PATH),
      request(app)
        .post('/api/v1/broadcast-box/device-token/rotate')
        .set('Authorization', `Bearer ${token}`)
        .send({}),
    ];
    for (const probe of probes) {
      const res = await probe;
      failureBodies.push(res.body);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect('success' in res.body).toBe(false);
    }
  });

  it('an unexpected failure answers 500 RENEWAL_FAILED itself, never through the error handler', async () => {
    const { device, token, privateKey } = await onboard('Broken');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    const deviceAuth = container.resolve('broadcastBoxDeviceAuth');
    vi.spyOn(deviceAuth, 'generateToken').mockRejectedValue(
      new Error('signing key unavailable')
    );

    const { second } = await renewWithProof(token, privateKey);
    expect(second.status).toBe(500);
    expect(second.headers['cache-control']).toBe('no-store');
    expect(second.body).toEqual({
      success: false,
      error: { code: 'RENEWAL_FAILED', message: expect.any(String) },
    });
    expect(errorHandlerCalls).toBe(0);
    expect(
      captured.some(
        (c) =>
          c.includes(
            `Device token renewal failed: device ${device.id.slice(0, 8)}`
          ) && c.includes('signing key unavailable')
      )
    ).toBe(true);
    expect(await eventsOf(device.id, 'device.token_issued')).toEqual([]);
  });

  it('hostile bodies never fail the route: they get a challenge', async () => {
    const { token } = await onboard('Hostile');
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    for (const body of [
      [],
      { challenge: 1, signature: 2 },
      { challenge: 'x'.repeat(10_000), signature: 'y' },
      { __proto__: { challenge: 'a', signature: 'b' } },
    ]) {
      const res = await renew(token, body);
      expect(res.status).toBe(200);
      expect(res.body.reason).toBe('proof_required');
    }
  });
});

describe('device token renewal through the real CivicPressAPI assembly', () => {
  let instance: any;
  let api: any;
  let captured: string[];
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'REALTIME_ENABLED',
    'TRANSCRIPTION_ENABLED',
    'RATE_LIMIT_ENFORCE',
    'RATE_LIMIT_MAX',
  ];

  async function bootApi(env: Record<string, string>) {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.REALTIME_ENABLED = 'false';
    process.env.TRANSCRIPTION_ENABLED = 'false';
    Object.assign(process.env, env);

    captured = [];
    installLogCapture(captured);

    const { createTestInstance } = await import('../fixtures/test-instance.js');
    instance = createTestInstance({ prefix: 'bb-renew-api', storage: false });
    const { CivicPressAPI } = await import('../../modules/api/src/index.js');
    api = new CivicPressAPI(0);
    // As createAPITestContext does: re-install this instance after the
    // constructor may have resolved another config.
    CentralConfigManager.reset();
    AuthConfigManager.getInstance().reset();
    setInstanceContext(instance.context);
    await api.initialize(instance.dataDir);

    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);
    // The real start(), without a real listener: listen() is answered at
    // once, so the post-listen module mount, the 404 handler and the error
    // handler are registered in start()'s own order.
    vi.spyOn(api.getApp(), 'listen').mockImplementation(((
      _port: unknown,
      cb?: () => void
    ) => {
      cb?.();
      return { on: () => undefined };
    }) as any);
    await api.start();
  }

  afterEach(async () => {
    vi.useRealTimers();
    try {
      await api?.shutdown();
    } catch {
      /* ignore */
    }
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    instance?.cleanup();
    api = null;
  });

  async function onboard() {
    const container = api.getCivicPress().getContainer();
    const deviceManager = container.resolve('broadcastBoxDeviceManager');
    const deviceAuth = container.resolve('broadcastBoxDeviceAuth');
    const keys = newKeyPair();
    const enrollment = await deviceManager.enrollDevice({ name: 'Real app' });
    const device = await deviceManager.registerDevice({
      deviceUuid: enrollment.deviceUuid,
      enrollmentCode: enrollment.enrollmentCode,
      name: 'Real app',
      publicKey: keys.publicKeyPem,
    });
    const { token } = await deviceAuth.generateToken({
      deviceId: device.id,
      deviceUuid: device.deviceUuid,
      organizationId: device.organizationId,
    });
    return { device, token, privateKey: keys.privateKey };
  }

  it('a JSON body with challenge and signature reaches the route (renewed: true)', async () => {
    await bootApi({});
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const { token, privateKey } = await onboard();
    vi.setSystemTime(T0 + 21 * HOUR_MS);
    const app = api.getApp();

    const first = await request(app)
      .post(RENEW_PATH)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.reason).toBe('proof_required');

    const challenge = first.body.challenge as string;
    const signature = sign(privateKey, challenge, token);
    const second = await request(app)
      .post(RENEW_PATH)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ challenge, signature }));
    expect(second.status).toBe(200);
    expect(second.headers['cache-control']).toBe('no-store');
    expect(second.body.renewed).toBe(true);
    expect(typeof second.body.credentials.token).toBe('string');

    // Nothing of the exchange reached a log line (the API's own request
    // logging included).
    const runs = secretRuns([
      token,
      challenge,
      signature,
      second.body.credentials.token,
    ]);
    for (const line of captured) {
      for (const run of runs) expect(line.includes(run)).toBe(false);
    }

    // An unknown module path still answers the API's JSON 404 (the 404
    // handler stays last, after the mount).
    const unknown = await request(app)
      .post('/api/v1/broadcast-box/no-such-route')
      .send({});
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');
  });

  it('the general rate limiter applies to the route (RATE_LIMIT_MAX per 15 min per IP)', async () => {
    await bootApi({ RATE_LIMIT_ENFORCE: 'true', RATE_LIMIT_MAX: '3' });
    const app = api.getApp();
    const statuses: number[] = [];
    let last: any;
    for (let i = 0; i < 4; i++) {
      last = await request(app).post(RENEW_PATH).send({});
      statuses.push(last.status);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
    // Not the route's own answer: the limiter's (no success field, no
    // no-store). The firmware reads every 429 as "not now".
    expect(last.body?.success).toBeUndefined();
  });
});
