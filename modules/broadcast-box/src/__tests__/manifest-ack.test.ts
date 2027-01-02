/**
 * Resilience P1-D (P1 contract sections 5 and 6): acked, idempotent manifest.
 *
 *  - WS: a device advertising `protocol.manifest_ack` gets
 *    `session.manifest.ack` (applied | duplicate) or `session.manifest.nack`
 *    (code + retryable + server_time). Devices without the flag get no frame.
 *  - The applied digest is stored on the session record; the same capture
 *    block again is `duplicate` and writes nothing. A different block after
 *    redaction completed is stored but never resets the redaction or
 *    re-publishes; it raises `bb:manifest-changed-after-redaction:<id>`.
 *  - `server.time` is sent right after a device joins.
 *  - HTTP fallback POST /api/v1/broadcast-box/sessions/:sessionId/manifest
 *    goes through the same validation (status codes per section 6).
 *
 * Fault-injection tests from plan P1-D:
 *  - socket down when the upload completes: the redaction worker gives up
 *    waiting (awaiting_visibility); the manifest arrives on reconnect and the
 *    recording is redacted and published with no operator action;
 *  - device clock 20 min behind: refused as stale (retryable) with the
 *    server time, then accepted once re-signed with the server offset;
 *  - resend after redaction completed: a no-op.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { resolveVisibility } from '@civicpress/transcription';
import { SessionController } from '../services/session-controller.js';
import { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';
import { RedactionWorker } from '../services/redaction-worker.js';
import type { MediaProcessor } from '../services/redaction-ffmpeg.js';
import {
  BroadcastBoxAlerts,
  manifestChangedAfterRedactionKey,
} from '../services/operator-alerts.js';
import {
  manifestContentDigest,
  processSessionManifest,
} from '../services/manifest-intake.js';
import { createSessionManifestRouter } from '../api/session-manifest.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const RECORD = 'pv-1';
const SEGMENTS = [
  { start: 0, end: 20, visibility: 'public' },
  { start: 20, end: 40, visibility: 'in_camera' },
  { start: 40, end: 60, visibility: 'public' },
];

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

/** A signed `session.manifest` payload, as the P1 firmware sends it. */
function signedPayload(
  capture: Record<string, unknown>,
  signedAtMs: number = Date.now(),
  sessionId = RECORD
) {
  const manifest = JSON.stringify({
    session_id: sessionId,
    capture,
    signed_at: new Date(signedAtMs).toISOString(),
  });
  return {
    session_id: sessionId,
    manifest,
    signature: crypto
      .sign(null, Buffer.from(manifest, 'utf8'), privateKey)
      .toString('base64'),
    alg: 'ed25519',
    // The device's digest of its canonical capture block.
    digest: crypto
      .createHash('sha256')
      .update(JSON.stringify(capture))
      .digest('hex'),
  };
}

/** In-memory records with RecordManager.mergeCapture semantics. */
function memoryRecords(records: Record<string, any>[]) {
  const byId = new Map(records.map((r) => [r.id, r]));
  let writes = 0;
  let failNext: Error | null = null;
  return {
    byId,
    get writes() {
      return writes;
    },
    failNextMerge(error: Error) {
      failNext = error;
    },
    listRecords: vi.fn(
      async (options: { limit?: number | 'all'; offset?: number } = {}) => {
        const all = [...byId.values()];
        const offset = options.offset ?? 0;
        const end =
          (options.limit ?? 'all') === 'all'
            ? all.length
            : offset + (options.limit as number);
        return {
          records: all.slice(offset, end).map((r) => ({
            id: r.id,
            metadata: JSON.stringify(r.metadata ?? {}),
          })),
        };
      }
    ),
    getRecord: vi.fn(async (id: string) => byId.get(id) ?? null),
    mergeCapture: vi.fn(
      async (id: string, patch: any, _user: any, options: any = {}) => {
        if (failNext) {
          const e = failNext;
          failNext = null;
          throw e;
        }
        const rec = byId.get(id);
        if (!rec) throw new Error(`Record not found: ${id}`);
        const existing = rec.metadata?.capture ?? {};
        if (options.precondition && !options.precondition(existing, rec)) {
          return null;
        }
        const merged = { ...existing, ...patch };
        const patched = options.patchMetadata?.({ ...rec.metadata }) ?? {};
        rec.metadata = { ...rec.metadata, ...patched, capture: merged };
        if (options.removeAttachedFileIds) {
          const gone = options.removeAttachedFileIds(existing);
          rec.attachedFiles = (rec.attachedFiles ?? []).filter(
            (f: any) => !gone.includes(f?.id)
          );
        }
        if (options.appendAttachedFile) {
          const attached: any[] = rec.attachedFiles ?? [];
          if (!attached.some((f) => f?.id === options.appendAttachedFile.id)) {
            rec.attachedFiles = [...attached, options.appendAttachedFile];
          }
        }
        writes += 1;
        return merged;
      }
    ),
  };
}

function sessionRecord(capture: Record<string, unknown>) {
  return {
    id: RECORD,
    type: 'session',
    attachedFiles: [],
    metadata: { capture: { device: DEVICE, av_file: 'raw-1', ...capture } },
  };
}

interface Harness {
  records: ReturnType<typeof memoryRecords>;
  controller: SessionController;
  tracker: DeviceConnectionTracker;
  handler: ReturnType<typeof createDeviceRoomHandler>;
  deviceManager: { getDevice: ReturnType<typeof vi.fn> };
  notifier: { systemError: ReturnType<typeof vi.fn> };
  frames: any[];
  owner: { deviceId: string } | null;
  /** The record's broadcast sessions. */
  sessions: any[];
  send(payload: unknown): Promise<void>;
}

async function makeHarness(
  capture: Record<string, unknown>,
  opts: { manifestAck?: boolean; publicKey?: string | null } = {}
): Promise<Harness> {
  const records = memoryRecords([sessionRecord(capture)]);
  const deviceManager = {
    getDevice: vi.fn().mockResolvedValue({
      id: DEVICE,
      publicKey: opts.publicKey === undefined ? PUBLIC_PEM : opts.publicKey,
    }),
    updateLastSeen: vi.fn().mockResolvedValue(undefined),
  };
  const tracker = new DeviceConnectionTracker(
    deviceManager as any,
    { create: vi.fn().mockResolvedValue(undefined) } as any,
    logger
  );
  await tracker.registerConnection(DEVICE, 'c-1', 'cloud');
  tracker.setProtocol(
    DEVICE,
    opts.manifestAck === false
      ? null
      : { outbox: 1, cmd_dedupe: 1, capture_alert: 1, manifest_ack: 1 }
  );
  const notifier = { systemError: vi.fn().mockResolvedValue(1) };
  const controller = new SessionController(
    deviceManager as any,
    tracker,
    null,
    {} as any,
    records as any,
    {} as any,
    logger,
    undefined,
    new BroadcastBoxAlerts(() => notifier)
  );
  const h: Harness = {
    records,
    controller,
    tracker,
    deviceManager,
    notifier,
    frames: [],
    owner: { deviceId: DEVICE },
    sessions: [],
    handler: undefined as any,
    async send(payload: unknown) {
      await h.handler.onMessage({
        clientId: 'c-1',
        message: { type: 'session.manifest', payload },
        auth: {
          success: true,
          clientMetadata: { isDevice: true },
          deviceAuth: {
            deviceId: DEVICE,
            deviceUuid: 'uuid-1',
            organizationId: 'org',
          },
        },
        ws: { send: (raw: string) => h.frames.push(JSON.parse(raw)) },
        sendError: vi.fn(),
        broadcastToRoom: vi.fn(),
        sendToClient: vi.fn(),
      } as any);
    },
  };
  (controller as any).sessionModel = {
    getByCivicPressSessionId: vi.fn(async () => h.owner),
    list: vi.fn(async () => h.sessions),
    getById: vi.fn(async (id: string) => h.sessions.find((s) => s.id === id)),
    update: vi.fn(async (id: string, patch: any) =>
      Object.assign(
        h.sessions.find((s) => s.id === id),
        patch
      )
    ),
  };
  h.handler = createDeviceRoomHandler({
    deviceAuthService: {} as any,
    deviceManager: deviceManager as any,
    connectionTracker: tracker,
    deviceCommandService: {} as any,
    deviceEventModel: {} as any,
    authService: {} as any,
    sessionController: controller,
    logger,
  });
  return h;
}

const lastFrame = (h: Harness) => h.frames[h.frames.length - 1];

