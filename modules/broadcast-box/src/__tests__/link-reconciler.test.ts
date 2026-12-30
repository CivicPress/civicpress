/**
 * Resilience P1-G: link reconciler (gap G19 / PP-11).
 *
 * Runs the real UploadProcessor, workflow triggers, SessionController,
 * UploadJobModel and OperatorNotifier against a real SQLite database
 * (migrations 001 + 007 and the core inbox) under os.tmpdir(). The record
 * manager is a small in-memory double whose capture write can be made to
 * fail; the hook system swallows handler errors exactly as core's does.
 *
 * Fault injection (plan P1-G): the link throws -> the upload stays
 * `link_status = pending` and its session `stopping`; the next reconciler
 * pass links it, and only then is the session `complete`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as crypto from 'crypto';
import { DatabaseService, OperatorNotifier } from '@civicpress/core';
import { BroadcastSessionModel } from '../models/broadcast-session.js';
import { DeviceEventModel } from '../models/device-event.js';
import { UploadJobModel } from '../models/upload-job.js';
import { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import {
  SessionController,
  STUCK_STOPPING_MS,
  UPLOAD_MISSING_GRACE_MS,
} from '../services/session-controller.js';
import {
  BroadcastBoxAlerts,
  linkFailedKey,
} from '../services/operator-alerts.js';
import { UploadProcessor } from '../services/upload-processor.js';
import {
  RecordingLinkReconciler,
  linkBackoffMs,
  LINK_BACKOFF_BASE_MS,
  LINK_BACKOFF_CAP_MS,
  linkReconcileEnabled,
} from '../services/link-reconciler.js';
import { BroadcastBoxWorkflowTriggers } from '../workflows/triggers.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const SESSION = '11111111-2222-4333-8444-555555555555';
const RECORD = 'rec-meeting-1';
const MIN = 60_000;
const HOUR = 60 * MIN;

function stripComments(sql: string): string {
  return sql
    .split('\n')
    .map((l) => {
      const i = l.indexOf('--');
      return i >= 0 ? l.slice(0, i) : l;
    })
    .join('\n');
}

async function applyMigration(db: DatabaseService, file: string) {
  const sql = stripComments(
    readFileSync(join(__dirname, '../storage/migrations', file), 'utf-8')
  );
  for (const stmt of sql.split(';')) {
    if (stmt.trim()) await db.getAdapter().execute(stmt);
  }
}

/** In-memory storage: one stored copy per finalize. */
class FakeStorage {
  files = new Map<string, Buffer>();
  async uploadFileStream(opts: { stream: AsyncIterable<Buffer> }) {
    const parts: Buffer[] = [];
    for await (const c of opts.stream) parts.push(c as Buffer);
    const id = crypto.randomUUID();
    this.files.set(id, Buffer.concat(parts));
    return { success: true, file: { id } };
  }
  async deleteFile(id: string) {
    return this.files.delete(id);
  }
}

/** Session records with a capture block; the capture write can fail. */
class Records {
  capture = new Map<string, Record<string, unknown>>();
  failNext = 0;
  failWith: () => Error = () => new Error('database is locked');
  mergeCalls = 0;
  async getRecord(id: string) {
    return { id, type: 'session', status: 'draft', metadata: {} };
  }
  async mergeCapture(
    id: string,
    partial: Record<string, unknown>,
    _user: unknown,
    options: { precondition?: (c: Record<string, unknown>) => boolean } = {}
  ) {
    this.mergeCalls++;
    if (this.failNext > 0) {
      this.failNext--;
      throw this.failWith();
    }
    const existing = this.capture.get(id) ?? {};
    if (options.precondition && !options.precondition(existing)) return null;
    const merged = { ...existing, ...partial };
    this.capture.set(id, merged);
    return merged;
  }
}

/** Hook system that, like core's, logs and swallows handler errors. */
class Hooks {
  handlers = new Map<string, Array<(d: any) => Promise<void>>>();
  registerHook(name: string, fn: (d: any) => Promise<void>) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]);
  }
  async emit(name: string, data: any) {
    for (const fn of this.handlers.get(name) ?? []) {
      try {
        await fn(data);
      } catch {
        // swallowed, as in core
      }
    }
  }
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const plentyStatfs = async () => ({
  bsize: 4096,
  blocks: 1_000_000_000,
  bavail: 900_000_000,
});

