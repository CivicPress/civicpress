/**
 * MediaJobQueue (resilience P1-C) against a real SQLite database in
 * os.tmpdir() with migration 008 applied. A fake clock drives leases and
 * back-off; a fake statfs drives the 95 % heavy-job watermark.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { DatabaseService } from '@civicpress/core';
import {
  MediaJobQueue,
  classifyJobError,
  fullJitterMs,
} from '../services/media-jobs.js';
import { InsufficientStorageError } from '../utils/disk-admission.js';
import { applyMigration008, fakeStatfs } from './helpers/media-jobs-fixture.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe('classifyJobError', () => {
  it.each([
    [Object.assign(new Error('write'), { code: 'ENOSPC' }), 'transient'],
    [Object.assign(new Error('x'), { code: 'EBUSY' }), 'transient'],
    [Object.assign(new Error('x'), { code: 'SQLITE_BUSY' }), 'transient'],
    [Object.assign(new Error('x'), { code: 'SAGA_LOCK_ERROR' }), 'transient'],
    [new InsufficientStorageError('Disk 96% full'), 'transient'],
    // a child-process exit carries only the text
    [
      new Error(
        'ffmpeg exited 1: Error writing trailer: No space left on device'
      ),
      'transient',
    ],
    [new Error('SQLITE_BUSY: database is locked'), 'transient'],
    [
      new Error('Failed to acquire lock: lock timeout after 15000ms'),
      'transient',
    ],
    [
      new Error('wrapped', {
        cause: Object.assign(new Error('x'), { code: 'ENOSPC' }),
      }),
      'transient',
    ],
    [new Error('verification failed: frame not black'), 'failure'],
    [Object.assign(new Error('x'), { code: 'ERR_PROCESS_TIMEOUT' }), 'failure'],
    [Object.assign(new Error('bad input'), { permanent: true }), 'permanent'],
  ])('%s → %s', (error, expected) => {
    expect(classifyJobError(error)).toBe(expected);
  });

  it('full jitter stays inside [0, min(cap, base·2^n)]', () => {
    expect(fullJitterMs(1000, 60_000, 3, () => 0.999)).toBeLessThan(8000);
    expect(fullJitterMs(1000, 60_000, 50, () => 0.999)).toBeLessThan(60_000);
    expect(fullJitterMs(1000, 60_000, 3, () => 0)).toBe(0);
  });
});

describe('MediaJobQueue', () => {
  let dir: string;
  let db: DatabaseService;
  let now: number;
  let used: number;
  const clock = () => now;

  function makeQueue(extra: Record<string, unknown> = {}) {
    return new MediaJobQueue(db, {
      logger,
      now: clock,
      random: () => 0.5,
      leaseMs: 60_000,
      renewMs: 3_600_000, // renewal driven by tick() in tests
      maxAttempts: 3,
      disk: { statfs: fakeStatfs(() => used), reserveBytes: 0 },
      ...extra,
    });
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(os.tmpdir(), 'bb-media-jobs-'));
    expect(dir.startsWith(os.tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration008(db);
    now = 1_800_000_000_000;
    used = 50;
  });

  afterEach(async () => {
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it('ONE global slot: redaction and transcription never hold it at once', async () => {
    const q = makeQueue();
    const a = await q.claim('redaction', 'rec-1', 'raw-1');
    expect(a.ok).toBe(true);
    // Another kind, another record: still refused while the slot is held.
    const b = await q.claim('transcription', 'rec-2', 'raw-2');
    expect(b).toMatchObject({ ok: false, reason: 'busy' });
    if (a.ok) await a.lease.succeed();
    const c = await q.claim('transcription', 'rec-2', 'raw-2');
    expect(c.ok).toBe(true);
    if (c.ok) await c.lease.succeed();
    expect((await q.get('redaction', 'rec-1'))?.state).toBe('done');
  });

  it('two concurrent claims → exactly one wins', async () => {
    const q1 = makeQueue({ owner: 'h:1:a' });
    const q2 = makeQueue({ owner: 'h:2:b' });
    const results = await Promise.all([
      q1.claim('redaction', 'rec-1', 'raw-1'),
      q2.claim('transcription', 'rec-2', 'raw-2'),
      q1.claim('transcription', 'rec-3', 'raw-3'),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const running = await q1.list({ state: 'running' });
    expect(running).toHaveLength(1);
  });

  it('a transient error (ENOSPC) backs off WITHOUT using an attempt', async () => {
    const q = makeQueue();
    const c = await q.claim('redaction', 'rec-1', 'raw-1');
    if (!c.ok) throw new Error('claim');
    const r = await c.lease.fail(
      Object.assign(new Error('no space'), { code: 'ENOSPC' })
    );
    expect(r).toMatchObject({
      state: 'queued',
      attempts: 0,
      errorClass: 'transient',
    });
    const job = (await q.get('redaction', 'rec-1'))!;
    expect(job.attempts).toBe(0);
    expect(job.transientFailures).toBe(1);
    expect(job.nextRunAt).toBeGreaterThan(now);
    expect(job.lastError).toMatch(/no space/);
    // Not due yet …
    expect(await q.claim('redaction', 'rec-1', 'raw-1')).toMatchObject({
      ok: false,
      reason: 'not_due',
    });
    // … and claimable once the back-off has passed.
    now = job.nextRunAt;
    expect((await q.claim('redaction', 'rec-1', 'raw-1')).ok).toBe(true);
  });

  it('counted failures reach needs_attention at the cap; rearm gives a fresh budget', async () => {
    const q = makeQueue();
    for (let i = 1; i <= 3; i++) {
      const c = await q.claim('transcription', 'rec-1', 'raw-1');
      if (!c.ok) throw new Error(`claim ${i}: ${c.reason}`);
      const r = await c.lease.fail(new Error('whisper exited 1'));
      expect(r.attempts).toBe(i);
      expect(r.state).toBe(i < 3 ? 'queued' : 'needs_attention');
      now += 60 * 60_000;
    }
    expect(await q.claim('transcription', 'rec-1', 'raw-1')).toMatchObject({
      ok: false,
      reason: 'needs_attention',
    });
    expect(await q.rearm('rec-1')).toBe(1);
    const job = (await q.get('transcription', 'rec-1'))!;
    expect(job).toMatchObject({ state: 'queued', attempts: 0 });
    expect((await q.claim('transcription', 'rec-1', 'raw-1')).ok).toBe(true);
  });

  it('a permanent error goes straight to needs_attention', async () => {
    const q = makeQueue();
    const c = await q.claim('redaction', 'rec-1', 'raw-1');
    if (!c.ok) throw new Error('claim');
    const r = await c.lease.fail(
      Object.assign(new Error('bad'), { permanent: true })
    );
    expect(r.state).toBe('needs_attention');
  });

  it('fault: the worker dies mid-job → the lease expires and the job resumes', async () => {
    const dead = makeQueue({ owner: 'other-host:1:x' });
    const c = await dead.claim('transcription', 'rec-1', 'raw-1');
    expect(c.ok).toBe(true);
    // The process is gone: nothing renews the lease.
    const fresh = makeQueue({ owner: 'other-host:2:y' });
    expect(await fresh.claim('transcription', 'rec-1', 'raw-1')).toMatchObject({
      ok: false,
      reason: 'busy',
    });
    now += 60_001;
    const resumed = await fresh.claim('transcription', 'rec-1', 'raw-1');
    expect(resumed.ok).toBe(true);
    const job = (await fresh.get('transcription', 'rec-1'))!;
    expect(job.attempts).toBe(0); // an interruption is not a failure
    expect(job.leaseOwner).toBe('other-host:2:y');
    // The dead owner's late settle must not clobber the new run.
    if (c.ok) await c.lease.succeed();
    expect((await fresh.get('transcription', 'rec-1'))!.state).toBe('running');
  });

  it('a renewed lease outlives leaseMs', async () => {
    const q = makeQueue();
    const c = await q.claim('redaction', 'rec-1', 'raw-1');
    if (!c.ok) throw new Error('claim');
    now += 50_000;
    await c.lease.tick();
    now += 50_000; // 100 s after the claim, 50 s after the renewal
    expect(
      await makeQueue({ owner: 'x:9:z' }).claim('transcription', 'r2', 's')
    ).toMatchObject({
      ok: false,
      reason: 'busy',
    });
    expect(c.lease.signal.aborted).toBe(false);
  });

  it('boot recovery releases a lease held by a dead process on this host at once', async () => {
    const host = os.hostname();
    const crashed = makeQueue({ owner: `${host}:999999:dead` });
    expect((await crashed.claim('redaction', 'rec-1', 'raw-1')).ok).toBe(true);
    const alive = makeQueue({ owner: `${host}:1:live` });
    expect((await alive.claim('redaction', 'rec-2', 'raw-2')).ok).toBe(false);

    const boot = makeQueue({ isProcessAlive: (pid: number) => pid === 1 });
    expect(await boot.recoverOnBoot()).toBe(1);
    expect((await boot.get('redaction', 'rec-1'))!.state).toBe('queued');
  });

  it('a lease held by a live process is left alone at boot', async () => {
    const host = os.hostname();
    const other = makeQueue({ owner: `${host}:4242:live` });
    expect((await other.claim('redaction', 'rec-1', 'raw-1')).ok).toBe(true);
    const boot = makeQueue({ isProcessAlive: () => true });
    expect(await boot.recoverOnBoot()).toBe(0);
    expect((await boot.get('redaction', 'rec-1'))!.state).toBe('running');
  });

  it('D3: past the 95 % heavy watermark a claim is refused without an attempt', async () => {
    const q = makeQueue();
    used = 96;
    const r = await q.claim('redaction', 'rec-1', 'raw-1', {
      diskPaths: [dir],
    });
    expect(r).toMatchObject({ ok: false, reason: 'disk' });
    const job = (await q.get('redaction', 'rec-1'))!;
    expect(job).toMatchObject({
      state: 'queued',
      attempts: 0,
      transientFailures: 1,
    });
    expect(job.nextRunAt).toBeGreaterThanOrEqual(now + 300_000); // Retry-After
    used = 50;
    now = job.nextRunAt;
    expect(
      (await q.claim('redaction', 'rec-1', 'raw-1', { diskPaths: [dir] })).ok
    ).toBe(true);
  });

  it('a job that would not fit (neededBytes) is refused below 95 % too', async () => {
    const q = makeQueue();
    used = 60; // 40 GiB free
    const r = await q.claim('redaction', 'rec-1', 'raw-1', {
      diskPaths: [dir],
      neededBytes: 50 * 1024 ** 3,
    });
    expect(r).toMatchObject({ ok: false, reason: 'disk' });
  });

  it('the disk crossing 95 % mid-run aborts the lease with a disk reason', async () => {
    const q = makeQueue();
    const c = await q.claim('redaction', 'rec-1', 'raw-1', {
      diskPaths: [dir],
    });
    if (!c.ok) throw new Error('claim');
    used = 97;
    await c.lease.tick();
    expect(c.lease.signal.aborted).toBe(true);
    expect(c.lease.abortReason).toBeInstanceOf(InsufficientStorageError);
    const r = await c.lease.fail(c.lease.abortReason);
    expect(r).toMatchObject({ attempts: 0, errorClass: 'transient' });
  });

  it('a new raw recording on the record starts the job over', async () => {
    const q = makeQueue();
    const c = await q.claim('transcription', 'rec-1', 'raw-1');
    if (!c.ok) throw new Error('claim');
    await c.lease.fail(new Error('x'), { maxAttempts: 1 });
    expect((await q.get('transcription', 'rec-1'))!.state).toBe(
      'needs_attention'
    );
    const job = await q.ensure('transcription', 'rec-1', 'raw-2');
    expect(job).toMatchObject({
      state: 'queued',
      attempts: 0,
      subject: 'raw-2',
    });
  });

  it('keeps the publish intent across a crash', async () => {
    const q = makeQueue();
    const c = await q.claim('redaction', 'rec-1', 'raw-1');
    if (!c.ok) throw new Error('claim');
    await c.lease.setPublishIntent({
      stage: 'uploaded',
      fileId: 'pub-1',
      at: now,
    });
    now += 60_001; // crash: lease expires
    const again = await makeQueue().claim('redaction', 'rec-1', 'raw-1');
    if (!again.ok) throw new Error('reclaim');
    expect(again.lease.publishIntent).toMatchObject({ fileId: 'pub-1' });
  });

  it('defer releases the slot with no attempt used', async () => {
    const q = makeQueue();
    const c = await q.claim('redaction', 'rec-1', 'raw-1');
    if (!c.ok) throw new Error('claim');
    await c.lease.defer(0);
    expect((await q.get('redaction', 'rec-1'))!).toMatchObject({
      state: 'queued',
      attempts: 0,
    });
    expect(await q.slotHolder()).toBeNull();
  });
});