describe('P1-D manifest ack over WS', () => {
  it('acks `applied`, stores the digest, and acks a re-signed resend as `duplicate` without a write', async () => {
    const h = await makeHarness({ redaction_status: 'pending' });
    const capture = { device: DEVICE, duration_s: 60, segments: SEGMENTS };
    const first = signedPayload(capture);

    await h.send(first);
    expect(lastFrame(h)).toEqual({
      type: 'session.manifest.ack',
      payload: {
        session_id: RECORD,
        digest: first.digest,
        status: 'applied',
        server_time: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*\.\d{3}Z$/),
      },
    });
    const stored = h.records.byId.get(RECORD).metadata.capture;
    expect(stored.segments).toEqual(SEGMENTS);
    expect(stored.manifest_digest).toBe(first.digest);
    expect(stored.manifest_content_digest).toBe(manifestContentDigest(capture));
    expect(h.records.writes).toBe(1);

    // Resent on reconnect, re-signed a minute later, keys in another order.
    const again = signedPayload(
      { segments: SEGMENTS, duration_s: 60, device: DEVICE },
      Date.now() + 60_000
    );
    await h.send(again);
    expect(lastFrame(h).payload.status).toBe('duplicate');
    expect(lastFrame(h).payload.digest).toBe(again.digest);
    expect(h.records.writes).toBe(1);
  });

  it('a legacy device (no manifest_ack) gets no frame, and its manifest is still applied', async () => {
    const h = await makeHarness({}, { manifestAck: false, publicKey: null });
    await h.send({ session_id: RECORD, capture: { segments: SEGMENTS } });
    expect(h.frames).toEqual([]);
    expect(h.records.byId.get(RECORD).metadata.capture.segments).toEqual(
      SEGMENTS
    );
  });

  it('a manifest with a digest sent BEFORE the first status frame (no flags yet) is still acked', async () => {
    const h = await makeHarness({}, { manifestAck: false });
    const payload = signedPayload({ segments: SEGMENTS });
    expect(typeof payload.digest).toBe('string');
    await h.send(payload);
    expect(lastFrame(h)).toMatchObject({
      type: 'session.manifest.ack',
      payload: { status: 'applied', digest: payload.digest },
    });
  });

  it('nacks with the contract codes and retryable flags', async () => {
    const h = await makeHarness({});
    const capture = { segments: SEGMENTS };

    h.owner = { deviceId: 'someone-else' };
    await h.send(signedPayload(capture));
    expect(lastFrame(h)).toMatchObject({
      type: 'session.manifest.nack',
      payload: { code: 'ERR_NOT_OWNER', retryable: false },
    });

    h.owner = null;
    await h.send(signedPayload(capture));
    expect(lastFrame(h).payload).toMatchObject({
      code: 'ERR_SESSION_UNKNOWN',
      retryable: true,
    });

    h.owner = { deviceId: DEVICE };
    const forged = { ...signedPayload(capture), signature: 'AAAA' };
    await h.send(forged);
    expect(lastFrame(h).payload).toMatchObject({
      code: 'ERR_SIGNATURE_INVALID',
      retryable: false,
      digest: forged.digest,
    });

    h.records.failNextMerge(new Error('SagaLockError: lock timeout'));
    await h.send(signedPayload(capture));
    expect(lastFrame(h).payload).toMatchObject({
      code: 'ERR_TRANSIENT',
      retryable: true,
    });
    for (const f of h.frames) {
      expect(typeof f.payload.server_time).toBe('string');
      expect(f.payload.session_id).toBe(RECORD);
    }
    expect(h.records.writes).toBe(0);

    // After the transient failure, the resend is applied.
    await h.send(signedPayload(capture));
    expect(lastFrame(h).payload.status).toBe('applied');
  });

  it('device clock 20 min behind: stale nack with server_time, then accepted once re-signed with the offset', async () => {
    const h = await makeHarness({});
    const capture = { segments: SEGMENTS };
    const deviceNow = () => Date.now() - 20 * 60 * 1000;

    await h.send(signedPayload(capture, deviceNow()));
    const nack = lastFrame(h);
    expect(nack.payload).toMatchObject({
      code: 'ERR_SIGNATURE_STALE',
      retryable: true,
    });

    // The device computes offset = server_now - local_now and re-signs.
    const offset = Date.parse(nack.payload.server_time) - deviceNow();
    await h.send(signedPayload(capture, deviceNow() + offset));
    expect(lastFrame(h).payload.status).toBe('applied');
  });

  it('sends server.time right after a device joins (not to an observer)', async () => {
    const h = await makeHarness({});
    const sent: any[] = [];
    const ws = { send: (raw: string) => sent.push(JSON.parse(raw)) };
    const before = Date.now();
    await h.handler.onPostConnect!(
      { clientId: 'c-1', ws, fullRoomId: 'device:uuid-1' } as any,
      {
        success: true,
        clientMetadata: { isDevice: true },
        deviceAuth: {
          deviceId: DEVICE,
          deviceUuid: 'uuid-1',
          organizationId: 'o',
        },
      }
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('server.time');
    const now = Date.parse(sent[0].payload.now);
    expect(now).toBeGreaterThanOrEqual(before - 1);
    expect(now).toBeLessThanOrEqual(Date.now() + 1);
    expect(sent[0].payload.now).toMatch(/\.\d{3}Z$/);

    sent.length = 0;
    await h.handler.onPostConnect!(
      { clientId: 'c-2', ws, fullRoomId: 'device:uuid-1' } as any,
      {
        success: true,
        clientMetadata: { isDevice: false, isObserver: true },
        userAuth: {
          userId: 1,
          username: 'u',
          role: 'admin',
          permissions: { canView: true, canEdit: false },
        },
      }
    );
    expect(sent).toEqual([]);
  });
});

describe('P1-D idempotent apply and redaction', () => {
  it('resend after redaction completed is a no-op', async () => {
    const h = await makeHarness({});
    const capture = { segments: SEGMENTS };
    await h.send(signedPayload(capture));
    const rec = h.records.byId.get(RECORD);
    rec.metadata.capture = {
      ...rec.metadata.capture,
      redaction_status: 'complete',
      public_file: 'public-1',
    };
    const before = JSON.stringify(rec.metadata.capture);
    const writes = h.records.writes;

    await h.send(signedPayload(capture, Date.now() + 1000));
    expect(lastFrame(h).payload.status).toBe('duplicate');
    expect(h.records.writes).toBe(writes);
    expect(JSON.stringify(rec.metadata.capture)).toBe(before);
    expect(h.notifier.systemError).not.toHaveBeenCalled();
  });

  it('a DIFFERENT manifest after redaction completed is stored, never resets the redaction, and alerts the operator', async () => {
    const h = await makeHarness({});
    await h.send(signedPayload({ segments: SEGMENTS }));
    const rec = h.records.byId.get(RECORD);
    rec.metadata.capture = {
      ...rec.metadata.capture,
      redaction_status: 'complete',
      public_file: 'public-1',
      redaction_attempts: 1,
    };
    rec.attachedFiles = [{ id: 'public-1', category: 'Recording' }];

    const changed = [{ start: 0, end: 60, visibility: 'public' }];
    const p = signedPayload({ segments: changed });
    await h.send(p);

    expect(lastFrame(h).payload).toMatchObject({
      status: 'applied',
      digest: p.digest,
    });
    const c = rec.metadata.capture;
    expect(c.segments).toEqual(changed);
    expect(c.redaction_status).toBe('complete');
    expect(c.public_file).toBe('public-1');
    expect(c.redaction_attempts).toBe(1);
    expect(rec.attachedFiles).toEqual([
      { id: 'public-1', category: 'Recording' },
    ]);
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
    expect(h.notifier.systemError.mock.calls[0][0]).toMatchObject({
      dedupeKey: manifestChangedAfterRedactionKey(RECORD),
      severity: 'critical',
      data: expect.objectContaining({ recordId: RECORD, digest: p.digest }),
    });
    expect(manifestChangedAfterRedactionKey(RECORD)).toBe(
      'bb:manifest-changed-after-redaction:pv-1'
    );
  });

  it('a first manifest after a completed redaction with the SAME segments raises no alert', async () => {
    const h = await makeHarness({
      redaction_status: 'complete',
      public_file: 'public-1',
      segments: SEGMENTS,
    });
    await h.send(signedPayload({ segments: SEGMENTS }));
    expect(lastFrame(h).payload.status).toBe('applied');
    expect(h.notifier.systemError).not.toHaveBeenCalled();
    expect(h.records.byId.get(RECORD).metadata.capture.redaction_status).toBe(
      'complete'
    );
  });
});

