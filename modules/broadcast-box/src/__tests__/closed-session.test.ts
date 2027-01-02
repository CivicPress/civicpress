/**
 * A session switched to in camera whose live broadcast may still be on, and a
 * switch the device does not confirm. Real SessionController, device room
 * handler, inbox and SQLite (under os.tmpdir()); only the command transport
 * is simulated.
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
  BROADCAST_END_PROOF_MS,
} from '../services/session-controller.js';
import { BroadcastBoxAlerts } from '../services/operator-alerts.js';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;
const DEVICE = 'dev-1';
const ID = 's-1';

describe('closed session', () => {
  let dir: string;
  let db: DatabaseService;
  let sessions: BroadcastSessionModel;
  let notifier: OperatorNotifier;
  let tracker: DeviceConnectionTracker;
  let controllers: SessionController[];
  let controller: SessionController;
  let handler: ReturnType<typeof createDeviceRoomHandler>;
  /** What the device answers, and what it sends before the answer lands. */
  let answer: (req: any) => Promise<any>;

  const deviceRow = {
    id: DEVICE,
    deviceUuid: `uuid-${DEVICE}`,
    name: 'Chamber box',
    status: 'active',
    capabilities: {},
  };
  const deviceManager = {
    getDevice: vi.fn(async () => deviceRow),
    getDeviceByUuid: vi.fn(async () => null),
    updateLastSeen: vi.fn(),
    activateDevice: vi.fn(),
  } as any;

  function boot(): void {
    const events = new DeviceEventModel(db, logger);
    controller = new SessionController(
      deviceManager,
      tracker,
      null,
      { createCommand: vi.fn(() => ({})) } as any,
      { getRecord: vi.fn(async (id: string) => ({ id })) } as any,
      db,
      logger,
      { executeCommand: (req: any) => answer(req) } as any,
      new BroadcastBoxAlerts(() => notifier)
    );
    controllers.push(controller);
    handler = createDeviceRoomHandler({
      deviceAuthService: {} as any,
      deviceManager,
      connectionTracker: tracker,
      deviceCommandService: {} as any,
      deviceEventModel: events,
      authService: {} as any,
      sessionController: controller,
      logger,
    });
  }

  const send = (message: any) =>
    handler.onMessage({
      clientId: 'client-1',
      message,
      auth: {
        success: true,
        clientMetadata: { isDevice: true },
        deviceAuth: {
          deviceId: DEVICE,
          deviceUuid: `uuid-${DEVICE}`,
          organizationId: 'org',
        },
      },
      ws: { send: vi.fn() },
      sendError: vi.fn(),
      broadcastToRoom: vi.fn(),
      sendToClient: vi.fn(),
    } as any);
  const stopped = (payload: any = { platform: 'x', session_id: ID }) =>
    send({ type: 'event', event: 'streaming.rtmp.stopped', payload });
  const status = (
    streaming: boolean,
    atMs = Date.now() + 1000,
    visibility = 'in_camera',
    over: Record<string, unknown> = {}
  ) =>
    send({
      type: 'status',
      payload: {
        timestamp: atMs / 1000,
        session: { session_id: ID, visibility, state: 'capturing' },
        streaming: { configured: true, streaming },
        protocol: { broadcast_proof: 1, resume_capture: 1 },
        ...over,
      },
    });
  const meta = async () => (await sessions.getById(ID))!.metadata;
  const inbox = async () => (await notifier.list()).notifications;
  const ack = (broadcast?: string) => ({
    success: true,
    ack: {
      timestamp: new Date().toISOString(),
      payload: { status: 'ok', ...(broadcast ? { broadcast } : {}) },
    },
  });
  const close = () => controller.setSessionVisibility(ID, 'in_camera');
  const open = () => controller.setSessionVisibility(ID, 'public');

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-closed-session-'));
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
    await tracker.registerConnection(DEVICE, 'client-1', 'local');
    await sessions.create({
      id: ID,
      deviceId: DEVICE,
      civicpressSessionId: 'rec-1',
      status: 'recording',
      startedAt: new Date(Date.now() - 600_000),
      metadata: { title: 'Council' },
    });
    controllers = [];
    answer = async () => ack('stopping');
    boot();
  });

  afterEach(async () => {
    vi.useRealTimers();
    controllers.forEach((c) => c.stopBroadcastWatch());
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('its live broadcast', () => {
    it('stays marked as not ended until the device says it has', async () => {
      await close();
      expect(await meta()).toMatchObject({
        visibility: { current: 'in_camera' },
        broadcastEnding: { since: expect.any(String) },
      });
      await status(true);
      expect((await meta()).broadcastEnding).toBeDefined();
      await stopped();
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
      expect((await meta()).visibility?.current).toBe('in_camera');
    });

    it('the stop of another session proves nothing', async () => {
      await close();
      await stopped({ session_id: 'another' });
      await new Promise((r) => setTimeout(r, 50));
      expect((await meta()).broadcastEnding).toBeDefined();
    });

    it('a status proves it only when it is newer than the ack', async () => {
      await close();
      await status(false, Date.now() - 60_000);
      await new Promise((r) => setTimeout(r, 50));
      expect((await meta()).broadcastEnding).toBeDefined();
      await status(false);
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
    });

    it("the box's clock was set back: its later reports count all the same", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const past = () => Date.now() - 600_000;
      await close();
      vi.setSystemTime(Date.now() + 5000);
      await status(false, past());
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
      await status(true, past());
      expect((await meta()).broadcastEnding).toBeDefined();
    });

    it('a stop that arrives before the ack is stored still counts', async () => {
      answer = async () => {
        await stopped();
        return ack('stopping');
      };
      await close();
      expect((await meta()).broadcastEnding).toBeUndefined();
    });

    it.each([['stopped'], [undefined]])(
      'ack %s: nothing to watch',
      async (b) => {
        answer = async () => ack(b);
        await close();
        expect((await meta()).broadcastEnding).toBeUndefined();
      }
    );

    it('no proof in time: one critical alert, and the warning stays', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await close();
      await vi.advanceTimersByTimeAsync(BROADCAST_END_PROOF_MS - 1000);
      expect(await inbox()).toEqual([]);
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding?.alertedAt).toBeDefined()
      );
      expect(await inbox()).toMatchObject([
        {
          severity: 'critical',
          title: expect.stringContaining('may still be on'),
        },
      ]);
      await stopped();
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
    });

    it('is watched again after a server restart', async () => {
      await close();
      const m = await meta();
      m.broadcastEnding!.since = new Date(Date.now() - 20_000).toISOString();
      await sessions.update(ID, { metadata: m });
      controller.stopBroadcastWatch();

      boot();
      expect(await controller.restoreEndingBroadcasts()).toBe(1);
      await vi.waitFor(async () => expect(await inbox()).toHaveLength(1));
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding?.alertedAt).toBeDefined()
      );
      // Another restart does not alert twice; the proof still clears it.
      controller.stopBroadcastWatch();
      boot();
      await controller.restoreEndingBroadcasts();
      await status(false);
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
      expect(await inbox()).toHaveLength(1);
    });

    it('public again without proof: the operator is still told', async () => {
      await close();
      answer = async () => ack();
      await open();
      expect((await meta()).broadcastEnding).toBeUndefined();
      const alerts = await inbox();
      expect(alerts).toMatchObject([
        {
          severity: 'warning',
          title: expect.stringContaining('not proven off the air'),
        },
      ]);
      expect(alerts[0]!.body).not.toContain('disconnect');
    });

    it('a status of a device that cannot prove it proves nothing', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await close();
      await status(false, Date.now() + 1000, 'in_camera', { protocol: {} });
      await vi.advanceTimersByTimeAsync(BROADCAST_END_PROOF_MS + 1000);
      vi.useRealTimers();
      await vi.waitFor(async () => expect(await inbox()).toHaveLength(1));
      expect((await meta()).broadcastEnding).toBeDefined();
      expect((await inbox())[0]).toMatchObject({
        severity: 'critical',
        body: expect.stringContaining('this box cannot confirm'),
      });
    });

    it('a status saying it is on again marks it, unless older than the switch', async () => {
      answer = async () => ack('stopped');
      await close();
      await status(true, Date.now() - 60_000);
      expect((await meta()).broadcastEnding).toBeUndefined();
      await status(true);
      expect((await meta()).broadcastEnding).toBeDefined();
      await stopped();
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
    });

    it('an ack that does not say, from a device that was streaming, marks it', async () => {
      await status(true, Date.now(), 'public');
      answer = async () => ack();
      await close();
      expect((await meta()).broadcastEnding).toBeDefined();
    });
  });

  describe('its live broadcast while the device holds the session', () => {
    const asked: any[] = [];
    let reply: (req: any) => any;
    const hold = (streaming: boolean) =>
      status(streaming, Date.now(), 'public', {
        session: { state: 'idle' },
        held_session: { session_id: ID, visibility: 'public' },
      });
    beforeEach(async () => {
      asked.length = 0;
      reply = () => ({ success: false, errorCode: 'ERR_X', error: 'no' });
      answer = async (req) => {
        asked.push(req);
        return reply(req);
      };
    });
    const sent = () => asked.map((r) => r.action);

    it('is ended at once, and marked until there is proof', async () => {
      await hold(true);
      await controller.settleHeldSessions(); // the resume fails for now
      reply = (req) =>
        req.action === 'set_visibility' ? ack('stopping') : { success: false };
      asked.length = 0;
      const pressed = await close();
      expect(pressed.metadata).toMatchObject({
        visibilityPendingResume: { visibility: 'in_camera' },
        broadcastEnding: { since: expect.any(String) },
      });
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding?.deviceAckAt).toBeDefined()
      );
      expect(asked[0]).toMatchObject({
        action: 'set_visibility',
        payload: { sessionId: ID, visibility: 'in_camera' },
      });
      expect(sent()).not.toContain('stream.stop');
      await stopped();
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
      // The switch itself still waits for the resume.
      expect((await meta()).visibilityPendingResume).toBeDefined();
    });

    it('a device that cannot close a held session gets a plain stop, which is no proof', async () => {
      await hold(true);
      await controller.settleHeldSessions();
      reply = (req) =>
        req.action === 'stream.stop'
          ? ack('stopped')
          : { success: false, errorCode: 'ERR_SESSION_NOT_ACTIVE' };
      await close();
      await vi.waitFor(() => expect(sent()).toContain('stream.stop'));
      await new Promise((r) => setTimeout(r, 30));
      expect((await meta()).broadcastEnding).toBeDefined();
    });

    it('is not warned about when the device said it was not streaming', async () => {
      await hold(false);
      await controller.settleHeldSessions();
      await close();
      await vi.waitFor(() => expect(sent()).toContain('set_visibility'));
      await new Promise((r) => setTimeout(r, 30));
      expect((await meta()).broadcastEnding).toBeUndefined();
      expect(sent()).not.toContain('stream.stop');
    });

    it('when it stopped capturing is kept until it captures again', async () => {
      const interrupted = new Date(Date.now() - 60_000).toISOString();
      const held = (clientId: string) =>
        controller.handleHeldSession(
          DEVICE,
          { session_id: ID, visibility: 'public', interrupted_at: interrupted },
          { clientId }
        );
      tracker.setProtocol(DEVICE, { resume_capture: 1 });
      expect(await held('client-1')).toBe('resume_failed');
      expect((await meta()).interruptedAt).toBe(interrupted);
      await close(); // kept for a resume that has not come
      expect((await meta()).interruptedAt).toBe(interrupted);
      reply = () => ack();
      expect(await held('client-2')).toBe('resumed');
      expect((await meta()).interruptedAt).toBeUndefined();
      expect((await meta()).resumes![0]!.interruptedAt).toBe(interrupted);
    });

    it('a status that says it captures ends the interruption', async () => {
      const interruptedAt = new Date().toISOString();
      await sessions.update(ID, { metadata: { interruptedAt } });
      await hold(false);
      await controller.settleHeldSessions();
      expect((await meta()).interruptedAt).toBe(interruptedAt);
      await status(false, Date.now(), 'public');
      await vi.waitFor(async () =>
        expect((await meta()).interruptedAt).toBeUndefined()
      );
    });

    it('a resume in camera does not hide that it is still on', async () => {
      await close().catch(() => {});
      asked.length = 0;
      reply = (req) =>
        req.action === 'start_session' ? ack() : ack('stopping');
      await hold(true);
      await controller.settleHeldSessions();
      expect(asked[0]).toMatchObject({
        action: 'start_session',
        payload: { visibility: 'in_camera' },
      });
      expect(await meta()).toMatchObject({
        visibility: { current: 'in_camera' },
        broadcastEnding: { since: expect.any(String) },
      });
      await vi.waitFor(() => expect(sent()).toContain('set_visibility'));
    });
  });

  it('a recording stored but not linked yet is known to be of its session', async () => {
    const other = { ...(await sessions.getById(ID))!, id: 's-2' };
    await sessions.create({ ...other, startedAt: new Date() });
    await db.getAdapter().execute(
      `INSERT INTO broadcast_uploads
         (id, session_id, device_id, file_path, file_name, file_size,
          file_hash, mime_type, status, progress_percent, storage_location)
       VALUES ('u-1', ?, ?, 'p', 'n', 1, 'h', 'video/mp4', 'complete', 100, 'raw-1')`,
      [ID, DEVICE]
    );
    const all = await sessions.list({ civicpressSessionId: 'rec-1' });
    expect(all).toHaveLength(2);
    const of = async (file: string) =>
      (await (controller as any).sessionsOfRecording(all, file)).map(
        (s: any) => s.id
      );
    expect(await of('raw-1')).toEqual([ID]);
    expect(await of('raw-9')).toHaveLength(2);
  });

  describe('a press the device does not confirm', () => {
    beforeEach(() => {
      answer = async () => ({ success: false, error: 'Command timeout' });
    });

    it.each([
      ['no answer', async () => ({ success: false, error: 'timeout' })],
      [
        'a refusal',
        async () => ({ success: false, errorCode: 'ERR_X', error: 'no' }),
      ],
    ])('%s: its time is kept, the visibility is not changed', async (_w, a) => {
      answer = a;
      const before = new Date().toISOString();
      await expect(close()).rejects.toMatchObject({
        name: 'VisibilityNotConfirmedError',
      });
      const m = await meta();
      expect(m.visibility).toBeUndefined();
      expect(m.unconfirmedCloses).toHaveLength(1);
      expect(m.unconfirmedCloses![0]!.at >= before).toBe(true);
    });

    it('the first press counts until a confirmed return to public', async () => {
      await close().catch(() => {});
      const first = (await meta()).unconfirmedCloses![0]!.at;
      await close().catch(() => {});
      await open().catch(() => {}); // not confirmed either
      const again = {
        at: first,
        lastPressAt: expect.any(String),
      };
      expect((await meta()).unconfirmedCloses).toEqual([
        { ...again, returnAskedAt: expect.any(String) },
      ]);
      answer = async () => ack('stopped');
      await close();
      expect((await meta()).unconfirmedCloses).toEqual([
        { ...again, confirmedAt: expect.any(String) },
      ]);
      await open();
      expect((await meta()).unconfirmedCloses).toEqual([
        {
          ...again,
          confirmedAt: expect.any(String),
          returnAskedAt: expect.any(String),
          until: expect.any(String),
        },
      ]);
    });

    it('is stored before the device answers', async () => {
      let during: unknown;
      answer = async () => {
        await vi.waitFor(async () =>
          expect((await meta()).unconfirmedCloses).toBeDefined()
        );
        during = (await meta()).unconfirmedCloses;
        return ack('stopped');
      };
      await close();
      expect(during).toHaveLength(1);
      expect((await meta()).unconfirmedCloses).toBeUndefined();
    });

    it('a status saying in camera confirms it, with its broadcast', async () => {
      await close().catch(() => {});
      await status(true);
      const m = await meta();
      expect(m.visibility?.current).toBe('in_camera');
      expect(m.unconfirmedCloses![0]!.confirmedAt).toBeDefined();
      expect(m.broadcastEnding).toBeDefined();
      await status(false);
      await vi.waitFor(async () =>
        expect((await meta()).broadcastEnding).toBeUndefined()
      );
    });

    it('a status saying public confirms nothing', async () => {
      await close().catch(() => {});
      await status(true, Date.now() + 1000, 'public');
      const m = await meta();
      expect(m.visibility).toBeUndefined();
      expect(m.unconfirmedCloses![0]!.confirmedAt).toBeUndefined();
    });

    it('a resume after a device restart is asked for in camera', async () => {
      tracker.setProtocol(DEVICE, { resume_capture: 1 });
      await close().catch(() => {});
      const asked: any[] = [];
      answer = async (req) => {
        asked.push(req);
        return ack();
      };
      await controller.handleHeldSession(DEVICE, {
        session_id: ID,
        visibility: 'public',
      });
      await controller.settleHeldSessions();
      expect(asked[0]).toMatchObject({
        action: 'start_session',
        payload: { resume: true, visibility: 'in_camera' },
      });
      const m = await meta();
      expect(m.visibility?.current).toBe('in_camera');
      expect(m.unconfirmedCloses![0]!.confirmedAt).toBeDefined();
      expect(m.unconfirmedCloses![0]!.until).toBeUndefined();
    });

    it('pressed while a public resume is on its way: closed from the press', async () => {
      tracker.setProtocol(DEVICE, { resume_capture: 1 });
      answer = async () => ack();
      await close();
      const held = (clientId: string) =>
        controller.handleHeldSession(
          DEVICE,
          { session_id: ID, visibility: 'in_camera' },
          // Confirmed after the press below.
          { clientId, now: Date.now() + 5_000 }
        );
      answer = async () => ({ success: false, error: 'no camera yet' });
      expect(await held('client-1')).toBe('resume_failed');
      await open(); // kept: the device holds the session

      let pressedAt = '';
      answer = async (req) => {
        if (req.action === 'set_visibility') {
          return { success: false, error: 'Command timeout' };
        }
        expect(req.payload.visibility).toBe('public');
        await close(); // kept for the resume that is on its way
        pressedAt = (await meta()).visibilityPendingResume!.at;
        return ack();
      };
      expect(await held('client-2')).toBe('resumed');

      const m = await meta();
      expect(m.visibility?.current).toBe('public');
      expect(m.visibility!.changedAt > pressedAt).toBe(true);
      expect(m.unconfirmedCloses).toEqual([{ at: pressedAt }]);
    });

    it('a public switch asked for before it, confirmed after it, does not end it', async () => {
      let confirmOpen!: () => void;
      answer = (req) =>
        req.payload.visibility === 'public'
          ? new Promise((r) => (confirmOpen = () => r(ack())))
          : Promise.resolve({ success: false, error: 'Command timeout' });
      const opening = open();
      await vi.waitFor(() => expect(confirmOpen).toBeDefined());
      await new Promise((r) => setTimeout(r, 5));
      await close().catch(() => {});
      confirmOpen();
      await opening;
      const m = await meta();
      expect(m.visibility?.current).toBe('public');
      expect(m.unconfirmedCloses).toEqual([{ at: expect.any(String) }]);
    });
  });
});
