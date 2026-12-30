/**
 * P0-D platform side: device outbox status (`recording.status`, the status
 * report `outbox`, `upload.failed`), the `protocol` capability flags, and the
 * "recording not confirmed" / "needs attention" operator alerts.
 *
 * Runs against a real SQLite database (broadcast tables from migration 001,
 * the operator inbox from core) under os.tmpdir(), the real session model,
 * the real OperatorNotifier and the real connection tracker, driven through
 * the real event registry where the device would drive it.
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
  RecordingStatusService,
  lazyRecordingStatusNotifier,
  parseProtocolFlags,
  parseRecordingStatus,
  hasProtocolFlag,
  recordingUnconfirmedKey,
  recordingNeedsAttentionKey,
  UNCONFIRMED_WARN_MS,
  UNCONFIRMED_CRITICAL_MS,
} from '../services/recording-status.js';
import { createDefaultEventHandlers } from '../websocket/event-handlers.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const OTHER_DEVICE = 'dev-2';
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

/** In-memory DeviceManager: just the calls the service and tracker make. */
class FakeDevices {
  rows = new Map<string, any>();
  updates: Array<{ id: string; updates: any }> = [];
  failGet = false;
  constructor(ids: string[]) {
    for (const id of ids) {
      this.rows.set(id, {
        id,
        name: `Box ${id}`,
        status: 'active',
        capabilities: { videoSources: [], audioSources: [] },
      });
    }
  }
  async getDevice(id: string) {
    if (this.failGet) throw new Error('SQLITE_BUSY');
    const d = this.rows.get(id);
    return d ? structuredClone(d) : null;
  }
  async updateDevice(id: string, updates: any) {
    this.updates.push({ id, updates });
    const d = this.rows.get(id);
    if (updates.capabilities) d.capabilities = updates.capabilities;
    return d;
  }
  async updateLastSeen() {}
  async activateDevice() {}
}