describe('P1-D fault injection: socket down when the upload completes', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1d-manifest-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('the manifest delivered on reconnect lets redaction proceed with no operator action', async () => {
    expect(dir.startsWith(os.tmpdir())).toBe(true);
    const rawPath = path.join(dir, 'raw.mp4');
    await fs.writeFile(rawPath, 'raw-bytes');
    // Upload finalized and linked (redaction pending), but the manifest was
    // lost with the socket: no segments on the record.
    const h = await makeHarness({ redaction_status: 'pending' });
    const media: MediaProcessor = {
      available: vi.fn(async () => true),
      probe: vi.fn(async () => ({
        durationS: 60,
        hasAudio: true,
        hasVideo: true,
      })),
      copy: vi.fn(async (_i: string, out: string) => fs.writeFile(out, 'copy')),
      blank: vi.fn(async (_i: string, out: string) =>
        fs.writeFile(out, 'blank')
      ),
      frameMaxLuma: vi.fn(async () => 16),
      meanVolumeDb: vi.fn(async () => -91),
    };
    const storage = {
      getFileById: vi.fn(async (id: string) => ({
        id,
        folder: 'recordings_raw',
        provider_path: rawPath,
        original_name: 'recording.mp4',
      })),
      uploadFileStream: vi.fn(async () => ({
        success: true,
        file: { id: 'public-1' },
      })),
    };
    const worker = new RedactionWorker({
      records: h.records as any,
      storage: storage as any,
      media,
      logger,
      workDir: dir,
      visibilityTimeoutMs: 1,
    });

    // The worker holds (visibility unknown), then gives up waiting.
    await worker.runOnce();
    await new Promise((r) => setTimeout(r, 5));
    await worker.runOnce();
    const rec = h.records.byId.get(RECORD);
    expect(rec.metadata.capture.redaction_status).toBe('awaiting_visibility');
    expect(storage.uploadFileStream).not.toHaveBeenCalled();

    // The device reconnects and resends its unacked manifest.
    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));
    expect(lastFrame(h).payload.status).toBe('applied');
    expect(rec.metadata.capture.redaction_status).toBe('pending');
    expect(rec.metadata.capture.redaction_hold_reason).toBeNull();

    // Next worker cycle: redacted from the delivered segments and published.
    const summary = await worker.runOnce();
    expect(summary.published).toBe(1);
    expect(media.blank).toHaveBeenCalledOnce();
    expect(rec.metadata.capture.redaction_status).toBe('complete');
    expect(rec.metadata.capture.public_file).toBe('public-1');
  });
});

describe('P1-D HTTP fallback route', () => {
  let server: Server;
  let base: string;
  let h: Harness;
  let fallthrough: ReturnType<typeof vi.fn>;
  let authenticated = true;

  beforeEach(async () => {
    authenticated = true;
    h = await makeHarness({});
    fallthrough = vi.fn((_req, res) =>
      res.status(418).json({ operator: true })
    );
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/broadcast-box/sessions',
      createSessionManifestRouter(
        {
          sessionController: h.controller,
          deviceManager: h.deviceManager as any,
        },
        (req: any, res, next) => {
          if (!authenticated) {
            res.status(401).json({
              success: false,
              error: { message: 'x', code: 'TOKEN_INVALID' },
            });
            return;
          }
          req.device = {
            deviceId: DEVICE,
            deviceUuid: 'uuid-1',
            organizationId: 'o',
          };
          next();
        },
        logger
      )
    );
    app.use('/api/v1/broadcast-box/sessions', fallthrough);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/broadcast-box/sessions`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (sessionId: string, body: unknown) =>
    fetch(`${base}/${sessionId}/manifest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('200 applied, then 200 duplicate; shares the WS digest bookkeeping', async () => {
    const p = signedPayload({ segments: SEGMENTS });
    const r1 = await post(RECORD, p);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      success: true,
      data: {
        status: 'applied',
        digest: p.digest,
        server_time: expect.any(String),
      },
    });
    // The same manifest over WS afterwards is a duplicate.
    await h.send(signedPayload({ segments: SEGMENTS }, Date.now() + 500));
    expect(lastFrame(h).payload.status).toBe('duplicate');

    const r2 = await post(RECORD, signedPayload({ segments: SEGMENTS }));
    expect(r2.status).toBe(200);
    expect((await r2.json()).data.status).toBe('duplicate');
    expect(h.records.writes).toBe(1);
  });

  it('maps nack codes to 409 / 403 / 422 / 503 + Retry-After', async () => {
    const capture = { segments: SEGMENTS };

    h.owner = null;
    let r = await post(RECORD, signedPayload(capture));
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe('ERR_SESSION_UNKNOWN');

    h.owner = { deviceId: 'other' };
    r = await post(RECORD, signedPayload(capture));
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('ERR_NOT_OWNER');

    h.owner = { deviceId: DEVICE };
    r = await post(RECORD, signedPayload(capture, Date.now() - 20 * 60 * 1000));
    expect(r.status).toBe(422);
    const stale = await r.json();
    expect(stale.error.code).toBe('ERR_SIGNATURE_STALE');
    // Over HTTP the nack is the device's only clock while the WS is down.
    expect(
      Math.abs(Date.parse(stale.error.server_time) - Date.now())
    ).toBeLessThan(5_000);

    r = await post(RECORD, { ...signedPayload(capture), signature: 'AAAA' });
    expect(r.status).toBe(422);
    expect((await r.json()).error.code).toBe('ERR_SIGNATURE_INVALID');

    h.records.failNextMerge(new Error('SQLITE_BUSY: database is locked'));
    r = await post(RECORD, signedPayload(capture));
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('30');
    expect(await r.json()).toEqual({
      success: false,
      error: {
        message: expect.any(String),
        code: 'ERR_TRANSIENT',
        retryAfter: 30,
        server_time: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      },
    });
  });

  it('a device 20 min behind re-signs with the HTTP nack server_time and is accepted', async () => {
    const skew = -20 * 60 * 1000;
    const capture = { segments: SEGMENTS };
    let r = await post(RECORD, signedPayload(capture, Date.now() + skew));
    expect(r.status).toBe(422);
    const { error } = await r.json();
    const offset = Date.parse(error.server_time) - (Date.now() + skew);
    r = await post(RECORD, signedPayload(capture, Date.now() + skew + offset));
    expect(r.status).toBe(200);
    expect((await r.json()).data.status).toBe('applied');
  });

  it('the URL session id must equal payload.session_id', async () => {
    const r = await post('pv-other', signedPayload({ segments: SEGMENTS }));
    expect(r.status).toBe(422);
    const json = await r.json();
    expect(json.error.code).toBe('ERR_SIGNATURE_INVALID');
    expect(typeof json.error.server_time).toBe('string');
    expect(h.records.writes).toBe(0);
  });

  it('device auth runs first; other session paths fall through to the operator router', async () => {
    authenticated = false;
    const r = await post(RECORD, signedPayload({ segments: SEGMENTS }));
    expect(r.status).toBe(401);
    expect(h.records.writes).toBe(0);

    const list = await fetch(`${base}`);
    expect(list.status).toBe(418);
    const other = await fetch(`${base}/${RECORD}/stop`, { method: 'POST' });
    expect(other.status).toBe(418);
    expect(fallthrough).toHaveBeenCalledTimes(2);
  });
});

describe('processSessionManifest', () => {
  it('without a controller answers ERR_TRANSIENT (the device keeps it)', async () => {
    const out = await processSessionManifest(
      { session_id: RECORD, capture: {} },
      DEVICE,
      { deviceManager: { getDevice: vi.fn() } as any }
    );
    expect(out).toMatchObject({
      ok: false,
      code: 'ERR_TRANSIENT',
      retryable: true,
    });
  });

  it('an invalid device digest is ignored: the server digest is echoed', async () => {
    const h = await makeHarness({}, { publicKey: null });
    const capture = { segments: SEGMENTS };
    await h.send({ session_id: RECORD, capture, digest: 'NOT-HEX' });
    expect(lastFrame(h).payload.digest).toBe(manifestContentDigest(capture));
  });
});

