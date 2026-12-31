/**
 * P0-E operator alerts (P0 contract sections 3 and 6), platform side:
 *  - the BroadcastBoxAlerts helper (keys, failure isolation),
 *  - `capture.alert` through the real event registry into the real inbox,
 *  - finalize failed / link failed raised from the real upload processor and
 *    workflow trigger.
 *
 * Real SQLite under os.tmpdir() (migration 001 + core's operator inbox), the
 * real session model, tracker and OperatorNotifier.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import * as fs from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DatabaseService, OperatorNotifier } from '@civicpress/core';
import { BroadcastSessionModel } from '../models/broadcast-session.js';
import { DeviceEventModel } from '../models/device-event.js';
import { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import { RecordingStatusService } from '../services/recording-status.js';
import { createDefaultEventHandlers } from '../websocket/event-handlers.js';
import {
  BroadcastBoxAlerts,
  captureAlertKey,
  linkFailedKey,
  redactionEscalatedKey,
  uploadFinalizeFailedKey,
  DISK_LOW_KEY,
  DISK_FULL_KEY,
  recordingResumedKey,
  UNCLEAN_BOOT_KEY,
  stuckStoppingKey,
  transcriptionFailingKey,
} from '../services/operator-alerts.js';
import { UploadProcessor } from '../services/upload-processor.js';
import { BroadcastBoxWorkflowTriggers } from '../workflows/triggers.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const OTHER = 'dev-2';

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

describe('dedupe keys (P0 contract section 6)', () => {
  it('match the contract exactly', () => {
    expect(uploadFinalizeFailedKey('u1')).toBe('bb:upload-finalize-failed:u1');
    expect(linkFailedKey('u1')).toBe('bb:link-failed:u1');
    expect(redactionEscalatedKey('r1')).toBe('bb:redaction-escalated:r1');
    expect(transcriptionFailingKey('r1')).toBe('bb:transcription-failing:r1');
    expect(DISK_LOW_KEY).toBe('bb:disk-low');
    expect(DISK_FULL_KEY).toBe('bb:disk-full');
    expect(recordingResumedKey('s1')).toBe('bb:recording-resumed:s1');
    expect(recordingResumedKey('s1', 1)).toBe('bb:recording-resumed:s1');
    expect(recordingResumedKey('s1', 3)).toBe('bb:recording-resumed:s1:3');
    expect(UNCLEAN_BOOT_KEY).toBe('bb:unclean-boot');
    expect(captureAlertKey('s1', 'process_exited')).toBe(
      'bb:capture-alert:s1:process_exited'
    );
    expect(stuckStoppingKey('s1')).toBe('bb:session-stuck-stopping:s1');
  });
});

describe('BroadcastBoxAlerts', () => {
  it('never throws: no inbox, a throwing resolver, a throwing write', async () => {
    expect(
      await new BroadcastBoxAlerts(() => null).raise({
        title: 't',
        dedupeKey: 'k',
      })
    ).toBeNull();
    expect(
      await new BroadcastBoxAlerts(() => {
        throw new Error('not registered');
      }).raise({ title: 't', dedupeKey: 'k' })
    ).toBeNull();
    expect(
      await new BroadcastBoxAlerts(() => ({
        systemError: async () => {
          throw Object.assign(new Error('SQLITE_FULL'), {
            code: 'SQLITE_FULL',
          });
        },
      })).finalizeFailed({ uploadId: 'u', error: new Error('ENOSPC') })
    ).toBeNull();
  });

  it('resolves the inbox on each alert (registration order cannot turn it off)', async () => {
    let notifier: any = null;
    const alerts = new BroadcastBoxAlerts(() => notifier);
    expect(await alerts.raise({ title: 't', dedupeKey: 'k' })).toBeNull();
    notifier = { systemError: vi.fn(async () => 7) };
    expect(await alerts.raise({ title: 't', dedupeKey: 'k' })).toBe(7);
    expect(notifier.systemError).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: 'k', severity: 'critical' })
    );
  });

  it('redaction escalated: a review hold is a warning, exhausted retries critical', async () => {
    const systemError = vi.fn(async () => 1);
    const alerts = new BroadcastBoxAlerts(() => ({ systemError }));
    await alerts.redactionEscalated({
      recordId: 'r1',
      reason: 'visibility_unknown',
    });
    await alerts.redactionEscalated({
      recordId: 'r2',
      reason: 'attempts_exhausted',
      attempts: 5,
      lastError: 'verification failed: frame not black',
    });
    expect(systemError.mock.calls[0][0]).toMatchObject({
      dedupeKey: 'bb:redaction-escalated:r1',
      severity: 'warning',
    });
    expect(systemError.mock.calls[1][0]).toMatchObject({
      dedupeKey: 'bb:redaction-escalated:r2',
      severity: 'critical',
    });
    expect(systemError.mock.calls[1][0].body).toMatch(/frame not black/);
  });
});

describe('real inbox', () => {
  let dir: string;
  let db: DatabaseService;
  let sessions: BroadcastSessionModel;
  let events: DeviceEventModel;
  let notifier: OperatorNotifier;
  let tracker: DeviceConnectionTracker;
  let service: RecordingStatusService;
  const devices = {
    getDevice: vi.fn(async (id: string) => ({
      id,
      name: id === DEVICE ? 'Chamber box' : 'Other box',
      capabilities: {},
    })),
    updateDevice: vi.fn(async () => ({})),
    updateLastSeen: vi.fn(),
    activateDevice: vi.fn(),
  };

  const inbox = async () => (await notifier.list()).notifications;
  const dedupeKeyOf = async (id: number) =>
    (
      await db
        .getAdapter()
        .query<any>(
          'SELECT dedupe_key FROM operator_notifications WHERE id = ?',
          [id]
        )
    )[0]?.dedupe_key;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-operator-alerts-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration001(db);
    for (const id of [DEVICE, OTHER]) {
      await db
        .getAdapter()
        .execute(
          `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, ?, ?, 'active', '{}')`,
          [id, `uuid-${id}`, id]
        );
    }
    sessions = new BroadcastSessionModel(db, logger);
    events = new DeviceEventModel(db, logger);
    notifier = new OperatorNotifier(db);
    tracker = new DeviceConnectionTracker(devices as any, events, logger);
    await tracker.registerConnection(DEVICE, 'client-1', 'local');
    service = new RecordingStatusService({
      sessions,
      devices: devices as any,
      tracker,
      notifier,
      events,
      logger,
    });
    await sessions.create({
      id: 's-1',
      deviceId: DEVICE,
      civicpressSessionId: 'rec-1',
      status: 'recording',
      startedAt: new Date(),
      metadata: { title: 'Council' },
    });
    await sessions.create({
      id: 's-other',
      deviceId: OTHER,
      civicpressSessionId: 'rec-other',
      status: 'recording',
      startedAt: new Date(),
      metadata: {},
    });
  });

  afterEach(async () => {
    service.stop();
    tracker.stop?.();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('capture.alert (contract section 3)', () => {
    const registry = createDefaultEventHandlers(logger);
    const send = (payload: any) =>
      registry.handleEvent(
        {
          type: 'event',
          event: 'capture.alert',
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          payload,
        } as any,
        {
          deviceId: DEVICE,
          clientId: 'client-1',
          connectionTracker: tracker,
          deviceManager: devices as any,
          deviceEventModel: events,
          logger,
          recordingStatus: service,
        }
      );
    const alert = (over: Record<string, unknown> = {}) => ({
      session_id: 's-1',
      civicpress_session_id: 'rec-1',
      kind: 'process_exited',
      detail: 'ffmpeg exited 1: Broken pipe',
      part: 1,
      at: '2026-12-30T10:00:00.000Z',
      ...over,
    });

    it('disk full: its own entry even when a disk watermark entry is still open', async () => {
      // The API health monitor's watermark entry, read but never dismissed.
      const watermark = await notifier.systemError({
        title: 'Server disk 91% full',
        dedupeKey: DISK_LOW_KEY,
        severity: 'critical',
      });
      await db
        .getAdapter()
        .execute("UPDATE operator_notifications SET status = 'read'");
      const alerts = new BroadcastBoxAlerts(() => notifier);
      const id = await alerts.diskFull({ reason: 'ENOSPC', uploadId: 'u1' });
      expect(id).not.toBe(watermark);
      expect(await dedupeKeyOf(id!)).toBe(DISK_FULL_KEY);
      const rows = (await notifier.list()).notifications;
      const full = rows.find((r) => r.id === id)!;
      expect(full.status).toBe('unread');
      expect(full.title).toMatch(/recordings cannot be received/);
      // Repeated refusals still collapse into that one entry.
      expect(await alerts.diskFull({ reason: 'ENOSPC', uploadId: 'u1' })).toBe(
        id
      );
    });

    it('stores it on the session and raises one inbox row per session and kind', async () => {
      await send(alert());
      await send(alert({ part: 2 })); // a crash loop: same key
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      expect(rows[0].severity).toBe('critical');
      expect(rows[0].title).toMatch(/Recording process stopped.*Council/);
      expect(rows[0].body).toMatch(/Broken pipe/);
      expect(await dedupeKeyOf(rows[0].id)).toBe(
        'bb:capture-alert:s-1:process_exited'
      );

      const s = (await sessions.getById('s-1'))!;
      expect(s.status).toBe('recording'); // never changes the status
      expect(s.metadata.captureAlerts?.map((a) => a.part)).toEqual([1, 2]);
      expect(s.metadata.captureAlerts?.[0]).toMatchObject({
        kind: 'process_exited',
        detail: 'ffmpeg exited 1: Broken pipe',
      });
    });

    it('disk_low and recovered are warnings, under their own keys', async () => {
      await send(alert({ kind: 'disk_low', part: null }));
      await send(alert({ kind: 'recovered', part: 3 }));
      const rows = await inbox();
      expect(rows.map((r) => r.severity).sort()).toEqual([
        'warning',
        'warning',
      ]);
      const keys = await Promise.all(rows.map((r) => dedupeKeyOf(r.id)));
      expect(keys.sort()).toEqual([
        'bb:capture-alert:s-1:disk_low',
        'bb:capture-alert:s-1:recovered',
      ]);
    });

    it('P2 kind disk_forecast_low is kept, a warning, under its own key (distinct from disk_low)', async () => {
      await send(
        alert({
          kind: 'disk_forecast_low',
          detail: '12 GB free, about 18 GB needed for 3 h',
          part: null,
        })
      );
      await send(alert({ kind: 'disk_low', part: null }));
      const rows = await inbox();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.severity)).toEqual(['warning', 'warning']);
      const forecast = rows.find((r) => /may not last/.test(r.title))!;
      expect(forecast.title).toMatch(/Device storage may not last the meeting/);
      expect(forecast.body).toMatch(/18 GB needed/);
      const keys = await Promise.all(rows.map((r) => dedupeKeyOf(r.id)));
      expect(keys.sort()).toEqual([
        'bb:capture-alert:s-1:disk_forecast_low',
        'bb:capture-alert:s-1:disk_low',
      ]);
      const s = (await sessions.getById('s-1'))!;
      expect(s.metadata.captureAlerts?.map((a) => a.kind)).toEqual([
        'disk_forecast_low',
        'disk_low',
      ]);
    });

    it('P2 kind resumed is kept on the session but raises no inbox row (the server raised bb:recording-resumed itself)', async () => {
      await send(alert({ kind: 'resumed', detail: 'gap 95 s', part: 3 }));
      expect(await inbox()).toHaveLength(0);
      const s = (await sessions.getById('s-1'))!;
      expect(s.metadata.captureAlerts?.map((a) => [a.kind, a.part])).toEqual([
        ['resumed', 3],
      ]);
    });

    it('kind resumed is handed to the resumed listener (not awaited), with the session it names', async () => {
      const calls: any[] = [];
      let release!: () => void;
      const blocked = new Promise<void>((r) => (release = r));
      service.setResumedListener(async (d, sid, entry) => {
        calls.push([d, sid, entry.kind, entry.detail]);
        await blocked; // e.g. waiting for the resume's ack
      });
      // the event handler returns although the listener is still waiting
      await send(alert({ kind: 'resumed', detail: 'gap 95 s', part: 3 }));
      await new Promise((r) => setTimeout(r, 10));
      expect(calls).toEqual([['dev-1', 's-1', 'resumed', 'gap 95 s']]);
      // other kinds are not handed over
      await send(alert({ kind: 'disk_low', part: null }));
      await new Promise((r) => setTimeout(r, 10));
      expect(calls).toHaveLength(1);
      release();
      service.setResumedListener(undefined);
    });

    it('P1 kinds join_failed and manifest_rejected are kept and critical', async () => {
      await send(
        alert({ kind: 'join_failed', detail: 'concat failed', part: 2 })
      );
      await send(
        alert({
          kind: 'manifest_rejected',
          detail: 'ERR_NOT_OWNER',
          part: null,
        })
      );
      const rows = await inbox();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.severity)).toEqual(['critical', 'critical']);
      const keys = await Promise.all(rows.map((r) => dedupeKeyOf(r.id)));
      expect(keys.sort()).toEqual([
        'bb:capture-alert:s-1:join_failed',
        'bb:capture-alert:s-1:manifest_rejected',
      ]);
      expect(rows.map((r) => r.title).sort()).toEqual([
        expect.stringMatching(/^Recording parts could not be joined/),
        expect.stringMatching(/^Recording visibility was refused/),
      ]);
      const s = (await sessions.getById('s-1'))!;
      expect(s.metadata.captureAlerts?.map((a) => a.kind)).toEqual([
        'join_failed',
        'manifest_rejected',
      ]);
    });

    it('an alert outside a session is keyed by the device', async () => {
      await send(
        alert({
          session_id: '',
          civicpress_session_id: '',
          kind: 'device_lost',
        })
      );
      const [row] = await inbox();
      expect(await dedupeKeyOf(row.id)).toBe(
        `bb:capture-alert:device-${DEVICE}:device_lost`
      );
    });

    it("another device's session is not touched", async () => {
      await send(alert({ session_id: 's-other', civicpress_session_id: '' }));
      expect(
        (await sessions.getById('s-other'))!.metadata.captureAlerts
      ).toBeUndefined();
      const [row] = await inbox();
      expect(await dedupeKeyOf(row.id)).toBe(
        `bb:capture-alert:device-${DEVICE}:process_exited`
      );
    });

    it('ignores an unknown kind or a malformed payload', async () => {
      await send(alert({ kind: 'exploded' }));
      await send(null);
      await send('x');
      expect(await inbox()).toHaveLength(0);
    });

    it('caps the history kept on the session', async () => {
      for (let i = 0; i < 25; i++) await send(alert({ part: i }));
      const list = (await sessions.getById('s-1'))!.metadata.captureAlerts!;
      expect(list).toHaveLength(20);
      expect(list[19].part).toBe(24);
    });

    it('fault: the session write fails (SQLITE_FULL) — the inbox row is still raised', async () => {
      const spy = vi
        .spyOn(BroadcastSessionModel.prototype, 'update')
        .mockRejectedValueOnce(
          Object.assign(new Error('database or disk is full'), {
            code: 'SQLITE_FULL',
          })
        );
      try {
        await expect(send(alert())).resolves.toBeUndefined();
      } finally {
        spy.mockRestore();
      }
      expect(await inbox()).toHaveLength(1);
    });
  });

  describe('finalize failed and link failed', () => {
    it('fault: ENOSPC during finalize raises bb:upload-finalize-failed:<uploadId>', async () => {
      const root = await fs.mkdtemp(join(tmpdir(), 'bb-finalize-alert-'));
      try {
        const uploadId = 'up-1';
        const up = join(root, 'tmp', 'uploads', uploadId);
        await fs.mkdir(up, { recursive: true });
        const data = Buffer.alloc(1024, 1);
        await fs.writeFile(join(up, 'chunk-0'), data);
        const storage = {
          uploadFileStream: vi.fn(async () => {
            throw Object.assign(
              new Error('ENOSPC: no space left on device, write'),
              { code: 'ENOSPC' }
            );
          }),
          deleteFile: vi.fn(),
        };
        const alerts = new BroadcastBoxAlerts(() => notifier);
        const processor = new UploadProcessor(
          {} as any,
          storage as any,
          root,
          logger,
          undefined,
          alerts
        );
        (processor as any).uploadModel = {
          getById: vi.fn(async () => ({
            id: uploadId,
            sessionId: 's-1',
            deviceId: DEVICE,
            fileName: 'meeting.mp4',
            fileSize: data.length,
            fileHash: crypto.createHash('sha256').update(data).digest('hex'),
            mimeType: 'video/mp4',
            status: 'uploading',
          })),
          update: vi.fn(async () => undefined),
        };

        await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
          /ENOSPC/
        );
        const rows = await inbox();
        expect(rows).toHaveLength(1);
        expect(rows[0].severity).toBe('critical');
        expect(rows[0].title).toMatch(/meeting\.mp4/);
        expect(rows[0].body).toMatch(/ENOSPC/);
        expect(await dedupeKeyOf(rows[0].id)).toBe(
          'bb:upload-finalize-failed:up-1'
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('fault: a persistent failure retried as new uploads raises ONE row per session', async () => {
      // P0: every device retry is a new upload id and a 500 is retried
      // without limit, so a full disk used to add one critical row per retry.
      // P1-A: a transient failure (ENOSPC) keeps the SAME upload (create is
      // idempotent, the row goes back to uploading), so its retries share
      // one dedupe key; a PERMANENT failure (hash mismatch) still fails the
      // row and the device starts a new upload, which this suppression
      // covers.
      const root = await fs.mkdtemp(join(tmpdir(), 'bb-finalize-alert-rep-'));
      try {
        const data = Buffer.alloc(256, 2);
        const failedRows: Array<{ id: string; status: string }> = [];
        const storage = {
          uploadFileStream: vi.fn(async () => {
            throw Object.assign(new Error('ENOSPC: no space left on device'), {
              code: 'ENOSPC',
            });
          }),
          deleteFile: vi.fn(),
        };
        const processor = new UploadProcessor(
          {} as any,
          storage as any,
          root,
          logger,
          undefined,
          new BroadcastBoxAlerts(() => notifier)
        );
        (processor as any).uploadModel = {
          getById: vi.fn(async (id: string) => ({
            id,
            sessionId: 's-rep',
            deviceId: DEVICE,
            fileName: 'meeting.mp4',
            fileSize: data.length,
            fileHash: 'not-the-hash', // permanent: each attempt fails its row
            mimeType: 'video/mp4',
            status: 'uploading',
          })),
          update: vi.fn(async (id: string, patch: { status?: string }) => {
            if (patch.status === 'failed')
              failedRows.push({ id, status: 'failed' });
          }),
          list: vi.fn(async () => [...failedRows].reverse()),
        };
        for (const id of ['rep-1', 'rep-2', 'rep-3']) {
          const up = join(root, 'tmp', 'uploads', id);
          await fs.mkdir(up, { recursive: true });
          await fs.writeFile(join(up, 'chunk-0'), data);
          await expect(processor.finalizeUpload(id)).rejects.toThrow(
            /Hash mismatch/
          );
        }
        const rows = await inbox();
        expect(rows).toHaveLength(1);
        expect(await dedupeKeyOf(rows[0].id)).toBe(
          'bb:upload-finalize-failed:rep-1'
        );

        // A transient failure retried on the same upload: still one row.
        const sameHash = crypto.createHash('sha256').update(data).digest('hex');
        (processor as any).uploadModel.getById = vi.fn(async (id: string) => ({
          id,
          sessionId: 's-transient',
          deviceId: DEVICE,
          fileName: 'meeting.mp4',
          fileSize: data.length,
          fileHash: sameHash,
          mimeType: 'video/mp4',
          status: 'uploading',
        }));
        (processor as any).uploadModel.list = vi.fn(async () => []);
        const tup = join(root, 'tmp', 'uploads', 'tr-1');
        await fs.mkdir(tup, { recursive: true });
        await fs.writeFile(join(tup, 'chunk-0'), data);
        for (let i = 0; i < 3; i++) {
          await expect(processor.finalizeUpload('tr-1')).rejects.toThrow(
            /ENOSPC/
          );
        }
        expect(await inbox()).toHaveLength(2);
        (processor as any).uploadModel.list = vi.fn(async () =>
          [...failedRows].reverse()
        );

        // A different session still gets its own alert.
        (processor as any).uploadModel.getById = vi.fn(async (id: string) => ({
          id,
          sessionId: 's-other',
          deviceId: DEVICE,
          fileName: 'other.mp4',
          fileSize: data.length,
          fileHash: crypto.createHash('sha256').update(data).digest('hex'),
          mimeType: 'video/mp4',
          status: 'uploading',
        }));
        (processor as any).uploadModel.list = vi.fn(async () => [
          { id: 'oth-1', status: 'failed' },
        ]);
        const up = join(root, 'tmp', 'uploads', 'oth-1');
        await fs.mkdir(up, { recursive: true });
        await fs.writeFile(join(up, 'chunk-0'), data);
        await expect(processor.finalizeUpload('oth-1')).rejects.toThrow();
        expect(await inbox()).toHaveLength(3);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('fault: the inbox write itself fails — finalize still throws its own error', async () => {
      const root = await fs.mkdtemp(join(tmpdir(), 'bb-finalize-alert2-'));
      try {
        const uploadId = 'up-2';
        await fs.mkdir(join(root, 'tmp', 'uploads', uploadId), {
          recursive: true,
        });
        // One received chunk, so the run reaches the hash check (P1-A: with
        // none it would be a missing-chunks answer, which raises no alert).
        await fs.writeFile(
          join(root, 'tmp', 'uploads', uploadId, 'chunk-0'),
          Buffer.from('x')
        );
        const alerts = new BroadcastBoxAlerts(() => ({
          systemError: async () => {
            throw new Error('SQLITE_FULL');
          },
        }));
        const processor = new UploadProcessor(
          {} as any,
          { uploadFileStream: vi.fn() } as any,
          root,
          logger,
          undefined,
          alerts
        );
        (processor as any).uploadModel = {
          getById: vi.fn(async () => ({
            id: uploadId,
            fileName: 'x.mp4',
            fileSize: 1,
            fileHash: 'nope',
            status: 'uploading',
          })),
          update: vi.fn(async () => undefined),
        };
        await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
          /Hash mismatch/
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('fault: linking the stored file throws — bb:link-failed:<uploadId>, and the session still completes', async () => {
      const handlers = new Map<string, (d: any) => Promise<void>>();
      const hooks = {
        registerHook: (name: string, fn: any) => handlers.set(name, fn),
      };
      const controller = {
        linkFileToSession: vi.fn(async () => {
          throw new Error('Session record not found: rec-1');
        }),
        handleSessionComplete: vi.fn(async () => undefined),
      };
      new BroadcastBoxWorkflowTriggers(
        hooks as any,
        controller as any,
        {} as any,
        {} as any,
        logger,
        new BroadcastBoxAlerts(() => notifier)
      ).registerTriggers();

      await handlers.get('broadcast-box:recording:complete')!({
        sessionId: 's-1',
        storageFileId: 'file-9',
        deviceId: DEVICE,
        uploadId: 'up-9',
      });
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      expect(rows[0].body).toMatch(/file-9/);
      expect(rows[0].body).toMatch(/Session record not found/);
      expect(await dedupeKeyOf(rows[0].id)).toBe('bb:link-failed:up-9');
      expect(controller.handleSessionComplete).toHaveBeenCalledWith('s-1');
    });
  });
});