describe('RecordingStatusService (P0-D, platform side)', () => {
  let dir: string;
  let db: DatabaseService;
  let sessions: BroadcastSessionModel;
  let notifier: OperatorNotifier;
  let devices: FakeDevices;
  let tracker: DeviceConnectionTracker;
  let events: DeviceEventModel;
  let service: RecordingStatusService;

  const stoppedAt = new Date('2026-12-30T10:00:00.000Z');
  const at = (ms: number) => new Date(stoppedAt.getTime() + ms);

  async function makeSession(
    id: string,
    overrides: Partial<{
      deviceId: string;
      status: any;
      stoppedAt: Date | undefined;
      civicpressSessionId: string;
      metadata: any;
    }> = {}
  ) {
    return sessions.create({
      id,
      deviceId: overrides.deviceId ?? DEVICE,
      civicpressSessionId: overrides.civicpressSessionId ?? `rec-${id}`,
      status: overrides.status ?? 'stopping',
      startedAt: new Date(stoppedAt.getTime() - HOUR),
      stoppedAt: 'stoppedAt' in overrides ? overrides.stoppedAt : stoppedAt,
      metadata: overrides.metadata ?? { title: `Meeting ${id}` },
    });
  }

  const row = (over: Record<string, unknown> = {}) => ({
    session_id: 's-1',
    civicpress_session_id: 'rec-s-1',
    state: 'uploading',
    attempts: 1,
    last_error: '',
    next_attempt_at: '',
    file_size: 1234,
    updated_at: '2026-12-30T10:01:00.000Z',
    ...over,
  });

  const inbox = async () => (await notifier.list()).notifications;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-recording-status-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration001(db);
    for (const id of [DEVICE, OTHER_DEVICE]) {
      await db
        .getAdapter()
        .execute(
          `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, ?, ?, 'active', '{}')`,
          [id, `uuid-${id}`, `Box ${id}`]
        );
    }
    sessions = new BroadcastSessionModel(db, logger);
    events = new DeviceEventModel(db, logger);
    notifier = new OperatorNotifier(db);
    devices = new FakeDevices([DEVICE, OTHER_DEVICE]);
    tracker = new DeviceConnectionTracker(devices as any, events, logger);
    await tracker.registerConnection(DEVICE, 'client-1', 'local');
    service = new RecordingStatusService({
      sessions,
      devices,
      tracker,
      notifier,
      events,
      logger,
    });
  });

  afterEach(async () => {
    service.stop();
    tracker.stop?.();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // -- parsing -----------------------------------------------------------------

  describe('parsing', () => {
    it('reads protocol flags flat, nested or under capabilities; legacy is null', () => {
      expect(parseProtocolFlags({ protocol: FLAGS })).toEqual(FLAGS);
      expect(parseProtocolFlags({ eventData: { protocol: FLAGS } })).toEqual(
        FLAGS
      );
      expect(
        parseProtocolFlags({ capabilities: { protocol: { outbox: 1 } } })
      ).toEqual({ outbox: 1 });
      expect(parseProtocolFlags({ state: 'idle' })).toBeNull();
      expect(parseProtocolFlags({ protocol: 'yes' })).toBeNull();
      expect(parseProtocolFlags({ protocol: [1] })).toBeNull();
      expect(parseProtocolFlags(null)).toBeNull();
    });

    it('drops malformed flag names and values, keeps unknown valid ones', () => {
      expect(
        parseProtocolFlags({
          protocol: {
            outbox: 1,
            resume: 2,
            'Bad-Name': 1,
            neg: -1,
            frac: 1.5,
            str: '1',
            huge: 1e9,
          },
        })
      ).toEqual({ outbox: 1, resume: 2 });
      expect(hasProtocolFlag({ outbox: 1 }, 'outbox')).toBe(true);
      expect(hasProtocolFlag({ outbox: 0 }, 'outbox')).toBe(false);
      expect(hasProtocolFlag(null, 'outbox')).toBe(false);
    });

    it('validates outbox rows and clamps their fields', () => {
      expect(parseRecordingStatus(row())).toMatchObject({
        sessionId: 's-1',
        state: 'uploading',
        attempts: 1,
        fileSize: 1234,
      });
      expect(parseRecordingStatus(row({ state: 'exploded' }))).toBeNull();
      expect(parseRecordingStatus(row({ session_id: '' }))).toBeNull();
      expect(parseRecordingStatus(row({ session_id: 7 }))).toBeNull();
      expect(
        parseRecordingStatus(row({ session_id: 'x'.repeat(129) }))
      ).toBeNull();
      const long = parseRecordingStatus(
        row({ last_error: 'e'.repeat(2000), attempts: -3, file_size: 'big' })
      );
      expect(long?.lastError.length).toBe(500);
      expect(long?.attempts).toBe(0);
      expect(long?.fileSize).toBe(0);
    });
  });

  // -- protocol flags ------------------------------------------------------------

  describe('protocol flags', () => {
    it('stores flags per connection and on the device row, once', async () => {
      await service.recordProtocol(DEVICE, { protocol: FLAGS });
      expect(tracker.getProtocol(DEVICE)).toEqual(FLAGS);
      expect(devices.rows.get(DEVICE).capabilities.protocol).toEqual(FLAGS);
      expect(devices.rows.get(DEVICE).capabilities.videoSources).toEqual([]);
      expect(devices.updates).toHaveLength(1);

      // Repeated in every status report: no further device writes or reads.
      const get = vi.spyOn(devices, 'getDevice');
      await service.recordProtocol(DEVICE, { protocol: FLAGS });
      await service.recordProtocol(DEVICE, { protocol: FLAGS });
      expect(devices.updates).toHaveLength(1);
      expect(get).not.toHaveBeenCalled();
    });

    it('a legacy device (no protocol) is null and its row is never written', async () => {
      await service.recordProtocol(DEVICE, { state: 'idle' });
      expect(tracker.getProtocol(DEVICE)).toBeNull();
      expect(devices.updates).toHaveLength(0);
      expect(await service.deviceProtocol(DEVICE)).toBeNull();
    });

    it('clears stored flags when a reconnected device reports none (downgrade)', async () => {
      await service.recordProtocol(DEVICE, { protocol: FLAGS });
      await tracker.registerConnection(DEVICE, 'client-2', 'local');
      expect(tracker.getProtocol(DEVICE)).toBeUndefined(); // new connection
      expect(await service.deviceProtocol(DEVICE)).toEqual(FLAGS); // persisted
      await service.recordProtocol(DEVICE, { state: 'idle' });
      expect(tracker.getProtocol(DEVICE)).toBeNull();
      expect(devices.rows.get(DEVICE).capabilities.protocol).toBeUndefined();
    });

    it('a device-row failure does not break flag handling', async () => {
      devices.failGet = true;
      await expect(
        service.recordProtocol(DEVICE, { protocol: FLAGS })
      ).resolves.toEqual(FLAGS);
      expect(tracker.getProtocol(DEVICE)).toEqual(FLAGS);
    });
  });

  // -- recording.status ------------------------------------------------------------

  describe('recording.status', () => {
    it('persists the latest state on the session and logs each change once', async () => {
      await makeSession('s-1');
      const r1 = await service.applyStatus(DEVICE, row(), at(60_000));
      expect(r1).toEqual({
        applied: true,
        sessionId: 's-1',
        state: 'uploading',
      });

      const s = await sessions.getById('s-1');
      expect(s?.metadata.deviceRecording).toMatchObject({
        deviceSessionId: 's-1',
        state: 'uploading',
        attempts: 1,
        fileSize: 1234,
        firstReportedAt: at(60_000).toISOString(),
      });
      expect(s?.metadata.title).toBe('Meeting s-1'); // other metadata kept
      expect(s?.status).toBe('stopping'); // never moves the session FSM

      // The identical row repeated by every status report: no write.
      const again = await service.applyStatus(DEVICE, row(), at(90_000));
      expect(again).toEqual({ applied: false, reason: 'unchanged' });

      const logged = await db
        .getAdapter()
        .query<{
          c: number;
        }>(`SELECT COUNT(*) AS c FROM broadcast_device_events WHERE event_type = 'recording.status'`);
      expect(logged[0].c).toBe(1);
    });

    it('ignores a report older than the stored one (status crossing an event)', async () => {
      await makeSession('s-1');
      await service.applyStatus(
        DEVICE,
        row({ state: 'finalized', updated_at: '2026-12-30T10:05:00.000Z' })
      );
      const stale = await service.applyStatus(
        DEVICE,
        row({ state: 'uploading', updated_at: '2026-12-30T10:02:00.000Z' })
      );
      expect(stale).toEqual({ applied: false, reason: 'stale' });
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceRecording?.state
      ).toBe('finalized');
    });

    it("refuses a report about another device's session, and unknown sessions", async () => {
      await makeSession('s-other', { deviceId: OTHER_DEVICE });
      expect(
        await service.applyStatus(DEVICE, row({ session_id: 's-other' }))
      ).toEqual({ applied: false, reason: 'not-owner' });
      expect(
        (await sessions.getById('s-other'))?.metadata.deviceRecording
      ).toBeUndefined();
      expect(
        await service.applyStatus(
          DEVICE,
          row({ session_id: 'nope', civicpress_session_id: '' })
        )
      ).toEqual({ applied: false, reason: 'unknown-session' });
      expect(await service.applyStatus(DEVICE, { state: 'x' })).toEqual({
        applied: false,
        reason: 'invalid',
      });
    });

    it("falls back to the record id only for the device's own latest session", async () => {
      await makeSession('s-1', { civicpressSessionId: 'rec-9' });
      const r = await service.applyStatus(
        DEVICE,
        row({ session_id: 'device-local-uuid', civicpress_session_id: 'rec-9' })
      );
      expect(r).toMatchObject({ applied: true, sessionId: 's-1' });
      // A second, different device recording cannot take the same session over.
      const r2 = await service.applyStatus(
        DEVICE,
        row({ session_id: 'another-uuid', civicpress_session_id: 'rec-9' })
      );
      expect(r2).toEqual({ applied: false, reason: 'unknown-session' });
    });

    it('needs_attention alerts once per episode, even though reports repeat', async () => {
      await makeSession('s-1');
      const attention = row({
        state: 'needs_attention',
        attempts: 4,
        last_error: 'HTTP 403 Forbidden',
        updated_at: '2026-12-30T10:10:00.000Z',
      });
      await service.applyStatus(DEVICE, attention);
      await service.applyStatus(DEVICE, attention);
      await service.applyOutbox(DEVICE, [attention]);

      let list = await inbox();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        severity: 'critical',
        title: 'Recording needs attention: "Meeting s-1"',
      });
      expect(list[0].body).toContain('HTTP 403 Forbidden');
      expect(list[0].data).toMatchObject({ sessionId: 's-1', attempts: 4 });

      // Dismissed by the operator: the repeating reports must not recreate it.
      await notifier.dismiss(list[0].id);
      await service.applyOutbox(DEVICE, [attention]);
      list = await inbox();
      expect(list.filter((n) => n.status !== 'dismissed')).toHaveLength(0);

      // It recovers, then fails again: a new episode alerts again.
      await service.applyStatus(
        DEVICE,
        row({ state: 'uploading', updated_at: '2026-12-30T10:20:00.000Z' })
      );
      await service.applyStatus(
        DEVICE,
        row({
          state: 'needs_attention',
          updated_at: '2026-12-30T10:30:00.000Z',
        })
      );
      const active = (await inbox()).filter((n) => n.status !== 'dismissed');
      expect(active).toHaveLength(1);
      const rows = await db
        .getAdapter()
        .query<{
          dedupe_key: string;
        }>('SELECT dedupe_key FROM operator_notifications');
      expect(new Set(rows.map((r) => r.dedupe_key))).toEqual(
        new Set([recordingNeedsAttentionKey('s-1')])
      );
    });

    it('fault: the inbox write fails → the alert is retried on the next report', async () => {
      await makeSession('s-1');
      const failing = vi
        .spyOn(notifier, 'systemError')
        .mockResolvedValueOnce(null);
      const attention = row({ state: 'needs_attention' });
      await service.applyStatus(DEVICE, attention);
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceRecording
          ?.attentionAlertedAt
      ).toBeUndefined();
      failing.mockRestore();
      await service.applyStatus(DEVICE, attention);
      expect(await inbox()).toHaveLength(1);
    });
  });

  // -- outbox in status reports ---------------------------------------------------

  describe('status report outbox', () => {
    it('applies every row; one failing row does not stop the others', async () => {
      await makeSession('s-1');
      await makeSession('s-2');
      await makeSession('s-3');
      const realUpdate = sessions.update.bind(sessions);
      const spy = vi
        .spyOn(sessions, 'update')
        .mockImplementation(async (id: string, u: any) => {
          if (id === 's-2') {
            throw Object.assign(
              new Error('SQLITE_FULL: database or disk is full'),
              {
                code: 'SQLITE_FULL',
              }
            );
          }
          return realUpdate(id, u);
        });
      const n = await service.applyOutbox(DEVICE, [
        row({ session_id: 's-1' }),
        row({ session_id: 's-2' }),
        'garbage',
        row({ session_id: 's-3', state: 'confirmed' }),
      ]);
      spy.mockRestore();
      expect(n).toBe(2);
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceRecording?.state
      ).toBe('uploading');
      expect(
        (await sessions.getById('s-2'))?.metadata.deviceRecording
      ).toBeUndefined();
      const s3 = await sessions.getById('s-3');
      expect(s3?.metadata.deviceRecording?.state).toBe('confirmed');
      expect(s3?.metadata.deviceRecording?.confirmedAt).toBeTruthy();
    });

    it('ignores a non-array outbox and caps an oversized one', async () => {
      expect(await service.applyOutbox(DEVICE, { a: 1 })).toBe(0);
      const apply = vi.spyOn(service, 'applyStatus');
      await service.applyOutbox(
        DEVICE,
        Array.from({ length: 500 }, (_, i) => row({ session_id: `x${i}` }))
      );
      expect(apply).toHaveBeenCalledTimes(200);
    });
  });

  // -- unconfirmed sweep ---------------------------------------------------------

  describe('unconfirmed sweep', () => {
    beforeEach(async () => {
      await service.recordProtocol(DEVICE, { protocol: FLAGS });
    });

    it('warns at 1 h, escalates the same row to critical at 24 h, once each', async () => {
      await makeSession('s-1');
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS - 1))).toBe(
        0
      );
      expect(await inbox()).toHaveLength(0);

      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS))).toBe(1);
      let list = await inbox();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        severity: 'warning',
        title: 'Recording not confirmed after 1 h: "Meeting s-1"',
      });
      const firstId = list[0].id;
      await notifier.markRead(firstId);

      // Every 5 min the sweep runs again: nothing new.
      expect(await service.sweepUnconfirmed(at(2 * HOUR))).toBe(0);

      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_CRITICAL_MS))).toBe(
        1
      );
      list = await inbox();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        id: firstId,
        severity: 'critical',
        status: 'unread',
        title: 'Recording not confirmed after 24 h: "Meeting s-1"',
      });
      expect(await service.sweepUnconfirmed(at(48 * HOUR))).toBe(0);

      const keys = await db
        .getAdapter()
        .query<{
          dedupe_key: string;
        }>('SELECT dedupe_key FROM operator_notifications');
      expect(keys.map((k) => k.dedupe_key)).toEqual([
        recordingUnconfirmedKey('s-1'),
      ]);
    });

    it('a dismissed warning is not raised again on every sweep', async () => {
      await makeSession('s-1');
      await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS));
      const [n] = await inbox();
      await notifier.dismiss(n.id);
      await service.sweepUnconfirmed(at(2 * HOUR));
      await service.sweepUnconfirmed(at(3 * HOUR));
      expect((await notifier.list()).total).toBe(1);
    });

    it('never alerts for a confirmed or completed recording', async () => {
      await makeSession('s-confirmed');
      await service.applyStatus(
        DEVICE,
        row({ session_id: 's-confirmed', state: 'confirmed' })
      );
      await makeSession('s-complete', { status: 'complete' });
      await makeSession('s-live', {
        status: 'recording',
        stoppedAt: undefined,
      });
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_CRITICAL_MS))).toBe(
        0
      );
      expect(await inbox()).toHaveLength(0);
    });

    it('leaves legacy devices alone (they never send confirmed)', async () => {
      await tracker.registerConnection(OTHER_DEVICE, 'client-o', 'local');
      await service.recordProtocol(OTHER_DEVICE, { state: 'idle' });
      await makeSession('s-legacy', { deviceId: OTHER_DEVICE });
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_CRITICAL_MS))).toBe(
        0
      );
      expect(await inbox()).toHaveLength(0);
    });

    it('a session the server marked failed alerts only if the device reported its file', async () => {
      await makeSession('s-failed-nofile', {
        status: 'failed',
        stoppedAt: undefined,
      });
      await makeSession('s-failed-file', {
        status: 'failed',
        stoppedAt: undefined,
      });
      await service.applyStatus(
        DEVICE,
        row({ session_id: 's-failed-file', state: 'recorded' }),
        at(0)
      );
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS))).toBe(1);
      const [n] = await inbox();
      expect(n.data).toMatchObject({
        sessionId: 's-failed-file',
        deviceState: 'recorded',
      });
    });

    it('fault: the inbox write fails → retried on the next sweep, not lost', async () => {
      await makeSession('s-1');
      const spy = vi.spyOn(notifier, 'systemError').mockResolvedValueOnce(null);
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS))).toBe(0);
      expect(
        (await sessions.getById('s-1'))?.metadata.unconfirmedAlert
      ).toBeUndefined();
      spy.mockRestore();
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS + 1))).toBe(
        1
      );
    });

    it('fault: listing sessions fails → the sweep logs and carries on', async () => {
      await makeSession('s-1');
      const real = sessions.list.bind(sessions);
      const spy = vi
        .spyOn(sessions, 'list')
        .mockImplementation(async (f: any) => {
          if (f.status === 'stopping') throw new Error('SQLITE_BUSY');
          return real(f);
        });
      await expect(
        service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS))
      ).resolves.toBe(0);
      spy.mockRestore();
    });

    it('scenario: server returns 503 for 2 h, then recovers', async () => {
      // Device keeps retrying (uploading, attempts climb), flags
      // needs_attention after 1 h while still retrying, then delivers.
      await makeSession('s-1');
      for (let i = 1; i <= 6; i++) {
        await service.applyOutbox(
          DEVICE,
          [
            row({
              attempts: i,
              last_error: 'HTTP 503',
              updated_at: at(i * 10 * 60_000).toISOString(),
            }),
          ],
          at(i * 10 * 60_000)
        );
      }
      await service.sweepUnconfirmed(at(UNCONFIRMED_WARN_MS));
      await service.applyStatus(
        DEVICE,
        row({
          state: 'needs_attention',
          attempts: 7,
          last_error: 'HTTP 503 for over 1 h',
          updated_at: at(70 * 60_000).toISOString(),
        }),
        at(70 * 60_000)
      );
      const keys = (await inbox()).map((n) => n.data?.sessionId);
      expect(keys).toEqual(['s-1', 's-1']); // unconfirmed warn + needs attention
      await service.applyStatus(
        DEVICE,
        row({
          state: 'confirmed',
          attempts: 9,
          updated_at: at(2 * HOUR).toISOString(),
        }),
        at(2 * HOUR)
      );
      // Delivered: the 24 h sweep raises nothing more.
      expect(await service.sweepUnconfirmed(at(UNCONFIRMED_CRITICAL_MS))).toBe(
        0
      );
      const unconfirmed = (await inbox()).filter((n) =>
        n.title.startsWith('Recording not confirmed')
      );
      expect(unconfirmed).toHaveLength(1);
      expect(unconfirmed[0].severity).toBe('warning');
      const rec = (await sessions.getById('s-1'))?.metadata.deviceRecording;
      expect(rec?.state).toBe('confirmed');
      expect(rec?.attentionAlertedAt).toBeUndefined();
    });

    it('start() runs the sweep on its timers and stop() clears them', () => {
      vi.useFakeTimers();
      try {
        const sweep = vi
          .spyOn(service, 'sweepUnconfirmed')
          .mockResolvedValue(0);
        service.start(1000, 10);
        vi.advanceTimersByTime(10);
        expect(sweep).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1000);
        expect(sweep).toHaveBeenCalledTimes(2);
        service.stop();
        vi.advanceTimersByTime(5000);
        expect(sweep).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // -- upload.failed -------------------------------------------------------------

  describe('upload.failed', () => {
    const failed = (over: Record<string, unknown> = {}) => ({
      session_id: 's-1',
      error: 'Upload failed: 500 Internal Server Error',
      retry_count: 5,
      ...over,
    });

    it('from a legacy device: stored on the session and the operator is told once', async () => {
      await service.recordProtocol(DEVICE, { state: 'idle' }); // legacy
      await makeSession('s-1');
      expect(await service.handleUploadFailed(DEVICE, failed())).toBe(true);
      expect(await service.handleUploadFailed(DEVICE, failed())).toBe(true);
      const s = await sessions.getById('s-1');
      expect(s?.metadata.deviceUploadFailed).toMatchObject({
        error: 'Upload failed: 500 Internal Server Error',
        retryCount: 5,
      });
      const list = await inbox();
      expect(list).toHaveLength(1);
      expect(list[0].title).toBe('Recording needs attention: "Meeting s-1"');
      expect(list[0].body).toContain('after 5 attempt(s)');
    });

    it('from an outbox device: stored only (it never gives up)', async () => {
      await service.recordProtocol(DEVICE, { protocol: FLAGS });
      await makeSession('s-1');
      expect(await service.handleUploadFailed(DEVICE, failed())).toBe(true);
      expect(await inbox()).toHaveLength(0);
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceUploadFailed?.retryCount
      ).toBe(5);
    });

    it('ignores foreign, unknown or malformed payloads', async () => {
      await makeSession('s-other', { deviceId: OTHER_DEVICE });
      expect(
        await service.handleUploadFailed(
          DEVICE,
          failed({ session_id: 's-other' })
        )
      ).toBe(false);
      expect(
        await service.handleUploadFailed(DEVICE, failed({ session_id: 'nope' }))
      ).toBe(false);
      expect(await service.handleUploadFailed(DEVICE, {})).toBe(false);
      expect(await service.handleUploadFailed(DEVICE, null)).toBe(false);
      expect(await inbox()).toHaveLength(0);
    });
  });

  // -- through the real event registry ---------------------------------------------

  describe('through the device event registry', () => {
    const registry = createDefaultEventHandlers(logger);
    const ctx = () => ({
      deviceId: DEVICE,
      clientId: 'client-1',
      connectionTracker: tracker,
      deviceManager: devices as any,
      deviceEventModel: events,
      logger,
      recordingStatus: service,
    });
    const frame = (event: string, payload: any) =>
      ({
        type: 'event',
        id: `e-${Math.random()}`,
        event,
        timestamp: new Date().toISOString(),
        payload,
      }) as any;

    it('device.connected and status store protocol; status applies the outbox', async () => {
      await makeSession('s-1');
      await registry.handleEvent(
        frame('device.connected', { version: '1.2.3', protocol: FLAGS }),
        ctx()
      );
      expect(tracker.getProtocol(DEVICE)).toEqual(FLAGS);
      expect(devices.rows.get(DEVICE).capabilities.protocol).toEqual(FLAGS);

      await registry.handleEvent(
        frame('status', {
          state: 'idle',
          protocol: FLAGS,
          outbox: [row({ state: 'finalized' })],
        }),
        ctx()
      );
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceRecording?.state
      ).toBe('finalized');
    });

    it('recording.status and upload.failed events are handled', async () => {
      await makeSession('s-1');
      await registry.handleEvent(
        frame('recording.status', row({ state: 'needs_attention' })),
        ctx()
      );
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceRecording?.state
      ).toBe('needs_attention');
      await registry.handleEvent(
        frame('upload.failed', {
          session_id: 's-1',
          error: 'x',
          retry_count: 5,
        }),
        ctx()
      );
      expect(
        (await sessions.getById('s-1'))?.metadata.deviceUploadFailed
      ).toBeTruthy();
    });

    it('a legacy status report (no protocol, no outbox) changes nothing new', async () => {
      await makeSession('s-1');
      await registry.handleEvent(
        frame('status', { state: 'idle', upload: { queue_size: 0 } }),
        ctx()
      );
      expect(tracker.getProtocol(DEVICE)).toBeNull();
      expect(devices.updates).toHaveLength(0);
      expect((await sessions.getById('s-1'))?.metadata).toEqual({
        title: 'Meeting s-1',
      });
      expect(await inbox()).toHaveLength(0);
    });

    it('fault: the outbox store throws → the status handler still completes', async () => {
      const boom = vi
        .spyOn(service, 'applyOutbox')
        .mockRejectedValue(new Error('SQLITE_FULL'));
      await expect(
        registry.handleEvent(
          frame('status', { state: 'idle', protocol: FLAGS, outbox: [row()] }),
          ctx()
        )
      ).resolves.toBeUndefined();
      // The status event itself was still logged after the outbox failure.
      const logged = await db
        .getAdapter()
        .query<{
          c: number;
        }>(`SELECT COUNT(*) AS c FROM broadcast_device_events WHERE event_type = 'status'`);
      expect(logged[0].c).toBe(1);
      boom.mockRestore();
    });

    it('without the service, flags are still kept per connection', async () => {
      const { recordingStatus: _omit, ...bare } = ctx();
      await registry.handleEvent(
        frame('status', { state: 'idle', protocol: { outbox: 1 } }),
        bare as any
      );
      expect(tracker.getProtocol(DEVICE)).toEqual({ outbox: 1 });
      await registry.handleEvent(frame('recording.status', row()), bare as any);
    });
  });
});