describe('a manifest and a manual publish', () => {
  const PUBLIC_FILE = '11111111-1111-4111-8111-111111111111';
  const TRANSCRIPT = '22222222-2222-4222-8222-222222222222';
  const published = {
    all_public: true,
    redaction_status: 'complete',
    public_file: PUBLIC_FILE,
  };

  it('a closed part declared after a manual publish takes the video and the transcript offline', async () => {
    const h = await makeHarness(published);
    const rec = h.records.byId.get(RECORD);
    rec.attachedFiles = [{ id: PUBLIC_FILE }, { id: 'agenda' }];
    Object.assign(rec.metadata, {
      transcript_status: 'automated',
      media: {
        poster: 'p',
        transcript: `/api/v1/storage/files/${TRANSCRIPT}`,
        transcript_data: { segments: [{ start: 1, end: 2, text: 'x' }] },
      },
      minutes_status: 'draft',
      topics: [{ title: 't' }],
    });
    const deleteFile = vi.fn(async () => true);
    h.controller.setPublicFiles({
      getFileById: vi.fn(async (id: string) => ({ id })),
      deleteFile,
    } as any);

    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));

    expect(lastFrame(h).payload.status).toBe('applied');
    expect(rec.metadata.capture).toMatchObject({
      av_file: 'raw-1',
      all_public: null,
      public_file: null,
      redaction_status: 'pending',
      segments: SEGMENTS,
    });
    expect(rec.attachedFiles).toEqual([{ id: 'agenda' }]);
    expect(JSON.parse(JSON.stringify(rec.metadata))).toEqual({
      capture: expect.anything(),
      media: { poster: 'p' },
    });
    expect(deleteFile.mock.calls.map((c: any[]) => c[0])).toEqual([
      PUBLIC_FILE,
      TRANSCRIPT,
    ]);
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
    expect(h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: `bb:closed-part-withdrawn:${RECORD}`,
        severity: 'critical',
      })
    );
  });

  it('a manual publish still waiting no longer counts, without an alert', async () => {
    const h = await makeHarness({
      all_public: true,
      redaction_status: 'pending',
    });
    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));
    expect(h.records.byId.get(RECORD).metadata.capture).toMatchObject({
      all_public: null,
      redaction_status: 'pending',
    });
    expect(h.notifier.systemError).not.toHaveBeenCalled();
  });

  it('a wholly public manifest leaves the publication alone', async () => {
    const h = await makeHarness(published);
    await h.send(
      signedPayload({
        duration_s: 60,
        segments: [{ start: 0, end: 60, visibility: 'public' }],
      })
    );
    expect(h.records.byId.get(RECORD).metadata.capture).toMatchObject(
      published
    );
  });

  it.each([
    ['NOTHING_PUBLIC', [{ start: 0, end: 60, visibility: 'in_camera' }], []],
    ['SEGMENTS_UNREADABLE', [{ start: 9, end: 2, visibility: 'public' }], []],
    [
      'CLOSED_PART_UNKNOWN',
      undefined,
      [{ metadata: { unconfirmedCloses: [{ at: 'x' }] } }],
    ],
    [
      'CLOSED_PART_UNKNOWN',
      undefined,
      [
        {
          metadata: {
            visibility: {
              current: 'public',
              transitions: [{ visibility: 'in_camera', at: 'x' }],
            },
          },
        },
      ],
    ],
  ])(
    'publish is refused with %s and changes nothing',
    async (code, segments, sessions) => {
      const h = await makeHarness({
        redaction_status: 'awaiting_visibility',
        duration_s: 60,
        ...(segments ? { segments } : {}),
      });
      h.sessions = sessions;
      await expect(
        h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk')
      ).rejects.toMatchObject({ name: 'PublishRefusedError', code });
      expect(h.records.writes).toBe(0);
    }
  );

  it('publish refuses when the closed manifest arrives just before the write', async () => {
    const h = await makeHarness({ redaction_status: 'awaiting_visibility' });
    const rec = h.records.byId.get(RECORD);
    h.records.getRecord.mockImplementationOnce(async () => {
      const before = structuredClone(rec);
      rec.metadata.capture.segments = [
        { start: 0, end: 60, visibility: 'in_camera' },
      ];
      return before;
    });
    await expect(
      h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk')
    ).rejects.toMatchObject({ code: 'NOTHING_PUBLIC' });
    expect(h.records.writes).toBe(0);
  });

  it('retry ends an earlier manual publish', async () => {
    const h = await makeHarness({ ...published, segments: SEGMENTS });
    await h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
    expect(h.records.byId.get(RECORD).metadata.capture.all_public).toBeNull();
  });

  it('a Retry in between changes nothing: what the publish made still goes offline', async () => {
    const h = await makeHarness({
      redaction_status: 'awaiting_visibility',
    });
    const rec = h.records.byId.get(RECORD);
    await h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk');
    Object.assign(rec.metadata, {
      transcript_status: 'automated',
      media: {
        transcript_data: {
          segments: [{ start: 25, end: 30, text: 'closed words' }],
        },
      },
    });
    rec.metadata.capture.redaction_status = 'needs_attention';
    await h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
    expect(rec.metadata.capture.all_public).toBeNull();

    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));
    expect(JSON.stringify(rec.metadata)).not.toContain('closed words');
    expect(rec.metadata.transcript_status).toBeUndefined();
    expect(rec.metadata.capture.published_by_hand_at).toBeNull();
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
  });

  it('the same for a publish made before its time was recorded', async () => {
    const h = await makeHarness(published);
    await h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));
    expect(h.records.byId.get(RECORD).metadata.capture.public_file).toBeNull();
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
  });

  it('after a Retry, a manifest without a closed part withdraws nothing', async () => {
    const h = await makeHarness(published);
    await h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
    await h.send(
      signedPayload({
        duration_s: 90,
        segments: [{ start: 0, end: 60, visibility: 'public' }],
      })
    );
    expect(h.records.byId.get(RECORD).metadata.capture.public_file).toBe(
      PUBLIC_FILE
    );
  });

  it('adopted minutes stay, and the alert asks to check them', async () => {
    const h = await makeHarness(published);
    const rec = h.records.byId.get(RECORD);
    Object.assign(rec.metadata, {
      transcript_status: 'automated',
      minutes_status: 'approved',
      topics: [{ title: 'Legal', description: 'Rewritten by the clerk' }],
      media: { transcript_data: { segments: [] } },
    });
    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));
    expect(rec.metadata.topics).toHaveLength(1);
    expect(h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('CHECK THE MINUTES NOW'),
      })
    );
  });

  it('a close kept for a resume that was never confirmed counts', async () => {
    const h = await makeHarness({ redaction_status: 'pending' });
    const start = Date.now() - 60_000;
    h.sessions.push({
      startedAt: new Date(start),
      stoppedAt: new Date(start + 60_000),
      metadata: {
        visibilityPendingResume: {
          visibility: 'in_camera',
          at: new Date(start + 30_000).toISOString(),
        },
      },
    });
    await expect(
      h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk')
    ).rejects.toMatchObject({ code: 'CLOSED_PART_UNKNOWN' });
    await h.send(
      signedPayload({
        duration_s: 60,
        segments: [{ start: 0, end: 60, visibility: 'public' }],
      })
    );
    expect(h.records.byId.get(RECORD).metadata.capture.segments).toEqual([
      { start: 0, end: 25, visibility: 'public' },
      { start: 25, end: 60, visibility: 'in_camera' },
    ]);
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
  });

  it('a press after the box stopped recording hides only the last seconds', async () => {
    const h = await makeHarness({ redaction_status: 'pending' });
    const T0 = Date.parse('2026-06-01T10:00:00.000Z');
    const at = (s: number) => new Date(T0 + s * 1000);
    h.sessions.push({
      startedAt: at(0),
      stoppedAt: at(7500),
      metadata: {
        interruptedAt: at(3600).toISOString(),
        visibilityPendingResume: {
          visibility: 'in_camera',
          at: at(3660).toISOString(),
        },
      },
    });
    await h.send(
      signedPayload({
        duration_s: 3600,
        segments: [{ start: 0, end: 3600, visibility: 'public' }],
      })
    );
    const { capture } = h.records.byId.get(RECORD).metadata;
    expect(capture.segments).toEqual([
      { start: 0, end: 3595, visibility: 'public' },
      { start: 3595, end: 3600, visibility: 'in_camera' },
    ]);
    expect(resolveVisibility(capture).kind).toBe('partial');
  });

  describe('another recording for the same record', () => {
    const RAW_2 = 'raw-2';
    const PART_2 = [
      { start: 0, end: 60, visibility: 'public' },
      { start: 60, end: 120, visibility: 'in_camera' },
    ];
    /** The capture block the firmware sends: no start or end time. */
    const manifest = (
      av_file: string,
      segments: unknown[],
      duration_s: number
    ) => signedPayload({ device: DEVICE, av_file, duration_s, segments });
    const first = manifest('raw-1', SEGMENTS, 60);
    const second = manifest(RAW_2, PART_2, 120);

    async function twoSessions(capture: Record<string, unknown>) {
      const h = await makeHarness(capture);
      const session = (id: string) => ({
        id,
        deviceId: DEVICE,
        civicpressSessionId: RECORD,
        metadata: {} as Record<string, unknown>,
      });
      h.sessions = [session('bs-2'), session('bs-1')];
      const rec = h.records.byId.get(RECORD);
      rec.attachedFiles = [{ id: PUBLIC_FILE }, { id: 'agenda' }];
      return {
        h,
        rec,
        link: (id = 'bs-2', file = RAW_2) =>
          h.controller.linkFileToSession(id, file),
        capture: () => rec.metadata.capture,
        decide: () => resolveVisibility(rec.metadata.capture),
      };
    }

    const OPEN = [{ start: 0, end: 60, visibility: 'public' }];
    const EARLIER_PUBLIC = {
      redaction_status: 'complete',
      closed_parts_rule: 1,
      public_file: PUBLIC_FILE,
      duration_s: 60,
      segments: OPEN,
      manifest_content_digest: 'd1',
    };
    /** A transcript with a line inside the closed part of both recordings. */
    const reviewed = (start = 70, end = 75) => ({
      transcript_status: 'reviewed',
      media: { transcript_data: { segments: [{ start, end, text: 'x' }] } },
    });
    const keysOf = (h: Harness) =>
      h.notifier.systemError.mock.calls.map((c: any[]) => c[0].dedupeKey);

    it.each([
      ['a closed part', PART_2],
      ['no segments', []],
    ])(
      'its manifest with %s leaves the transcript of the earlier one alone',
      async (_w, segments) => {
        for (const transcript_av_file of ['raw-1', undefined]) {
          const t = await twoSessions({
            ...EARLIER_PUBLIC,
            transcript_av_file,
          });
          Object.assign(t.rec.metadata, reviewed());
          await t.link();
          expect(t.capture().transcript_av_file).toBe('raw-1');
          await t.h.send(manifest(RAW_2, segments, 120));
          expect(t.rec.metadata).toMatchObject(reviewed());
          expect(t.h.notifier.systemError).not.toHaveBeenCalled();
        }
      }
    );

    it('nor does a Retry, or a closed part declared once its video is public', async () => {
      const t = await twoSessions({ ...EARLIER_PUBLIC });
      Object.assign(t.rec.metadata, reviewed());
      await t.link();
      await t.h.send(second);
      await t.h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
      expect(t.rec.metadata).toMatchObject(reviewed());
      Object.assign(t.capture(), {
        public_file: 'public-2',
        closed_parts_rule: 1,
        redaction_status: 'complete',
      });
      await t.h.send(
        manifest(RAW_2, [{ start: 0, end: 120, visibility: 'in_camera' }], 120)
      );
      expect(t.capture().public_file).toBeNull();
      expect(t.rec.metadata).toMatchObject(reviewed());
    });

    it('a video published by hand stays, and goes offline when its manifest closes a part', async () => {
      // Time after 60 s is described by nobody: the publish vouched for it.
      const t = await twoSessions({
        ...EARLIER_PUBLIC,
        all_public: true,
        published_by_hand_at: 'then',
      });
      await t.link();
      await t.link('bs-2', 'raw-3');
      expect(t.rec.attachedFiles).toEqual([
        { id: PUBLIC_FILE },
        { id: 'agenda' },
      ]);
      const earlier = () => t.capture().other_recordings['raw-1'];
      expect(earlier()).toMatchObject({
        segments: OPEN,
        public_file: PUBLIC_FILE,
        published_by_hand_at: 'then',
      });
      await t.h.send(manifest('raw-1', OPEN, 90));
      expect(earlier()).toMatchObject({ published_by_hand_at: 'then' });
      expect(t.rec.attachedFiles).toHaveLength(2);
      await t.h.send(
        manifest(
          'raw-1',
          [...OPEN, { start: 60, end: 90, visibility: 'in_camera' }],
          90
        )
      );
      expect(t.rec.attachedFiles).toEqual([{ id: 'agenda' }]);
      expect(earlier().public_file).toBeUndefined();
      expect(keysOf(t.h)).toContain(`bb:closed-part-withdrawn:${RECORD}`);
    });

    it('takes offline, and says so, what may show a closed part of the earlier one', async () => {
      const t = await twoSessions({ ...published, segments: SEGMENTS });
      Object.assign(t.rec.metadata, reviewed(25, 30));
      await t.link();
      expect(t.rec.attachedFiles).toEqual([{ id: 'agenda' }]);
      expect(t.rec.metadata.transcript_status).toBeUndefined();
      expect(t.rec.metadata.media).toBeUndefined();
      expect(t.capture().other_recordings['raw-1']).toEqual({
        segments: SEGMENTS,
      });
      expect(t.h.notifier.systemError).toHaveBeenCalledWith(
        expect.objectContaining({
          dedupeKey: `bb:closed-part-withdrawn:${RECORD}`,
          body: expect.stringContaining('earlier recording'),
        })
      );
    });

    it('is not vouched for by the publish or the segments of the earlier one', async () => {
      const t = await twoSessions({
        ...published,
        published_by_hand_at: 'then',
        closed_parts_rule: 1,
        segments: [{ start: 0, end: 60, visibility: 'public' }],
        manifest_content_digest: 'd1',
      });
      await t.link();
      expect(t.capture()).toMatchObject({
        av_file: RAW_2,
        all_public: null,
        closed_parts_rule: null,
        segments: [],
        manifest_content_digest: null,
        published_by_hand_at: null,
      });
      expect(t.decide().kind).toBe('hold');
    });

    it('segments of the earlier recording, applied late, are not used for it', async () => {
      const t = await twoSessions({ av_file: undefined });
      await t.h.send(first);
      await t.link();
      expect(t.capture().segments).toEqual([]);
      expect(t.decide().kind).toBe('hold');
      await t.h.send(second);
      expect(t.capture()).toMatchObject({
        segments: PART_2,
        segments_av_file: RAW_2,
        duration_s: 120,
      });
    });

    it('a late manifest of the earlier recording leaves its segments alone', async () => {
      const t = await twoSessions({ redaction_status: 'pending' });
      await t.link();
      await t.h.send(second);
      const before = structuredClone(t.capture());
      await t.h.send(first);
      expect(lastFrame(t.h).payload.status).toBe('applied');
      expect(t.capture()).toEqual({
        ...before,
        other_recordings: {
          'raw-1': expect.objectContaining({ segments: SEGMENTS }),
        },
      });
      expect(t.h.notifier.systemError).toHaveBeenCalledWith(
        expect.objectContaining({
          dedupeKey: `bb:manifest-other-recording:${RECORD}:raw-1`,
          severity: 'warning',
        })
      );
      await t.h.send(first);
      expect(lastFrame(t.h).payload.status).toBe('duplicate');
    });

    it('a manifest that comes before its file waits for it', async () => {
      const t = await twoSessions({ segments: SEGMENTS });
      await t.h.send(second);
      expect(t.capture().segments).toEqual(SEGMENTS);
      await t.link();
      expect(t.capture()).toMatchObject({
        segments: PART_2,
        segments_av_file: RAW_2,
        duration_s: 120,
      });
      expect(t.decide().kind).toBe('partial');
      await t.h.send(second);
      expect(lastFrame(t.h).payload.status).toBe('duplicate');
    });

    it('takes offline what was made from the earlier recording when its manifest closes a part', async () => {
      const t = await twoSessions({
        public_file: PUBLIC_FILE,
        redaction_status: 'complete',
        segments: [{ start: 0, end: 60, visibility: 'public' }],
      });
      Object.assign(t.rec.metadata, {
        transcript_status: 'automated',
        media: {
          transcript_data: { segments: [{ start: 25, end: 30, text: 'x' }] },
        },
      });
      const deleteFile = vi.fn(async () => true);
      t.h.controller.setPublicFiles({
        getFileById: vi.fn(async (id: string) => ({ id })),
        deleteFile,
      } as any);
      await t.link();
      expect(t.rec.attachedFiles).toHaveLength(2);
      await t.h.send(second);
      await t.h.send(first);
      expect(t.rec.attachedFiles).toEqual([{ id: 'agenda' }]);
      expect(t.rec.metadata.transcript_status).toBeUndefined();
      expect(t.capture()).toMatchObject({ av_file: RAW_2, segments: PART_2 });
      expect(deleteFile.mock.calls.map((c: any[]) => c[0])).toEqual([
        PUBLIC_FILE,
      ]);
      expect(t.h.notifier.systemError).toHaveBeenCalledWith(
        expect.objectContaining({
          dedupeKey: `bb:closed-part-withdrawn:${RECORD}`,
        })
      );
    });

    it('a transcript known to be of the current recording stays', async () => {
      const t = await twoSessions({ transcript_av_file: 'raw-1' });
      Object.assign(t.rec.metadata, {
        transcript_status: 'reviewed',
        media: {
          transcript_data: { segments: [{ start: 25, end: 30, text: 'x' }] },
        },
      });
      await t.h.send(second);
      await t.h.send(manifest('raw-0', SEGMENTS, 60));
      expect(t.rec.metadata.transcript_status).toBe('reviewed');
    });

    it('an unconfirmed close counts for the recording of its own session', async () => {
      const t = await twoSessions({ redaction_status: 'pending' });
      const T0 = Date.parse('2026-06-01T10:00:00.000Z');
      Object.assign(t.h.sessions[1], {
        startedAt: new Date(T0),
        metadata: {
          unconfirmedCloses: [{ at: new Date(T0 + 1000).toISOString() }],
        },
      });
      await t.link();
      const open = [{ start: 0, end: 120, visibility: 'public' }];
      await t.h.send(manifest(RAW_2, open, 120));
      expect(t.capture().segments).toEqual(open);
      // Nothing says which session this one is of: every close counts.
      await t.h.send(manifest('raw-1', open, 120));
      expect(t.capture().other_recordings['raw-1'].segments).toEqual([
        { start: 0, end: 120, visibility: 'in_camera' },
      ]);
      // Nor does it stand in the way of publishing the current one.
      t.capture().segments = [];
      await expect(
        t.h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk')
      ).resolves.toMatchObject({ all_public: true });
    });
  });
});

