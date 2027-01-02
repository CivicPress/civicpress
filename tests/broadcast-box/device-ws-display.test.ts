/**
 * The room screen over the real wire: an in-process realtime server, the
 * mounted broadcast-box module, and a simulated box on a device WebSocket
 * that behaves as the contract says (keeps the highest revision, acks with
 * it, downloads the image with its token). No hardware.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import yaml from 'js-yaml';
import WebSocket from 'ws';

import { CivicPress } from '@civicpress/core';
import type { DisplayService } from '../../modules/broadcast-box/dist/index.js';
import { CentralConfigManager } from '../../core/dist/config/central-config.js';
import {
  RecordSchemaBuilder,
  setModuleResolver,
} from '../../core/dist/records/record-schema-builder.js';
import { ModuleResolver } from '../../core/dist/modules/module-resolver.js';
import { startInProcessRealtime } from '../../modules/api/src/realtime-bootstrap.js';
import { startInProcessBroadcastBox } from '../../modules/api/src/broadcast-box-bootstrap.js';

const SYSTEM_USER = { id: 1, username: 'system', role: 'admin' };
const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as any;

// A free-ish port for the realtime WS server (range avoids common collisions).
function pickPort(): number {
  return 5000 + Math.floor(Date.now() % 800);
}

describe('room screen: a simulated box (real realtime + mounted module)', () => {
  let testDir: string;
  let dataDir: string;
  let civic: any;
  let recordManager: any;
  let realtime: { server: any; started: boolean } | null = null;
  let bbMount: { started: boolean; stop: () => void } | null = null;
  let http: Server | null = null;
  const sockets: WebSocket[] = [];
  const port = pickPort();

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-ws-display-'));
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
    recordManager = civic.getRecordManager();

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

  async function seedSessionRecord(): Promise<string> {
    await recordManager.createRecord(
      {
        title: 'Regular Council Meeting',
        type: 'session',
        content: '# Meeting',
        status: 'published',
        metadata: {},
      },
      SYSTEM_USER
    );
    const { records } = await recordManager.listRecords({ type: 'session' });
    return records[0].id;
  }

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
    const api = `http://127.0.0.1:${(http!.address() as AddressInfo).port}/api/v1/broadcast-box`;
    const container = civic.getContainer();
    const deviceManager = container.resolve('broadcastBoxDeviceManager');
    const deviceAuth = container.resolve('broadcastBoxDeviceAuth');
    /** Enroll one more box and give it a device token. */
    const addBox = async (name: string) => {
      const enrollment = await deviceManager.enrollDevice({ name });
      const device = await deviceManager.registerDevice({
        deviceUuid: enrollment.deviceUuid,
        enrollmentCode: enrollment.enrollmentCode,
        name,
      });
      const { token } = await deviceAuth.generateToken({
        deviceId: device.id,
        deviceUuid: device.deviceUuid,
        organizationId: device.organizationId,
      });
      return { device, token };
    };
    return {
      api,
      addBox,
      container,
      display: container.resolve('broadcastBoxDisplay') as DisplayService,
    };
  }

  /**
   * A box with a screen. `applied` survives a reconnect when passed on;
   * `deaf` makes it ignore display.apply (no ack), as when it is lost.
   */
  async function box(
    uuid: string,
    token: string,
    state: { applied: number; deaf?: boolean },
    capabilities: object = { display: 1 }
  ) {
    const commands: any[] = [];
    /** An action the test answers itself. */
    const answers: { skip?: string } = {};
    const sock = new WebSocket(
      `ws://127.0.0.1:${port}/realtime/devices/${uuid}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    sockets.push(sock);
    sock.on('error', () => {});
    const send = (m: object) => sock.send(JSON.stringify(m));
    sock.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'control' && m.event === 'connection.ack') {
        send({
          type: 'event',
          event: 'device.connected',
          payload: { version: '2.0.0', capabilities },
        });
      }
      if (m.type !== 'command') return;
      commands.push(m);
      if (m.action === answers.skip) return;
      if (m.action !== 'display.apply') {
        send({ type: 'ack', commandId: m.id, success: true });
      } else if (!state.deaf) {
        state.applied = Math.max(state.applied, m.payload.revision);
        send({
          type: 'ack',
          commandId: m.id,
          success: true,
          payload: { applied_revision: state.applied, image: 'none' },
        });
      }
    });
    const applies = () => commands.filter((c) => c.action === 'display.apply');
    return {
      sock,
      commands,
      answers,
      applies,
      report: () =>
        send({
          type: 'status',
          payload: {
            state: 'idle',
            display: {
              connected: true,
              resolution: '1920x1080',
              state: 'waiting',
              applied_revision: state.applied,
              image_sha256: null,
              error: null,
            },
          },
        }),
    };
  }
  const until = (check: () => unknown, timeout = 5000) =>
    vi.waitFor(
      async () => {
        expect(await check(), String(check)).toBeTruthy();
      },
      { timeout, interval: 40 }
    );
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('connect, change, ack; a change while away arrives on reconnect', async () => {
    const { addBox, display, container } = await mount();
    const { device, token } = await addBox('Cam');
    const state = { applied: 0 };
    const first = await box(device.deviceUuid, token, state);

    await until(() => first.applies().length === 1);
    expect(first.applies()[0].payload.settings.enabled).toBe(false);
    await until(async () => (await display.getDevice(device)).applied);

    expect(await display.updateDevice(device, { enabled: true }, 'op')).toBe(
      'applied'
    );
    expect(first.applies()).toHaveLength(2);
    expect(first.applies()[1].payload.settings.enabled).toBe(true);

    first.report();
    await until(
      async () => (await display.getDevice(device)).status?.state === 'waiting'
    );
    expect(first.applies()).toHaveLength(2); // up to date: not sent again

    first.sock.terminate();
    const tracker: any = container.resolve('broadcastBoxConnectionTracker');
    await until(() => !tracker.isConnected(device.id));
    expect(
      await display.updateDevice(
        device,
        { overrides: { ended_text: 'Merci' } },
        'op'
      )
    ).toBe('not_connected');
    const again = await box(device.deviceUuid, token, state);
    await until(() => again.applies().length === 1);
    expect(again.applies()[0].payload.settings).toMatchObject({
      enabled: true,
      ended_text: 'Merci',
    });
    await until(async () => (await display.getDevice(device)).applied);
  }, 40000);

  it('settings the box never confirmed are sent again after a status, once per 60 s', async () => {
    const { addBox, display } = await mount();
    const { device, token } = await addBox('Cam');
    const state = { applied: 0, deaf: true };
    const sim = await box(device.deviceUuid, token, state);
    await until(() => sim.applies().length === 1);

    sim.report();
    await pause(500);
    expect(sim.applies()).toHaveLength(1); // too soon

    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61_000);
    state.deaf = false;
    sim.report();
    await until(() => sim.applies().length === 2);
    vi.mocked(Date.now).mockRestore();
    expect(sim.applies()[1].payload).toEqual(sim.applies()[0].payload);
    await until(async () => (await display.getDevice(device)).applied);
  }, 40000);

  it('a box downloads its own image with its token; another box does not get it', async () => {
    const { addBox, display, api } = await mount();
    const a = await addBox('A');
    const b = await addBox('B');
    const sim = await box(a.device.deviceUuid, a.token, { applied: 0 });
    await until(() => sim.applies().length === 1);
    // 1x1 PNG
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    expect(await display.setDeviceImage(a.device, png, 'op')).toBe('applied');
    const { image } = sim.applies().at(-1).payload;

    const get = (token?: string) =>
      fetch(`${api}/device/display-image/${image.sha256}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    const mine = await get(a.token);
    expect(mine.status).toBe(200);
    expect(mine.headers.get('content-type')).toBe(image.content_type);
    expect(mine.headers.get('content-length')).toBe(String(image.size));
    expect(
      createHash('sha256')
        .update(Buffer.from(await mine.arrayBuffer()))
        .digest('hex')
    ).toBe(image.sha256);
    expect((await get(b.token)).status).toBe(404);
    expect((await get()).status).toBe(401);
    // The operator routes are behind the user's session: a box has none.
    for (const url of [
      `${api}/display-defaults`,
      `${api}/devices/${a.device.id}/display`,
    ]) {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${a.token}` },
      });
      expect(res.status).toBe(401);
    }
    // Stored in this test's data folder.
    expect(
      await fs.readdir(
        path.join(testDir, '.system-data', 'broadcast-box', 'display-images')
      )
    ).toEqual([image.sha256]);
  }, 40000);

  it('the control page: its PIN reaches the box as a hash only, its address the device list', async () => {
    const logged: unknown[] = [];
    for (const to of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, to).mockImplementation((...a) => void logged.push(a));
    }
    const { addBox, api } = await mount();
    const { device, token } = await addBox('Cam');
    const sim = await box(
      device.deviceUuid,
      token,
      { applied: 0 },
      { protocol: { control_page: 1 } }
    );
    const auth = civic.getAuthService();
    const admin = await auth.createUser({ username: 'boss', role: 'admin' });
    const session = await auth.createSession(admin.id);
    const call = async (method: string, route: string) => {
      const res = await fetch(`${api}/devices${route}`, {
        method,
        headers: { Authorization: `Bearer ${session.token}` },
      });
      return { status: res.status, body: await res.json() };
    };
    // A command the box acks without saying that the page is on: no PIN.
    await until(
      async () =>
        (await call('POST', `/${device.id}/control-pin`)).status === 502
    );
    sim.sock.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.action !== 'control.set_pin') return;
      const enabled = m.payload.pin_hash !== null;
      sim.sock.send(
        JSON.stringify({
          type: 'ack',
          commandId: m.id,
          success: true,
          payload: { enabled, port: 8792 },
        })
      );
    });
    sim.answers.skip = 'control.set_pin';
    const made = await call('POST', `/${device.id}/control-pin`);
    expect(made).toEqual({
      status: 200,
      body: {
        success: true,
        pin: expect.stringMatching(/^\d{8}$/),
        enabled: true,
      },
    });
    const { pin_hash } = sim.commands.at(-1).payload;
    expect(pin_hash).toMatch(/^scrypt\$/);

    sim.sock.send(
      JSON.stringify({
        type: 'status',
        payload: {
          state: 'idle',
          control: {
            enabled: true,
            port: 8792,
            addresses: ['192.0.2.7'],
            fingerprint: 'AB:'.repeat(31) + 'AB',
            error: null,
          },
        },
      })
    );
    await until(async () => {
      const { body } = await call('GET', '');
      return body.devices[0].control?.addresses[0] === '192.0.2.7';
    });
    expect((await call('GET', '')).body.devices[0].control.fingerprint).toBe(
      'ab'.repeat(32)
    );

    expect((await call('DELETE', `/${device.id}/control-pin`)).status).toBe(
      200
    );
    expect(sim.commands.at(-1).payload).toEqual({ pin_hash: null });
    const events = await civic
      .getDatabaseService()
      .getAdapter()
      .query('SELECT event_data FROM broadcast_device_events');
    const kept = JSON.stringify(events);
    expect(kept).toContain('control.set_pin');
    expect(kept).not.toContain(pin_hash);
    expect(kept).not.toContain(made.body.pin);
    const log = JSON.stringify(logged);
    expect(log).toContain('control.set_pin');
    expect(log).not.toContain(pin_hash);
    expect(log).not.toContain(made.body.pin);
  }, 40000);

  it('the session title goes with start_session; a box without a screen gets no settings', async () => {
    const { addBox, container } = await mount();
    const { device, token } = await addBox('Cam');
    const sim = await box(device.deviceUuid, token, { applied: 0 }, {});
    const tracker: any = container.resolve('broadcastBoxConnectionTracker');
    await until(() => tracker.isConnected(device.id));
    sim.report();
    const recordId = await seedSessionRecord();
    const controller: any = container.resolve('broadcastBoxSessionController');
    await controller.startSession({
      deviceId: device.id,
      civicpressSessionId: recordId,
    });
    const start = sim.commands.find((c) => c.action === 'start_session');
    expect(start.payload.title).toBe('Regular Council Meeting');
    expect(sim.applies()).toHaveLength(0);
  }, 40000);
});
