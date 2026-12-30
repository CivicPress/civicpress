/**
 * P2 contract section 5, platform side: resume capture after a device
 * restart. Same harness as stop-reconciliation.test.ts (real
 * SessionController, SQLite under os.tmpdir(), real tracker and inbox); the
 * simulated device can HOLD a session and answers resume / release.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DatabaseService, OperatorNotifier } from '@civicpress/core';
import { BroadcastSessionModel } from '../models/broadcast-session.js';
import { DeviceEventModel } from '../models/device-event.js';
import { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import {
  SessionController,
  RESUME_MAX_AGE_MS,
  STUCK_STOPPING_MS,
  DEVICE_LOSS_GRACE_MS,
} from '../services/session-controller.js';
import {
  BroadcastBoxAlerts,
  recordingResumedKey,
  recordingInterruptedKey,
} from '../services/operator-alerts.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const FLAGS = { outbox: 1, cmd_dedupe: 1, capture_alert: 1, resume_capture: 1 };
const HOUR = 3_600_000;

async function applyMigration001(db: DatabaseService): Promise<void> {
  const sql = readFileSync(
    join(__dirname, '../storage/migrations/001_initial_schema.sql'),
    'utf-8'
  )
    .split('\n')
    .map((l) => {
      const i = l.indexOf('--');
      return i >= 0 ? l.slice(0, i) : l;
    })
    .join('\n');
  for (const stmt of sql.split(';')) {
    if (stmt.trim()) await db.getAdapter().execute(stmt);
  }
}

/** The device behind the command service (P0 contract section 5). */
class DeviceSim {
  capturing: string | null = null;
  /** Stops to lose in transit (never executed, no ack). */
  loseStops = 0;
  /** Answer start_session after the server's timeout (still starts). */
  lateStartAck = false;
  /** Throw from the transport instead of answering. */
  transportError: Error | null = null;
  commands: Array<{ action: string; sessionId?: string; payload?: any }> = [];
  /** P2 section 5: the session held after a restart. */
  held: string | null = null;
  /** Hold the resume ack until released (one in flight). */
  resumeGate: Promise<void> | null = null;
  /** Answer the next resume like a transport timeout (still holding). */
  resumeTimeouts = 0;

  async execute(req: { action: string; payload: any }) {
    const sessionId = req.payload?.sessionId;
    this.commands.push({ action: req.action, sessionId, payload: req.payload });
    if (this.transportError) throw this.transportError;
    if (req.action === 'start_session' && req.payload?.resume === true) {
      if (this.resumeGate) await this.resumeGate;
      if (this.resumeTimeouts > 0) {
        this.resumeTimeouts--;
        return { success: false, error: 'Command timeout' };
      }
      if (this.held !== sessionId) {
        return { success: false, errorCode: 'ERR_NOTHING_TO_RESUME' };
      }
      this.held = null;
      this.capturing = sessionId;
      return { success: true, ack: { payload: {} } };
    }
    if (req.action === 'session.release') {
      if (this.held === sessionId) this.held = null;
      return { success: true };
    }
    if (req.action === 'stop_session' && this.held && this.held === sessionId) {
      this.held = null;
      return { success: true };
    }
    if (req.action === 'start_session') {
      this.capturing = sessionId;
      return this.lateStartAck
        ? { success: false, error: 'Command timeout' }
        : { success: true, ack: { payload: {} } };
    }
    if (req.action === 'stop_session') {
      if (this.loseStops > 0) {
        this.loseStops--;
        return { success: false, error: 'Command timeout' };
      }
      if (!this.capturing) {
        return { success: false, errorCode: 'ERR_SESSION_NOT_ACTIVE' };
      }
      if (sessionId && sessionId !== this.capturing) {
        return { success: false, errorCode: 'ERR_SESSION_MISMATCH' };
      }
      this.capturing = null;
      return { success: true };
    }
    return { success: true };
  }

  stops() {
    return this.commands.filter((c) => c.action === 'stop_session');
  }
}

