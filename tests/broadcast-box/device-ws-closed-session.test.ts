/**
 * Closing a session over the real wire: a real in-process realtime server,
 * the mounted broadcast-box module and a device WebSocket (no hardware).
 * What the device says in its ack, events, status reports and manifest must
 * end up in the session, the record and the operator inbox.
 *
 * (Setup copied from device-ws-resume.test.ts.)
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
  return 4900 + Math.floor(Date.now() % 800);
}

describe('a closed session over the real wire (real realtime + mounted module)', () => {
  let testDir: string;
  let dataDir: string;
  let civic: any;
  let recordManager: any;
  let realtime: { server: any; started: boolean } | null = null;
  let bbMount: { started: boolean; stop: () => void } | null = null;
  let ws: WebSocket | null = null;
  const port = pickPort();

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-ws-closed-'));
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

  /** A recording session on a connected device that answers `answer(m)`. */
  async function recording(answer: (m: any) => Record<string, unknown> | null) {
    const { container, device, token } = await mount();
    const controller: any = container.resolve('broadcastBoxSessionController');
    const recordId = await seedSessionRecord();
    const dev = connectDevice(device.deviceUuid, token, (m, sock) => {
      if (m.type !== 'command' || !m.id) return;
      const reply =
        m.action === 'set_visibility' ? answer(m) : { success: true };
      if (reply) {
        sock.send(
          JSON.stringify({
            type: 'ack',
            commandId: m.id,
            timestamp: new Date().toISOString(),
            ...reply,
          })
        );
      }
    });
    ws = dev.sock;
    await dev.waitFor(
      (m) => m.type === 'control' && m.event === 'connection.ack',
      5000,
      'connection.ack'
    );
    const session = await controller.startSession({
      deviceId: device.id,
      civicpressSessionId: recordId,
    });
    const send = (frame: any) => dev.sock.send(JSON.stringify(frame));
    const metadata = async () =>
      (await controller.sessionModel.getById(session.id)).metadata;
    return { controller, session, recordId, device, send, metadata };
  }
  const inbox = () =>
    civic
      .getDatabaseService()
      .getAdapter()
      .query('SELECT dedupe_key, severity FROM operator_notifications');
  const settle = () => new Promise((r) => setTimeout(r, 300));

  it('ack "stopping": marked until streaming.rtmp.stopped of this session', async () => {
    const { controller, session, send, metadata } = await recording(() => ({
      success: true,
      result: { status: 'ok', broadcast: 'stopping' },
    }));
    await controller.setSessionVisibility(session.id, 'in_camera');
    const status = (streaming: boolean, timestamp: number) =>
      send({
        type: 'status',
        payload: {
          timestamp,
          session: {
            session_id: session.id,
            visibility: 'in_camera',
            state: 'capturing',
          },
          streaming: { configured: true, streaming },
        },
      });
    status(true, Date.now() / 1000 + 1);
    status(false, Date.now() / 1000 - 60); // older than the ack
    await settle();
    expect(await metadata()).toMatchObject({
      visibility: { current: 'in_camera' },
      broadcastEnding: { deviceAckAt: expect.any(String) },
    });

    send({
      type: 'event',
      event: 'streaming.rtmp.stopped',
      payload: { platform: 'x', session_id: session.id },
    });
    await vi.waitFor(async () =>
      expect((await metadata()).broadcastEnding).toBeUndefined()
    );
    expect(await inbox()).toEqual([]);
  }, 30000);

  it('ack "stopping": a newer status without a broadcast is proof too, from a device that says so', async () => {
    const { controller, session, send, metadata } = await recording(() => ({
      success: true,
      result: { broadcast: 'stopping' },
    }));
    await controller.setSessionVisibility(session.id, 'in_camera');
    expect((await metadata()).broadcastEnding).toBeDefined();
    send({
      type: 'status',
      payload: {
        timestamp: Date.now() / 1000 + 1,
        streaming: { configured: true, streaming: false },
        protocol: { broadcast_proof: 1 },
      },
    });
    await vi.waitFor(async () =>
      expect((await metadata()).broadcastEnding).toBeUndefined()
    );
  }, 30000);

  it('no ack: the recording is closed from the press when the manifest arrives', async () => {
    const { controller, session, recordId, device, send } = await recording(
      () => null
    );
    await expect(
      controller.setSessionVisibility(session.id, 'in_camera')
    ).rejects.toMatchObject({ name: 'VisibilityNotConfirmedError' });

    // The meeting had run for ten minutes at the press, and goes on for five.
    const stored = await controller.sessionModel.getById(session.id);
    const pressed = Date.parse(stored.metadata.unconfirmedCloses[0].at);
    await controller.sessionModel.update(session.id, {
      status: 'stopping',
      startedAt: new Date(pressed - 600_000),
      stoppedAt: new Date(pressed + 300_000),
    });
    send({
      type: 'session.manifest',
      payload: {
        session_id: recordId,
        digest: 'a'.repeat(64),
        capture: {
          device: device.id,
          duration_s: 900,
          segments: [{ start: 0, end: 900, visibility: 'public' }],
        },
      },
    });
    await vi.waitFor(async () => {
      const rec = await recordManager.getRecord(recordId);
      expect(rec.metadata.capture?.segments).toEqual([
        { start: 0, end: 595, visibility: 'public' },
        { start: 595, end: 900, visibility: 'in_camera' },
      ]);
    }, 5000);
    await vi.waitFor(async () =>
      expect(await inbox()).toEqual([
        {
          dedupe_key: `bb:closed-on-request:${recordId}`,
          severity: 'warning',
        },
      ])
    );
  }, 30000);

  it('a manifest with a closed part after a manual publish takes the public file offline', async () => {
    const { recordId, device, send } = await recording(() => null);
    const publicFile = {
      id: '11111111-1111-4111-8111-111111111111',
      path: '/api/v1/storage/files/11111111-1111-4111-8111-111111111111',
      original_name: 'public.mp4',
      category: 'Recording',
    };
    await recordManager.mergeCapture(
      recordId,
      {
        device: device.id,
        av_file: '22222222-2222-4222-8222-222222222222',
        all_public: true,
        redaction_status: 'complete',
        public_file: publicFile.id,
        closed_parts_rule: 1,
      },
      SYSTEM_USER,
      { appendAttachedFile: publicFile }
    );
    const segments = [
      { start: 0, end: 20, visibility: 'public' },
      { start: 20, end: 40, visibility: 'in_camera' },
    ];
    send({
      type: 'session.manifest',
      payload: {
        session_id: recordId,
        digest: 'b'.repeat(64),
        capture: { device: device.id, duration_s: 40, segments },
      },
    });
    await vi.waitFor(async () => {
      const rec = await recordManager.getRecord(recordId);
      expect(rec.metadata.capture).toMatchObject({ segments, all_public: null });
      expect(rec.metadata.capture.public_file).toBeNull();
      expect(rec.attachedFiles ?? []).toEqual([]);
    }, 5000);
    await vi.waitFor(async () =>
      expect(await inbox()).toEqual([
        {
          dedupe_key: `bb:closed-part-withdrawn:${recordId}`,
          severity: 'critical',
        },
      ])
    );
  }, 30000);

  // Public reads go by status alone: an internal_only record counts too.
  it.each([null, 'internal_only'])('start-up: a recording published over a closed part goes offline (workflow state %s)', async (workflowState) => {
    const recordId = await seedSessionRecord();
    await recordManager.updateRecord(recordId, { workflowState }, SYSTEM_USER);
    await recordManager.mergeCapture(
      recordId,
      {
        device: 'bb-001',
        av_file: '22222222-2222-4222-8222-222222222222',
        all_public: true,
        redaction_status: 'complete',
        public_file: '11111111-1111-4111-8111-111111111111',
        segments: [{ start: 0, end: 20, visibility: 'in_camera' }],
      },
      SYSTEM_USER
    );
    const { container } = await mount();
    expect(container.isRegistered('broadcastBoxBroadcastWatch')).toBe(true);
    expect(container.isRegistered('broadcastBoxEnrollmentCleanup')).toBe(true);
    await vi.waitFor(async () => {
      const { capture } = (await recordManager.getRecord(recordId)).metadata;
      expect(capture).toMatchObject({ all_public: null, public_file: null });
      expect(capture.redaction_status).toBe('pending');
    }, 8000);
    expect(await inbox()).toEqual([
      {
        dedupe_key: `bb:closed-part-withdrawn:${recordId}`,
        severity: 'critical',
      },
    ]);
  }, 30000);

  it('a manifest of an earlier recording changes nothing of the current one, and hides what was made from its own', async () => {
    const { recordId, device, send } = await recording(() => null);
    const [EARLIER, CURRENT, PUBLIC] = ['2', '3', '1'].map((d) =>
      '00000000-0000-4000-8000-000000000000'.replace(/0/g, d)
    );
    const closed = [
      { start: 0, end: 20, visibility: 'public' },
      { start: 20, end: 40, visibility: 'in_camera' },
    ];
    const open = [{ start: 0, end: 40, visibility: 'public' }];
    await recordManager.mergeCapture(
      recordId,
      {
        device: device.id,
        av_file: CURRENT,
        redaction_status: 'pending',
        other_recordings: { [EARLIER]: { segments: open, public_file: PUBLIC } },
      },
      SYSTEM_USER,
      {
        appendAttachedFile: {
          id: PUBLIC,
          path: `/api/v1/storage/files/${PUBLIC}`,
          original_name: 'public.mp4',
          category: 'Recording',
        },
        patchMetadata: () => ({
          transcript_status: 'automated',
          media: {
            transcript_data: { segments: [{ start: 25, end: 30, text: 'x' }] },
          },
        }),
      }
    );
    const manifest = (av_file: string, segments: unknown, digest: string) =>
      send({
        type: 'session.manifest',
        payload: {
          session_id: recordId,
          digest: digest.repeat(64),
          // What the firmware sends: no start or end time.
          capture: { device: device.id, av_file, duration_s: 40, segments },
        },
      });
    manifest(CURRENT, open, 'c');
    manifest(EARLIER, closed, 'd');
    await vi.waitFor(async () => {
      const rec = await recordManager.getRecord(recordId);
      expect(rec.metadata.capture).toMatchObject({
        av_file: CURRENT,
        segments: open,
        segments_av_file: CURRENT,
        other_recordings: { [EARLIER]: { segments: closed } },
      });
      expect(rec.attachedFiles ?? []).toEqual([]);
      expect(rec.metadata.transcript_status).toBeUndefined();
      expect(rec.metadata.media?.transcript_data).toBeUndefined();
    }, 8000);
    await vi.waitFor(async () =>
      expect(
        (await inbox()).map((r: any) => [r.dedupe_key, r.severity]).sort()
      ).toEqual([
        [`bb:closed-part-withdrawn:${recordId}`, 'critical'],
        [`bb:manifest-other-recording:${recordId}:${EARLIER}`, 'warning'],
      ])
    );
  }, 30000);

  /** A closed period of `seconds`, ending `ago` seconds ago. */
  const closedPeriod = (seconds: number, ago: number, over = {}) => ({
    wall_start: new Date(Date.now() - (ago + seconds) * 1000).toISOString(),
    wall_end: new Date(Date.now() - ago * 1000).toISOString(),
    reason: 'closed',
    recorded: false,
    clock_sure: true,
    ...over,
  });
  const manifestFor = (recordId: string, capture: unknown, digest: string) => ({
    type: 'session.manifest',
    payload: { session_id: recordId, digest: digest.repeat(64), capture },
  });

  it('a closed part that was not recorded: on the record once, and hidden at its edges', async () => {
    const { controller, session, recordId, device, send, metadata } =
      await recording(() => ({ success: true }));
    await controller.sessionModel.update(session.id, {
      status: 'stopping',
      startedAt: new Date(Date.now() - 900_000),
      stoppedAt: new Date(),
    });
    const gap = closedPeriod(300, 300, { at: 300 });
    const manifest = manifestFor(
      recordId,
      {
        device: device.id,
        device_session_id: session.id,
        duration_s: 600,
        // No closed segment: the device must not be relied on for it.
        segments: [{ start: 0, end: 600, visibility: 'public' }],
        gaps: [gap],
      },
      'e'
    );
    const { clock_sure: _internal, ...shown } = gap;
    send(manifest);
    const file = async () =>
      fs.readFile(
        path.join(dataDir, (await recordManager.getRecord(recordId)).path),
        'utf-8'
      );
    await vi.waitFor(async () => {
      const { capture } = (await recordManager.getRecord(recordId)).metadata;
      expect(capture.gaps).toEqual([shown]);
      expect(capture.segments).toEqual([
        { start: 0, end: 299.9, visibility: 'public' },
        { start: 299.9, end: 300, visibility: 'in_camera' },
        { start: 300, end: 600, visibility: 'public' },
      ]);
    }, 8000);
    expect((await metadata()).closedGaps).toEqual([shown]);
    const written = await file();
    expect(frontmatter(written).capture.gaps).toHaveLength(1);

    send(manifest);
    await settle();
    expect(await file()).toBe(written);
    expect(await inbox()).toEqual([]);
  }, 30000);

  it('nothing recorded: the session is complete and no alert comes later', async () => {
    const { controller, session, recordId, device, send } = await recording(
      () => ({ success: true })
    );
    // A device whose missing recordings are alerted on.
    send({
      type: 'status',
      payload: { protocol: { cmd_dedupe: 1, outbox: 1 } },
    });
    const now = Date.now();
    await controller.sessionModel.update(session.id, {
      status: 'stopping',
      startedAt: new Date(now - 24 * 3_600_000),
      stoppedAt: new Date(now - 23 * 3_600_000),
      metadata: {
        visibility: {
          current: 'in_camera',
          changedAt: new Date(now - 24 * 3_600_000).toISOString(),
          transitions: [
            {
              visibility: 'in_camera',
              at: new Date(now - 24 * 3_600_000).toISOString(),
            },
          ],
        },
      },
    });
    const gap = closedPeriod(3600, 23 * 3600);
    const capture = {
      device: device.id,
      device_session_id: session.id,
      nothing_recorded: true,
      gaps: [gap],
    };
    send(manifestFor(recordId, capture, 'f'));
    await vi.waitFor(async () => {
      const fresh = await controller.sessionModel.getById(session.id);
      expect(fresh.status).toBe('complete');
      expect(fresh.metadata.nothingRecorded).toBeDefined();
      const rec = await recordManager.getRecord(recordId);
      expect(rec.metadata.capture.gaps).toHaveLength(1);
      expect(rec.metadata.capture).not.toHaveProperty('segments');
    }, 8000);

    // A day later, with reports that no longer mention it.
    const report = (at: number) =>
      controller.reconcileWithDeviceReport(
        device.id,
        { sessionId: null, uploadsPending: 0, pendingRecordings: [] },
        at
      );
    await report(now);
    await report(now + 120_000);
    await controller.sweepStuckStopping(now + 24 * 3_600_000);
    const recordingStatus = civic
      .getContainer()
      .resolve('broadcastBoxRecordingStatus');
    await recordingStatus.sweepUnconfirmed(new Date(now + 24 * 3_600_000));
    expect(await inbox()).toEqual([]);
    expect((await controller.sessionModel.getById(session.id)).status).toBe(
      'complete'
    );
  }, 30000);

  // -- A box that numbers its switches and says what it records ---------------

  /** What the box knows; it lives on through a restart or a lost link. */
  interface BoxState {
    seq: number;
    visibility: 'public' | 'in_camera';
    by: 'civicpress' | 'box' | null;
    switchedAt: number;
    recordPrivate: boolean;
    recording: string;
    held: boolean;
    streaming: boolean;
    /** Commands answered with nothing, as on a dead link. */
    deaf: boolean;
    commands: any[];
  }

  async function boxMeeting() {
    const { container, device, token } = await mount();
    const controller: any = container.resolve('broadcastBoxSessionController');
    const recordId = await seedSessionRecord();
    const box: BoxState = {
      seq: 0,
      visibility: 'public',
      by: null,
      switchedAt: Date.now(),
      recordPrivate: false,
      recording: 'on',
      held: false,
      streaming: false,
      deaf: false,
      commands: [],
    };
    let sessionId = '';
    const switchTo = (
      visibility: BoxState['visibility'],
      by: 'civicpress' | 'box',
      at = Date.now(),
      recordPrivate = false
    ) => {
      if (visibility !== box.visibility) {
        Object.assign(box, {
          seq: box.seq + 1,
          by,
          switchedAt: at,
          visibility,
          recordPrivate: visibility === 'in_camera' && recordPrivate,
        });
      } else if (!recordPrivate) box.recordPrivate = false;
      box.recording =
        visibility === 'public'
          ? 'starting'
          : box.recordPrivate
            ? 'private'
            : 'off';
    };
    const sw = () => ({
      seq: box.seq,
      visibility: box.visibility,
      by: box.by,
      age_s: Math.max(0, (Date.now() - box.switchedAt) / 1000),
    });
    const block = () => ({
      session_id: sessionId,
      visibility: box.visibility,
      recording: box.held ? 'off' : box.recording,
      record_private: box.recordPrivate,
      switch: sw(),
    });
    const answer = (m: any) => {
      const p = m.payload ?? {};
      const resume = m.action === 'start_session' && p.resume === true;
      if (m.action === 'set_visibility' || resume) {
        if (
          p.visibility === 'public' &&
          box.visibility === 'in_camera' &&
          box.by === 'box' &&
          !(p.after_seq >= box.seq)
        ) {
          return {
            success: false,
            error: 'closed on the box',
            errorCode: 'ERR_CLOSED_ON_BOX',
            errorDetails: { switch: sw() },
          };
        }
        switchTo(p.visibility, 'civicpress', Date.now(), p.record_private);
        if (resume) {
          box.held = false;
          box.seq = Math.max(box.seq, p.after_seq ?? 0);
        }
      }
      if (m.action === 'stream.stop') box.streaming = false;
      return {
        success: true,
        result: {
          status: 'ok',
          recording: box.recording,
          record_private: box.recordPrivate,
          switch_seq: box.seq,
        },
      };
    };
    const status = () =>
      JSON.stringify({
        type: 'status',
        payload: {
          timestamp: Date.now() / 1000,
          ...(box.held
            ? { held_session: block(), session: { session_id: null } }
            : { session: { ...block(), state: 'capturing' } }),
          streaming: { configured: true, streaming: box.streaming },
          control: {
            enabled: true,
            running: true,
            port: 8792,
            addresses: ['192.0.2.7'],
          },
        },
      });
    const connect = async (statusAtOnce = false) => {
      const dev = connectDevice(device.deviceUuid, token, (m, sock) => {
        if (m.type === 'control' && m.event === 'connection.ack') {
          sock.send(
            JSON.stringify({
              type: 'event',
              event: 'device.connected',
              payload: {
                capabilities: {
                  protocol: { resume_capture: 1, closed_recording: 1 },
                },
                ...(box.held ? { held_session: block(), state: 'idle' } : {}),
              },
            })
          );
          if (statusAtOnce) sock.send(status());
        }
        if (m.type !== 'command' || !m.id || box.deaf) return;
        box.commands.push({ action: m.action, payload: m.payload });
        sock.send(
          JSON.stringify({
            type: 'ack',
            commandId: m.id,
            timestamp: new Date().toISOString(),
            ...answer(m),
          })
        );
      });
      ws = dev.sock;
      await dev.waitFor(
        (m) => m.type === 'control' && m.event === 'connection.ack',
        5000,
        'connection.ack'
      );
      await settle();
      return dev;
    };
    let dev = await connect();
    const session = await controller.startSession({
      deviceId: device.id,
      civicpressSessionId: recordId,
    });
    sessionId = session.id;
    return {
      controller,
      session,
      box,
      switchTo,
      metadata: async () =>
        (await controller.sessionModel.getById(sessionId)).metadata,
      sent: (action: string) =>
        box.commands.filter((c) => c.action === action).map((c) => c.payload),
      drop: async () => {
        dev.sock.terminate();
        await dev.closed;
        await settle();
      },
      reconnect: async (statusAtOnce = false) => {
        dev = await connect(statusAtOnce);
      },
      report: async () => {
        await new Promise((r) => setTimeout(r, 20));
        dev.sock.send(status());
        await settle();
      },
      /** As if the press had been made `ms` earlier. */
      pressEarlier: async (ms: number) => {
        const { metadata } = await controller.sessionModel.getById(sessionId);
        const back = (iso: string) =>
          new Date(Date.parse(iso) - ms).toISOString();
        const [c] = metadata.unconfirmedCloses;
        await controller.sessionModel.update(sessionId, {
          metadata: {
            ...metadata,
            unconfirmedCloses: [
              {
                ...c,
                at: back(c.at),
                ...(c.lastPressAt ? { lastPressAt: back(c.lastPressAt) } : {}),
              },
            ],
          },
        });
        return back(c.at);
      },
    };
  }
  const openAlerts = async () =>
    (
      await civic
        .getDatabaseService()
        .getAdapter()
        .query(
          "SELECT dedupe_key, title FROM operator_notifications WHERE status != 'dismissed'"
        )
    ).map((r: any) => [r.dedupe_key, r.title]);

  it('the choice: sent with the closing, kept through a restart, gone after a return', async () => {
    const m = await boxMeeting();
    const { controller, session, box } = m;
    await controller.setSessionVisibility(session.id, 'in_camera', 1, {
      recordPrivate: true,
    });
    box.held = true;
    await m.drop();
    await m.reconnect();
    await vi.waitFor(() => expect(box.held).toBe(false), 5000);
    expect(m.sent('start_session').at(-1)).toMatchObject({
      resume: true,
      visibility: 'in_camera',
      record_private: true,
      after_seq: 1,
    });
    await settle();
    await controller.setSessionVisibility(session.id, 'public');
    await controller.setSessionVisibility(session.id, 'in_camera');
    expect(m.sent('set_visibility')).toEqual([
      { sessionId: session.id, visibility: 'in_camera', record_private: true },
      { sessionId: session.id, visibility: 'public', after_seq: 1 },
      { sessionId: session.id, visibility: 'in_camera', record_private: false },
    ]);
    expect(await m.metadata()).toMatchObject({
      switchSeq: 3,
      visibility: { current: 'in_camera', recordPrivate: false },
      recordingState: { reported: 'off', expected: 'off' },
    });
  }, 30000);

  it('closed and returned on the box while away, with a restart: resumes public', async () => {
    const m = await boxMeeting();
    const { controller, session, box } = m;
    await m.report();
    box.deaf = true;
    await controller
      .setSessionVisibility(session.id, 'in_camera')
      .catch(() => {});
    await m.drop();
    const pressed = Date.parse(await m.pressEarlier(10 * 60_000));
    m.switchTo('in_camera', 'box', pressed + 60_000);
    m.switchTo('public', 'box', pressed + 5 * 60_000);
    box.held = true;
    box.deaf = false;
    await m.reconnect();
    await vi.waitFor(() => expect(box.held).toBe(false), 5000);
    await settle();
    expect(m.sent('start_session').at(-1)).toMatchObject({
      visibility: 'public',
      after_seq: 2,
    });
    const metadata = await m.metadata();
    expect(metadata.visibility.current).toBe('public');
    const until = Date.parse(metadata.unconfirmedCloses[0].until);
    expect(Math.abs(until - (pressed + 5 * 60_000))).toBeLessThan(2000);
    expect((await openAlerts()).map(([key]: any) => key).sort()).toEqual([
      `bb:recording-resumed:${session.id}`,
      `bb:returned-on-box:${session.id}:2`,
    ]);
  }, 30000);

  it('a closing that never arrived: sent again, and asked about when it is old', async () => {
    const m = await boxMeeting();
    const { controller, session, box } = m;
    await m.report();
    const lose = async () => {
      box.deaf = true;
      await controller
        .setSessionVisibility(session.id, 'in_camera')
        .catch(() => {});
      box.deaf = false;
    };
    await lose();
    await m.report();
    expect(m.sent('set_visibility')).toEqual([
      { sessionId: session.id, visibility: 'in_camera', record_private: false },
    ]);
    expect((await m.metadata()).visibility.current).toBe('in_camera');

    await controller.setSessionVisibility(session.id, 'public');
    box.recording = 'on';
    await m.report();
    await lose();
    const closings = m.sent('set_visibility').length;
    const { metadata } = await controller.sessionModel.getById(session.id);
    const open = metadata.unconfirmedCloses.at(-1);
    const old = new Date(Date.parse(open.at) - 5 * 60_000).toISOString();
    await controller.sessionModel.update(session.id, {
      metadata: { ...metadata, unconfirmedCloses: [{ ...open, at: old }] },
    });
    box.streaming = true;
    await m.report();
    await m.report();
    expect(m.sent('stream.stop')).toHaveLength(1);
    expect(m.sent('set_visibility')).toHaveLength(closings);
    expect((await openAlerts()).map(([key]: any) => key)).toEqual([
      `bb:close-never-arrived:${session.id}:${old}`,
    ]);

    // The return asked for now is not confirmed either.
    box.deaf = true;
    await controller.setSessionVisibility(session.id, 'public').catch(() => {});
    box.deaf = false;
    await m.report();
    expect(m.sent('set_visibility')).toHaveLength(closings);
    expect((await m.metadata()).unconfirmedCloses[0].until).toBeDefined();
  }, 40000);

  it('a return: red until the box records, one alert, also after a server restart', async () => {
    const m = await boxMeeting();
    const { controller, session, box } = m;
    await controller.setSessionVisibility(session.id, 'in_camera');
    await controller.setSessionVisibility(session.id, 'public');
    await m.report();
    expect((await m.metadata()).recordingState).toMatchObject({
      reported: 'starting',
      expected: 'on',
    });
    expect(await openAlerts()).toEqual([]);
    // 25 s later, in a server that has just started.
    controller.stopBroadcastWatch();
    const { metadata } = await controller.sessionModel.getById(session.id);
    const since = new Date(Date.now() - 25_000).toISOString();
    await controller.sessionModel.update(session.id, {
      metadata: {
        ...metadata,
        recordingState: { ...metadata.recordingState, since },
      },
    });
    controller.startBroadcastWatch();
    await vi.waitFor(async () =>
      expect(await openAlerts()).toEqual([
        [
          `bb:recording-not-as-asked:${session.id}:${since}`,
          expect.stringMatching(
            /^The session is public, but nothing is being recorded/
          ),
        ],
      ])
    );
    box.recording = 'on';
    await m.report();
    await vi.waitFor(async () => expect(await openAlerts()).toEqual([]));
    expect((await m.metadata()).recordingState.reported).toBe('on');
  }, 30000);

  it('closed on the box: the return is refused, and the room stays closed through a resume', async () => {
    const m = await boxMeeting();
    const { controller, session, box } = m;
    await m.report();
    m.switchTo('in_camera', 'box');
    await expect(
      controller.setSessionVisibility(session.id, 'public')
    ).rejects.toMatchObject({
      code: 'ERR_CLOSED_ON_BOX',
      details: { switch: { seq: 1, by: 'box' } },
    });
    box.held = true;
    await m.drop();
    await m.reconnect();
    await vi.waitFor(() => expect(box.held).toBe(false), 5000);
    await settle();
    await m.report();
    expect(box.visibility).toBe('in_camera');
    expect((await m.metadata()).visibility).toMatchObject({
      current: 'in_camera',
      recordPrivate: false,
    });
  }, 30000);

  it('a status sent right after the connection: the closing made meanwhile, and the page', async () => {
    const m = await boxMeeting();
    await m.report();
    await m.drop();
    m.switchTo('in_camera', 'box');
    await m.reconnect(true);
    expect((await m.metadata()).visibility).toMatchObject({
      current: 'in_camera',
      by: 'box',
    });
    const device = await civic
      .getContainer()
      .resolve('broadcastBoxDeviceManager')
      .getDevice(m.session.deviceId);
    expect(device.lastControl).toMatchObject({
      running: true,
      port: 8792,
      addresses: ['192.0.2.7'],
    });
  }, 30000);
});