describe('a manifest that hides time already public', () => {
  const PUBLIC_FILE = '11111111-1111-4111-8111-111111111111';
  const OPEN = [{ start: 0, end: 60, visibility: 'public' }];
  async function publishedByTheWorker(capture: Record<string, unknown> = {}) {
    const h = await makeHarness({
      redaction_status: 'complete',
      closed_parts_rule: 1,
      public_file: PUBLIC_FILE,
      duration_s: 60,
      segments: OPEN,
      manifest_content_digest: 'before',
      ...capture,
    });
    const rec = h.records.byId.get(RECORD);
    rec.attachedFiles = [{ id: PUBLIC_FILE }];
    Object.assign(rec.metadata, {
      transcript_status: 'reviewed',
      media: {
        transcript_data: {
          segments: [{ start: 25, end: 30, text: 'closed words' }],
        },
      },
    });
    return { h, rec };
  }

  it('takes an automatic publication offline too, video and transcript', async () => {
    const { h, rec } = await publishedByTheWorker();
    await h.send(signedPayload({ duration_s: 60, segments: SEGMENTS }));
    expect(rec.attachedFiles).toEqual([]);
    expect(rec.metadata.capture).toMatchObject({
      public_file: null,
      redaction_status: 'pending',
    });
    expect(JSON.stringify(rec.metadata)).not.toContain('closed words');
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
    expect(h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: `bb:closed-part-withdrawn:${RECORD}`,
        body: expect.stringContaining('had been reviewed'),
      })
    );
  });

  it('only tells staff when it hides nothing new', async () => {
    const { h, rec } = await publishedByTheWorker({ segments: SEGMENTS });
    rec.metadata.media.transcript_data.segments = [{ start: 1, end: 5 }];
    await h.send(
      signedPayload({
        duration_s: 60,
        segments: [
          { start: 0, end: 22, visibility: 'public' },
          { start: 22, end: 40, visibility: 'in_camera' },
          { start: 40, end: 60, visibility: 'public' },
        ],
      })
    );
    expect(rec.metadata.capture.public_file).toBe(PUBLIC_FILE);
    expect(rec.metadata.transcript_status).toBe('reviewed');
    expect(h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: manifestChangedAfterRedactionKey(RECORD),
      })
    );
  });

  it('the same description again leaves a manual publish alone', async () => {
    const { h, rec } = await publishedByTheWorker({
      all_public: true,
      segments: SEGMENTS,
    });
    rec.metadata.media.transcript_data.segments = [{ start: 1, end: 5 }];
    await h.send(
      signedPayload({ device: 'renamed', duration_s: 60, segments: SEGMENTS })
    );
    expect(rec.metadata.capture).toMatchObject({
      all_public: true,
      public_file: PUBLIC_FILE,
    });
  });

  it('Retry takes a transcript that shows hidden time offline', async () => {
    const { h, rec } = await publishedByTheWorker({ segments: SEGMENTS });
    await h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
    expect(JSON.stringify(rec.metadata)).not.toContain('closed words');
    expect(rec.metadata.transcript_status).toBeUndefined();
    expect(rec.attachedFiles).toEqual([]);
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
  });

  it('Retry leaves one that shows none', async () => {
    const { h, rec } = await publishedByTheWorker({ segments: SEGMENTS });
    rec.metadata.media.transcript_data.segments = [{ start: 1, end: 5 }];
    await h.controller.overrideRedaction(RECORD, 'retry', 'clerk');
    expect(rec.metadata.transcript_status).toBe('reviewed');
    expect(rec.metadata.capture.public_file).toBe(PUBLIC_FILE);
  });

  it('says when time only a manual publish vouched for is hidden', async () => {
    const { h } = await publishedByTheWorker({
      all_public: true,
      segments: [],
    });
    await h.send(
      signedPayload({ duration_s: 90, segments: SEGMENTS.slice(0, 2) })
    );
    expect(h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.not.stringContaining('new manual publish'),
      })
    );
    const again = await publishedByTheWorker({
      all_public: true,
      segments: [],
    });
    await again.h.send(
      signedPayload({
        duration_s: 90,
        segments: [SEGMENTS[1], { start: 70, end: 90, visibility: 'public' }],
      })
    );
    expect(again.h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('new manual publish'),
      })
    );
  });
});

