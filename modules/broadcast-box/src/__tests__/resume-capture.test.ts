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
  RESUME_RETRY_BACKOFF_MS,
  RESUME_RETRY_MAX_MS,
  resumeRetryDelay,
  STUCK_STOPPING_MS,
  DEVICE_LOSS_GRACE_MS,
} from '../services/session-controller.js';
import {
  BroadcastBoxAlerts,
  recordingResumedKey,
  recordingInterruptedKey,
  recordingResumeFailedKey,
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
  /** Resume, but the ack is lost (the server sees a timeout). */
  resumeAckLost = false;
  /** Answer the next resume with this device error (still holding). */
  resumeError: string | null = null;

  async execute(req: { action: string; payload: any }) {
    const sessionId = req.payload?.sessionId;
    this.commands.push({ action: req.action, sessionId, payload: req.payload });
    if (this.transportError) throw this.transportError;
    if (req.action === 'start_session' && req.payload?.resume === true) {
      if (this.resumeGate) await this.resumeGate;
      if (this.resumeError) {
        const code = this.resumeError;
        this.resumeError = null;
        return { success: false, errorCode: code, error: `device: ${code}` };
      }
      if (this.resumeAckLost && this.held === sessionId) {
        this.resumeAckLost = false;
        this.held = null;
        this.capturing = sessionId;
        return { success: false, error: 'Command timeout' };
      }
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
  async function alertRows(): Promise<
    Array<{ dedupe_key: string; status: string; body: string }>
  > {
    return db
      .getAdapter()
      .query<any>(
        'SELECT dedupe_key, status, body FROM operator_notifications ORDER BY id'
      );
  }
  const starts = () =>
    device.commands.filter((c) => c.action === 'start_session');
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

  it("a resume sends the session's own source_override again", async () => {
    await makeSession('s-1', {
      metadata: { title: 'Council', sourceOverride: { video: 'usb3_video' } },
    });
    device.held = 's-1';
    await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
      clientId: 'client-1',
    });
    const starts = device.commands.filter((c) => c.action === 'start_session');
    expect(starts[0]!.payload).toMatchObject({
      resume: true,
      source_override: { video: 'usb3_video' },
    });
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
      title: 'Council',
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

  it('a second restart in the same meeting gets its own inbox entry', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'client-1',
      })
    ).toBe('resumed');
    // The operator has read the first entry; the box restarts again.
    await db
      .getAdapter()
      .execute("UPDATE operator_notifications SET status = 'read'");
    device.capturing = null;
    device.held = 's-1';
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'client-2',
      })
    ).toBe('resumed');

    expect(await alertKeys()).toEqual([
      recordingResumedKey('s-1'),
      recordingResumedKey('s-1', 2),
    ]);
    const second = (await inbox()).filter((r) =>
      /\(restart 2 in this meeting\): Meeting s-1/.test(r.title)
    );
    expect(second).toHaveLength(1);
    expect(second[0].status).toBe('unread');
    const s = (await sessions.getById('s-1'))!;
    expect(s.metadata.resumes).toHaveLength(2);
    expect(s.metadata.resumeCount).toBe(2);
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

  it('one resume in flight; not repeated on every status frame of the connection; a failure retried after its backoff, at once on the next connect', async () => {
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
    // same connection, inside the 15 s backoff: not resent
    await report(t0 + 10_000);
    await controller.settleHeldSessions();
    expect(
      device.commands.filter((c) => c.action === 'start_session')
    ).toHaveLength(1);
    // next connect: asked again at once, and resumed
    await report(t0 + 11_000, 'client-2');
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

  // -- review M1: a failed resume is retried with backoff, and alerted ------

  it('resume retry backoff: 15 s, 30 s, 60 s, then every 120 s', () => {
    expect(RESUME_RETRY_BACKOFF_MS).toEqual([15_000, 30_000, 60_000]);
    expect(RESUME_RETRY_MAX_MS).toBe(120_000);
    expect([0, 1, 2, 3, 7].map(resumeRetryDelay)).toEqual([
      15_000, 30_000, 60_000, 120_000, 120_000,
    ]);
  });

  it('a resume failing (no video source yet) is retried on later reports of the SAME connection with backoff; one resume-failed alert, dismissed once it resumes', async () => {
    await makeSession('s-1', { metadata: { title: 'Council' } });
    device.held = 's-1';
    device.resumeTimeouts = 4; // e.g. the camera is not up yet after boot
    const t0 = Date.now();
    const sentAt: number[] = [];
    for (let t = 0; t <= 400_000; t += 5_000) {
      const before = starts().length;
      await report(t0 + t);
      await controller.settleHeldSessions();
      if (starts().length > before) sentAt.push(t);
      if (device.capturing) break;
    }
    // first at 0, then +15 s, +30 s, +60 s, +120 s (rounded up to a report)
    expect(sentAt).toEqual([0, 15_000, 45_000, 105_000, 225_000]);
    expect(device.capturing).toBe('s-1');
    expect((await sessions.getById('s-1'))!.status).toBe('recording');
    const rows = await alertRows();
    const failed = rows.filter(
      (r) => r.dedupe_key === recordingResumeFailedKey('s-1')
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]!.body).toMatch(/Command timeout/);
    expect(failed[0]!.status).toBe('dismissed');
    const resumed = rows.filter(
      (r) => r.dedupe_key === recordingResumedKey('s-1')
    );
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.status).not.toBe('dismissed');
  });

  it('a device error other than ERR_NOTHING_TO_RESUME (disk refusal) raises resume-failed with the error and is retried', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    device.resumeError = 'ERR_DISK_LOW';
    const t0 = Date.now();
    await report(t0);
    await controller.settleHeldSessions();
    const rows = await alertRows();
    expect(rows.map((r) => r.dedupe_key)).toEqual([
      recordingResumeFailedKey('s-1'),
    ]);
    expect(rows[0]!.body).toMatch(/ERR_DISK_LOW/);
    await report(t0 + 15_000);
    await controller.settleHeldSessions();
    expect(starts()).toHaveLength(2);
    expect(device.capturing).toBe('s-1');
  });

  it('a DB error during the decision is a resume failure: alerted and retried, never thrown', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    const spy = vi
      .spyOn(sessions, 'getById')
      .mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    // the controller has its own model instance: make ITS read fail once
    const model = (controller as any).sessionModel;
    const real = model.getById.bind(model);
    let failOnce = true;
    vi.spyOn(model, 'getById').mockImplementation(async (id: any) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('SQLITE_BUSY');
      }
      return real(id);
    });
    spy.mockRestore();
    const t0 = Date.now();
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
        now: t0,
      })
    ).toBe('resume_failed');
    const rows = await alertRows();
    expect(rows.map((r) => r.dedupe_key)).toEqual([
      recordingResumeFailedKey('s-1'),
    ]);
    expect(rows[0]!.body).toMatch(/SQLITE_BUSY/);
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
        now: t0 + 15_000,
      })
    ).toBe('resumed');
  });

  // -- review M2: Stop / Abandon while the resume is on its way --------------

  async function resumeRacing(change: () => Promise<unknown>) {
    let open!: () => void;
    device.resumeGate = new Promise<void>((r) => (open = r));
    const run = controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
      clientId: 'c',
    });
    await new Promise((r) => setTimeout(r, 20));
    await change();
    device.resumeGate = null;
    open();
    return run;
  }

  it('stopped while the resume was on its way and the resume succeeded: stop_session is sent, nothing recorded as resumed, no resumed alert', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    const outcome = await resumeRacing(() =>
      sessions.update('s-1', { status: 'stopping', stoppedAt: new Date() })
    );
    expect(outcome).toBe('stop_sent');
    expect(device.commands.map((c) => c.action)).toEqual([
      'start_session',
      'stop_session',
    ]);
    expect(device.capturing).toBeNull();
    const s = (await sessions.getById('s-1'))!;
    expect(s.status).toBe('stopping');
    expect(s.metadata.resumes).toBeUndefined();
    expect(await alertKeys()).toEqual([]);
  });

  it('abandoned while the resume was on its way: stop_session too', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    const outcome = await resumeRacing(() =>
      sessions.update('s-1', {
        status: 'failed',
        metadata: {
          abandoned: { at: 'x', by: 'op', previousStatus: 'recording' },
        },
      } as any)
    );
    expect(outcome).toBe('stop_sent');
    expect(device.capturing).toBeNull();
    expect(await alertKeys()).toEqual([]);
  });

  it('ERR_NOTHING_TO_RESUME for a session stopped meanwhile: no "press Start" alert', async () => {
    await makeSession('s-1');
    device.held = null;
    const outcome = await resumeRacing(() =>
      sessions.update('s-1', { status: 'stopping', stoppedAt: new Date() })
    );
    expect(outcome).toBe('nothing_to_resume');
    expect(await alertKeys()).toEqual([]);
  });

  // -- review M3: a visibility switch while held ----------------------------

  it('a visibility switch while the session is held is kept for the resume (not failed); the resume carries it and confirms it', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    const t0 = Date.now();
    // the device reports holding it, the resume keeps failing for now
    device.resumeTimeouts = 1;
    await report(t0);
    await controller.settleHeldSessions();
    const switched = await controller.setSessionVisibility(
      's-1',
      'in_camera',
      7
    );
    expect(switched.status).toBe('recording');
    expect(switched.metadata.visibilityPendingResume).toMatchObject({
      visibility: 'in_camera',
      userId: 7,
    });
    // The device is told at once, for its live broadcast; that confirms
    // nothing about the recording.
    await vi.waitFor(() =>
      expect(device.commands.map((c) => c.action)).toContain('set_visibility')
    );
    expect(
      (await sessions.getById('s-1'))!.metadata.visibility?.current
    ).toBeUndefined();
    // the retry resumes with in_camera
    await report(t0 + 15_000);
    await controller.settleHeldSessions();
    expect(starts().at(-1)!.payload.visibility).toBe('in_camera');
    const s = (await sessions.getById('s-1'))!;
    expect(s.status).toBe('recording');
    expect(s.metadata.visibility?.current).toBe('in_camera');
    expect(s.metadata.visibilityPendingResume).toBeUndefined();
    expect(await alertKeys()).not.toContain(recordingInterruptedKey('s-1'));
  });

  it('a switch made while the resume is in flight is applied with set_visibility after the resume', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    const outcome = await resumeRacing(async () => {
      const kept = await controller.setSessionVisibility('s-1', 'in_camera');
      expect(kept.metadata.visibilityPendingResume?.visibility).toBe(
        'in_camera'
      );
    });
    expect(outcome).toBe('resumed');
    expect(starts()[0]!.payload.visibility).toBe('public');
    // Once for the live broadcast, and once more after the resume.
    const sent = device.commands.map((c) => c.action);
    expect(sent[0]).toBe('start_session');
    expect(sent.filter((a) => a === 'set_visibility')).toHaveLength(2);
    const s = (await sessions.getById('s-1'))!;
    expect(s.metadata.visibility?.current).toBe('in_camera');
    expect(s.metadata.visibilityPendingResume).toBeUndefined();
  });

  it('the switch sent right after a resume fails: CRITICAL bb:visibility-not-applied, the pending switch is kept, a mismatch is flagged and stays flagged', async () => {
    await makeSession('s-1', { metadata: { title: 'Council' } });
    device.held = 's-1';
    const real = device.execute.bind(device);
    commandService.executeCommand.mockImplementation(async (req: any) =>
      req.action === 'set_visibility'
        ? { success: false, error: 'Command timeout' }
        : real(req)
    );
    const outcome = await resumeRacing(() =>
      controller.setSessionVisibility('s-1', 'in_camera')
    );
    expect(outcome).toBe('resumed');
    expect(starts()).toHaveLength(1);
    const raw = await db
      .getAdapter()
      .query<any>(
        `SELECT dedupe_key, severity, title FROM operator_notifications WHERE dedupe_key = ?`,
        ['bb:visibility-not-applied:s-1']
      );
    expect(raw).toHaveLength(1);
    expect(raw[0].severity).toBe('critical');
    expect(raw[0].title).toMatch(/NOT applied/);
    expect(raw[0].title).toMatch(/may be public/i);
    let s = (await sessions.getById('s-1'))!;
    expect(s.metadata.visibility?.current ?? 'public').toBe('public');
    expect(s.metadata.visibilityPendingResume?.visibility).toBe('in_camera');
    expect(s.metadata.visibilityMismatch?.deviceReports).toBe('public');
    // the device keeps reporting public: the reconcile path keeps the flag
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) {
      await controller.reconcileWithDeviceReport(
        DEVICE,
        { sessionId: 's-1', state: 'capturing', visibility: 'public' },
        t0 + i * 30_000
      );
    }
    s = (await sessions.getById('s-1'))!;
    expect(s.metadata.visibilityMismatch?.deviceReports).toBe('public');
    expect(s.metadata.visibilityPendingResume?.visibility).toBe('in_camera');
    // the operator switches again and the device confirms: all cleared
    commandService.executeCommand.mockImplementation(async (req: any) =>
      real(req)
    );
    await controller.setSessionVisibility('s-1', 'in_camera');
    s = (await sessions.getById('s-1'))!;
    expect(s.metadata.visibility?.current).toBe('in_camera');
    expect(s.metadata.visibilityPendingResume).toBeUndefined();
    expect(s.metadata.visibilityMismatch).toBeUndefined();
  });

  it('not held: ERR_SESSION_NOT_ACTIVE on a switch still means the recording is lost (unchanged)', async () => {
    await makeSession('s-1');
    commandService.executeCommand.mockImplementationOnce(async () => ({
      success: false,
      errorCode: 'ERR_SESSION_NOT_ACTIVE',
    }));
    await expect(
      controller.setSessionVisibility('s-1', 'in_camera')
    ).rejects.toThrow(/interrupted/i);
    expect((await sessions.getById('s-1'))!.status).toBe('failed');
  });

  // -- review L3: the resume's visibility fails closed ----------------------

  it.each([
    ['all public', {}, 'public', 'public'],
    [
      'record says in camera',
      { visibility: { current: 'in_camera' } },
      'public',
      'in_camera',
    ],
    [
      'an open mismatch is flagged',
      { visibilityMismatch: { deviceReports: 'public', since: 'x' } },
      'public',
      'in_camera',
    ],
    ['the held report says in camera', {}, 'in_camera', 'in_camera'],
    [
      'an operator switch to public made while held wins',
      {
        visibility: { current: 'in_camera' },
        visibilityPendingResume: { visibility: 'public', at: 'x' },
      },
      'in_camera',
      'public',
    ],
  ])('resume visibility: %s', async (_name, metadata, heldVis, expected) => {
    await makeSession('s-1', { metadata });
    device.held = 's-1';
    await controller.handleHeldSession(
      DEVICE,
      { ...heldPayload('s-1'), visibility: heldVis },
      { clientId: 'c' }
    );
    expect(starts()[0]!.payload.visibility).toBe(expected);
  });

  // -- review L2: the device resumed but the ack was lost -------------------

  it('ack lost but the device resumed: its capture.alert resumed raises the resumed alert and dismisses resume-failed', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    device.resumeAckLost = true;
    expect(
      await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
        clientId: 'c',
      })
    ).toBe('resume_failed');
    expect(await alertKeys()).toEqual([recordingResumeFailedKey('s-1')]);
    expect(
      await controller.noteDeviceResumed(DEVICE, 's-1', {
        detail: 'gap 95 s, part 2',
      })
    ).toBe(true);
    const rows = await alertRows();
    expect(rows.map((r) => [r.dedupe_key, r.status === 'dismissed'])).toEqual([
      [recordingResumeFailedKey('s-1'), true],
      [recordingResumedKey('s-1'), false],
    ]);
    const s = (await sessions.getById('s-1'))!;
    expect(s.metadata.resumes).toHaveLength(1);
    expect(s.metadata.resumes![0]!.gapSeconds).toBe(95);
    // the next status (capturing) does not resend the resume
    await report(Date.now() + 60_000);
    await controller.settleHeldSessions();
    expect(starts()).toHaveLength(1);
  });

  it('capture.alert resumed after an acked resume: nothing more (one resumed alert)', async () => {
    await makeSession('s-1');
    device.held = 's-1';
    await controller.handleHeldSession(DEVICE, heldPayload('s-1'), {
      clientId: 'c',
    });
    expect(
      await controller.noteDeviceResumed(DEVICE, 's-1', { detail: 'gap 5 s' })
    ).toBe(false);
    expect(await alertKeys()).toEqual([recordingResumedKey('s-1')]);
    expect((await sessions.getById('s-1'))!.metadata.resumes).toHaveLength(1);
  });

  it("capture.alert resumed for another device's or a stopped session is ignored", async () => {
    await makeSession('s-1', { status: 'stopping', stoppedAt: new Date() });
    expect(await controller.noteDeviceResumed(DEVICE, 's-1', {})).toBe(false);
    expect(await controller.noteDeviceResumed('dev-x', 's-1', {})).toBe(false);
    expect(await alertKeys()).toEqual([]);
  });
});
