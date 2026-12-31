/**
 * The live preview of the picture settings over the real wire: an in-process
 * realtime server, the mounted broadcast-box module, the HTTP command route
 * with a real user session, a simulated box and somebody observing its room.
 * The picture reaches the one who asked, and nobody and nothing else.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import yaml from 'js-yaml';
import WebSocket from 'ws';

import { CivicPress, Logger } from '@civicpress/core';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import {
  RecordSchemaBuilder,
  setModuleResolver,
} from '../../core/dist/records/record-schema-builder.js';
import { ModuleResolver } from '../../core/dist/modules/module-resolver.js';
import { startInProcessRealtime } from '../../modules/api/src/realtime-bootstrap.js';
import { startInProcessBroadcastBox } from '../../modules/api/src/broadcast-box-bootstrap.js';

/** Stands for a picture: found wherever it leaks to. */
const JPEG = 'c3RpbGxwaWN0dXJl';
const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as any;

const asText = (value: unknown) => {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return String(value);
  }
};

// A free-ish port for the realtime WS server (range avoids common collisions).
function pickPort(): number {
  return 5900 + Math.floor(Date.now() % 800);
}

describe('camera preview: a simulated box (real realtime + mounted module)', () => {
  let testDir: string;
  let dataDir: string;
  let civic: any;
  let realtime: { server: any; started: boolean } | null = null;
  let bbMount: { started: boolean; stop: () => void } | null = null;
  let http: Server | null = null;
  const sockets: WebSocket[] = [];
  let logged: string[];
  const port = pickPort();

  beforeEach(async () => {
    logged = [];
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(Logger.prototype as any, level).mockImplementation(
        (...args: unknown[]) =>
          void logged.push(`${level} ${args.map(asText).join(' ')}`)
      );
    }
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-ws-preview-'));
    dataDir = path.join(testDir, 'data');
    const systemDataDir = path.join(testDir, '.system-data'); // = dirname(dataDir)/.system-data
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(path.join(dataDir, '.civic'), { recursive: true });
    await fs.mkdir(path.join(dataDir, 'records'), { recursive: true });
    await fs.mkdir(systemDataDir, { recursive: true });
    execSync('git init', { cwd: dataDir, stdio: 'ignore' });
    execSync('git config user.name "Test"', { cwd: dataDir, stdio: 'ignore' });
    execSync('git config user.email "t@e.com"', {
      cwd: dataDir,
      stdio: 'ignore',
    });

    // realtime.yml so the WS server binds a known, non-colliding loopback port.
    await fs.writeFile(
      path.join(systemDataDir, 'realtime.yml'),
      yaml.dump({
        realtime: {
          enabled: true,
          port,
          host: '127.0.0.1',
          path: '/realtime',
          rate_limiting: { messages_per_second: 10 },
        },
      })
    );

    civic = new CivicPress({
      dataDir,
      database: {
        type: 'sqlite',
        sqlite: { file: path.join(systemDataDir, 'test.db') },
      },
    });
    await civic.initialize();

    setModuleResolver(new ModuleResolver(path.join(process.cwd(), 'modules')));
    vi.spyOn(CentralConfigManager, 'getModules').mockReturnValue([
      'broadcast-box',
    ]);
    RecordSchemaBuilder.clearCache();
  });

  afterEach(async () => {
    for (const sock of sockets.splice(0)) sock.terminate();
    if (http) await new Promise((r) => http!.close(r));
    http = null;
    try {
      bbMount?.stop();
    } catch {
      /* ignore */
    }
    try {
      await realtime?.server?.shutdown();
    } catch {
      /* ignore */
    }
    bbMount = null;
    realtime = null;
    vi.restoreAllMocks();
    RecordSchemaBuilder.clearCache();
    try {
      await civic?.shutdown();
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 150));
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  });

  /** The mounted module, one box on its socket, an observer, and the API. */
  async function mount() {
    realtime = await startInProcessRealtime(civic, silentLogger, true);
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    bbMount = await startInProcessBroadcastBox(civic, app, silentLogger, {
      enabled: true,
      realtimeServer: realtime.server,
    });
    await new Promise<void>((resolve) => {
      http = app.listen(0, '127.0.0.1', () => resolve());
    });
    const container = civic.getContainer();
    const devices = container.resolve('broadcastBoxDeviceManager');
    const enrollment = await devices.enrollDevice({ name: 'Cam' });
    const device = await devices.registerDevice({
      deviceUuid: enrollment.deviceUuid,
      enrollmentCode: enrollment.enrollmentCode,
      name: 'Cam',
    });
    const { token } = await container
      .resolve('broadcastBoxDeviceAuth')
      .generateToken({
        deviceId: device.id,
        deviceUuid: device.deviceUuid,
        organizationId: device.organizationId,
      });
    const userId = await civic.getDatabaseService().createUser({
      username: 'agnes',
      role: 'admin',
      name: 'Agnes Roy',
      email: 'agnes@example.org',
    });
    const session = await civic.getAuthService().createSession(userId);

    const connect = async (bearer: string, onMessage: (m: any) => void) => {
      const sock = new WebSocket(
        `ws://127.0.0.1:${port}/realtime/devices/${device.deviceUuid}`,
        { headers: { Authorization: `Bearer ${bearer}` } }
      );
      sockets.push(sock);
      await new Promise<void>((resolve, reject) => {
        sock.on('error', reject);
        sock.on('message', (d) => {
          const m = JSON.parse(d.toString());
          if (m.type === 'control' && m.event === 'connection.ack') resolve();
          onMessage(m);
        });
      });
      return sock;
    };
    const commands: any[] = [];
    let seq = 0;
    const box = {
      answer: (): object | Promise<object> => ({
        success: true,
        payload: {
          camera: 'cam_a',
          jpeg: `${JPEG}${++seq}`,
          width: 960,
          height: 540,
          seq,
        },
      }),
    };
    const sock = await connect(token, async (m) => {
      if (m.type !== 'command') return;
      commands.push(m);
      const answer = await box.answer();
      sock.send(JSON.stringify({ type: 'ack', commandId: m.id, ...answer }));
    });
    const observed: any[] = [];
    await connect(session.token, (m) => observed.push(m));

    const url = `http://127.0.0.1:${(http!.address() as AddressInfo).port}/api/v1/broadcast-box/devices/${device.id}/command`;
    const command = (action: string, payload: object = {}) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ action, payload }),
      });
    const events = async () =>
      (await civic
        .getDatabaseService()
        .getAdapter()
        .query('SELECT * FROM broadcast_device_events')) as any[];
    return {
      box,
      sock,
      commands,
      observed,
      command,
      events,
      device,
      userId,
      sessions: (container.resolve('broadcastBoxSessionController') as any)
        .sessionModel,
      frame: (camera = 'cam_a') => command('camera.preview.frame', { camera }),
    };
  }
  const previewRows = (rows: any[]) =>
    rows.filter((r) => /preview|command/.test(r.event_type));

  it('brings the picture to the one who asked, and nowhere else', async () => {
    const t = await mount();
    for (let i = 1; i <= 3; i++) {
      const res = await t.command('camera.preview.frame', {
        camera: 'cam_a',
        quality: 'not for the box',
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect((await res.json()).ack.payload).toMatchObject({
        jpeg: `${JPEG}${i}`,
        seq: i,
      });
    }
    // The message really sent.
    expect(t.commands.map((c) => [c.action, c.payload])).toEqual(
      Array(3).fill(['camera.preview.frame', { camera: 'cam_a' }])
    );
    // An answer after the command was given up is nobody's either.
    t.sock.send(
      JSON.stringify({
        type: 'ack',
        commandId: 'late',
        ...(await t.box.answer()),
      })
    );

    // Another ack does reach the observer, after all of the above.
    t.box.answer = () => ({ success: true, payload: { ended: true } });
    expect((await t.command('camera.preview.stop', { x: 1 })).status).toBe(200);
    expect(t.commands.at(-1).payload).toEqual({});
    await vi.waitFor(() =>
      expect(asText(t.observed)).toContain('"ended":true')
    );
    expect(asText(t.observed)).not.toContain(JPEG);

    const rows = await t.events();
    expect(asText(rows)).not.toContain(JPEG);
    expect(previewRows(rows).map((r) => r.event_type)).toEqual([
      'camera.preview.started',
    ]);
    expect(JSON.parse(previewRows(rows)[0].event_data)).toMatchObject({
      camera: 'cam_a',
      source: { type: 'user', userId: t.userId },
    });

    expect(logged.length).toBeGreaterThan(0);
    expect(logged.filter((l) => l.includes(JPEG))).toEqual([]);
    // Nor one line per frame above debug.
    expect(
      logged.filter((l) => !/^debug/.test(l) && l.includes('camera.preview'))
    ).toEqual([]);
  }, 40000);

  it('logs who watches again after a pause, and each camera', async () => {
    const t = await mount();
    const count = async () => previewRows(await t.events()).length;
    await t.frame();
    await t.frame();
    expect(await count()).toBe(1);
    await t.frame('cam_b');
    expect(await count()).toBe(2);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61_000);
    await t.frame('cam_b');
    expect(await count()).toBe(3);
  }, 40000);

  it.each(['pending', 'recording', 'stopping'])(
    'does not even ask the box while a session is %s',
    async (status) => {
      const t = await mount();
      const row = await t.sessions.create({
        id: 'b-1',
        deviceId: t.device.id,
        civicpressSessionId: 'r-1',
        status,
        metadata: {},
      });
      const res = await t.frame();
      expect(res.status).toBe(409);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect((await res.json()).error.code).toBe('ERR_PREVIEW_UNAVAILABLE');
      expect(t.commands).toEqual([]);
      expect(previewRows(await t.events())).toEqual([]);
      // Over: the preview works again.
      await t.sessions.update(row.id, { status: 'complete' });
      expect((await t.frame()).status).toBe(200);
    },
    40000
  );

  it('is not blocked by a recording that only still has to arrive', async () => {
    const t = await mount();
    const stopped = (id: string, secondsAgo: number) =>
      t.sessions
        .create({
          id,
          deviceId: t.device.id,
          civicpressSessionId: `r-${id}`,
          status: 'stopping',
          metadata: {},
        })
        .then(() =>
          t.sessions.update(id, {
            stoppedAt: new Date(Date.now() - secondsAgo * 1000),
          })
        );
    await stopped('b-old', 3600);
    expect((await t.frame()).status).toBe(200);
    // The box is still closing the camera.
    await stopped('b-new', 2);
    expect((await t.frame()).status).toBe(409);
  }, 40000);

  it('shows no picture when a session started while it was on its way', async () => {
    const t = await mount();
    const picture = await t.box.answer();
    let send!: (answer: object) => void;
    t.box.answer = () => new Promise<object>((resolve) => (send = resolve));
    const pending = t.frame();
    await vi.waitFor(() => expect(t.commands).toHaveLength(1));
    await t.sessions.create({
      id: 'b-1',
      deviceId: t.device.id,
      civicpressSessionId: 'r-1',
      status: 'recording',
      metadata: {},
    });
    send(picture);
    const res = await pending;
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain('ERR_PREVIEW_UNAVAILABLE');
    expect(body).not.toContain(JPEG);
  }, 40000);

  it("passes on the box's refusal, without a row for each try", async () => {
    const t = await mount();
    for (const [code, status] of [
      ['ERR_PREVIEW_UNAVAILABLE', 409],
      ['ERR_INVALID_COMMAND', 500],
      ['ERR_CAMERA_NOT_CONNECTED', 500],
    ]) {
      t.box.answer = () => ({ success: false, error: 'no', errorCode: code });
      const res = await t.frame();
      expect(res.status).toBe(status);
      expect((await res.json()).error.code).toBe(code);
    }
    expect(previewRows(await t.events())).toHaveLength(1);
    // Without a camera the box is not asked.
    const before = t.commands.length;
    expect((await t.command('camera.preview.frame', {})).ok).toBe(false);
    expect(t.commands).toHaveLength(before);
  }, 40000);
});
