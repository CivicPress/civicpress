/**
 * P0-E stop reconciliation (P0 contract section 7), platform side.
 *
 * Runs the real SessionController against a real SQLite database under
 * os.tmpdir() (broadcast tables from migration 001, the operator inbox from
 * core), the real connection tracker and the real OperatorNotifier. The
 * device is a small simulator behind the command service: it records one
 * session at a time, can lose a stop or answer a start late, and answers the
 * contract's error codes. Its status reports are fed to
 * reconcileWithDeviceReport as the device room handler does.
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
  STOP_RESEND_BACKOFF_MS,
  STOP_RESEND_MAX_MS,
  STUCK_STOPPING_MS,
  stopResendDelay,
} from '../services/session-controller.js';
import {
  BroadcastBoxAlerts,
  stuckStoppingKey,
} from '../services/operator-alerts.js';
import {
  withSessionLock,
  sessionLocksHeld,
} from '../services/session-metadata-lock.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const FLAGS = { outbox: 1, cmd_dedupe: 1, capture_alert: 1 };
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
  commands: Array<{ action: string; sessionId?: string }> = [];

  async execute(req: { action: string; payload: any }) {
    const sessionId = req.payload?.sessionId;
    this.commands.push({ action: req.action, sessionId });
    if (this.transportError) throw this.transportError;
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

describe('stop reconciliation (P0 contract section 7)', () => {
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

  /** One status report from the simulated device, then settle re-sends. */
  async function report(now: number) {
    await controller.reconcileWithDeviceReport(
      DEVICE,
      {
        sessionId: device.capturing,
        state: device.capturing ? 'capturing' : 'idle',
        uploadsPending: 0,
      },
      now
    );
    await controller.settleStopResends();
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
    dir = mkdtempSync(join(tmpdir(), 'bb-stop-reconcile-'));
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

  it('backoff: 30 s, 60 s, 120 s, then capped at 5 min', () => {
    expect(STOP_RESEND_BACKOFF_MS).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect([0, 1, 2, 3, 4, 9].map(stopResendDelay)).toEqual([
      30_000,
      60_000,
      120_000,
      240_000,
      STOP_RESEND_MAX_MS,
      STOP_RESEND_MAX_MS,
    ]);
  });

  it('fault: the stop is lost — the server re-sends after 30 s and the recording stops', async () => {
    await makeSession('s-a');
    device.capturing = 's-a';
    device.loseStops = 1;

    const stopped = await controller.stopSession('s-a');
    expect(stopped.status).toBe('stopping');
    expect(device.capturing).toBe('s-a'); // the stop never arrived
    const t0 = (await sessions.getById('s-a'))!.stoppedAt!.getTime();

    await report(t0 + 10_000); // too early for the first re-send
    expect(device.stops()).toHaveLength(1);

    await report(t0 + 31_000);
    expect(device.stops()).toHaveLength(2);
    expect(device.capturing).toBeNull(); // the re-send stopped it

    // The device now reports idle: nothing more is sent, ever.
    for (let t = 61_000; t <= 20 * 60_000; t += 30_000) await report(t0 + t);
    expect(device.stops()).toHaveLength(2);

    const s = (await sessions.getById('s-a'))!;
    expect(s.status).toBe('stopping'); // still waits for the upload
    expect(s.metadata.stopResend).toMatchObject({
      count: 1,
      lastResult: 'acknowledged',
    });
    const logged = await events.list?.({ deviceId: DEVICE });
    if (logged) {
      expect(
        logged.some((e: any) => e.eventType === 'session.stop_resent')
      ).toBe(true);
    }
  });

  describe('a stop the box has not acknowledged', () => {
    const NOTICE = 'bb:stop-not-received:s-n';
    const open = async () =>
      (await inbox())
        .filter((n) => n.status !== 'dismissed')
        .map((n) => n.dedupeKey);
    /** Stop pressed while the link is down. Returns when. */
    const pressedWithoutLink = async () => {
      await makeSession('s-n');
      device.capturing = 's-n';
      device.loseStops = 1;
      await tracker.unregisterConnection(DEVICE, 'client-1');
      deviceRow.capabilities = { protocol: FLAGS };
      await controller.stopSession('s-n');
      return (await sessions.getById('s-n'))!.stoppedAt!.getTime();
    };
    const reconnect = async (clientId: string) => {
      await tracker.registerConnection(DEVICE, clientId, 'local');
      tracker.setProtocol(DEVICE, FLAGS);
    };

    it('is sent on the first report of a new connection', async () => {
      const t0 = await pressedWithoutLink();
      await reconnect('client-2');
      await report(t0 + 3_000);
      expect(device.stops()).toHaveLength(2);
      expect(device.capturing).toBeNull();
      await report(t0 + 6_000);
      expect(device.stops()).toHaveLength(2);
    });

    it('also after a restart of CivicPress', async () => {
      const t0 = await pressedWithoutLink();
      (controller as any).stopResends.clear();
      await reconnect('client-2');
      await report(t0 + 3_000);
      expect(device.capturing).toBeNull();
    });

    it('lost again: once per connection, otherwise on the backoff', async () => {
      const t0 = await pressedWithoutLink();
      device.loseStops = 1000;
      await reconnect('client-2');
      const sentAt: number[] = [];
      for (let t = 1_000; t <= 100_000; t += 1_000) {
        if (t === 50_000) await reconnect('client-3');
        const before = device.stops().length;
        await report(t0 + t);
        if (device.stops().length > before) sentAt.push(t);
      }
      expect(sentAt).toEqual([1_000, 50_000]);
    });

    it('an acknowledged one waits for the backoff on a new connection too', async () => {
      await makeSession('s-n');
      device.capturing = 's-n';
      await controller.stopSession('s-n');
      expect(await open()).toEqual([]);
      device.capturing = 's-n'; // its report crossed the stop
      const t0 = (await sessions.getById('s-n'))!.stoppedAt!.getTime();
      await reconnect('client-2');
      await report(t0 + 3_000);
      expect(device.stops()).toHaveLength(1);
    });

    it('is not sent when the box records another session', async () => {
      const t0 = await pressedWithoutLink();
      await makeSession('s-other');
      device.capturing = 's-other';
      await reconnect('client-2');
      for (let t = 0; t <= 120_000; t += 30_000) await report(t0 + t);
      expect(device.stops()).toHaveLength(1);
      expect(device.capturing).toBe('s-other');
    });

    it('says so to the operator until the box has stopped', async () => {
      const t0 = await pressedWithoutLink();
      const [row] = await inbox();
      expect(row).toMatchObject({
        dedupeKey: NOTICE,
        severity: 'warning',
        title:
          'The box has not received the stop; it is still recording: Meeting s-n',
      });
      await reconnect('client-2');
      device.loseStops = 1;
      await report(t0 + 3_000);
      expect(await open()).toEqual([NOTICE]);
      await report(t0 + 120_000);
      expect(device.capturing).toBeNull();
      expect(await open()).toEqual([]);
    });

    it('stopped some other way: the notice goes with the next report', async () => {
      const t0 = await pressedWithoutLink();
      device.capturing = null;
      await reconnect('client-2');
      await report(t0 + 3_000);
      expect(device.stops()).toHaveLength(1);
      expect(await open()).toEqual([]);
    });

    it('the recording arrived: the notice goes with it', async () => {
      await pressedWithoutLink();
      await controller.handleSessionComplete('s-n');
      expect(await open()).toEqual([]);
    });
  });

  it('keeps re-sending on the backoff while the device keeps capturing', async () => {
    await makeSession('s-b');
    device.capturing = 's-b';
    device.loseStops = 1000; // nothing gets through
    await controller.stopSession('s-b');
    const t0 = (await sessions.getById('s-b'))!.stoppedAt!.getTime();

    const sentAt: number[] = [];
    for (let t = 0; t <= 16 * 60_000; t += 5_000) {
      const before = device.stops().length;
      await report(t0 + t);
      if (device.stops().length > before) sentAt.push(t);
    }
    // 30 s, +60, +120, +240, then every 300 s.
    expect(sentAt).toEqual([30_000, 90_000, 210_000, 450_000, 750_000]);
  });

  it('a Stop press on a stopping session re-sends stop at once', async () => {
    await makeSession('s-c');
    device.capturing = 's-c';
    device.loseStops = 1;
    await controller.stopSession('s-c');
    expect(device.capturing).toBe('s-c');

    const again = await controller.stopSession('s-c');
    expect(again.status).toBe('stopping');
    expect(device.stops()).toHaveLength(2);
    expect(device.capturing).toBeNull();
  });

  it('a stop for session A is never re-sent while the device records session B', async () => {
    await makeSession('s-a', { status: 'stopping', stoppedAt: new Date() });
    await makeSession('s-b');
    device.capturing = 's-b';
    const t0 = Date.now();
    for (let t = 0; t <= 10 * 60_000; t += 30_000) await report(t0 + t);
    expect(device.stops()).toHaveLength(0);
  });

  it('a device answering ERR_SESSION_MISMATCH changes nothing on the server', async () => {
    await makeSession('s-a', {
      status: 'stopping',
      stoppedAt: new Date(Date.now() - 60_000),
    });
    // A stale view: the report says s-a, but by the time the stop lands the
    // device is on another session.
    commandService.executeCommand.mockImplementationOnce(async (req: any) => {
      device.commands.push({
        action: req.action,
        sessionId: req.payload?.sessionId,
      });
      return { success: false, errorCode: 'ERR_SESSION_MISMATCH' };
    });
    await controller.reconcileWithDeviceReport(
      DEVICE,
      { sessionId: 's-a', state: 'capturing', uploadsPending: 0 },
      Date.now()
    );
    await controller.settleStopResends();
    const s = (await sessions.getById('s-a'))!;
    expect(s.status).toBe('stopping');
    expect(s.metadata.stopResend?.lastResult).toBe('ERR_SESSION_MISMATCH');
  });

  it('legacy device (no cmd_dedupe): never a second stop, exactly as before', async () => {
    tracker.setProtocol(DEVICE, null);
    await makeSession('s-l');
    device.capturing = 's-l';
    device.loseStops = 1;
    await controller.stopSession('s-l');
    const t0 = Date.now();
    for (let t = 0; t <= 15 * 60_000; t += 30_000) await report(t0 + t);
    await controller.stopSession('s-l'); // the Stop press is idempotent
    expect(device.stops()).toHaveLength(1);
    expect(
      (await sessions.getById('s-l'))!.metadata.stopResend
    ).toBeUndefined();
  });

  it('a device that has not reported flags uses the ones stored on its row', async () => {
    tracker.setProtocol(DEVICE, null);
    // Not connected-with-flags: forget the live value entirely.
    (tracker as any).connections.get(DEVICE).protocol = undefined;
    deviceRow.capabilities = { protocol: FLAGS };
    await makeSession('s-r', {
      status: 'stopping',
      stoppedAt: new Date(Date.now() - 60_000),
    });
    device.capturing = 's-r';
    await report(Date.now());
    expect(device.stops()).toHaveLength(1);
  });

  it('fault: start ack arrives after the timeout — the failed session is adopted, then stops normally', async () => {
    device.lateStartAck = true;
    await expect(
      controller.startSession({
        deviceId: DEVICE,
        civicpressSessionId: 'rec-late',
      })
    ).rejects.toThrow(/timeout/);
    const [failed] = await sessions.list({ civicpressSessionId: 'rec-late' });
    expect(failed.status).toBe('failed');
    expect(device.capturing).toBe(failed.id); // the device IS recording

    await report(Date.now());
    const adopted = (await sessions.getById(failed.id))!;
    expect(adopted.status).toBe('recording');
    expect(adopted.metadata.adoptedAt).toBeTruthy();
    expect(adopted.startedAt).toBeTruthy();
    expect(tracker.getConnectionState(DEVICE)?.state.activeSessionId).toBe(
      failed.id
    );
    expect(device.stops()).toHaveLength(0);

    const stopped = await controller.stopSession(failed.id);
    expect(stopped.status).toBe('stopping');
    expect(device.capturing).toBeNull();
  });

  it('a failed session older than 6 h that the device still records is stopped, not adopted', async () => {
    await makeSession('s-old', {
      status: 'failed',
      startedAt: new Date(Date.now() - 7 * HOUR),
    });
    device.capturing = 's-old';
    await report(Date.now());
    expect((await sessions.getById('s-old'))!.status).toBe('failed');
    expect(device.stops()).toEqual([
      { action: 'stop_session', sessionId: 's-old' },
    ]);
    expect(device.capturing).toBeNull();
  });

  it('an abandoned session is never adopted back', async () => {
    await makeSession('s-ab', {
      status: 'failed',
      metadata: {
        abandoned: {
          at: new Date().toISOString(),
          by: 'op',
          previousStatus: 'stopping',
        },
      },
    });
    device.capturing = 's-ab';
    await report(Date.now());
    expect((await sessions.getById('s-ab'))!.status).toBe('failed');
    expect(device.stops()).toHaveLength(1);
  });

  it('legacy device: a failed session it reports active is left alone', async () => {
    tracker.setProtocol(DEVICE, null);
    await makeSession('s-lf', { status: 'failed' });
    device.capturing = 's-lf';
    await report(Date.now());
    expect((await sessions.getById('s-lf'))!.status).toBe('failed');
    expect(device.stops()).toHaveLength(0);
  });

  it('fault: the transport throws on a re-send — the report is still handled and the next one retries', async () => {
    await makeSession('s-t', {
      status: 'stopping',
      stoppedAt: new Date(Date.now() - 60_000),
    });
    device.capturing = 's-t';
    device.transportError = new Error('socket hang up');
    const now = Date.now();
    await expect(report(now)).resolves.toBeUndefined();
    expect((await sessions.getById('s-t'))!.metadata.stopResend).toMatchObject({
      count: 1,
      lastResult: 'socket hang up',
    });
    device.transportError = null;
    await report(now + 61_000);
    expect(device.capturing).toBeNull();
  });

  it('fault: recording the re-send fails (SQLITE_FULL) — nothing throws', async () => {
    await makeSession('s-f', {
      status: 'stopping',
      stoppedAt: new Date(Date.now() - 60_000),
    });
    device.capturing = 's-f';
    const real = sessions.update.bind(sessions);
    const spy = vi
      .spyOn(BroadcastSessionModel.prototype, 'update')
      .mockImplementation(async function (this: any, id: string, u: any) {
        if (u?.metadata?.stopResend) {
          throw Object.assign(new Error('database or disk is full'), {
            code: 'SQLITE_FULL',
          });
        }
        return real(id, u);
      });
    try {
      await expect(report(Date.now())).resolves.toBeUndefined();
      expect(device.capturing).toBeNull(); // the stop itself went out
    } finally {
      spy.mockRestore();
    }
  });

  it('race: a status report written while a stop re-send is recorded is not lost', async () => {
    // metadata is replaced whole. resendStop used to read the row, and a
    // `confirmed` report (RecordingStatusService, same row) landing before its
    // write was silently overwritten. Both now take one per-session lock.
    await makeSession('s-race', {
      status: 'stopping',
      stoppedAt: new Date(Date.now() - 60_000),
    });
    device.capturing = 's-race';
    device.loseStops = 1;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let armed = false;
    let hit!: () => void;
    const reached = new Promise<void>((r) => (hit = r));
    commandService.executeCommand.mockImplementation(async (req: any) => {
      const res = await device.execute(req);
      if (req.action === 'stop_session') armed = true;
      return res;
    });
    const realGet = sessions.getById.bind(sessions);
    const spy = vi
      .spyOn(BroadcastSessionModel.prototype, 'getById')
      .mockImplementation(async function (this: any, id: string) {
        const row = await realGet(id);
        if (armed && id === 's-race') {
          armed = false;
          hit();
          await gate; // hold the re-send between its read and its write
        }
        return row;
      });
    try {
      const reporting = report(Date.now());
      await reached;
      // The RecordingStatusService write path, through the same lock.
      const confirm = withSessionLock('s-race', async () => {
        const fresh = (await realGet('s-race'))!;
        await sessions.update('s-race', {
          metadata: {
            ...fresh.metadata,
            deviceRecording: { state: 'confirmed', confirmedAt: 'now' },
          },
        });
      });
      await new Promise((r) => setTimeout(r, 50));
      release();
      await Promise.all([reporting, confirm]);
    } finally {
      spy.mockRestore();
    }

    const meta = (await sessions.getById('s-race'))!.metadata;
    expect(meta.stopResend?.count).toBe(1);
    expect(meta.deviceRecording).toMatchObject({ state: 'confirmed' });
    expect(sessionLocksHeld()).toBe(0);
  });

  it('race: abandon and a concurrent marker write keep both fields', async () => {
    await makeSession('s-ab', {
      status: 'stopping',
      stoppedAt: new Date(Date.now() - 60_000),
    });
    const other = withSessionLock('s-ab', async () => {
      const fresh = (await sessions.getById('s-ab'))!;
      await new Promise((r) => setTimeout(r, 30));
      await sessions.update('s-ab', {
        metadata: { ...fresh.metadata, deviceUploadFailed: { at: 'x' } },
      });
    });
    const abandoned = controller.abandonSession('s-ab', 'clerk');
    await Promise.all([other, abandoned]);
    const s = (await sessions.getById('s-ab'))!;
    expect(s.status).toBe('failed');
    expect(s.metadata.abandoned).toBeTruthy();
    expect(s.metadata.deviceUploadFailed).toEqual({ at: 'x' });
  });

  // -- stuck `stopping` sweep -------------------------------------------------

  describe('stuck stopping sweep', () => {
    it('alerts once for a stopping session with no device report for 6 h', async () => {
      const stoppedAt = new Date(Date.now() - STUCK_STOPPING_MS - 60_000);
      await makeSession('s-stuck', { status: 'stopping', stoppedAt });

      expect(await controller.sweepStuckStopping()).toBe(1);
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      expect(rows[0].severity).toBe('warning');
      expect(rows[0].title).toMatch(/has not arrived/);
      const raw = await db
        .getAdapter()
        .query<any>(
          'SELECT dedupe_key FROM operator_notifications WHERE id = ?',
          [rows[0].id]
        );
      expect(raw[0].dedupe_key).toBe(stuckStoppingKey('s-stuck'));
      expect(
        (await sessions.getById('s-stuck'))!.metadata.stuckStoppingAlert
      ).toBeTruthy();

      // Dismissed or not, it is not raised again.
      await notifier.dismiss(rows[0].id);
      expect(await controller.sweepStuckStopping()).toBe(0);
      expect((await notifier.list()).total).toBe(1);
    });

    it('does not alert while the device keeps reporting the session', async () => {
      await makeSession('s-live', {
        status: 'stopping',
        stoppedAt: new Date(Date.now() - 7 * HOUR),
      });
      device.capturing = 's-live';
      device.loseStops = 1000;
      await report(Date.now() - HOUR); // reported an hour ago
      expect(await controller.sweepStuckStopping()).toBe(0);
    });

    it('counts an outbox report as a device report', async () => {
      await makeSession('s-ob', {
        status: 'stopping',
        stoppedAt: new Date(Date.now() - 7 * HOUR),
        metadata: {
          deviceRecording: {
            deviceSessionId: 's-ob',
            state: 'uploading',
            attempts: 3,
            lastError: '',
            nextAttemptAt: '',
            fileSize: 1,
            updatedAt: new Date().toISOString(),
            firstReportedAt: new Date().toISOString(),
            receivedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
          },
        },
      });
      expect(await controller.sweepStuckStopping()).toBe(0);
    });

    it('legacy devices are left out (contract section 7)', async () => {
      tracker.setProtocol(DEVICE, null);
      await makeSession('s-leg', {
        status: 'stopping',
        stoppedAt: new Date(Date.now() - 7 * HOUR),
      });
      expect(await controller.sweepStuckStopping()).toBe(0);
      expect(await inbox()).toHaveLength(0);
    });

    it('fault: the inbox write fails — no marker, the next sweep retries', async () => {
      await makeSession('s-retry', {
        status: 'stopping',
        stoppedAt: new Date(Date.now() - 7 * HOUR),
      });
      const spy = vi.spyOn(notifier, 'systemError').mockResolvedValueOnce(null);
      expect(await controller.sweepStuckStopping()).toBe(0);
      expect(
        (await sessions.getById('s-retry'))!.metadata.stuckStoppingAlert
      ).toBeUndefined();
      spy.mockRestore();
      expect(await controller.sweepStuckStopping()).toBe(1);
    });

    it('fault: listing sessions fails — the sweep returns 0 and does not throw', async () => {
      const spy = vi
        .spyOn(BroadcastSessionModel.prototype, 'list')
        .mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      try {
        await expect(controller.sweepStuckStopping()).resolves.toBe(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // -- abandon -------------------------------------------------------------------

  describe('abandonSession', () => {
    it('marks a stopping session failed, keeps everything else, and a late upload still completes it', async () => {
      await makeSession('s-x', {
        status: 'stopping',
        stoppedAt: new Date(Date.now() - 7 * HOUR),
        metadata: { title: 'Budget', recording: undefined },
      });
      const out = await controller.abandonSession('s-x', 'clerk-1');
      expect(out.status).toBe('failed');
      const s = (await sessions.getById('s-x'))!;
      expect(s.status).toBe('failed');
      expect(s.error).toMatch(/Abandoned/);
      expect(s.metadata.title).toBe('Budget');
      expect(s.metadata.abandoned).toMatchObject({
        by: 'clerk-1',
        previousStatus: 'stopping',
      });
      expect(device.commands).toHaveLength(0); // nothing sent to the device

      // The recording arrives after all: finalize completes the session.
      await controller.handleSessionComplete('s-x');
      expect((await sessions.getById('s-x'))!.status).toBe('complete');
    });

    it('refuses a session that is recording, complete or failed', async () => {
      for (const status of ['recording', 'complete', 'failed', 'pending']) {
        await makeSession(`s-${status}`, { status });
        await expect(
          controller.abandonSession(`s-${status}`, 'op')
        ).rejects.toThrow(/cannot be abandoned/);
      }
      await expect(controller.abandonSession('nope', 'op')).rejects.toThrow(
        /not found/
      );
    });
  });
  // P1 contract section 8: ERR_SESSION_NOT_ACTIVE for the session being
  // stopped, from a cmd_dedupe device, means it already stopped.
  describe('stop ack ERR_SESSION_NOT_ACTIVE (P1 section 8)', () => {
    it('cmd_dedupe device: treated as a successful stop (stopping, on to the upload path)', async () => {
      await makeSession('s-done');
      device.capturing = null; // it stopped already; the first ack was lost

      const out = await controller.stopSession('s-done');
      expect(out.status).toBe('stopping');
      const s = (await sessions.getById('s-done'))!;
      expect(s.status).toBe('stopping');
      expect(s.error ?? null).toBeNull();
      expect(s.stoppedAt).toBeInstanceOf(Date);

      // The upload then completes the session, as for any stop.
      await controller.handleSessionComplete('s-done');
      expect((await sessions.getById('s-done'))!.status).toBe('complete');
    });

    it('the upload finalizes while the retried stop waits for its ack → the session stays complete', async () => {
      await makeSession('s-race');
      device.capturing = null;
      const realExecute =
        commandService.executeCommand.getMockImplementation()!;
      commandService.executeCommand.mockImplementationOnce(async (req: any) => {
        // During the round-trip the recording is delivered.
        await controller.handleSessionComplete('s-race');
        return realExecute(req);
      });

      const out = await controller.stopSession('s-race');
      expect(out.status).toBe('complete');
      expect((await sessions.getById('s-race'))!.status).toBe('complete');
    });

    it('legacy device: the session is still marked interrupted (failed), as before', async () => {
      tracker.setProtocol(DEVICE, null);
      await makeSession('s-legacy');
      device.capturing = null;

      await controller.stopSession('s-legacy');
      expect((await sessions.getById('s-legacy'))!.status).toBe('failed');
    });
  });
});