describe('a closed part recorded privately', () => {
  const T0 = Date.parse('2026-06-01T20:00:00.000Z');
  const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
  const range = (start: number, end: number, visibility: string) => ({
    start: start * 60,
    end: end * 60,
    visibility,
  });
  /** Closed from minute 10 to 31, the box restarted at 30; it ended at 51. */
  const held = async (recordPrivate = true) => {
    const h = await makeHarness({ redaction_status: 'pending' });
    h.sessions = [
      {
        id: 's-1',
        deviceId: DEVICE,
        civicpressSessionId: RECORD,
        status: 'complete',
        startedAt: new Date(T0),
        stoppedAt: new Date(T0 + 51 * 60_000),
        metadata: {
          visibility: {
            current: 'public',
            changedAt: at(31),
            transitions: [
              { visibility: 'in_camera', at: at(10), recordPrivate },
              { visibility: 'public', at: at(31) },
            ],
          },
          resumes: [{ at: at(31), interruptedAt: at(30), gapSeconds: 60 }],
        },
      },
    ];
    const capture = () => h.records.byId.get(RECORD).metadata.capture;
    const send = (over: Record<string, unknown>) =>
      h.send(
        signedPayload({
          device: DEVICE,
          av_file: 'raw-1',
          device_session_id: 's-1',
          duration_s: 50 * 60,
          gaps: [],
          ...over,
        })
      );
    const keys = () =>
      h.notifier.systemError.mock.calls.map((c: any[]) => c[0].dedupeKey);
    return { h, capture, send, keys };
  };
  const right = [
    range(0, 10, 'public'),
    range(10, 30, 'in_camera'),
    range(30, 50, 'public'),
  ];
  const UNCLEAR = `bb:closed-part-unclear:${RECORD}`;
  const entry = (from: number, to: number, recorded: boolean) => ({
    wall_start: at(from),
    wall_end: at(to),
    reason: 'closed',
    recorded,
  });

  it('is published without it when the manifest accounts for it', async () => {
    const t = await held();
    await t.send({
      segments: right,
      gaps: [{ ...entry(10, 31, true), at: 600, clock_sure: true }],
    });
    expect(t.capture().segments).toEqual(right);
    expect(t.keys()).toEqual([]);
  });

  it.each([
    [
      'a moment instead of it',
      [
        range(0, 30, 'public'),
        range(30, 30.01, 'in_camera'),
        range(30.01, 50, 'public'),
      ],
    ],
    ['nothing of it', [range(0, 50, 'public')]],
  ])(
    'a manifest that closes %s is held, with an alert',
    async (_w, segments) => {
      const t = await held();
      await t.send({ segments });
      expect(t.capture().segments).toEqual([]);
      expect(resolveVisibility(t.capture()).kind).toBe('hold');
      expect(t.keys()).toEqual([UNCLEAR]);
      // The record still says that there was a closed part.
      expect(t.capture().gaps).toEqual([entry(10, 31, true)]);
      await expect(
        t.h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk')
      ).rejects.toMatchObject({ code: 'CLOSED_PART_UNKNOWN' });
      await t.send({ segments });
      expect(lastFrame(t.h).payload.status).toBe('duplicate');
      expect(t.keys()).toEqual([UNCLEAR]);
      // A corrected manifest still ends it.
      await t.send({ segments: right });
      expect(resolveVisibility(t.capture()).kind).toBe('partial');
    }
  );

  it('returned on the box without a link: published when its clock is sure', async () => {
    for (const clock_sure of [true, false]) {
      const t = await held();
      const { visibility } = t.h.sessions[0].metadata;
      visibility.transitions.pop();
      visibility.current = 'in_camera';
      await t.send({
        segments: right,
        gaps: [{ ...entry(10, 31, true), at: 600, clock_sure }],
      });
      expect(t.capture().segments).toEqual(clock_sure ? right : []);
      expect(t.keys()).toEqual(clock_sure ? [] : [UNCLEAR]);
    }
  });

  it('a box that does not trust its clock: held, told, its times are ours', async () => {
    const t = await held();
    await t.send({
      segments: [],
      gaps: [{ ...entry(10, -29, true), clock_sure: false }],
    });
    expect(resolveVisibility(t.capture()).kind).toBe('hold');
    expect(t.keys()).toEqual([UNCLEAR]);
    expect(t.capture().gaps).toEqual([entry(10, 31, true)]);
    const retried = await t.h.controller.overrideRedaction(
      RECORD,
      'retry',
      'clerk'
    );
    expect(retried.redaction_status).toBe('pending');
  });

  it('a closure only the box knows of stands in the way of a manual publish', async () => {
    const t = await held();
    t.h.sessions[0].metadata = {};
    await t.send({
      segments: [],
      gaps: [{ ...entry(10, 31, true), clock_sure: false }],
    });
    expect(t.keys()).toEqual([UNCLEAR]);
    await expect(
      t.h.controller.overrideRedaction(RECORD, 'publish_public', 'clerk')
    ).rejects.toMatchObject({ code: 'CLOSED_PART_UNKNOWN' });
  });

  it('one that was not recorded holds nothing', async () => {
    const t = await held(false);
    const segments = [
      range(0, 10, 'public'),
      range(10, 10.01, 'in_camera'),
      range(10.01, 30, 'public'),
    ];
    await t.send({
      duration_s: 30 * 60,
      segments,
      gaps: [{ ...entry(10, 31, false), at: 600, clock_sure: true }],
    });
    expect(t.capture().segments).toEqual(segments);
    expect(t.keys()).toEqual([]);
  });

  it('an empty list without any closed part: as before, no alert', async () => {
    const t = await held();
    t.h.sessions[0].metadata = {};
    await t.send({ segments: [] });
    expect(t.keys()).toEqual([]);
  });
});

