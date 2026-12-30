/**
 * P0-E health: /health/detailed reports database writability, free disk and
 * worker heartbeats, and answers 503 when degraded; the disk watermark raises
 * `bb:disk-low`; and the plan's fault test "force an ENOSPC finalize → an
 * inbox task appears and /health returns 503".
 *
 * Real SQLite and the real OperatorNotifier under os.tmpdir(); the route is
 * mounted on a bare express app (the API's own router factory).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { DatabaseService, OperatorNotifier } from '@civicpress/core';
import { BroadcastBoxAlerts, UploadProcessor } from '@civicpress/broadcast-box';
import {
  HealthMonitor,
  databaseWriteProbe,
  diskLevel,
  DISK_LOW_KEY,
  type StatfsLike,
} from '../health-monitor.js';
import { createHealthRouter } from '../routes/health.js';

/** A statfs reporting `usedPercent` of a 100 GiB disk. */
const disk = (usedPercent: () => number) => async (): Promise<StatfsLike> => {
  const blocks = 100 * 1024 * 256; // 4 KiB blocks → 100 GiB
  return {
    bsize: 4096,
    blocks,
    bavail: Math.round(blocks * (1 - usedPercent() / 100)),
  };
};

describe('HealthMonitor', () => {
  let dir: string;
  let db: DatabaseService;
  let notifier: OperatorNotifier;
  let used = 40;

  const dedupeKeys = async () =>
    (
      await db
        .getAdapter()
        .query<any>('SELECT dedupe_key, severity FROM operator_notifications')
    ).map((r) => `${r.dedupe_key}:${r.severity}`);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'api-health-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    notifier = new OperatorNotifier(db);
    used = 40;
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const monitor = (
    over: Partial<ConstructorParameters<typeof HealthMonitor>[0]> = {}
  ) =>
    new HealthMonitor({
      dbWrite: databaseWriteProbe(db),
      diskPaths: () => [{ label: 'data', path: dir }],
      statfs: disk(() => used),
      notifier: () => notifier,
      cacheMs: 0,
      ...over,
    });

  it('watermarks: warn 80, degraded 90, critical 95', () => {
    expect([10, 80, 89.9, 90, 94.9, 95, 100].map(diskLevel)).toEqual([
      'ok',
      'warning',
      'warning',
      'degraded',
      'degraded',
      'critical',
      'critical',
    ]);
  });

  it('healthy: a real write succeeds, the disk has room, workers beat', async () => {
    const m = monitor();
    m.registerHeartbeat('redaction', () => ({
      running: true,
      busy: false,
      lastBeatAt: Date.now() - 10_000,
      pollIntervalMs: 15_000,
    }));
    m.registerHeartbeat('transcription', () => null); // not on this host
    const r = await m.check();
    expect(r.status).toBe('healthy');
    expect(r.checks.database.status).toBe('ok');
    expect(r.checks.disk).toEqual([
      expect.objectContaining({ label: 'data', status: 'ok', level: 'ok' }),
    ]);
    expect(r.checks.workers.map((w) => [w.name, w.status])).toEqual([
      ['redaction', 'ok'],
    ]);
    // The probe really wrote.
    const rows = await db.getAdapter().query<any>('SELECT * FROM health_probe');
    expect(rows).toHaveLength(1);
    // No path in the report: the endpoint is unauthenticated.
    expect(JSON.stringify(r)).not.toContain(dir);
  });

  it('fault: SQLITE_FULL on the write → degraded', async () => {
    const m = monitor({
      dbWrite: async () => {
        throw Object.assign(
          new Error('SQLITE_FULL: database or disk is full'),
          {
            code: 'SQLITE_FULL',
          }
        );
      },
    });
    const r = await m.check();
    expect(r.status).toBe('degraded');
    expect(r.checks.database).toMatchObject({ status: 'fail' });
    expect(r.problems.join()).toMatch(/SQLITE_FULL/);
  });

  it('a closed database handle cannot write: not healthy', async () => {
    const m = monitor();
    await db.close();
    const r = await m.check();
    expect(r.checks.database.status).toBe('fail');
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
  });

  it('disk: 85 % is a warning (still healthy), 91 % degraded, statfs error degraded', async () => {
    used = 85;
    let r = await monitor().check();
    expect(r.status).toBe('healthy');
    expect(r.checks.disk[0]).toMatchObject({
      status: 'warning',
      level: 'warning',
    });
    used = 91;
    r = await monitor().check();
    expect(r.status).toBe('degraded');
    expect(r.problems.join()).toMatch(/data disk 91\.0% used/);
    r = await monitor({
      statfs: async () => {
        throw new Error('EIO');
      },
    }).check();
    expect(r.status).toBe('degraded');
  });

  it('workers: stale when idle past max(3x poll, 5 min); busy and stopped are not degraded', async () => {
    const now = Date.now();
    const m = monitor({ now: () => now });
    let hb = {
      running: true,
      busy: false,
      lastBeatAt: now - 6 * 60_000,
      pollIntervalMs: 15_000,
    };
    m.registerHeartbeat('redaction', () => hb);
    expect((await m.check()).status).toBe('degraded');
    hb = { ...hb, busy: true }; // a two-hour encode
    expect((await m.check()).status).toBe('healthy');
    hb = { ...hb, busy: false, running: false };
    const r = await m.check();
    expect(r.status).toBe('healthy');
    expect(r.checks.workers[0].status).toBe('stopped');
    hb = {
      running: true,
      busy: false,
      lastBeatAt: now - 4 * 60_000,
      pollIntervalMs: 15_000,
    };
    expect((await m.check()).status).toBe('healthy');
    // A throwing heartbeat getter is treated as not running here.
    m.registerHeartbeat('redaction', () => {
      throw new Error('boom');
    });
    expect((await m.check()).status).toBe('healthy');
  });

  it('caches the report so an unauthenticated caller cannot hammer the database', async () => {
    const dbWrite = vi.fn(async () => undefined);
    const m = monitor({ dbWrite, cacheMs: 60_000 });
    await Promise.all([m.check(), m.check(), m.check()]);
    await m.check();
    expect(dbWrite).toHaveBeenCalledTimes(1);
    await m.check({ fresh: true });
    expect(dbWrite).toHaveBeenCalledTimes(2);
  });

  it('bb:disk-low: warning at 80 %, escalated in place at 90 %, once per crossing', async () => {
    const m = monitor();
    used = 50;
    expect(await m.checkDiskAndAlert()).toBeNull();
    used = 82;
    expect(await m.checkDiskAndAlert()).toBe('warning');
    expect(await m.checkDiskAndAlert()).toBeNull(); // already told
    used = 93;
    expect(await m.checkDiskAndAlert()).toBe('critical');
    expect(await m.checkDiskAndAlert()).toBeNull();
    // One row, escalated to critical (same dedupe key).
    expect(await dedupeKeys()).toEqual([`${DISK_LOW_KEY}:critical`]);

    // Freed, then full again: told again.
    used = 60;
    expect(await m.checkDiskAndAlert()).toBeNull();
    const [row] = (await notifier.list()).notifications;
    await notifier.dismiss(row.id);
    used = 81;
    expect(await m.checkDiskAndAlert()).toBe('warning');
  });

  it('fault: the inbox write fails — the alert is retried on the next check', async () => {
    used = 92;
    const spy = vi.spyOn(notifier, 'systemError').mockResolvedValueOnce(null);
    const m = monitor();
    expect(await m.checkDiskAndAlert()).toBeNull();
    spy.mockRestore();
    expect(await m.checkDiskAndAlert()).toBe('critical');
  });
});