describe('lazyRecordingStatusNotifier', () => {
  const input = { title: 't', dedupeKey: 'k' };

  it('fault: an early failed resolve is retried, not cached as "no inbox"', async () => {
    const real = { systemError: vi.fn(async () => 7) };
    const resolve = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('operatorNotifier not registered');
      })
      .mockImplementationOnce(() => {
        throw new Error('still not');
      })
      .mockImplementation(() => real);
    const onUnavailable = vi.fn();
    const n = lazyRecordingStatusNotifier(resolve, onUnavailable);

    expect(await n.systemError(input)).toBeNull();
    expect(await n.systemError(input)).toBeNull();
    expect(onUnavailable).toHaveBeenCalledTimes(1); // warned once per outage
    expect(await n.systemError(input)).toBe(7);
    expect(await n.systemError(input)).toBe(7);
    expect(resolve).toHaveBeenCalledTimes(3); // kept once resolved
    expect(real.systemError).toHaveBeenCalledTimes(2);
  });

  it('a resolve returning null is also retried', async () => {
    const real = { systemError: vi.fn(async () => 1) };
    const resolve = vi.fn().mockReturnValueOnce(null).mockReturnValue(real);
    const n = lazyRecordingStatusNotifier(resolve);
    expect(await n.systemError(input)).toBeNull();
    expect(await n.systemError(input)).toBe(1);
  });
});