describe('a switch to in camera that was never confirmed', () => {
  const T0 = Date.parse('2026-06-01T10:00:00.000Z');
  const session = (metadata: Record<string, unknown>) => ({
    id: 's-1',
    startedAt: new Date(T0),
    stoppedAt: new Date(T0 + 600_000),
    metadata,
  });
  const allPublic = {
    duration_s: 600,
    segments: [{ start: 0, end: 600, visibility: 'public' }],
  };

  it('says that nothing is public when no public part is left', async () => {
    const h = await makeHarness({ redaction_status: 'pending' });
    h.sessions = [
      session({
        unconfirmedCloses: [
          {
            at: new Date(T0 + 3_000).toISOString(),
            until: new Date(T0 + 597_000).toISOString(),
          },
        ],
      }),
    ];
    await h.send(signedPayload(allPublic));
    expect(h.records.byId.get(RECORD).metadata.capture.segments).toEqual([
      { start: 0, end: 600, visibility: 'in_camera' },
    ]);
    const [told] = h.notifier.systemError.mock.calls[0];
    expect(told.title).toBe(`Nothing of this recording is public: ${RECORD}`);
    expect(told.body).toContain('nothing of this recording is public');
    expect(told.body).not.toContain('left out of');
  });

  it('closes the recording from the press to the confirmed return, and says so', async () => {
    const h = await makeHarness({ redaction_status: 'pending' });
    h.sessions = [
      session({
        unconfirmedCloses: [
          {
            at: new Date(T0 + 200_000).toISOString(),
            until: new Date(T0 + 400_000).toISOString(),
          },
        ],
      }),
    ];
    const payload = signedPayload(allPublic);
    await h.send(payload);
    expect(h.records.byId.get(RECORD).metadata.capture.segments).toEqual([
      { start: 0, end: 195, visibility: 'public' },
      { start: 195, end: 405, visibility: 'in_camera' },
      { start: 405, end: 600, visibility: 'public' },
    ]);
    expect(h.notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: `bb:closed-on-request:${RECORD}`,
        severity: 'warning',
        title: `Part of a recording kept closed: ${RECORD}`,
        body: expect.stringContaining('0:03:15 to 0:06:45'),
      })
    );
    // The same manifest again is still a duplicate.
    await h.send(payload);
    expect(lastFrame(h).payload.status).toBe('duplicate');
    expect(h.notifier.systemError).toHaveBeenCalledTimes(1);
  });

  it('a manifest is not applied while the sessions cannot be read', async () => {
    const h = await makeHarness({ redaction_status: 'pending' });
    (h.controller as any).sessionModel.list.mockRejectedValueOnce(
      new Error('database is locked')
    );
    await h.send(signedPayload(allPublic));
    expect(lastFrame(h).payload).toMatchObject({
      code: 'ERR_TRANSIENT',
      retryable: true,
    });
    expect(h.records.writes).toBe(0);
  });
});