describe('fault: ENOSPC finalize → an inbox task appears and /health/detailed returns 503', () => {
  let dir: string;
  let db: DatabaseService;
  let notifier: OperatorNotifier;
  let server: Server;
  let base: string;
  let used = 40;
  const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'api-health-enospc-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    notifier = new OperatorNotifier(db);
    const monitor = new HealthMonitor({
      dbWrite: databaseWriteProbe(db),
      diskPaths: () => [
        { label: 'data', path: dir },
        { label: 'system', path: dir },
      ],
      statfs: disk(() => used),
      notifier: () => notifier,
      cacheMs: 0,
    });
    const app = express();
    app.use(
      '/health',
      createHealthRouter(() => monitor)
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs end to end', async () => {
    // Healthy to begin with.
    let res = await globalThis.fetch(`${base}/health/detailed`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.status).toBe('healthy');

    // The disk fills; the finalize copy hits ENOSPC.
    used = 99;
    const uploadId = 'up-enospc';
    const chunkDir = join(dir, 'tmp', 'uploads', uploadId);
    await fs.mkdir(chunkDir, { recursive: true });
    const data = Buffer.alloc(4096, 3);
    await fs.writeFile(join(chunkDir, 'chunk-0'), data);
    const storage = {
      uploadFileStream: async () => {
        throw Object.assign(
          new Error('ENOSPC: no space left on device, write'),
          {
            code: 'ENOSPC',
          }
        );
      },
      deleteFile: async () => true,
    };
    const processor = new UploadProcessor(
      {} as any,
      storage as any,
      dir,
      logger,
      undefined,
      new BroadcastBoxAlerts(() => notifier)
    );
    (processor as any).uploadModel = {
      getById: async () => ({
        id: uploadId,
        sessionId: 's-1',
        deviceId: 'd-1',
        fileName: 'council.mp4',
        fileSize: data.length,
        fileHash: crypto.createHash('sha256').update(data).digest('hex'),
        mimeType: 'video/mp4',
        status: 'uploading',
      }),
      update: async () => undefined,
    };
    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(/ENOSPC/);

    // The operator has a task for it …
    const { notifications } = await notifier.list();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      type: 'system_error',
      severity: 'critical',
      status: 'unread',
    });
    expect(notifications[0].body).toMatch(/ENOSPC/);
    const [{ dedupe_key }] = await db
      .getAdapter()
      .query<any>('SELECT dedupe_key FROM operator_notifications');
    expect(dedupe_key).toBe(`bb:upload-finalize-failed:${uploadId}`);
    // … nothing but the chunks is left behind (P1-A, D3: a transient
    // failure keeps them so the retry needs no re-send) …
    expect(await fs.readdir(chunkDir)).toEqual(['chunk-0']);

    // … and health says so, with 503.
    res = await globalThis.fetch(`${base}/health/detailed`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as any;
    expect(body.data.status).toBe('degraded');
    expect(body.data.problems.join(' ')).toMatch(/disk 99\.0% used/);
    expect(body.data.checks.database.status).toBe('ok');

    // Space freed: healthy again.
    used = 50;
    res = await globalThis.fetch(`${base}/health/detailed`);
    expect(res.status).toBe(200);
  });

  it('plain /health stays a liveness probe (200 while degraded)', async () => {
    used = 99;
    const res = await globalThis.fetch(`${base}/health`);
    expect(res.status).toBe(200);
  });
});