describe('P1-G link reconciler', () => {
  let dir: string;
  let db: DatabaseService;
  let sessions: BroadcastSessionModel;
  let uploads: UploadJobModel;
  let notifier: OperatorNotifier;
  let records: Records;
  let hooks: Hooks;
  let controller: SessionController;
  let processor: UploadProcessor;
  let reconciler: RecordingLinkReconciler;
  let clock: number;
  const now = () => new Date(clock);
  const data = crypto.randomBytes(5000);

  const inbox = async () => (await notifier.list()).notifications;
  const dedupeKeys = async () =>
    (
      await db
        .getAdapter()
        .query<any>('SELECT dedupe_key FROM operator_notifications')
    ).map((r: any) => r.dedupe_key);
  const uploadRow = async (id: string) =>
    (
      await db
        .getAdapter()
        .query<any>('SELECT * FROM broadcast_uploads WHERE id = ?', [id])
    )[0];
  const sessionStatus = async (id = SESSION) =>
    (await sessions.getById(id))!.status;

  async function makeSession(
    id: string,
    civicpressSessionId = RECORD,
    status: any = 'stopping'
  ) {
    await sessions.create({
      id,
      deviceId: DEVICE,
      civicpressSessionId,
      status,
      startedAt: new Date(clock - 2 * HOUR),
      stoppedAt: new Date(clock - MIN),
      metadata: { title: `Meeting ${id}` },
    });
  }

  /** Create, send and finalize one recording; returns the upload id. */
  async function uploadRecording(sessionId = SESSION): Promise<string> {
    const up = await processor.createUpload(
      {
        sessionId,
        fileName: 'rec.mp4',
        fileSize: data.length,
        fileHash: sha(data),
        mimeType: 'video/mp4',
      },
      DEVICE
    );
    await processor.processChunk(up.id, data, 0, DEVICE);
    await processor.finalizeUpload(up.id, DEVICE);
    return up.id;
  }

  beforeEach(async () => {
    clock = Date.parse('2026-12-30T10:00:00.000Z');
    dir = mkdtempSync(join(tmpdir(), 'bb-link-reconcile-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration(db, '001_initial_schema.sql');
    await applyMigration(db, '007_upload_resume.sql');
    await applyMigration(db, '009_chunk_layout.sql');
    await db
      .getAdapter()
      .execute(
        `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, 'uuid-1', 'Box', 'active', '{}')`,
        [DEVICE]
      );
    sessions = new BroadcastSessionModel(db, logger);
    uploads = new UploadJobModel(db, logger);
    notifier = new OperatorNotifier(db);
    const alerts = new BroadcastBoxAlerts(() => notifier);
    const deviceRow = {
      id: DEVICE,
      deviceUuid: 'uuid-1',
      name: 'Box',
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
    const tracker = new DeviceConnectionTracker(
      deviceManager as any,
      new DeviceEventModel(db, logger),
      logger
    );
    await tracker.registerConnection(DEVICE, 'client-1', 'local');
    tracker.setProtocol(DEVICE, {
      outbox: 1,
      cmd_dedupe: 1,
      capture_alert: 1,
    });
    records = new Records();
    controller = new SessionController(
      deviceManager as any,
      tracker,
      null,
      { createCommand: vi.fn(() => ({})) } as any,
      records as any,
      db,
      logger,
      undefined,
      alerts
    );
    hooks = new Hooks();
    processor = new UploadProcessor(
      db,
      new FakeStorage() as any,
      dir,
      logger,
      hooks as any,
      alerts,
      { statfs: plentyStatfs, now }
    );
    await processor.initialize();
    reconciler = new RecordingLinkReconciler(
      uploads,
      controller,
      logger,
      alerts,
      { now }
    );
    new BroadcastBoxWorkflowTriggers(
      hooks as any,
      controller,
      deviceManager as any,
      processor,
      logger,
      alerts,
      reconciler
    ).registerTriggers();
    await makeSession(SESSION);
  });

  afterEach(async () => {
    reconciler.stop();
    await processor.waitForIdle();
    processor.stop();
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it('migration 007 adds the link columns', async () => {
    const cols = (
      await db.getAdapter().query<any>(`PRAGMA table_info(broadcast_uploads)`)
    ).map((c: any) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'link_status',
        'link_attempts',
        'link_next_at',
        'link_error',
      ])
    );
  });

  it('happy path: finalize links at once, marks the upload linked, completes the session', async () => {
    const id = await uploadRecording();
    const row = await uploadRow(id);
    expect(row.status).toBe('complete');
    expect(row.link_status).toBe('linked');
    expect(row.link_next_at).toBeNull();
    expect(records.capture.get(RECORD)?.av_file).toBe(row.storage_location);
    expect(await sessionStatus()).toBe('complete');
    expect(await inbox()).toEqual([]);
  });

  it('fault: the link throws -> pending, session NOT complete; linked on the next pass, then complete', async () => {
    records.failNext = 1;
    const id = await uploadRecording();

    let row = await uploadRow(id);
    expect(row.status).toBe('complete');
    expect(row.link_status).toBe('pending');
    expect(row.link_attempts).toBe(1);
    expect(row.link_error).toMatch(/database is locked/);
    expect(Date.parse(row.link_next_at)).toBe(clock + LINK_BACKOFF_BASE_MS);
    expect(await sessionStatus()).toBe('stopping'); // not complete yet
    expect(records.capture.get(RECORD)).toBeUndefined();
    expect(await inbox()).toEqual([]); // one failure is not "repeated"

    // Not due yet: the pass leaves it.
    expect(await reconciler.reconcile()).toBe(0);
    expect(records.mergeCalls).toBe(1);

    clock += LINK_BACKOFF_BASE_MS;
    expect(await reconciler.reconcile()).toBe(1);
    row = await uploadRow(id);
    expect(row.link_status).toBe('linked');
    expect(records.capture.get(RECORD)?.av_file).toBe(row.storage_location);
    expect((await sessions.getById(SESSION))!.metadata.recording?.fileId).toBe(
      row.storage_location
    );
    expect(await sessionStatus()).toBe('complete');
    expect(await inbox()).toEqual([]);

    // Nothing left to do.
    clock += HOUR;
    expect(await reconciler.reconcile()).toBe(0);
  });

  it('repeated failure: capped backoff, bb:link-failed:<uploadId> after the 3rd attempt (once), then linked', async () => {
    records.failNext = 1000;
    const id = await uploadRecording();
    const delays: number[] = [];
    for (let attempt = 2; attempt <= 12; attempt++) {
      const before = await uploadRow(id);
      clock = Date.parse(before.link_next_at);
      expect(await reconciler.reconcile()).toBe(0);
      const after = await uploadRow(id);
      expect(after.link_attempts).toBe(attempt);
      expect(after.link_status).toBe('pending'); // never gives up
      delays.push(Date.parse(after.link_next_at) - clock);
      if (attempt === 2) expect(await inbox()).toEqual([]);
      if (attempt === 3) {
        expect(await dedupeKeys()).toEqual([linkFailedKey(id)]);
        const [n] = await inbox();
        expect(n.title).toMatch(/not attached/);
        expect(n.body).toMatch(/database is locked/);
      }
    }
    expect(delays.slice(0, 4)).toEqual([
      2 * LINK_BACKOFF_BASE_MS,
      4 * LINK_BACKOFF_BASE_MS,
      8 * LINK_BACKOFF_BASE_MS,
      16 * LINK_BACKOFF_BASE_MS,
    ]);
    expect(Math.max(...delays)).toBe(LINK_BACKOFF_CAP_MS);
    expect((await inbox()).length).toBe(1); // deduped
    expect(await sessionStatus()).toBe('stopping');

    records.failNext = 0;
    clock = Date.parse((await uploadRow(id)).link_next_at);
    expect(await reconciler.reconcile()).toBe(1);
    expect((await uploadRow(id)).link_status).toBe('linked');
    expect(await sessionStatus()).toBe('complete');
  });

  it('boot pass: a pending link left by a crash (hook never ran) is linked after start()', async () => {
    // As if the API died right after the finalize committed: the row is
    // complete + pending and the hook never ran.
    hooks.handlers.clear();
    const id = await uploadRecording();
    expect((await uploadRow(id)).link_status).toBe('pending');
    expect(await sessionStatus()).toBe('stopping');

    clock += 2 * MIN; // past the link grace
    reconciler.start(60 * MIN, 5);
    const deadline = Date.now() + 5000;
    while ((await uploadRow(id)).link_status !== 'linked') {
      if (Date.now() > deadline) throw new Error('boot pass did not link');
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await sessionStatus()).toBe('complete');
  });

  it('the grace delay keeps a pass off a row the hook is still linking', async () => {
    hooks.handlers.clear();
    const id = await uploadRecording();
    expect(await reconciler.reconcile()).toBe(0); // still within the grace
    expect(records.mergeCalls).toBe(0);
    clock += 61_000;
    expect(await reconciler.reconcile()).toBe(1);
    expect((await uploadRow(id)).link_status).toBe('linked');
  });

  it('two reconcilers on one database link a due row once', async () => {
    records.failNext = 1;
    const id = await uploadRecording();
    clock += LINK_BACKOFF_BASE_MS;
    const other = new RecordingLinkReconciler(
      uploads,
      controller,
      logger,
      undefined,
      {
        now,
      }
    );
    const [a, b] = await Promise.all([
      reconciler.reconcile(),
      other.reconcile(),
    ]);
    expect(a + b).toBe(1);
    expect(records.mergeCalls).toBe(2); // the failed hook attempt + one link
    expect((await uploadRow(id)).link_status).toBe('linked');
  });

  it('a session-complete failure after the link is retried (the link itself is a no-op then)', async () => {
    const spy = vi
      .spyOn(controller, 'handleSessionComplete')
      .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    const id = await uploadRecording();
    expect((await uploadRow(id)).link_status).toBe('pending');
    expect(await sessionStatus()).toBe('stopping');

    clock += LINK_BACKOFF_BASE_MS;
    expect(await reconciler.reconcile()).toBe(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await uploadRow(id)).link_status).toBe('linked');
    expect(await sessionStatus()).toBe('complete');
  });

  it('a retried link whose record write already landed still finishes the session metadata', async () => {
    const id = await uploadRecording();
    const loc = (await uploadRow(id)).storage_location;
    // Simulate the half-done attempt: record linked, session metadata not.
    await sessions.update(SESSION, { metadata: { title: 'Meeting' } });
    await controller.linkFileToSession(SESSION, loc);
    expect((await sessions.getById(SESSION))!.metadata.recording?.fileId).toBe(
      loc
    );
  });

  it('permanent: the broadcast session is gone -> failed at once, alerted, never retried', async () => {
    records.failNext = 0;
    hooks.handlers.clear();
    const id = await uploadRecording();
    // (The upload row cascades with its session in SQLite, so the race
    // "session row gone, upload row still there" is reproduced at the
    // controller, which is what reports it.)
    vi.spyOn(controller, 'linkFileToSession').mockRejectedValue(
      new Error(`Session not found: ${SESSION}`)
    );
    clock += 2 * MIN;
    expect(await reconciler.reconcile()).toBe(0);
    const row = await uploadRow(id);
    expect(row.link_status).toBe('failed');
    expect(row.link_error).toMatch(/Session not found/);
    expect(await dedupeKeys()).toEqual([linkFailedKey(id)]);
    clock += 10 * HOUR;
    expect(await reconciler.reconcile()).toBe(0);
    expect((await uploadRow(id)).link_attempts).toBe(1);
  });

  it('an older pending recording is never linked over a newer linked one of the same record', async () => {
    const SESSION2 = '11111111-2222-4333-8444-666666666666';
    records.failNext = 1;
    const older = await uploadRecording(SESSION); // link fails
    // The meeting is recorded again; the new recording links fine.
    await makeSession(SESSION2, RECORD);
    clock += 1000;
    const newer = await uploadRecording(SESSION2);
    const newerLoc = (await uploadRow(newer)).storage_location;
    expect((await uploadRow(newer)).link_status).toBe('linked');

    clock += LINK_BACKOFF_BASE_MS;
    expect(await reconciler.reconcile()).toBe(0);
    expect((await uploadRow(older)).link_status).toBe('failed');
    expect((await uploadRow(older)).link_error).toMatch(/Superseded/);
    expect(records.capture.get(RECORD)?.av_file).toBe(newerLoc);
  });

  it('the recovered flag travels to the record on a retried link', async () => {
    records.failNext = 1;
    const up = await processor.createUpload(
      {
        sessionId: SESSION,
        fileName: 'rec.mp4',
        fileSize: data.length,
        fileHash: sha(data),
        mimeType: 'video/mp4',
        recovered: true,
      },
      DEVICE
    );
    await processor.processChunk(up.id, data, 0, DEVICE);
    await processor.finalizeUpload(up.id, DEVICE);
    clock += LINK_BACKOFF_BASE_MS;
    expect(await reconciler.reconcile()).toBe(1);
    expect(records.capture.get(RECORD)?.recording_recovered).toBe(true);
  });

  it('stuck-stopping and upload-missing sweeps leave a stored-but-unlinked session alone', async () => {
    records.failNext = 1000;
    await uploadRecording();
    expect(await sessionStatus()).toBe('stopping');

    // Stuck sweep: no device report for > 6 h would normally alert.
    await sessions.update(SESSION, {
      stoppedAt: new Date(Date.now() - STUCK_STOPPING_MS - MIN),
    });
    expect(await controller.sweepStuckStopping()).toBe(0);

    // Upload-missing: the device has nothing queued for it, twice, past
    // the grace — normally flagged `uploadMissing`.
    const t0 = Date.now();
    for (const t of [t0, t0 + UPLOAD_MISSING_GRACE_MS + 1000]) {
      await controller.reconcileWithDeviceReport(
        DEVICE,
        { sessionId: null, state: 'idle', uploadsPending: 0 } as any,
        t
      );
    }
    const s = (await sessions.getById(SESSION))!;
    expect(s.metadata.uploadMissing).toBeUndefined();
    expect(s.metadata.stuckStoppingAlert).toBeUndefined();
    expect(await dedupeKeys()).not.toContain(
      expect.stringMatching(/stuck-stopping/)
    );
  });

  describe('reconciler switched off (BROADCAST_BOX_LINK_RECONCILE_ENABLED=false)', () => {
    it('linkReconcileEnabled reads the switch (default on)', () => {
      expect(linkReconcileEnabled({})).toBe(true);
      expect(
        linkReconcileEnabled({ BROADCAST_BOX_LINK_RECONCILE_ENABLED: 'true' })
      ).toBe(true);
      expect(
        linkReconcileEnabled({ BROADCAST_BOX_LINK_RECONCILE_ENABLED: 'false' })
      ).toBe(false);
    });

    /** A processor + triggers wired as broadcast-box-services does when off. */
    function wiredOff(withHook = true) {
      const offHooks = new Hooks();
      const alerts = new BroadcastBoxAlerts(() => notifier);
      const off = new UploadProcessor(
        db,
        new FakeStorage() as any,
        dir,
        logger,
        withHook ? (offHooks as any) : undefined,
        alerts,
        { statfs: plentyStatfs, now, trackLinks: false }
      );
      new BroadcastBoxWorkflowTriggers(
        offHooks as any,
        controller,
        { getDevice: vi.fn(async () => null) } as any,
        off,
        logger,
        alerts,
        undefined
      ).registerTriggers();
      return off;
    }

    async function uploadWith(p: UploadProcessor): Promise<string> {
      await p.initialize();
      const up = await p.createUpload(
        {
          sessionId: SESSION,
          fileName: 'rec.mp4',
          fileSize: data.length,
          fileHash: sha(data),
          mimeType: 'video/mp4',
        },
        DEVICE
      );
      await p.processChunk(up.id, data, 0, DEVICE);
      await p.finalizeUpload(up.id, DEVICE);
      return up.id;
    }

    it('a link failure alerts at once and completes the session (pre-P1), the row is untracked', async () => {
      const off = wiredOff();
      records.failNext = 1;
      const id = await uploadWith(off);
      const row = await uploadRow(id);
      expect(row.status).toBe('complete');
      expect(row.link_status).toBeNull(); // nothing will retry it
      expect(await dedupeKeys()).toContain(linkFailedKey(id));
      expect(await sessionStatus()).toBe('complete');
      await off.waitForIdle();
      off.stop();
    });

    it('a stored, untracked recording does not suppress the stuck-stopping sweep', async () => {
      const off = wiredOff(false); // the hook never fires
      const id = await uploadWith(off);
      expect((await uploadRow(id)).link_status).toBeNull();
      expect(await sessionStatus()).toBe('stopping');
      await sessions.update(SESSION, {
        stoppedAt: new Date(Date.now() - STUCK_STOPPING_MS - MIN),
      });
      expect(await controller.sweepStuckStopping()).toBe(1);
      await off.waitForIdle();
      off.stop();
    });
  });

  it('a permanently failed link does not suppress the stuck-stopping sweep', async () => {
    records.failNext = 1000;
    const id = await uploadRecording();
    await db
      .getAdapter()
      .execute(
        `UPDATE broadcast_uploads SET link_status = 'failed' WHERE id = ?`,
        [id]
      );
    await sessions.update(SESSION, {
      stoppedAt: new Date(Date.now() - STUCK_STOPPING_MS - MIN),
    });
    expect(await controller.sweepStuckStopping()).toBe(1);
  });

  it('linkBackoffMs doubles from the base and is capped', () => {
    expect(linkBackoffMs(1)).toBe(LINK_BACKOFF_BASE_MS);
    expect(linkBackoffMs(2)).toBe(2 * LINK_BACKOFF_BASE_MS);
    expect(linkBackoffMs(50)).toBe(LINK_BACKOFF_CAP_MS);
    expect(linkBackoffMs(10_000)).toBe(LINK_BACKOFF_CAP_MS);
  });
});
