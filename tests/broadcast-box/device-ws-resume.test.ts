/**
 * Resilience P2 section 5 over the real wire: resume capture after a device
 * restart. A real in-process realtime server + the mounted broadcast-box
 * module + device WebSockets (no hardware). The device starts recording,
 * its socket dies (the agent restarted), it reconnects and reports the
 * session it HOLDS in device.connected: the server sends start_session with
 * resume: true for the same session, the device acks, and the session stays
 * `recording`. A legacy device reporting the same thing gets nothing.
 *
 * (Setup copied from device-ws-p2.test.ts / device-ws-e2e.test.ts.)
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
  return 4100 + Math.floor(Date.now() % 800);
}

describe('P2 section 5: resume capture after a device restart (real realtime + mounted module)', () => {
  let testDir: string;
  let dataDir: string;
  let civic: any;
  let recordManager: any;
  let realtime: { server: any; started: boolean } | null = null;
  let bbMount: { started: boolean; stop: () => void } | null = null;
  let ws: WebSocket | null = null;
  const port = pickPort();

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-ws-resume-'));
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

  const PROTOCOL = {
    outbox: 1,
    cmd_dedupe: 1,
    capture_alert: 1,
    resume_capture: 1,
  };

  /** A device that acks every command, records what it got. */
  function ackingDevice(
    uuid: string,
    token: string,
    protocol: any,
    held?: any,
    answer: (m: any) => Record<string, unknown> = () => ({ success: true })
  ) {
    const commands: any[] = [];
    const dev = connectDevice(uuid, token, (m, sock) => {
      if (m.type === 'control' && m.event === 'connection.ack') {
        sock.send(
          JSON.stringify({
            type: 'event',
            event: 'device.connected',
            payload: {
              version: '2.0.0',
              capabilities: { protocol },
              ...(held ? { held_session: held, state: 'idle' } : {}),
            },
          })
        );
      }
      if (m.type === 'command' && m.id) {
        commands.push(m);
        sock.send(
          JSON.stringify({ type: 'ack', commandId: m.id, ...answer(m) })
        );
      }
    });
    return { ...dev, commands };
  }

  async function startRecording(
    beforeRestart: (c: any, s: any) => Promise<unknown> = async () => {}
  ) {
    const { container, device, token } = await mount();
    const sessionController: any = container.resolve(
      'broadcastBoxSessionController'
    );
    const recordId = await seedSessionRecord();
    const first = ackingDevice(device.deviceUuid, token, PROTOCOL);
    ws = first.sock;
    await first.waitFor(
      (m) => m.type === 'control' && m.event === 'connection.ack',
      5000,
      'connection.ack'
    );
    await new Promise((r) => setTimeout(r, 200)); // device.connected handled
    const session = await sessionController.startSession({
      deviceId: device.id,
      civicpressSessionId: recordId,
    });
    expect(
      (await sessionController.sessionModel.getById(session.id)).status
    ).toBe('recording');
    await beforeRestart(sessionController, session);
    // the agent restarts: its socket dies
    first.sock.terminate();
    await first.closed;
    await new Promise((r) => setTimeout(r, 200));
    return { container, device, token, sessionController, session, recordId };
  }

  const heldOf = (session: any, recordId: string) => ({
    session_id: session.id,
    civicpress_session_id: recordId,
    parts: 1,
    visibility: 'public',
    interrupted_at: new Date(Date.now() - 42_000).toISOString(),
  });

  it('reconnect with held_session -> receives start_session resume for the same session; it stays recording', async () => {
    const { device, token, sessionController, session, recordId } =
      await startRecording();

    const again = ackingDevice(
      device.deviceUuid,
      token,
      PROTOCOL,
      heldOf(session, recordId)
    );
    ws = again.sock;
    const resume = await again.waitFor(
      (m) => m.type === 'command' && m.action === 'start_session',
      5000,
      'resume start_session'
    );
    expect(resume.payload).toMatchObject({
      sessionId: session.id,
      civicpressSessionId: recordId,
      resume: true,
      visibility: 'public',
    });
    await sessionController.settleHeldSessions();
    const stored = await sessionController.sessionModel.getById(session.id);
    expect(stored.status).toBe('recording');
    expect(stored.metadata.resumes).toHaveLength(1);
    expect(stored.metadata.resumes[0].gapSeconds).toBeGreaterThanOrEqual(41);

    // a status frame repeating the held session does not resend the resume
    again.sock.send(
      JSON.stringify({
        type: 'status',
        payload: {
          state: 'idle',
          held_session: heldOf(session, recordId),
          session: { session_id: null, state: 'idle' },
        },
      })
    );
    await new Promise((r) => setTimeout(r, 400));
    await sessionController.settleHeldSessions();
    expect(
      again.commands.filter((c) => c.action === 'start_session')
    ).toHaveLength(1);
    expect(
      (await sessionController.sessionModel.getById(session.id)).status
    ).toBe('recording');

    const db = civic.getDatabaseService().getAdapter();
    const events = await db.query(
      `SELECT event_type FROM broadcast_device_events WHERE event_type = 'session.resumed'`
    );
    expect(events).toHaveLength(1);
    const alerts = await db.query(
      `SELECT dedupe_key FROM operator_notifications WHERE dedupe_key = ?`,
      [`bb:recording-resumed:${session.id}`]
    );
    expect(alerts).toHaveLength(1);
  }, 30000);

  it('a legacy device (no resume_capture) reporting held_session gets nothing', async () => {
    const { device, token, sessionController, session, recordId } =
      await startRecording();
    const legacy = { outbox: 1, cmd_dedupe: 1, capture_alert: 1 };
    const again = ackingDevice(
      device.deviceUuid,
      token,
      legacy,
      heldOf(session, recordId)
    );
    ws = again.sock;
    await again.waitFor(
      (m) => m.type === 'control' && m.event === 'connection.ack',
      5000,
      'connection.ack'
    );
    await new Promise((r) => setTimeout(r, 600));
    await sessionController.settleHeldSessions();
    expect(again.commands).toHaveLength(0);
  }, 30000);

  it('in camera before the restart: the resume asks for in_camera (through the real command service)', async () => {
    const { device, token, sessionController, session, recordId } =
      await startRecording((c, sess) =>
        c.setSessionVisibility(sess.id, 'in_camera')
      );
    const again = ackingDevice(device.deviceUuid, token, PROTOCOL, {
      ...heldOf(session, recordId),
      visibility: 'in_camera',
    });
    ws = again.sock;
    const resume = await again.waitFor(
      (m) => m.type === 'command' && m.action === 'start_session',
      5000,
      'resume start_session'
    );
    expect(resume.payload).toMatchObject({
      sessionId: session.id,
      resume: true,
      visibility: 'in_camera',
    });
    await sessionController.settleHeldSessions();
    const stored = await sessionController.sessionModel.getById(session.id);
    expect(stored.status).toBe('recording');
    expect(stored.metadata.visibility.current).toBe('in_camera');
  }, 30000);

  it('the device answers ERR_NOTHING_TO_RESUME: bb:recording-interrupted, nothing else sent', async () => {
    const { device, token, sessionController, session, recordId } =
      await startRecording();
    const again = ackingDevice(
      device.deviceUuid,
      token,
      PROTOCOL,
      heldOf(session, recordId),
      (m) =>
        m.action === 'start_session'
          ? {
              success: false,
              errorCode: 'ERR_NOTHING_TO_RESUME',
              error: 'no held session',
            }
          : { success: true }
    );
    ws = again.sock;
    await again.waitFor(
      (m) => m.type === 'command' && m.action === 'start_session',
      5000,
      'resume start_session'
    );
    await new Promise((r) => setTimeout(r, 300));
    await sessionController.settleHeldSessions();
    expect(again.commands.map((c) => c.action)).toEqual(['start_session']);
    const db = civic.getDatabaseService().getAdapter();
    const alerts = await db.query(
      `SELECT dedupe_key FROM operator_notifications WHERE dedupe_key LIKE 'bb:recording-%'`
    );
    expect(alerts.map((a: any) => a.dedupe_key)).toEqual([
      `bb:recording-interrupted:${session.id}`,
    ]);
  }, 30000);

  it('a held session the operator stopped meanwhile: the device receives stop_session for it', async () => {
    const { device, token, sessionController, session, recordId } =
      await startRecording((c, sess) => c.stopSession(sess.id));
    expect(
      (await sessionController.sessionModel.getById(session.id)).status
    ).toBe('stopping');
    const again = ackingDevice(
      device.deviceUuid,
      token,
      PROTOCOL,
      heldOf(session, recordId)
    );
    ws = again.sock;
    const stop = await again.waitFor(
      (m) => m.type === 'command' && m.action === 'stop_session',
      5000,
      'stop_session'
    );
    expect(stop.payload.sessionId).toBe(session.id);
    await sessionController.settleHeldSessions();
    expect(again.commands.map((c) => c.action)).toEqual(['stop_session']);
  }, 30000);
});
