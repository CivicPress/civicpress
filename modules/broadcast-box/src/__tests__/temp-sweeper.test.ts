/**
 * Resilience P0-A (G05): the boot + hourly sweeper of stale scratch files.
 * Everything here lives under one mkdtemp root (uploads dir, a stand-in for
 * the OS temp dir, and a local storage root), removed after each test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  TempSweeper,
  STORAGE_TEMP_SUFFIX,
} from '../services/temp-sweeper.js';
import type { UploadJob } from '../types/index.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

let root: string;
let uploadsDir: string;
let tmpDir: string;
let storageRoot: string;

async function makeDir(
  p: string,
  ageMs: number,
  files: Record<string, number> = {}
) {
  await fs.mkdir(p, { recursive: true });
  const t = new Date(NOW - ageMs);
  for (const [name, size] of Object.entries(files)) {
    const f = path.join(p, name);
    await fs.writeFile(f, Buffer.alloc(size, 1));
    await fs.utimes(f, t, t);
  }
  await fs.utimes(p, t, t);
}

async function exists(p: string) {
  return fs.stat(p).then(
    () => true,
    () => false
  );
}

function row(
  id: string,
  status: UploadJob['status'],
  ageMs: number
): UploadJob {
  return {
    id,
    sessionId: 's',
    deviceId: 'd',
    filePath: '',
    fileName: 'rec.mp4',
    fileSize: 1,
    fileHash: 'h',
    mimeType: 'video/mp4',
    status,
    progressPercent: 0,
    createdAt: new Date(NOW - ageMs),
    updatedAt: new Date(NOW - ageMs),
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-sweeper-'));
  uploadsDir = path.join(root, 'tmp', 'uploads');
  tmpDir = path.join(root, 'ostmp');
  storageRoot = path.join(root, 'storage');
  await fs.mkdir(uploadsDir, { recursive: true });
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.mkdir(path.join(storageRoot, 'recordings_raw'), { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function makeSweeper(
  rows: Record<string, UploadJob>,
  extra: Record<string, unknown> = {}
) {
  const uploads = {
    getById: vi.fn(async (id: string) => rows[id] ?? null),
    update: vi.fn(async () => undefined),
  };
  const sweeper = new TempSweeper({
    uploadsDir,
    uploads,
    tmpDir,
    now: () => NOW,
    storage: { getLocalStorageRoot: () => storageRoot },
    ...extra,
  });
  return { sweeper, uploads };
}

describe('TempSweeper: upload directories', () => {
  it('removes dirs of failed and complete uploads, whatever their age', async () => {
    await makeDir(path.join(uploadsDir, 'u-failed'), 60_000, {
      'chunk-0': 100,
      'rec.mp4': 50,
    });
    await makeDir(path.join(uploadsDir, 'u-complete'), 60_000, {
      'chunk-0': 10,
    });
    const { sweeper } = makeSweeper({
      'u-failed': row('u-failed', 'failed', 60_000),
      'u-complete': row('u-complete', 'complete', 60_000),
    });

    const r = await sweeper.sweep();

    expect(await exists(path.join(uploadsDir, 'u-failed'))).toBe(false);
    expect(await exists(path.join(uploadsDir, 'u-complete'))).toBe(false);
    expect(r.bytesFreed).toBe(160);
  });

  it('never touches an upload that is still uploading/processing with recent activity', async () => {
    await makeDir(path.join(uploadsDir, 'u-live'), 60_000, { 'chunk-0': 10 });
    await makeDir(path.join(uploadsDir, 'u-proc'), 2 * DAY, { 'chunk-0': 10 });
    const { sweeper, uploads } = makeSweeper({
      'u-live': row('u-live', 'uploading', 60_000),
      // files are old but the ROW was touched recently: still live
      'u-proc': row('u-proc', 'processing', 60_000),
    });

    await sweeper.sweep();

    expect(await exists(path.join(uploadsDir, 'u-live'))).toBe(true);
    expect(await exists(path.join(uploadsDir, 'u-proc'))).toBe(true);
    expect(uploads.update).not.toHaveBeenCalled();
  });

  it('an upload idle > 24 h (row AND files) is marked failed, then its dir removed', async () => {
    await makeDir(path.join(uploadsDir, 'u-stale'), 2 * DAY, { 'chunk-0': 10 });
    const { sweeper, uploads } = makeSweeper({
      'u-stale': row('u-stale', 'uploading', 2 * DAY),
    });

    const r = await sweeper.sweep();

    expect(uploads.update).toHaveBeenCalledWith(
      'u-stale',
      expect.objectContaining({
        status: 'failed',
        error: expect.stringMatching(/Abandoned/),
      })
    );
    expect(r.uploadsMarkedFailed).toEqual(['u-stale']);
    expect(await exists(path.join(uploadsDir, 'u-stale'))).toBe(false);
  });

  it('keeps the files when marking the stale row failed fails (state and disk stay in step)', async () => {
    await makeDir(path.join(uploadsDir, 'u-stale'), 2 * DAY, { 'chunk-0': 10 });
    const { sweeper, uploads } = makeSweeper({
      'u-stale': row('u-stale', 'uploading', 2 * DAY),
    });
    uploads.update.mockRejectedValue(new Error('SQLITE_FULL'));

    const r = await sweeper.sweep();

    expect(await exists(path.join(uploadsDir, 'u-stale'))).toBe(true);
    expect(r.errors[0].error).toMatch(/SQLITE_FULL/);
  });

  it('a dir with no row is removed only once old (the dir is created just before its row)', async () => {
    await makeDir(path.join(uploadsDir, 'u-new'), 60_000);
    await makeDir(path.join(uploadsDir, 'u-orphan'), 2 * DAY, {
      'chunk-3': 10,
    });
    const { sweeper } = makeSweeper({});

    await sweeper.sweep();

    expect(await exists(path.join(uploadsDir, 'u-new'))).toBe(true);
    expect(await exists(path.join(uploadsDir, 'u-orphan'))).toBe(false);
  });

  it('leaves a dir alone when the row lookup fails', async () => {
    await makeDir(path.join(uploadsDir, 'u-x'), 2 * DAY);
    const { sweeper, uploads } = makeSweeper({});
    uploads.getById.mockRejectedValue(new Error('db locked'));
    await sweeper.sweep();
    expect(await exists(path.join(uploadsDir, 'u-x'))).toBe(true);
  });
});

describe('TempSweeper: job temp dirs and storage temp files', () => {
  it('removes redaction-/transcribe-av-/whisper- dirs older than 24 h only', async () => {
    await makeDir(path.join(tmpDir, 'redaction-old'), 2 * DAY, {
      'redacted.mp4': 10,
    });
    await makeDir(path.join(tmpDir, 'transcribe-av-old'), 2 * DAY);
    await makeDir(path.join(tmpDir, 'whisper-old'), 2 * DAY);
    await makeDir(path.join(tmpDir, 'redaction-running'), 60_000);
    await makeDir(path.join(tmpDir, 'unrelated-old'), 10 * DAY);
    const { sweeper } = makeSweeper({});

    const r = await sweeper.sweep();

    expect(r.tempDirsRemoved.map((p) => path.basename(p)).sort()).toEqual([
      'redaction-old',
      'transcribe-av-old',
      'whisper-old',
    ]);
    expect(await exists(path.join(tmpDir, 'redaction-running'))).toBe(true);
    expect(await exists(path.join(tmpDir, 'unrelated-old'))).toBe(true);
  });

  it('a temp dir with a recently written file inside is kept', async () => {
    const d = path.join(tmpDir, 'whisper-busy');
    await makeDir(d, 2 * DAY);
    await fs.writeFile(path.join(d, 'out.json'), '{}'); // mtime = real now ≈ fresh
    const { sweeper } = makeSweeper({}, { now: () => Date.now() });
    await sweeper.sweep();
    expect(await exists(d)).toBe(true);
  });

  it('removes storage temp files older than 24 h under local storage, keeps fresh ones and real files', async () => {
    const dir = path.join(storageRoot, 'recordings_raw');
    await makeDir(dir, 0);
    const old = path.join(dir, `a.mp4${STORAGE_TEMP_SUFFIX}`);
    const fresh = path.join(dir, `b.mp4${STORAGE_TEMP_SUFFIX}`);
    const real = path.join(dir, 'c.mp4');
    for (const f of [old, fresh, real]) await fs.writeFile(f, 'x');
    const t = new Date(NOW - 2 * DAY);
    await fs.utimes(old, t, t);
    await fs.utimes(real, t, t);
    await fs.utimes(fresh, new Date(NOW - 1000), new Date(NOW - 1000));
    const { sweeper } = makeSweeper({});

    const r = await sweeper.sweep();

    expect(r.partFilesRemoved).toEqual([old]);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(real)).toBe(true);
  });

  it('never deletes a real stored file whose own extension is .part', async () => {
    // An upload named `backup.part` (folder allows '*') is stored as
    // `backup_<uuid>.part` with a storage_files row. It is user data.
    const dir = path.join(storageRoot, 'documents');
    await makeDir(dir, 0);
    const stored = path.join(
      dir,
      'backup_0b6f7c1e-4d2a-4c1b-9f3e-2a1d5e6f7a8b.part'
    );
    await fs.writeFile(stored, 'user bytes');
    const t = new Date(NOW - 30 * DAY);
    await fs.utimes(stored, t, t);
    const { sweeper } = makeSweeper({});

    const r = await sweeper.sweep();

    expect(r.partFilesRemoved).toEqual([]);
    expect(await exists(stored)).toBe(true);
  });
});

describe('TempSweeper: orphan report is a dry run', () => {
  it('reports at boot (and every Nth sweep), deletes nothing', async () => {
    const report = {
      provider: 'local',
      inStorage: 1,
      inStorageBytes: 1_870_000_000,
      inDatabase: 0,
      mismatched: 0,
      sample: [
        {
          type: 'in_storage',
          path: '/x/recordings/a.mp4',
          size: 1_870_000_000,
        },
      ],
    };
    const reportOrphans = vi.fn().mockResolvedValue(report);
    const { sweeper } = makeSweeper(
      {},
      {
        storage: {
          getLocalStorageRoot: () => storageRoot,
          getOrphanedFileCleaner: () => ({ reportOrphans }),
          config: { active_provider: 'local' },
        },
        orphanReportEvery: 3,
      }
    );

    const first = await sweeper.sweep();
    await sweeper.sweep();
    await sweeper.sweep();
    await sweeper.sweep();

    expect(first.orphanReport).toEqual(report);
    expect(reportOrphans).toHaveBeenCalledTimes(2); // sweeps 1 and 4
    expect(reportOrphans).toHaveBeenCalledWith('local');
  });
});
