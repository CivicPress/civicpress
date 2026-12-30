/**
 * Resilience P2 (P2 contract sections 3-4) over the real wire: a real
 * in-process realtime server + the mounted broadcast-box module + a device
 * WebSocket (no hardware).
 *  - section 3: a device flooding preview / telemetry frames is NOT closed by
 *    the per-connection message rate limit; its command ack, sent right
 *    after the flood, is still handled (the session reaches recording).
 *  - section 4: revoking the device closes its socket with 4003 and
 *    errorCode TOKEN_REVOKED; a reconnect is refused with TOKEN_REVOKED.
 *
 * (Setup copied from device-ws-e2e.test.ts.)
 *
 * Original header of that file:
 * BroadcastBox Phase 5 — R1/R2: live device WebSocket → session.manifest.
 *
 * Proves the device-room WS transport works against a REAL in-process realtime
 * server + the mounted broadcast-box module (no hardware):
 *   - R1: the bootstrap bridges the realtime server into the container, so the
 *     DeviceRoomHandler is registered (hasHandler('device')).
 *   - R2: a freshly-onboarded device (enroll → register → token) opens a real
 *     WebSocket to /realtime/devices/:uuid, sends a `session.manifest` with
 *     mixed-visibility segments, and the server persists capture.segments onto
 *     the CivicPress session record.
 *
 * This is the transport the in-camera-exclusion chain (4a–4d) rides on.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import yaml from 'js-yaml';
import WebSocket from 'ws';

import { CivicPress } from '@civicpress/core';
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

function frontmatter(md: string): Record<string, any> {
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  if (!m) throw new Error('no frontmatter found');
  return yaml.load(m[1]) as Record<string, any>;
}

// A free-ish port for the realtime WS server (range avoids common collisions).
function pickPort(): number {
  return 3100 + Math.floor(Date.now() % 800);
}

describe('P2: device sockets vs the rate limit, and revocation (real realtime + mounted module)', () => {
  let testDir: string;
  let dataDir: string;
  let civic: any;
  let recordManager: any;
  let realtime: { server: any; started: boolean } | null = null;
  let bbMount: { started: boolean; stop: () => void } | null = null;
  let ws: WebSocket | null = null;
  const port = pickPort();

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-ws-e2e-'));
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
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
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
    ws = null;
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
    const container = civic.getContainer();
    const deviceManager = container.resolve('broadcastBoxDeviceManager');
    const deviceAuth = container.resolve('broadcastBoxDeviceAuth');
    const enrollment = await deviceManager.enrollDevice({ name: 'Cam' });
    const device = await deviceManager.registerDevice({
      deviceUuid: enrollment.deviceUuid,
      enrollmentCode: enrollment.enrollmentCode,
      name: 'Cam',
    });
    const { token } = await deviceAuth.generateToken({
      deviceId: device.id,
      deviceUuid: device.deviceUuid,
      organizationId: device.organizationId,
    });
    return { container, deviceManager, device, token };
  }

  function connectDevice(
    deviceUuid: string,
    token: string,
    onFrame: (m: any, sock: WebSocket) => void = () => {}
  ) {
    const inbound: any[] = [];
    const sock = new WebSocket(
      `ws://127.0.0.1:${port}/realtime/devices/${deviceUuid}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const closed = new Promise<{ code: number; reason: string }>((r) =>
      sock.on('close', (code, reason) => r({ code, reason: String(reason) }))
    );
    sock.on('message', (d) => {
      const m = JSON.parse(d.toString());
      inbound.push(m);
      onFrame(m, sock);
    });
    sock.on('error', () => {});
    const waitFor = async (
      pred: (m: any) => boolean,
      ms: number,
      what: string
    ) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const m = inbound.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    return { sock, inbound, closed, waitFor };
  }

  it('a device flooding frames is not closed, and its ack after the flood still lands', async () => {
    const { container, device, token } = await mount();
    const sessionController: any = container.resolve(
      'broadcastBoxSessionController'
    );
    const recordId = await seedSessionRecord();

    const dev = connectDevice(device.deviceUuid, token, (m, sock) => {
      if (m.type === 'command' && m.id) {
        // a burst of preview signalling + telemetry far over 10/s ...
        for (let i = 0; i < 60; i++) {
          sock.send(
            JSON.stringify({ type: 'preview.ice_candidate', payload: { i } })
          );
          sock.send(
            JSON.stringify({
              type: 'event',
              event: 'health.update',
              payload: { i },
            })
          );
        }
        // ... then the ack the session is waiting for
        sock.send(
          JSON.stringify({ type: 'ack', commandId: m.id, success: true })
        );
      }
    });
    ws = dev.sock;
    await dev.waitFor(
      (m) => m.type === 'control' && m.event === 'connection.ack',
      5000,
      'connection.ack'
    );

    const session = await sessionController.startSession({
      deviceId: device.id,
      civicpressSessionId: recordId,
    });
    const stored = await sessionController.sessionModel.getById(session.id);
    expect(stored.status).toBe('recording');

    await new Promise((r) => setTimeout(r, 300));
    expect(dev.sock.readyState).toBe(WebSocket.OPEN);
    expect(
      dev.inbound.some(
        (m) => m.event === 'error' && /rate limit/i.test(m.error?.message ?? '')
      )
    ).toBe(false);
  }, 20000);

  it('revoking the device closes its socket with 4003 TOKEN_REVOKED; a reconnect is refused TOKEN_REVOKED', async () => {
    const { deviceManager, device, token } = await mount();
    const dev = connectDevice(device.deviceUuid, token);
    ws = dev.sock;
    await dev.waitFor(
      (m) => m.type === 'control' && m.event === 'connection.ack',
      5000,
      'connection.ack'
    );

    await deviceManager.revokeDevice(device.id);
    const { code, reason } = await dev.closed;
    expect(code).toBe(4003);
    expect(JSON.parse(reason)).toEqual({
      code: 'PERMISSION_DENIED',
      errorCode: 'TOKEN_REVOKED',
    });
    expect(dev.inbound.find((m) => m.event === 'error')?.error?.errorCode).toBe(
      'TOKEN_REVOKED'
    );

    const again = connectDevice(device.deviceUuid, token);
    ws = again.sock;
    const refused = await again.closed;
    expect(refused.code).toBe(4003);
    expect(JSON.parse(refused.reason).errorCode).toBe('TOKEN_REVOKED');
  }, 20000);
});