describe('a closed session that was not recorded', () => {
  // 20:00 to 21:30, closed from 20:14 to 20:52: a recording of 52 minutes.
  const iso = (hhmm: string) => `2026-06-01T${hhmm}:00.000Z`;
  const GAP = {
    at: 840,
    wall_start: iso('20:14'),
    wall_end: iso('20:52'),
    reason: 'closed',
    recorded: false,
    clock_sure: true,
  };
  const { clock_sure: _internal, ...SHOWN } = GAP;
  const pub = (start: number, end: number) => ({
    start,
    end,
    visibility: 'public',
  });
  const cam = (start: number, end: number) => ({
    start,
    end,
    visibility: 'in_camera',
  });
  const press = (over = {}) => ({
    unconfirmedCloses: [{ at: iso('20:14'), until: iso('20:52'), ...over }],
  });
  const session = (metadata: Record<string, unknown>, over = {}) => ({
    id: 'bs-1',
    deviceId: DEVICE,
    civicpressSessionId: RECORD,
    status: 'stopping',
    startedAt: new Date(iso('20:00')),
    stoppedAt: new Date(iso('21:30')),
    metadata,
    ...over,
  });
  const block = (over: Record<string, unknown> = {}) => ({
    device: DEVICE,
    device_session_id: 'bs-1',
    duration_s: 3120,
    segments: [pub(0, 837), cam(837, 840), pub(840, 3120)],
    gaps: [GAP],
    ...over,
  });
  async function setup(metadata: Record<string, unknown>, capture = {}) {
    const h = await makeHarness({ redaction_status: 'pending', ...capture });
    h.sessions = [session(metadata)];
    const events = vi.fn().mockResolvedValue(undefined);
    (h.controller as any).deviceEventModel = { create: events };
    const rec = h.records.byId.get(RECORD);
    return { h, events, rec, capture: () => rec.metadata.capture };
  }
  const keysOf = (h: Harness) =>
    h.notifier.systemError.mock.calls.map((c: any[]) => c[0].dedupeKey);

  it('public parts stay public although the press was never confirmed', async () => {
    const t = await setup(press());
    await t.h.send(signedPayload(block()));
    expect(lastFrame(t.h).payload.status).toBe('applied');
    expect(t.capture().segments).toEqual(block().segments);
    expect(resolveVisibility(t.capture())).toMatchObject({
      publicRanges: [
        { start: 0, end: 834 },
        { start: 845, end: 3120 },
      ],
    });
    expect(t.h.notifier.systemError).not.toHaveBeenCalled();
  });

  it('a wrong device clock: the wide window stays, the trace has our times', async () => {
    const t = await setup(press());
    const gap = {
      ...GAP,
      wall_start: iso('17:14'),
      wall_end: iso('17:52'),
      clock_sure: false,
    };
    await t.h.send(signedPayload(block({ gaps: [gap] })));
    expect(resolveVisibility(t.capture()).kind).toBe('none_public');
    expect(t.capture().gaps).toEqual([SHOWN]);
  });

  it('a missing closed segment: the margins are hidden all the same, no alert', async () => {
    const t = await setup({});
    await t.h.send(signedPayload(block({ segments: [pub(0, 3120)] })));
    expect(t.capture().segments).toEqual([
      pub(0, 839.9),
      cam(839.9, 840),
      pub(840, 3120),
    ]);
    // What the video and the transcript are both made from.
    expect(resolveVisibility(t.capture())).toMatchObject({
      kind: 'partial',
      hiddenRanges: [{ start: 836.9, end: 845 }],
    });
    expect(t.h.notifier.systemError).not.toHaveBeenCalled();
  });

  it('the trace: on the record and the session, once, whatever is sent again', async () => {
    const t = await setup({});
    await t.h.send(signedPayload(block()));
    expect(t.capture().gaps).toEqual([SHOWN]);
    expect(t.h.sessions[0].metadata.closedGaps).toEqual([SHOWN]);
    const writes = t.h.records.writes;
    await t.h.send(signedPayload(block()));
    expect(lastFrame(t.h).payload.status).toBe('duplicate');
    expect(t.h.records.writes).toBe(writes);
    expect(t.capture().gaps).toEqual([SHOWN]);

    // Stopped between the two writes: the same manifest completes it.
    delete t.rec.metadata.capture.gaps;
    await t.h.send(signedPayload(block()));
    expect(lastFrame(t.h).payload.status).toBe('duplicate');
    expect(t.capture().gaps).toEqual([SHOWN]);
  });

  it('a second recording does not erase the trace of the first', async () => {
    const t = await setup({});
    await t.h.send(signedPayload(block()));
    t.h.sessions.unshift(session({}, { id: 'bs-2' }));
    const later = { ...GAP, wall_start: iso('22:10'), wall_end: iso('22:20') };
    await t.h.send(
      signedPayload(
        block({ device_session_id: 'bs-2', av_file: 'raw-1', gaps: [later] })
      )
    );
    const { clock_sure: _b, ...shownLater } = later;
    expect(t.capture().gaps).toEqual([SHOWN, shownLater]);
  });

  it('closed periods of a session of another device are not shown', async () => {
    const t = await setup({});
    t.h.sessions[0].deviceId = 'dev-2';
    await t.h.send(signedPayload(block()));
    expect(t.capture().segments).toEqual(block().segments);
    expect(t.capture().gaps).toBeUndefined();
  });

  it('an older device: our own switches, always recorded privately', async () => {
    const t = await setup({
      visibility: {
        current: 'public',
        changedAt: iso('20:52'),
        transitions: [
          { visibility: 'in_camera', at: iso('20:14'), recordPrivate: false },
          { visibility: 'public', at: iso('20:52') },
        ],
      },
    });
    const { gaps: _g, device_session_id: _s, ...older } = block();
    await t.h.send(signedPayload(older));
    const { at: _a, ...unplaced } = SHOWN;
    expect(t.capture().gaps).toEqual([{ ...unplaced, recorded: true }]);
  });

  describe('from start to end', () => {
    const nothing = (over = {}) =>
      signedPayload({
        device: DEVICE,
        device_session_id: 'bs-1',
        nothing_recorded: true,
        gaps: [
          {
            ...GAP,
            at: undefined,
            wall_start: iso('20:00'),
            wall_end: iso('21:30'),
          },
        ],
        ...over,
      });
    const closedAt = (at: string) => ({
      visibility: {
        current: 'in_camera',
        changedAt: at,
        recordPrivate: false,
        transitions: [{ visibility: 'in_camera', at }],
      },
      uploadMissing: { since: iso('21:31') },
      captureAlerts: [{ kind: 'start_failed', at, receivedAt: at }],
    });

    it('ends the session, with the trace and no alert', async () => {
      const t = await setup(closedAt(iso('20:00')), { av_file: undefined });
      await t.h.send(nothing());
      expect(lastFrame(t.h).payload.status).toBe('applied');
      const s = t.h.sessions[0];
      expect(s).toMatchObject({
        status: 'complete',
        completedAt: expect.any(Date),
        metadata: { nothingRecorded: { at: expect.any(String) } },
      });
      expect(s.metadata.uploadMissing).toBeUndefined();
      expect(t.h.notifier.systemError).not.toHaveBeenCalled();
      expect(t.capture().gaps).toHaveLength(1);

      await t.h.send(nothing());
      expect(lastFrame(t.h).payload.status).toBe('duplicate');
      expect(t.events).toHaveBeenCalledTimes(1);
    });

    it('dismisses the alerts that say it has not arrived', async () => {
      const t = await setup(closedAt(iso('20:00')));
      const dismiss = vi.fn().mockResolvedValue(true);
      Object.assign(t.h.notifier, {
        dismiss,
        list: async () => ({
          notifications: [
            'bb:session-stuck-stopping:bs-1',
            'bb:recording-unconfirmed:bs-1',
            'bb:recording-unconfirmed:bs-9',
          ].map((dedupeKey, id) => ({ id, status: 'new', dedupeKey })),
        }),
      });
      await t.h.send(nothing());
      expect(dismiss.mock.calls.flat().sort()).toEqual([0, 1]);
    });

    it('with public time by our own record: one critical alert', async () => {
      const t = await setup(closedAt(iso('20:14')));
      await t.h.send(nothing());
      await t.h.send(nothing());
      expect(keysOf(t.h)).toEqual(['bb:public-not-recorded:bs-1']);
      expect(t.h.notifier.systemError).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'critical' })
      );
    });

    it('a minute of public time is not worth one', async () => {
      const t = await setup(closedAt(iso('20:01')));
      await t.h.send(nothing());
      expect(t.h.notifier.systemError).not.toHaveBeenCalled();
    });

    it('leaves the recording the record already has alone', async () => {
      const before = {
        av_file: 'raw-1',
        public_file: 'public-1',
        redaction_status: 'complete',
        duration_s: 60,
        segments: SEGMENTS,
        manifest_digest: 'd',
        manifest_content_digest: 'd',
      };
      const t = await setup(closedAt(iso('20:00')), before);
      await t.h.send(nothing({ segments: [], duration_s: 0 }));
      const { gaps, ...kept } = t.capture();
      expect(kept).toEqual({ device: DEVICE, ...before });
      expect(gaps).toHaveLength(1);
    });

    it.each([
      ['no session', { device_session_id: undefined }, {}],
      ['a session of another record', {}, { civicpressSessionId: 'pv-2' }],
      ['a session of another device', {}, { deviceId: 'dev-2' }],
    ])('is refused for good when it names %s', async (_w, over, of) => {
      const t = await setup(closedAt(iso('20:00')));
      Object.assign(t.h.sessions[0], of);
      await t.h.send(nothing(over));
      expect(lastFrame(t.h).payload).toMatchObject({
        code: 'ERR_NOT_OWNER',
        retryable: false,
      });
      expect(t.h.sessions[0].status).toBe('stopping');
      expect(t.h.records.writes).toBe(0);
    });

    it('a file that arrived is believed over it', async () => {
      const t = await setup({ recording: { fileId: 'raw-1' } });
      await t.h.send(nothing());
      expect(t.h.sessions[0].status).toBe('stopping');
      expect(t.h.sessions[0].metadata.nothingRecorded).toBeUndefined();
    });
  });
});
