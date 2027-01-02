/**
 * Switches between public and in camera with a device that numbers them and
 * says what it records: the choice to record privately, the proof of
 * recording, switches made on the device, and closings that never arrived.
 * Real SessionController, inbox and SQLite (under os.tmpdir()); the device is
 * simulated behind the command service.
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
  CLOSE_PROOF_MS,
  RETURN_PROOF_MS,
} from '../services/session-controller.js';
import { BroadcastBoxAlerts } from '../services/operator-alerts.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;
const DEVICE = 'dev-1';
const ID = 's-1';
const MIN = 60_000;

/** The box's side of the contract. */
class Box {
  seq = 0;
  visibility: 'public' | 'in_camera' = 'public';
  by: 'civicpress' | 'box' | null = null;
  switchedAt = Date.now();
  recordPrivate = false;
  recording = 'on';
  held = false;
  streaming = false;
  /** Commands are lost; or executed, with the ack lost. */
  offline = false;
  ackLost = false;
  /** An older box: no switch, no recording. */
  older = false;
  refuse: { code: string; details?: unknown } | null = null;
  commands: any[] = [];

  switchTo(
    visibility: 'public' | 'in_camera',
    by: 'civicpress' | 'box',
    at = Date.now(),
    recordPrivate = false
  ) {
    if (visibility !== this.visibility) {
      this.seq++;
      this.by = by;
      this.switchedAt = at;
      this.visibility = visibility;
      this.recordPrivate = visibility === 'in_camera' && recordPrivate;
    } else if (!recordPrivate) {
      this.recordPrivate = false;
    }
    this.recording =
      visibility === 'public'
        ? 'starting'
        : this.recordPrivate
          ? 'private'
          : 'off';
  }

  switch(now = Date.now()) {
    return {
      seq: this.seq,
      visibility: this.visibility,
      by: this.by,
      age_s: Math.max(0, (now - this.switchedAt) / 1000),
    };
  }

  async execute(req: any) {
    this.commands.push({ action: req.action, payload: req.payload });
    if (this.offline) return { success: false, error: 'Command timeout' };
    if (this.refuse) {
      const { code, details } = this.refuse;
      this.refuse = null;
      return { success: false, errorCode: code, errorDetails: details };
    }
    const p = req.payload;
    if (req.action === 'start_session' && !this.held) {
      return { success: false, errorCode: 'ERR_NOTHING_TO_RESUME' };
    }
    if (req.action === 'set_visibility' || req.action === 'start_session') {
      if (p.visibility === 'public' && this.visibility === 'in_camera') {
        if (this.by === 'box' && !(p.after_seq >= this.seq)) {
          return {
            success: false,
            errorCode: 'ERR_CLOSED_ON_BOX',
            errorDetails: { switch: this.switch() },
          };
        }
      }
      this.switchTo(p.visibility, 'civicpress', Date.now(), p.record_private);
      if (req.action === 'start_session') {
        this.held = false;
        this.seq = Math.max(this.seq, p.after_seq ?? 0);
      } else if (this.held) this.recording = 'off';
    }
    if (req.action === 'stream.stop') this.streaming = false;
    if (this.ackLost) return { success: false, error: 'Command timeout' };
    return {
      success: true,
      ack: {
        timestamp: new Date().toISOString(),
        payload: this.older
          ? { status: 'ok' }
          : {
              status: 'ok',
              recording: this.recording,
              record_private: this.recordPrivate,
              switch_seq: this.seq,
            },
      },
    };
  }

  sent(action: string) {
    return this.commands
      .filter((c) => c.action === action)
      .map((c) => c.payload);
  }
}