describe('resume capture after a device restart (P2 contract section 5)', () => {
  let dir: string;
  let db: DatabaseService;
  let sessions: BroadcastSessionModel;
  let events: DeviceEventModel;
  let notifier: OperatorNotifier;
  let tracker: DeviceConnectionTracker;
  let device: DeviceSim;
  let commandService: { executeCommand: ReturnType<typeof vi.fn> };
  let controller: SessionController;
  let deviceRow: any;

  const inbox = async () => (await notifier.list()).notifications;

  /** One status report from the simulated device, as the room handler does. */
  async function report(now: number, clientId = 'client-1') {
    if (device.held && !device.capturing) {
      void controller.handleHeldSession(DEVICE, heldPayload(device.held), {
        clientId,
        capturing: false,
        now,
      });
    }
    await controller.reconcileWithDeviceReport(
      DEVICE,
      {
        sessionId: device.capturing,
        state: device.capturing ? 'capturing' : 'idle',
        uploadsPending: 0,
        heldSessionId: device.held,
      },
      now
    );
    await controller.settleStopResends();
  }

  const interruptedAt = () => new Date(Date.now() - 95_000).toISOString();
  function heldPayload(id: string) {
    return {
      session_id: id,
      civicpress_session_id: `rec-${id}`,
      parts: 2,
      visibility: 'public',
      interrupted_at: interruptedAt(),
    };
  }
  async function alertKeys(): Promise<string[]> {
    const raw = await db
      .getAdapter()
      .query<any>('SELECT dedupe_key FROM operator_notifications ORDER BY id');
    return raw.map((r: any) => r.dedupe_key);
  }

  async function makeSession(
    id: string,
    over: Partial<{
      status: any;
      startedAt: Date;
      stoppedAt: Date;
      metadata: any;
      civicpressSessionId: string;
    }> = {}
  ) {
    return sessions.create({
      id,
      deviceId: DEVICE,
      civicpressSessionId: over.civicpressSessionId ?? `rec-${id}`,
      status: over.status ?? 'recording',
      startedAt: over.startedAt ?? new Date(Date.now() - HOUR),
      stoppedAt: over.stoppedAt,
      metadata: over.metadata ?? { title: `Meeting ${id}` },
    });
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-resume-capture-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration001(db);
    await db
      .getAdapter()
      .execute(
        `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, ?, ?, 'active', '{}')`,
        [DEVICE, `uuid-${DEVICE}`, 'Chamber box']
      );
    sessions = new BroadcastSessionModel(db, logger);
    events = new DeviceEventModel(db, logger);
    notifier = new OperatorNotifier(db);
    deviceRow = {
      id: DEVICE,
      deviceUuid: `uuid-${DEVICE}`,
      name: 'Chamber box',
      status: 'active',
      capabilities: {},
    };
    const deviceManager = {
      getDevice: vi.fn(async (id: string) =>
        id === DEVICE ? deviceRow : null
      ),
      getDeviceByUuid: vi.fn(async () => null),
      updateLastSeen: vi.fn(),
      activateDevice: vi.fn(),
    };
    tracker = new DeviceConnectionTracker(deviceManager as any, events, logger);
    await tracker.registerConnection(DEVICE, 'client-1', 'local');
    tracker.setProtocol(DEVICE, FLAGS);
    device = new DeviceSim();
    commandService = {
      executeCommand: vi.fn(async (req: any) => device.execute(req)),
    };
    const recordManager = {
      getRecord: vi.fn(async (id: string) => ({
        id,
        type: 'session',
        status: 'draft',
        title: `Record ${id}`,
        metadata: {},
      })),
    };
    controller = new SessionController(
      deviceManager as any,
      tracker,
      null,
      { createCommand: vi.fn(() => ({})) } as any,
      recordManager as any,
      db,
      logger,
      commandService as any,
      new BroadcastBoxAlerts(() => notifier)
    );
  });

  afterEach(async () => {
    controller.stopStuckStoppingSweep();
    tracker.stop?.();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('recording, same device, young: start_session resume with the same ids, config and current visibility; stays recording; resumed alert with the gap', async () => {
    await makeSession('s-1', {
      metadata: {
        title: 'Council',
        quality: 'high',
        visibility: { current: 'in_camera' },
      },
    });
    device.held = 's-1';
    const outcome = await controller.handleHeldSession(
      DEVICE,
      heldPayload('s-1'),
      {
        clientId: 'client-1',
      }
    );
    expect(outcome).toBe('resumed');
    const starts = device.commands.filter((c) => c.action === 'start_session');
    expect(starts).toHaveLength(1);
    expect(starts[0]!.payload).toMatchObject({
      sessionId: 's-1',
      civicpressSessionId: 'rec-s-1',
      config: { quality: 'high' },
      resume: true,
      visibility: 'in_camera',
    });
    const s = (await sessions.getById('s-1'))!;
    expect(s.status).toBe('recording');
    expect(s.metadata.resumes).toHaveLength(1);
    expect(s.metadata.resumes![0]!.gapSeconds).toBeGreaterThanOrEqual(94);
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0].severity).toBe('warning');
    expect(rows[0].title).toMatch(/resumed after a device restart: Council/);
    expect(rows[0].body).toMatch(/gap of about 9\d s/);
    expect(await alertKeys()).toEqual([recordingResumedKey('s-1')]);
    expect(tracker.getConnectionState(DEVICE)?.state?.activeSessionId).toBe(
      's-1'
    );
  });

  it('visibility defaults to public when none was ever switched', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
      clientId: 'c',
    });
    expect(device.commands[0]!.payload.visibility).toBe('public');
  });

  it('ERR_NOTHING_TO_RESUME: interrupted alert, nothing else (no new start, status untouched)', async () => {
    await makeSession('s-1');
    device.held = null; // the device lost it in the meantime
    const outcome = await controller.handleHeldSession(
      DEVICE,
      heldPayload('s-1'),
      {
        clientId: 'client-1',
      }
    );
    expect(outcome).toBe('nothing_to_resume');
    expect(device.commands.map((c) => c.action)).toEqual(['start_session']);
    expect((await sessions.getById('s-1'))!.status).toBe('recording');
    expect((await sessions.getById('s-1'))!.metadata.resumes).toBeUndefined();
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0].severity).toBe('warning');
    expect(rows[0].body).toMatch(/press Start for a new recording/i);
    expect(await alertKeys()).toEqual([recordingInterruptedKey('s-1')]);
  });

  it('stopping session: stop_session (the device finalises the held one)', async () => {
    await makeSession('s-1', { status: 'stopping', stoppedAt: new Date() });
    device.held = 's-1';
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
      })
    ).toBe('stop_sent');
    expect(device.commands.map((c) => [c.action, c.sessionId])).toEqual([
      ['stop_session', 's-1'],
    ]);
    expect(device.held).toBeNull();
    expect((await sessions.getById('s-1'))!.status).toBe('stopping');
    expect(await inbox()).toHaveLength(0);
  });

  it.each([
    ['complete', {}],
    ['failed', {}],
    ['pending', {}],
  ])('%s session: session.release', async (status) => {
    await makeSession('s-1', { status: status as any });
    device.held = 's-1';
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
      })
    ).toBe('release_sent');
    expect(device.commands.map((c) => [c.action, c.sessionId])).toEqual([
      ['session.release', 's-1'],
    ]);
    expect((await sessions.getById('s-1'))!.status).toBe(status);
  });

  it("unknown session, another device's session and too old: session.release", async () => {
    await db
      .getAdapter()
      .execute(
        `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES ('dev-2', 'uuid-dev-2', 'Other box', 'active', '{}')`
      );
    await sessions.create({
      id: 's-other',
      deviceId: 'dev-2',
      civicpressSessionId: 'rec-o',
      status: 'recording',
      startedAt: new Date(),
      metadata: {},
    });
    await makeSession('s-old', {
      startedAt: new Date(Date.now() - RESUME_MAX_AGE_MS - 60_000),
    });
    for (const id of ['s-missing', 's-other', 's-old']) {
      expect(
        await controller.handleHeldSession(DEVICE, heldPayload(id), {
          clientId: 'c',
        })
      ).toBe('release_sent');
    }
    expect(device.commands.map((c) => c.action)).toEqual([
      'session.release',
      'session.release',
      'session.release',
    ]);
    expect((await sessions.getById('s-other'))!.status).toBe('recording');
    expect((await sessions.getById('s-old'))!.status).toBe('recording');
  });

  it('legacy device (no resume_capture), a capturing device, or no held session: nothing is sent', async () => {
    await makeSession('s-1');
    tracker.setProtocol(DEVICE, { outbox: 1, cmd_dedupe: 1, capture_alert: 1 });
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
      })
    ).toBe('skipped');
    tracker.setProtocol(DEVICE, FLAGS);
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
        capturing: true,
      })
    ).toBe('skipped');
    expect(
      await controller.handleHeldSession(DEVICE, null, { clientId: 'c' })
    ).toBe('skipped');
    expect(
      await controller.handleHeldSession(
        DEVICE,
        { session_id: '' },
        { clientId: 'c' }
      )
    ).toBe('skipped');
    expect(device.commands).toHaveLength(0);
  });

  it('one resume in flight; not repeated on every status frame of the connection; retried on the next connect', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    let open!: () => void;
    device.resumeGate = new Promise<void>((r) => (open = r));
    const t0 = Date.now();
    // three status frames while the first resume is waiting for its ack
    await report(t0);
    await report(t0 + 30_000);
    await report(t0 + 60_000);
    expect(
      device.commands.filter((c) => c.action === 'start_session')
    ).toHaveLength(1);
    // while it is in flight, the held session is not declared lost
    expect((await sessions.getById('s-1'))!.status).toBe('recording');
    // the ack times out: the device still holds it
    device.resumeTimeouts = 1;
    device.resumeGate = null;
    open();
    expect(await controller.settleHeldSessions()).toBeUndefined();
    expect(device.held).toBe('s-1');
    // same connection: not resent
    await report(t0 + 90_000);
    await controller.settleHeldSessions();
    expect(
      device.commands.filter((c) => c.action === 'start_session')
    ).toHaveLength(1);
    // next connect: asked again, and resumed
    await report(t0 + 120_000, 'client-2');
    await controller.settleHeldSessions();
    expect(
      device.commands.filter((c) => c.action === 'start_session')
    ).toHaveLength(2);
    expect(device.capturing).toBe('s-1');
    expect((await sessions.getById('s-1'))!.status).toBe('recording');
  });

  it('a held recording session is never marked failed by the "device not recording it" path', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    // the resume keeps timing out
    commandService.executeCommand.mockImplementation(async () => ({
      success: false,
      error: 'Command timeout',
    }));
    const t0 = Date.now();
    for (let i = 0; i < 6; i++) {
      await report(t0 + i * DEVICE_LOSS_GRACE_MS);
      await controller.settleHeldSessions();
    }
    expect((await sessions.getById('s-1'))!.status).toBe('recording');
    // the device gives up holding it (10 min, finalised as recovered): from
    // then on the usual loss path applies
    device.held = null;
    await report(t0 + 10 * DEVICE_LOSS_GRACE_MS);
    await report(t0 + 12 * DEVICE_LOSS_GRACE_MS);
    expect((await sessions.getById('s-1'))!.status).toBe('failed');
  });

  it('a held stopping session counts as a device report for the stuck-stopping sweep and is "on its way"', async () => {
    const stoppedAt = new Date(Date.now() - STUCK_STOPPING_MS - 60_000);
    await makeSession('s-1', { status: 'stopping', stoppedAt });
    device.held = 's-1';
    commandService.executeCommand.mockImplementation(async () => ({
      success: false,
      error: 'Command timeout',
    }));
    const now = Date.now();
    await report(now);
    await controller.settleHeldSessions();
    await report(now + 120_000);
    expect(await controller.sweepStuckStopping(now + 120_000)).toBe(0);
    expect(
      (await sessions.getById('s-1'))!.metadata.uploadMissing
    ).toBeUndefined();
  });

  it('after a resume, the normal status path takes over (no second resume, no stop)', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    const t0 = Date.now();
    await report(t0);
    await controller.settleHeldSessions();
    expect(device.capturing).toBe('s-1');
    await report(t0 + 30_000);
    await report(t0 + 60_000);
    expect(device.commands.map((c) => c.action)).toEqual(['start_session']);
    expect((await sessions.getById('s-1'))!.status).toBe('recording');
  });
});