describe('switches of a device that numbers them', () => {
  let dir: string;
  let db: DatabaseService;
  let sessions: BroadcastSessionModel;
  let notifier: OperatorNotifier;
  let tracker: DeviceConnectionTracker;
  let controllers: SessionController[];
  let controller: SessionController;
  let box: Box;

  const deviceManager = {
    getDevice: vi.fn(async () => ({
      id: DEVICE,
      deviceUuid: `uuid-${DEVICE}`,
      status: 'active',
      capabilities: { protocol: { resume_capture: 1, closed_recording: 1 } },
    })),
    getDeviceByUuid: vi.fn(async () => null),
    updateLastSeen: vi.fn(),
    activateDevice: vi.fn(),
  } as any;

  function boot(): void {
    controllers.forEach((c) => c.stopBroadcastWatch());
    controller = new SessionController(
      deviceManager,
      tracker,
      null,
      { createCommand: vi.fn(() => ({})) } as any,
      { getRecord: vi.fn(async (id: string) => ({ id })) } as any,
      db,
      logger,
      { executeCommand: (req: any) => box.execute(req) } as any,
      new BroadcastBoxAlerts(() => notifier)
    );
    controllers.push(controller);
  }

  /** The box's status report, as the room handler passes it on. */
  async function report(
    now = Date.now(),
    { clientId = 'c1', madeAt = now, snapshot = {} as object } = {}
  ) {
    const block = {
      session_id: ID,
      visibility: box.visibility,
      state: box.held ? 'held' : 'capturing',
      ...(box.older
        ? {}
        : {
            recording: box.held ? 'off' : box.recording,
            record_private: box.recordPrivate,
            switch: box.switch(now),
          }),
      ...snapshot,
    };
    if (box.held) {
      await controller.handleHeldSession(DEVICE, block, { clientId, now });
    }
    const running = !box.held;
    await controller.reconcileWithDeviceReport(
      DEVICE,
      {
        sessionId: running ? ID : null,
        visibility: running ? (block as any).visibility : null,
        state: running ? 'capturing' : 'idle',
        streaming: box.streaming,
        reportedAtMs: madeAt,
        heldSessionId: running ? null : ID,
        session: running ? block : {},
        held: running ? null : block,
        clientId,
      },
      now
    );
  }
  const meta = async () => (await sessions.getById(ID))!.metadata;
  const put = async (patch: object) =>
    sessions.update(ID, { metadata: { ...(await meta()), ...patch } as any });
  const inbox = async () =>
    (await notifier.list()).notifications
      .filter((n: any) => n.status !== 'dismissed')
      .map((n: any) => n.dedupeKey as string);
  const title = async (part: string) =>
    (await notifier.list()).notifications.find((n: any) =>
      n.dedupeKey.includes(part)
    )?.title;
  const close = (recordPrivate = false) =>
    controller.setSessionVisibility(ID, 'in_camera', 7, { recordPrivate });
  const open = (options = {}) =>
    controller.setSessionVisibility(ID, 'public', 7, options);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-box-switch-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    const sql = readFileSync(
      join(__dirname, '../storage/migrations/001_initial_schema.sql'),
      'utf-8'
    ).replace(/--.*$/gm, '');
    for (const stmt of sql.split(';')) {
      if (stmt.trim()) await db.getAdapter().execute(stmt);
    }
    await db
      .getAdapter()
      .execute(
        `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, ?, ?, 'active', '{}')`,
        [DEVICE, `uuid-${DEVICE}`, 'Chamber box']
      );
    sessions = new BroadcastSessionModel(db, logger);
    notifier = new OperatorNotifier(db);
    tracker = new DeviceConnectionTracker(
      deviceManager,
      new DeviceEventModel(db, logger),
      logger
    );
    await tracker.registerConnection(DEVICE, 'c1', 'local');
    await sessions.create({
      id: ID,
      deviceId: DEVICE,
      civicpressSessionId: 'rec-1',
      status: 'recording',
      startedAt: new Date(Date.now() - 10 * MIN),
      metadata: { title: 'Council' },
    });
    controllers = [];
    box = new Box();
    boot();
  });

  afterEach(async () => {
    vi.useRealTimers();
    controllers.forEach((c) => c.stopBroadcastWatch());
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The agent restarted: it holds the session and reconnects. */
  const restart = () => {
    box.held = true;
    return { clientId: `c-${Math.random()}` };
  };
  const resumed = async (now = Date.now()) => {
    await report(now, restart());
    await controller.settleHeldSessions();
    return box.sent('start_session').at(-1);
  };

  describe('the choice', () => {
    it('is sent with the closing, and the session id always', async () => {
      await close();
      expect(box.sent('set_visibility')).toEqual([
        { sessionId: ID, visibility: 'in_camera', record_private: false },
      ]);
      const m = await meta();
      expect(m).toMatchObject({
        switchSeq: 1,
        visibility: { current: 'in_camera', recordPrivate: false },
        recordingState: { reported: 'off', expected: 'off' },
      });
      expect(m.visibility!.transitions).toHaveLength(1);

      await open();
      expect(box.sent('set_visibility')[1]).toEqual({
        sessionId: ID,
        visibility: 'public',
        after_seq: 1,
      });
      expect((await meta()).visibility).not.toHaveProperty('recordPrivate');
    });

    it('goes with a closing kept for a resume, and with the end of its broadcast', async () => {
      restart();
      box.offline = true;
      await report();
      box.offline = false;
      await close(true);
      await vi.waitFor(() =>
        expect(box.sent('set_visibility')).toEqual([
          { sessionId: ID, visibility: 'in_camera', record_private: true },
        ])
      );
      await report(Date.now() + MIN);
      await controller.settleHeldSessions();
      expect(box.sent('start_session').at(-1)).toMatchObject({
        visibility: 'in_camera',
        record_private: true,
      });
    });

    it('private, return, restart, close without recording: nothing is recorded privately', async () => {
      await close(true);
      expect((await meta()).recordingState?.expected).toBe('private');
      expect(await resumed()).toMatchObject({ record_private: true });
      await open();
      expect(await resumed()).toMatchObject({
        visibility: 'public',
        after_seq: 2,
      });
      expect(box.sent('start_session').at(-1)).not.toHaveProperty(
        'record_private'
      );
      await close();
      expect(box.sent('set_visibility').at(-1).record_private).toBe(false);
      expect(await resumed()).toMatchObject({
        visibility: 'in_camera',
        record_private: false,
      });
    });

    it('pressed again without recording: the latest press counts', async () => {
      await close(true);
      box.offline = true;
      await close(false).catch(() => {});
      box.offline = false;
      // The box is closed already, still recording: the choice is sent again.
      await report();
      await vi.waitFor(() => expect(box.recordPrivate).toBe(false));
      expect((await meta()).visibility?.recordPrivate).toBe(false);
    });

    it('an older box is never said not to record', async () => {
      box.older = true;
      await close();
      const m = await meta();
      expect(m.visibility).not.toHaveProperty('recordPrivate');
      expect(m.visibility!.transitions[0]).not.toHaveProperty('recordPrivate');
      expect(m).not.toHaveProperty('recordingState');
    });
  });

  describe('a return to public', () => {
    it('confirmed from a page older than the closure: nothing is sent', async () => {
      await report();
      await close();
      const sent = box.commands.length;
      await expect(open({ afterSeq: 0 })).rejects.toMatchObject({
        code: 'ERR_STATE_CHANGED',
      });
      expect(box.commands).toHaveLength(sent);
      expect((await meta()).visibility?.current).toBe('in_camera');
    });

    it('refused because of a missing input: still closed, and the next one sends the choice', async () => {
      await put({ sourceOverride: { audio: 'mic-2' } });
      await close();
      box.refuse = {
        code: 'ERR_SOURCE_MISSING',
        details: { missing: [{ kind: 'video' }], available: {} },
      };
      await expect(open()).rejects.toMatchObject({
        code: 'ERR_SOURCE_MISSING',
        details: { missing: [{ kind: 'video' }] },
      });
      expect((await meta()).visibility?.current).toBe('in_camera');
      await open({ sourceOverride: { video: 'cam-2' } });
      expect(box.sent('set_visibility').at(-1).source_override).toEqual({
        audio: 'mic-2',
        video: 'cam-2',
      });
      expect((await meta()).sourceOverride).toEqual({
        audio: 'mic-2',
        video: 'cam-2',
      });
    });

    it('overtaken by a closing: refused, closed', async () => {
      await close();
      box.refuse = { code: 'ERR_SUPERSEDED' };
      await expect(open()).rejects.toMatchObject({ code: 'ERR_SUPERSEDED' });
      expect((await meta()).visibility?.current).toBe('in_camera');
      expect((await sessions.getById(ID))!.status).toBe('recording');
    });

    it('closed on the box in between: refused, and a resume stays closed', async () => {
      await report();
      box.switchTo('in_camera', 'box');
      await expect(open()).rejects.toMatchObject({
        code: 'ERR_CLOSED_ON_BOX',
        details: { switch: { seq: 1, by: 'box' } },
      });
      expect(await meta()).toMatchObject({
        switchSeq: 1,
        visibility: { current: 'in_camera' },
      });
      await report();
      expect((await meta()).visibility).toMatchObject({ recordPrivate: false });
      expect(await resumed()).toMatchObject({ visibility: 'in_camera' });
    });

    it('kept for a resume, then closed on the box: the retry resumes closed', async () => {
      await close();
      restart();
      box.offline = true;
      await report(Date.now(), { clientId: 'c2' });
      await open();
      expect((await meta()).visibilityPendingResume).toMatchObject({
        visibility: 'public',
        seenSeq: 1,
      });
      // Returned and closed again on the box; CivicPress has not heard yet.
      box.offline = false;
      box.seq = 3;
      box.by = 'box';
      const now = Date.now();
      await report(now + MIN, {
        clientId: 'c2',
        snapshot: {
          switch: {
            seq: 1,
            visibility: 'in_camera',
            by: 'civicpress',
            age_s: 9,
          },
        },
      });
      await controller.settleHeldSessions();
      expect(box.sent('start_session').at(-1)).toMatchObject({
        visibility: 'public',
        after_seq: 1,
      });
      expect(box.held).toBe(true);
      expect((await meta()).visibilityPendingResume).toBeUndefined();
      await report(now + 3 * MIN, { clientId: 'c2' });
      await controller.settleHeldSessions();
      expect(box.sent('start_session').at(-1)).toMatchObject({
        visibility: 'in_camera',
        record_private: false,
      });
      expect(box).toMatchObject({ held: false, visibility: 'in_camera' });
    });
  });

  describe('proof of recording', () => {
    const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    it('after a return: starting until the box says on, which ends the alert', async () => {
      await close();
      await open();
      expect((await meta()).recordingState).toMatchObject({
        reported: 'starting',
        expected: 'on',
      });
      await later(RETURN_PROOF_MS - 1000);
      await report();
      expect(await inbox()).toEqual([]);
      await later(1500);
      await vi.waitFor(async () => expect(await inbox()).toHaveLength(1));
      expect((await inbox())[0]).toMatch(/^bb:recording-not-as-asked:s-1:/);
      expect(await title('not-as-asked')).toBe(
        'The session is public, but nothing is being recorded: Council'
      );
      await vi.waitFor(async () =>
        expect((await meta()).recordingState?.alertedAt).toBeDefined()
      );
      box.recording = 'on';
      await report();
      await vi.waitFor(async () => expect(await inbox()).toEqual([]));
      const state = (await meta()).recordingState!;
      expect(state.reported).toBe('on');
      expect(state).not.toHaveProperty('alertedAt');
    });

    it('without a report since, the alert says that nothing is known, also after a server restart', async () => {
      await close();
      await open();
      boot();
      vi.setSystemTime(Date.now() + RETURN_PROOF_MS);
      await controller.restoreRecordingWatches();
      await later(10);
      await vi.waitFor(async () => expect(await inbox()).toHaveLength(1));
      expect(await title('not-as-asked')).toBe(
        'CivicPress cannot confirm that recording has started: Council'
      );
      await vi.waitFor(async () =>
        expect((await meta()).recordingState?.alertedAt).toBeDefined()
      );
      // Told once.
      boot();
      expect(await controller.restoreRecordingWatches()).toBe(0);
      // For the live page: nothing was heard, until a report comes.
      expect((await meta()).recordingState?.unheard).toBe(true);
      await report();
      const { recordingState } = await meta();
      expect(recordingState).toMatchObject({
        reported: 'starting',
        alertedAt: expect.any(String),
      });
      expect(recordingState).not.toHaveProperty('unheard');
    });

    it('the box reported "starting" and its link dropped: nothing is claimed', async () => {
      await close();
      await open();
      await later(500);
      await report();
      await tracker.unregisterConnection(DEVICE, 'c1');
      await later(RETURN_PROOF_MS + 1000);
      await vi.waitFor(async () => expect(await inbox()).toHaveLength(1));
      const [row] = (await notifier.list()).notifications as any[];
      expect(row.title).toBe(
        'CivicPress cannot confirm that recording has started: Council'
      );
      expect(row.body).toMatch(/last reported "starting".*lost contact/);
    });

    it('a closing is proven only by off, in a report that is not older', async () => {
      const execute = box.execute.bind(box);
      box.execute = async (req) => {
        const r: any = await execute(req);
        r.ack.payload.recording = 'stopping';
        return r;
      };
      await close();
      await report(Date.now(), { madeAt: Date.now() - 1000 }); // before the ack
      await later(10);
      await report(Date.now(), {
        snapshot: {
          recording: 'off',
          switch: { ...box.switch(), seq: 0, visibility: 'public' },
        },
      });
      expect((await meta()).recordingState?.reported).toBe('stopping');
      await later(CLOSE_PROOF_MS);
      await vi.waitFor(async () => expect(await inbox()).toHaveLength(1));
      expect(await title('not-as-asked')).toMatch(
        /^CivicPress cannot confirm that recording has stopped/
      );
      await vi.waitFor(async () =>
        expect((await meta()).recordingState?.alertedAt).toBeDefined()
      );
      await report();
      await vi.waitFor(async () => expect(await inbox()).toEqual([]));
    });
  });

  describe("the box's clock is set back after its answer", () => {
    const BACK = 10 * MIN;
    beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
    const state = async () => (await meta()).recordingState!;
    /** A report `ms` later, by a clock that is behind. */
    const saysLater = async (
      ms: number,
      recording: string,
      clientId = 'c1'
    ) => {
      box.recording = recording;
      vi.setSystemTime(Date.now() + ms);
      await report(Date.now(), { clientId, madeAt: Date.now() - BACK });
    };

    it('a recording that begins or is lost is still seen', async () => {
      await close();
      await open();
      await saysLater(3500, 'on');
      expect(await state()).toMatchObject({ reported: 'on', expected: 'on' });
      await saysLater(20_000, 'starting');
      expect((await state()).reported).toBe('starting');
    });

    it('a report made before the answer and right behind it is not', async () => {
      await close();
      await open();
      await saysLater(500, 'on');
      expect((await state()).reported).toBe('starting');
      // On another connection it cannot be one.
      await saysLater(500, 'on', 'c2');
      expect((await state()).reported).toBe('on');
    });

    it('returned on the box after a power cut: followed, and recorded', async () => {
      await close();
      box.switchTo('public', 'box');
      await saysLater(500, 'on', 'c2');
      expect(await state()).toMatchObject({ reported: 'on', expected: 'on' });
    });

    it('a report by the earlier clock is no proof of a later switch', async () => {
      await close(true);
      vi.setSystemTime(Date.now() + 5000);
      await report(Date.now(), { madeAt: Date.now() + BACK });
      vi.setSystemTime(Date.now() + 5000);
      await close(false); // the same number: it was closed already
      expect(await state()).toMatchObject({ reported: 'off', expected: 'off' });
    });
  });

  describe('switches made on the box', () => {
    it('are followed at once, both ways, at the time they were made', async () => {
      await report();
      const t = Date.now();
      box.switchTo('in_camera', 'box', t - 5 * MIN, true);
      await report(t);
      expect((await meta()).visibility).toMatchObject({
        current: 'in_camera',
        changedAt: new Date(t - 5 * MIN).toISOString(),
        recordPrivate: true,
      });
      expect(await inbox()).toEqual([]);
      box.switchTo('public', 'box', t - 2 * MIN);
      await report(t + 1000);
      const m = await meta();
      expect(m.switchSeq).toBe(2);
      expect(m.visibility).toMatchObject({
        current: 'public',
        changedAt: new Date(t - 2 * MIN).toISOString(),
        by: 'box',
      });
      expect(m.visibility!.transitions.map((x) => x.visibility)).toEqual([
        'in_camera',
        'public',
      ]);
      expect(await inbox()).toEqual(['bb:returned-on-box:s-1:2']);
      const events = await db
        .getAdapter()
        .query(
          `SELECT event_data FROM broadcast_device_events WHERE event_type = 'session.visibility_changed'`
        );
      expect(events.map((e: any) => JSON.parse(e.event_data).source)).toEqual([
        'box',
        'box',
      ]);
    });

    it('a switch of ours reported before its ack is one switch', async () => {
      const execute = box.execute.bind(box);
      box.execute = async (req) => {
        const r = await execute(req);
        await report();
        return r;
      };
      await close();
      await open();
      expect((await meta()).visibility!.transitions).toHaveLength(2);
      expect((await meta()).unconfirmedCloses).toBeUndefined();
    });

    it.each(['known', 'never arrived'])(
      'closed (%s), returned on the box, which restarts before the link is back: resumes public',
      async (closing) => {
        await report();
        box.offline = closing !== 'known';
        await close().catch(() => {});
        box.offline = false;
        if (closing !== 'known') box.switchTo('in_camera', 'box');
        const back = Date.now() + 10 * MIN;
        box.switchTo('public', 'box', back);
        expect(await resumed(back + MIN)).toMatchObject({
          visibility: 'public',
          after_seq: 2,
        });
        const m = await meta();
        expect(m.visibility?.current).toBe('public');
        const press = m.unconfirmedCloses?.[0];
        expect(press?.until).toBe(
          closing === 'known' ? undefined : new Date(back).toISOString()
        );
      }
    );

    it('closed in the first report of a connection is closed, without a newer number', async () => {
      await close();
      await open();
      box.visibility = 'in_camera';
      await report(Date.now(), { clientId: 'c1' });
      expect((await meta()).visibility?.current).toBe('in_camera');
    });
  });

  describe('switches made without a link, and the session stopped since', () => {
    const START = Date.now();
    const stopped = async (switchAt: number, visibility: any) => {
      vi.useFakeTimers({ toFake: ['Date'], now: START });
      if (visibility === 'public') await close(true);
      box.offline = true;
      box.switchTo(visibility, 'box', START + switchAt * MIN);
      vi.setSystemTime(START + 40 * MIN);
      await controller.stopSession(ID);
      box.offline = false;
      vi.setSystemTime(START + 42 * MIN);
      await report(Date.now(), { clientId: 'c2' });
      await report(Date.now(), { clientId: 'c2' });
      const session = (await sessions.getById(ID))!;
      expect(session.status).toBe('stopping');
      return session.metadata!;
    };
    const at = (min: number) => new Date(START + min * MIN).toISOString();

    it.each(['public', 'in_camera'])('%s: taken over', async (visibility) => {
      const m = await stopped(5, visibility);
      expect(m.visibility!.current).toBe(visibility);
      const list = m.visibility!.transitions;
      expect(list).toHaveLength(visibility === 'public' ? 2 : 1);
      expect(list.at(-1)).toMatchObject({ visibility, at: at(5) });
      expect(await inbox()).toHaveLength(visibility === 'public' ? 1 : 0);
    });

    it('made after the stop: counts from the stop', async () => {
      const m = await stopped(41, 'public');
      expect(m.visibility!.changedAt).toBe(at(40));
    });
  });

  describe('a closing that never arrived', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
    const lost = async (recordPrivate = false) => {
      await report();
      box.offline = true;
      await expect(close(recordPrivate)).rejects.toThrow();
      box.offline = false;
      box.commands = [];
      const pressed = Date.parse((await meta()).unconfirmedCloses![0]!.at);
      // What is pressed next comes later: a return counts only after the press.
      vi.setSystemTime(pressed + 1000);
      return pressed;
    };

    it('is sent again within two minutes, with its choice; the press keeps its time', async () => {
      const pressed = await lost(true);
      await report(pressed + 100_000);
      await vi.waitFor(async () =>
        expect((await meta()).visibility?.current).toBe('in_camera')
      );
      expect(box.sent('set_visibility')).toEqual([
        { sessionId: ID, visibility: 'in_camera', record_private: true },
      ]);
      expect((await meta()).unconfirmedCloses).toEqual([
        expect.objectContaining({
          at: new Date(pressed).toISOString(),
          confirmedAt: expect.any(String),
        }),
      ]);
    });

    it('later: the broadcast is ended and a person is asked, once', async () => {
      const pressed = await lost();
      box.streaming = true;
      await report(pressed + 5 * MIN);
      await report(pressed + 6 * MIN);
      expect(box.commands.map((c) => c.action)).toEqual(['stream.stop']);
      expect(await inbox()).toEqual([
        `bb:close-never-arrived:s-1:${new Date(pressed).toISOString()}`,
      ]);
      const m = await meta();
      expect(m.unconfirmedCloses![0]!.until).toBeUndefined();
      expect(m.unconfirmedCloses![0]!.lostAlertedAt).toBeDefined();
    });

    it('is not sent once a return was asked for, which the next report confirms', async () => {
      const pressed = await lost();
      box.offline = true;
      await expect(open()).rejects.toThrow();
      box.offline = false;
      box.commands = [];
      expect((await meta()).unconfirmedCloses![0]!.returnAskedAt).toBeDefined();
      await report(pressed + 30_000);
      expect(box.commands).toEqual([]);
      const m = await meta();
      expect(m.unconfirmedCloses![0]!.until).toBe(
        new Date(pressed + 30_000).toISOString()
      );
      // Pressing close again starts over.
      vi.setSystemTime(pressed + 40_000);
      box.offline = true;
      await close().catch(() => {});
      expect((await meta()).unconfirmedCloses).toHaveLength(2);
    });

    it('is not sent while a return is on its way', async () => {
      await lost();
      const execute = box.execute.bind(box);
      box.execute = async (req) => {
        await report();
        return execute(req);
      };
      await open();
      expect(box.sent('set_visibility').map((p) => p.visibility)).toEqual([
        'public',
      ]);
      expect((await meta()).unconfirmedCloses![0]!.until).toBeDefined();
    });

    it('a held box resumes public when a return was asked for', async () => {
      await lost();
      box.offline = true;
      await open().catch(() => {});
      box.offline = false;
      expect(await resumed()).toMatchObject({ visibility: 'public' });
      expect((await meta()).unconfirmedCloses![0]!.until).toBeDefined();
    });

    it('a return on the box reported late does not end the press', async () => {
      const pressed = await lost();
      box.switchTo('in_camera', 'box', pressed - 3 * MIN);
      // Returned before the press; the delay makes it look later.
      box.switchTo('public', 'box', pressed + 20_000);
      await report(pressed + 5 * MIN);
      const m = await meta();
      expect(m.visibility?.current).toBe('public');
      expect(m.unconfirmedCloses![0]!.until).toBeUndefined();
      expect(await inbox()).toContain(
        `bb:close-never-arrived:s-1:${new Date(pressed).toISOString()}`
      );
    });

    it('a newer return on the box ends the press: nothing is sent', async () => {
      const pressed = await lost();
      box.switchTo('in_camera', 'box', pressed + 10_000);
      box.switchTo('public', 'box', pressed + 90_000);
      await report(pressed + 100_000);
      expect(box.commands).toEqual([]);
      expect((await meta()).unconfirmedCloses![0]!.until).toBe(
        new Date(pressed + 90_000).toISOString()
      );
    });
  });

  describe('a closing that never arrived, and switches made on the box since', () => {
    const SEC = 1000;
    let pressed: number;
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await report();
      box.offline = true;
      await expect(close()).rejects.toThrow();
      box.offline = false;
      box.commands = [];
      pressed = Date.parse((await meta()).unconfirmedCloses![0]!.at);
    });
    /** The link comes back `s` seconds after the press; the box reports. */
    const reconnected = async (s: number, options = {}) => {
      vi.setSystemTime(pressed + s * SEC);
      await tracker.registerConnection(DEVICE, 'c9', 'local');
      await report(pressed + (s + 0.2) * SEC, { clientId: 'c9', ...options });
    };
    const on = (visibility: 'public' | 'in_camera', s: number) =>
      box.switchTo(visibility, 'box', pressed + s * SEC);
    const until = async () => (await meta()).unconfirmedCloses![0]!.until;
    const at = (s: number) => new Date(pressed + s * SEC).toISOString();

    it('closed and returned within a minute: not closed again, and told', async () => {
      on('in_camera', 3);
      on('public', 13);
      await reconnected(20);
      await report(pressed + 60 * SEC, { clientId: 'c9' });
      expect(box.commands).toEqual([]);
      expect(box.visibility).toBe('public');
      expect(await until()).toBe(at(13));
      const rows = (await notifier.list()).notifications as any[];
      expect(rows.map((r) => r.dedupeKey)).toEqual([
        'bb:returned-on-box:s-1:2',
      ]);
      expect(rows[0].body).toContain(`pressed in CivicPress at ${at(0)}`);
    });

    it('several pairs: the last return ends the press', async () => {
      on('in_camera', 3);
      on('public', 8);
      on('in_camera', 15);
      on('public', 21);
      await reconnected(30);
      expect(box.commands).toEqual([]);
      expect(await until()).toBe(at(21));
    });

    it('closed on the box before the press and returned after it', async () => {
      on('in_camera', -20);
      on('public', 10);
      await reconnected(20);
      expect(box.commands).toEqual([]);
      expect(await until()).toBe(at(10));
    });

    it('closed and returned before the press: the press is newer, and is sent', async () => {
      on('in_camera', -60);
      on('public', -10);
      await reconnected(20);
      await vi.waitFor(() => expect(box.visibility).toBe('in_camera'));
      expect(await until()).toBeUndefined();
    });

    it('a report that may be late: not closed again, still hidden, and a person is asked', async () => {
      on('in_camera', -60);
      // Before the press too; the delay makes it look later.
      on('public', 13);
      await report(pressed + 20 * SEC);
      await report(pressed + 50 * SEC);
      expect(box.commands).toEqual([]);
      expect(await until()).toBeUndefined();
      expect(await inbox()).toContain(`bb:close-never-arrived:s-1:${at(0)}`);
      expect(await title('close-never')).toBe(
        'The box is public after Close was pressed: Council'
      );
    });

    it('a single return that may be older than the press: sent again as before', async () => {
      box.seq = 0;
      on('in_camera', -60);
      await put({
        unconfirmedCloses: [{ at: at(0), seenSeq: 1 }],
      });
      on('public', 13);
      await report(pressed + 20 * SEC);
      await vi.waitFor(() => expect(box.visibility).toBe('in_camera'));
      expect(await until()).toBeUndefined();
    });

    it('closed on the box, and the return pressed in CivicPress: public, nothing sent again', async () => {
      on('in_camera', 3);
      await reconnected(10);
      expect((await meta()).visibility?.current).toBe('in_camera');
      vi.setSystemTime(pressed + 13 * SEC);
      await open();
      await report(pressed + 20 * SEC, { clientId: 'c9' });
      expect(box.sent('set_visibility').map((p) => p.visibility)).toEqual([
        'public',
      ]);
      expect(await until()).toBe(at(13));
    });

    it('a closing kept for a resume is ended by them in the same way', async () => {
      const kept = {
        visibility: 'in_camera' as const,
        at: at(0),
        seenSeq: 0,
      };
      await put({
        unconfirmedCloses: undefined,
        visibilityPendingResume: kept,
      });
      on('in_camera', 3);
      on('public', 13);
      await reconnected(20);
      expect(box.commands).toEqual([]);
      const m = await meta();
      expect(m.visibilityPendingResume).toBeUndefined();
      expect(m.unconfirmedCloses![0]).toMatchObject({
        at: at(0),
        until: at(13),
      });
    });
  });

  describe('a return pressed while the box was being resumed closed', () => {
    /** The resume is carried out, but its answer is lost. */
    const resumedUnheard = async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await close();
      box.held = true;
      const execute = box.execute.bind(box);
      let answer!: (r: unknown) => void;
      box.execute = async (req) => {
        await execute(req);
        return new Promise((resolve) => (answer = resolve));
      };
      const attempt = controller.handleHeldSession(
        DEVICE,
        { session_id: ID, visibility: 'in_camera', switch: box.switch() },
        { clientId: 'c2' }
      );
      await vi.waitFor(() => expect(box.held).toBe(false));
      await open();
      box.execute = execute;
      answer({ success: false, error: 'Command timeout' });
      await attempt;
      await controller.settleHeldSessions();
      box.commands = [];
      expect((await meta()).visibilityPendingResume).toMatchObject({
        visibility: 'public',
        seenSeq: 1,
      });
      return Date.parse((await meta()).visibilityPendingResume!.at);
    };

    it('is sent once when the box reports that it runs closed', async () => {
      const pressed = await resumedUnheard();
      await report(pressed + 20_000, { clientId: 'c2' });
      await vi.waitFor(async () =>
        expect((await meta()).visibility?.current).toBe('public')
      );
      await report(pressed + 50_000, { clientId: 'c2' });
      expect(box.sent('set_visibility')).toEqual([
        { sessionId: ID, visibility: 'public', after_seq: 1 },
      ]);
      expect((await meta()).visibilityPendingResume).toBeUndefined();
    });

    it('fails again: a critical alert, and it is not repeated', async () => {
      const pressed = await resumedUnheard();
      box.offline = true;
      await report(pressed + 20_000, { clientId: 'c2' });
      await vi.waitFor(async () =>
        expect(await inbox()).toContain('bb:visibility-not-applied:s-1')
      );
      await report(pressed + 50_000, { clientId: 'c2' });
      expect(box.commands).toHaveLength(1);
      await notAppliedAndForgotten(pressed + 10 * MIN);
    });

    /** Shown until the next switch; a later restart does not open the room. */
    const notAppliedAndForgotten = async (later: number) => {
      box.offline = false;
      expect(await title('not-applied')).toBe(
        'Return to public was NOT applied after a device restart — the session is still closed: Council'
      );
      expect(await meta()).toMatchObject({
        visibilityMismatch: { returnNotApplied: true },
      });
      vi.setSystemTime(later);
      expect(await resumed(later)).toMatchObject({ visibility: 'in_camera' });
      expect(box.visibility).toBe('in_camera');
      const m = await meta();
      expect(m.visibility?.current).toBe('in_camera');
      expect(m.visibilityPendingResume).toBeUndefined();
      expect(m.visibilityMismatch?.returnNotApplied).toBe(true);
      await open();
      expect(await meta()).toMatchObject({ visibility: { current: 'public' } });
      expect((await meta()).visibilityMismatch).toBeUndefined();
    };

    it('too long ago: nothing is sent, a person is told', async () => {
      const pressed = await resumedUnheard();
      await report(pressed + 5 * MIN, { clientId: 'c2' });
      expect(box.commands).toEqual([]);
      expect(await inbox()).toContain('bb:visibility-not-applied:s-1');
      await report(pressed + 6 * MIN, { clientId: 'c2' });
      await notAppliedAndForgotten(pressed + 40 * MIN);
    });

    it('sent, and CivicPress stopped before the answer: not applied either', async () => {
      const pressed = await resumedUnheard();
      const kept = (await meta()).visibilityPendingResume!;
      await put({
        visibilityPendingResume: { ...kept, sentAt: kept.at },
      });
      boot();
      vi.setSystemTime(pressed + 10 * MIN);
      await resumed(pressed + 10 * MIN);
      await notAppliedAndForgotten(pressed + 20 * MIN);
    });

    it.each(['civicpress', 'box'] as const)(
      'it took effect (by %s) and the box restarted again: resumed in public',
      async (by) => {
        const pressed = await resumedUnheard();
        const kept = (await meta()).visibilityPendingResume!;
        await put({ visibilityPendingResume: { ...kept, sentAt: kept.at } });
        boot();
        box.switchTo('public', by, pressed + 5_000);
        vi.setSystemTime(pressed + 3 * MIN);
        expect(await resumed(pressed + 3 * MIN)).toMatchObject({
          visibility: 'public',
          after_seq: 2,
        });
        expect(box.visibility).toBe('public');
        const m = await meta();
        expect(m.visibility?.current).toBe('public');
        expect(m.visibilityPendingResume).toBeUndefined();
        expect(m.visibilityMismatch).toBeUndefined();
        expect(await inbox()).not.toContain('bb:visibility-not-applied:s-1');
      }
    );

    /** Sent and carried out, but the answer never comes; `fail` ends it. */
    const sentUnheard = async () => {
      const pressed = await resumedUnheard();
      const execute = box.execute.bind(box);
      let fail!: () => void;
      box.execute = async (req) => {
        await execute(req);
        return new Promise((resolve) => {
          fail = () => resolve({ success: false, error: 'Command timeout' });
        });
      };
      await report(pressed + 20_000, { clientId: 'c2' });
      await vi.waitFor(() => expect(box.visibility).toBe('public'));
      box.execute = execute;
      return { pressed, fail };
    };

    it('a report told of it before the command timed out: no alert', async () => {
      const { pressed, fail } = await sentUnheard();
      await report(pressed + 22_000, { clientId: 'c3' });
      const flag = vi.spyOn(controller as any, 'flagVisibilityNotApplied');
      fail();
      await vi.waitFor(() => expect(flag).toHaveBeenCalled());
      await flag.mock.results[0].value;
      expect(await inbox()).toEqual([]);
      const m = await meta();
      expect(m.visibility?.current).toBe('public');
      expect(m.visibilityMismatch).toBeUndefined();
    });

    it('the command timed out before the report: the alert is taken back', async () => {
      const { pressed, fail } = await sentUnheard();
      fail();
      await vi.waitFor(async () =>
        expect(await inbox()).toContain('bb:visibility-not-applied:s-1')
      );
      await report(pressed + 30_000, { clientId: 'c3' });
      expect(await inbox()).toEqual([]);
      const m = await meta();
      expect(m.visibility?.current).toBe('public');
      expect(m.visibilityMismatch).toBeUndefined();
    });

    it('closed again on the box since: nothing is sent', async () => {
      const pressed = await resumedUnheard();
      box.seq = 3;
      box.by = 'box';
      await report(pressed + 20_000, { clientId: 'c2' });
      expect(box.commands).toEqual([]);
      expect((await meta()).visibility?.current).toBe('in_camera');
    });
  });

  describe('after a restart of the box', () => {
    it('closed and not recorded: the notice says that nothing is recorded', async () => {
      await close();
      await resumed();
      const [row] = (await notifier.list()).notifications as any[];
      expect(row.title).toMatch(/still closed/);
      expect(row.body).toBe(
        'The box restarted. The session is still closed and nothing is being recorded.'
      );
    });

    it('returned on the box meanwhile: its own alert comes before the switch', async () => {
      await close();
      box.switchTo('public', 'box');
      await controller.noteDeviceResumed(DEVICE, ID, { detail: 'gap 9 s' });
      await report(Date.now(), { clientId: 'c2' });
      expect(await title('recording-resumed')).toBe(
        'Recording resumed after a device restart: Council'
      );
      expect((await meta()).visibility?.current).toBe('public');
    });

    it('a report that does not say whether it was public: resumed closed, with an alert', async () => {
      box.older = true;
      box.held = true;
      await report(Date.now(), {
        clientId: 'c2',
        snapshot: { visibility: undefined },
      });
      await controller.settleHeldSessions();
      expect(box.sent('start_session').at(-1).visibility).toBe('in_camera');
      expect(
        (await inbox()).filter((k) => k.startsWith('bb:resumed-closed:'))
      ).toHaveLength(1);
    });

    it('resumed on the box itself: the failed resume is no longer shown', async () => {
      box.offline = true;
      box.held = true;
      await report(Date.now(), { clientId: 'c2' });
      await controller.settleHeldSessions();
      expect(await inbox()).toEqual(['bb:recording-resume-failed:s-1']);
      box.held = false;
      await report(Date.now(), { clientId: 'c2' });
      expect(await inbox()).toEqual([]);
    });
  });
});
