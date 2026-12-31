/**
 * Resilience P1-B, platform side: disk-efficient finalize and admission
 * control, through a real SQLite upload table (migrations 001 + 007) and the
 * REAL storage service (local provider), all under os.tmpdir().
 *
 *  - the chunks are combined and hashed in one pass straight into the
 *    storage temp file next to the final name, then renamed: one copy, no
 *    combined file in tmp/uploads, peak disk about 2S (was 3S);
 *  - ENOSPC injected at each step (chunk write, chunk rename, combine,
 *    rename onto the final name, storage row insert, upload row insert)
 *    leaves no orphan and a retryable row, and the retry then succeeds;
 *  - free-space admission before create, chunk and finalize (507
 *    ERR_INSUFFICIENT_STORAGE + Retry-After); finalize checks the filesystem
 *    the copy lands on;
 *  - a crashed run's storage temp file is removed by the next run.
 *
 * ENOSPC is injected into `fs/promises` as the upload processor sees it
 * (vi.mock) and into node's shared `fs.promises.rename`, which the storage
 * dist's atomic commit uses.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import nodeFs, {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import * as crypto from 'crypto';
import { DatabaseService } from '@civicpress/core';
import { CloudUuidStorageService, PART_SUFFIX } from '@civicpress/storage';
import {
  UploadProcessor,
  type UploadProcessorOptions,
} from '../services/upload-processor.js';
import {
  UploadHttpError,
  retryableUploadError,
} from '../services/upload-errors.js';
import { InsufficientStorageError } from '../utils/disk-admission.js';

const faults = vi.hoisted(() => ({
  /** Error for writes to a file opened with 'w', after `afterWrites` writes. */
  write: null as null | {
    match: (p: string) => boolean;
    afterWrites: number;
    error: () => Error;
  },
  /** Error for a rename (processor side). */
  rename: null as null | ((from: string, to: string) => Error | null),
  /** Every path the processor opened for writing. */
  opened: [] as string[],
  /** Called right before the processor's open('w') returns. */
  onOpen: null as null | ((p: string) => void),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const open = async (p: any, flags?: any, mode?: any) => {
    const handle = await real.open(p, flags, mode);
    if (flags !== 'w') return handle;
    const file = String(p);
    faults.opened.push(file);
    faults.onOpen?.(file);
    const f = faults.write;
    if (!f || !f.match(file)) return handle;
    let writes = 0;
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'write') {
          return async (...args: any[]) => {
            if (writes++ >= f.afterWrites) throw f.error();
            return (target.write as any)(...args);
          };
        }
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  };
  const rename = async (a: any, b: any) => {
    const e = faults.rename?.(String(a), String(b));
    if (e) throw e;
    return real.rename(a, b);
  };
  return { ...real, open, rename, default: { ...real, open, rename } };
});

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const SESSION = '11111111-2222-4333-8444-555555555555';
const CHUNK = 4096;
const MB = 1024 * 1024;

const enospc = () =>
  Object.assign(new Error('ENOSPC: no space left on device, write'), {
    code: 'ENOSPC',
  });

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

class StorageDb {
  files = new Map<string, any>();
  failInsert: Error | null = null;
  /** Never resolves (a process killed mid-insert); called when reached. */
  hangInsert: (() => void) | null = null;
  async createStorageFile(f: any) {
    if (this.failInsert) throw this.failInsert;
    if (this.hangInsert) {
      this.hangInsert();
      return new Promise(() => {});
    }
    this.files.set(f.id, f);
  }
  async getStorageFileById(id: string) {
    return this.files.get(id) ?? null;
  }
  async getStorageFilesByFolder(folder: string) {
    return [...this.files.values()].filter((f) => f.folder === folder);
  }
  async deleteStorageFile(id: string) {
    return this.files.delete(id);
  }
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: nodeFs.Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

function bytesUnder(dir: string): number {
  return listFiles(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const plenty = { bsize: 4096, blocks: 1_000_000_000, bavail: 900_000_000 };

describe('P1-B disk-efficient finalize + admission (real storage)', () => {
  let dir: string;
  let uploadsDir: string;
  let storageRoot: string;
  let db: DatabaseService;
  let storageDb: StorageDb;
  let storage: CloudUuidStorageService;
  let alerts: {
    finalizeFailed: ReturnType<typeof vi.fn>;
    diskFull: ReturnType<typeof vi.fn>;
  };
  let hooks: { emit: ReturnType<typeof vi.fn> };
  let statfs: ReturnType<typeof vi.fn>;
  let processor: UploadProcessor;
  const data = crypto.randomBytes(CHUNK * 7 + 123); // 8 chunks, last short
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += CHUNK) {
    parts.push(data.subarray(i, i + CHUNK));
  }

  const make = (options: UploadProcessorOptions = {}) =>
    new UploadProcessor(db, storage, dir, logger, hooks as any, alerts as any, {
      statfs: statfs as any,
      ...options,
    });

  const req = (over: Record<string, unknown> = {}) => ({
    sessionId: SESSION,
    fileName: 'rec.mp4',
    fileSize: data.length,
    fileHash: sha(data),
    mimeType: 'video/mp4',
    ...over,
  });

  const row = async (id: string) =>
    (
      await db
        .getAdapter()
        .query<any>('SELECT * FROM broadcast_uploads WHERE id = ?', [id])
    )[0];

  const uploadDirOf = (id: string) => join(uploadsDir, id);

  async function createAndSend(): Promise<string> {
    const up = await processor.createUpload(req(), DEVICE);
    for (let i = 0; i < parts.length; i++) {
      await processor.processChunk(up.id, parts[i], i, DEVICE);
    }
    return up.id;
  }

  /** Every recording file in storage (not sidecars, not temp files). */
  const storedRecordings = () =>
    listFiles(storageRoot).filter(
      (f) => !f.endsWith('.meta.json') && !f.endsWith(PART_SUFFIX)
    );
  const tempFiles = () =>
    listFiles(storageRoot).filter((f) => f.endsWith(PART_SUFFIX));
  const chunkNames = (id: string) => parts.map((_, i) => `chunk-${i}`).sort();

  /** Nothing of the failed attempt is left; the chunks are intact. */
  async function expectRetryable(id: string, code: string) {
    expect(readdirSync(uploadDirOf(id)).sort()).toEqual(chunkNames(id));
    expect(listFiles(storageRoot)).toEqual([]);
    expect(storageDb.files.size).toBe(0);
    const r = await row(id);
    expect(r.status).toBe('uploading');
    expect(r.last_error_code).toBe(code);
    expect(r.lease_owner).toBeNull();
    expect(r.link_status).toBeNull();
  }

  async function expectRetrySucceeds(id: string) {
    const loc = await processor.finalizeUpload(id, DEVICE);
    expect(storageDb.files.has(loc)).toBe(true);
    expect(storedRecordings()).toHaveLength(1);
    expect(tempFiles()).toEqual([]);
    expect(readFileSync(join(storageRoot, storedRecordings()[0]))).toEqual(
      data
    );
    expect((await row(id)).status).toBe('complete');
    expect(existsSync(uploadDirOf(id))).toBe(false);
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-upload-disk-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    uploadsDir = join(dir, 'tmp', 'uploads');
    storageRoot = join(dir, 'storage');
    mkdirSync(join(storageRoot, 'recordings_raw'), { recursive: true });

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
        `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, 'u-1', 'Box', 'active', '{}')`,
        [DEVICE]
      );
    await db
      .getAdapter()
      .execute(
        `INSERT INTO broadcast_sessions (id, device_id, civicpress_session_id, status) VALUES (?, ?, 'rec-1', 'stopping')`,
        [SESSION, DEVICE]
      );

    storage = new CloudUuidStorageService(
      {
        backend: { type: 'local' },
        active_provider: 'local',
        providers: {
          local: { type: 'local', enabled: true, path: storageRoot },
        },
        folders: {
          recordings_raw: {
            path: 'recordings_raw',
            access: 'private',
            allowed_types: ['*'],
            max_size: '100MB',
          },
        },
        global: { circuit_breaker_enabled: false, quota_enforcement: false },
        metadata: {},
      } as any,
      dir
    );
    (storage as any).logger = logger;
    storageDb = new StorageDb();
    storage.setDatabaseService(storageDb as any);

    faults.write = null;
    faults.rename = null;
    faults.opened = [];
    faults.onOpen = null;
    alerts = {
      finalizeFailed: vi.fn().mockResolvedValue(1),
      diskFull: vi.fn().mockResolvedValue(1),
    };
    hooks = { emit: vi.fn().mockResolvedValue(undefined) };
    statfs = vi.fn(async () => plenty);
    processor = make();
    await processor.initialize();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    faults.write = null;
    faults.rename = null;
    faults.onOpen = null;
    await processor.waitForIdle();
    processor.stop();
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  describe('finalize writes one copy, in place', () => {
    it('combines straight into the storage temp file, renames it, and never streams a second copy', async () => {
      const id = await createAndSend();
      const streamed = vi.spyOn(storage, 'uploadFileStream');

      // Peak disk: measured when the temp file is renamed onto its final
      // name, i.e. with the chunks and the full copy both on disk.
      let peak = 0;
      const realRename = nodeFs.promises.rename;
      vi.spyOn(nodeFs.promises, 'rename').mockImplementation(
        async (from: any, to: any) => {
          peak = Math.max(
            peak,
            bytesUnder(uploadsDir) + bytesUnder(storageRoot)
          );
          return realRename(from, to);
        }
      );

      const loc = await processor.finalizeUpload(id, DEVICE);

      expect(streamed).not.toHaveBeenCalled();
      // The combine target was the storage temp file, inside the storage
      // root, next to the final name; nothing was combined in tmp/uploads.
      const combineTargets = faults.opened.filter(
        (p) => !/\.chunk-\d+\.[0-9a-f]+\.tmp$/.test(p)
      );
      expect(combineTargets).toHaveLength(1);
      expect(combineTargets[0].endsWith(PART_SUFFIX)).toBe(true);
      expect(combineTargets[0].startsWith(storageRoot)).toBe(true);
      expect(combineTargets[0]).toBe(
        join(storageRoot, storedRecordings()[0]) + PART_SUFFIX
      );

      expect(peak).toBeGreaterThanOrEqual(2 * data.length);
      expect(peak).toBeLessThan(2 * data.length + 64 * 1024); // ~2S, not 3S

      expect(storageDb.files.get(loc)?.size).toBe(data.length);
      expect(storedRecordings()).toHaveLength(1);
      expect(tempFiles()).toEqual([]);
      expect(existsSync(uploadDirOf(id))).toBe(false);
      const r = await row(id);
      expect(r.status).toBe('complete');
      expect(r.storage_location).toBe(loc);
    });

    it('a storage service that cannot stage still finalizes by streaming (fallback)', async () => {
      (storage as any).beginLocalStagedUpload = undefined;
      const id = await createAndSend();
      const streamed = vi.spyOn(storage, 'uploadFileStream');
      await expectRetrySucceeds(id);
      expect(streamed).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('ENOSPC at each step: no orphan, retryable row, retry succeeds', () => {
    it('combine: the disk fills part-way through writing the storage temp file', async () => {
      const id = await createAndSend();
      faults.write = {
        match: (p) => p.endsWith(PART_SUFFIX),
        afterWrites: 3,
        error: enospc,
      };
      const err = await processor.finalizeUpload(id, DEVICE).catch((e) => e);
      expect(err).toBeInstanceOf(UploadHttpError);
      expect(err.httpStatus).toBe(507);
      expect(err.code).toBe('ERR_INSUFFICIENT_STORAGE');
      expect(err.retryAfterSeconds).toBeGreaterThan(0);
      await expectRetryable(id, 'ERR_INSUFFICIENT_STORAGE');
      expect(alerts.finalizeFailed).toHaveBeenCalledTimes(1);

      faults.write = null;
      await expectRetrySucceeds(id);
    });

    it('rename onto the final name fails with ENOSPC', async () => {
      const id = await createAndSend();
      const realRename = nodeFs.promises.rename;
      vi.spyOn(nodeFs.promises, 'rename').mockImplementation(
        async (from: any, to: any) => {
          if (String(from).endsWith(PART_SUFFIX)) throw enospc();
          return realRename(from, to);
        }
      );
      const err = await processor.finalizeUpload(id, DEVICE).catch((e) => e);
      expect(err?.code).toBe('ERR_INSUFFICIENT_STORAGE');
      await expectRetryable(id, 'ERR_INSUFFICIENT_STORAGE');

      vi.mocked(nodeFs.promises.rename).mockRestore();
      await expectRetrySucceeds(id);
    });

    it('storage row insert fails (SQLITE_FULL): the renamed file is rolled back', async () => {
      const id = await createAndSend();
      storageDb.failInsert = Object.assign(
        new Error('SQLITE_FULL: database or disk is full'),
        { code: 'SQLITE_FULL' }
      );
      const err = await processor.finalizeUpload(id, DEVICE).catch((e) => e);
      expect(err?.code).toBe('ERR_INSUFFICIENT_STORAGE');
      await expectRetryable(id, 'ERR_INSUFFICIENT_STORAGE');

      storageDb.failInsert = null;
      await expectRetrySucceeds(id);
    });

    it('chunk write: no temp chunk left, the chunk is not counted, the resend lands', async () => {
      const up = await processor.createUpload(req(), DEVICE);
      await processor.processChunk(up.id, parts[0], 0, DEVICE);
      faults.write = {
        match: (p) => /\.chunk-1\.[0-9a-f]+\.tmp$/.test(p),
        afterWrites: 0,
        error: enospc,
      };
      const err = await processor
        .processChunk(up.id, parts[1], 1, DEVICE)
        .catch((e) => e);
      expect(err?.code).toBe('ENOSPC');
      const answer = retryableUploadError(err);
      expect(answer.httpStatus).toBe(507);
      expect(answer.retryAfterSeconds).toBeGreaterThan(0);
      expect(readdirSync(uploadDirOf(up.id))).toEqual(['chunk-0']);
      const view = await processor.getUploadView(up.id);
      expect(view?.receivedChunks).toEqual([0]);
      expect(view?.status).toBe('uploading');

      faults.write = null;
      for (let i = 1; i < parts.length; i++) {
        await processor.processChunk(up.id, parts[i], i, DEVICE);
      }
      await expectRetrySucceeds(up.id);
    });

    it('chunk rename: no temp chunk left, the resend lands', async () => {
      const up = await processor.createUpload(req(), DEVICE);
      faults.rename = (from) => (from.endsWith('.tmp') ? enospc() : null);
      await expect(
        processor.processChunk(up.id, parts[0], 0, DEVICE)
      ).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(readdirSync(uploadDirOf(up.id))).toEqual([]);
      expect((await row(up.id)).status).not.toBe('failed');

      faults.rename = null;
      for (let i = 0; i < parts.length; i++) {
        await processor.processChunk(up.id, parts[i], i, DEVICE);
      }
      await expectRetrySucceeds(up.id);
    });

    it('upload row insert fails at create (SQLITE_FULL): no row, no directory, the retry creates it', async () => {
      const adapter = db.getAdapter();
      const realExecute = adapter.execute.bind(adapter);
      const spy = vi
        .spyOn(adapter, 'execute')
        .mockImplementation(async (sql: string, params?: any[]) => {
          if (/INSERT INTO broadcast_uploads/.test(sql)) {
            throw Object.assign(
              new Error('SQLITE_FULL: database or disk is full'),
              {
                code: 'SQLITE_FULL',
              }
            );
          }
          return realExecute(sql, params);
        });
      const err = await processor.createUpload(req(), DEVICE).catch((e) => e);
      expect(retryableUploadError(err).httpStatus).toBe(507);
      expect(
        await adapter.query('SELECT id FROM broadcast_uploads', [])
      ).toEqual([]);
      expect(readdirSync(uploadsDir)).toEqual([]);

      spy.mockRestore();
      const id = await createAndSend();
      await expectRetrySucceeds(id);
    });
  });

  // -------------------------------------------------------------------------
  describe('free-space admission (D3)', () => {
    it('create with only S + 100 MB free is refused (507), and succeeds once space is freed', async () => {
      // 1 GiB reserve by default: S + 100 MB free cannot hold 2S + reserve.
      let free = data.length + 100 * MB;
      // Half full, so the watermark admits it and the free-bytes check is
      // what decides.
      statfs.mockImplementation(async () => ({
        bsize: 1,
        blocks: free * 2,
        bavail: free,
      }));
      const err = await processor.createUpload(req(), DEVICE).catch((e) => e);
      expect(err).toBeInstanceOf(InsufficientStorageError);
      const answer = retryableUploadError(err);
      expect(answer.httpStatus).toBe(507);
      expect(answer.code).toBe('ERR_INSUFFICIENT_STORAGE');
      expect(answer.retryAfterSeconds).toBe(300);
      expect(err.message).toMatch(/Not enough free disk/);
      expect(
        await db.getAdapter().query('SELECT id FROM broadcast_uploads', [])
      ).toEqual([]);

      free = 50 * 1024 * MB; // the operator freed space
      const id = await createAndSend();
      await expectRetrySucceeds(id);
    });

    it('chunk above the 90 % watermark is refused (507), nothing written', async () => {
      const up = await processor.createUpload(req(), DEVICE);
      statfs.mockImplementation(async () => ({
        bsize: 4096,
        blocks: 1_000_000,
        bavail: 90_000, // 91 % used
      }));
      await expect(
        processor.processChunk(up.id, parts[0], 0, DEVICE)
      ).rejects.toBeInstanceOf(InsufficientStorageError);
      expect(readdirSync(uploadDirOf(up.id))).toEqual([]);
      // The operator is told (once), with the upload it concerns.
      expect(alerts.diskFull).toHaveBeenCalledTimes(1);
      expect(alerts.diskFull.mock.calls[0][0]).toMatchObject({
        uploadId: up.id,
        reason: expect.stringMatching(/91\.\d% full/),
      });
    });

    it('a burst of refused chunks raises the disk-full alert once (throttled)', async () => {
      const up = await processor.createUpload(req(), DEVICE);
      statfs.mockImplementation(async () => ({
        bsize: 4096,
        blocks: 1_000_000,
        bavail: 90_000,
      }));
      for (let i = 0; i < 5; i++) {
        await processor.processChunk(up.id, parts[0], 0, DEVICE).catch(() => 0);
      }
      expect(alerts.diskFull).toHaveBeenCalledTimes(1);
    });

    it('a disk-full alert that fails to write never changes the 507', async () => {
      alerts.diskFull.mockRejectedValue(new Error('inbox down'));
      const up = await processor.createUpload(req(), DEVICE);
      statfs.mockImplementation(async () => ({
        bsize: 4096,
        blocks: 1_000_000,
        bavail: 90_000,
      }));
      const err = await processor
        .processChunk(up.id, parts[0], 0, DEVICE)
        .catch((e) => e);
      expect(err).toBeInstanceOf(InsufficientStorageError);
    });

    it('finalize checks the filesystem the copy lands on (the storage root)', async () => {
      const id = await createAndSend();
      // The uploads filesystem has room; the storage filesystem does not.
      statfs.mockImplementation(async (p: string) =>
        p.startsWith(storageRoot)
          ? { bsize: 1, blocks: 100 * 1024 * MB, bavail: 512 * MB }
          : plenty
      );
      const err = await processor.finalizeUpload(id, DEVICE).catch((e) => e);
      expect(err?.httpStatus).toBe(507);
      expect(err?.code).toBe('ERR_INSUFFICIENT_STORAGE');
      expect(statfs.mock.calls.some(([p]) => String(p) === storageRoot)).toBe(
        true
      );
      await expectRetryable(id, 'ERR_INSUFFICIENT_STORAGE');
      expect(alerts.diskFull).toHaveBeenCalledWith(
        expect.objectContaining({ uploadId: id })
      );
      // Refused before anything was written.
      expect(faults.opened.some((p) => p.endsWith(PART_SUFFIX))).toBe(false);

      statfs.mockImplementation(async () => plenty);
      await expectRetrySucceeds(id);
    });
  });

  // -------------------------------------------------------------------------
  describe('a crashed run leaves no stray copy', () => {
    it("records the run's temp file and the next run removes a leftover one", async () => {
      const id = await createAndSend();
      // Capture the metadata written while the run combines.
      let noted: unknown;
      faults.onOpen = (p) => {
        if (p.endsWith(PART_SUFFIX)) {
          void row(id).then((r) => (noted = JSON.parse(r.metadata ?? '{}')));
        }
      };
      await processor.finalizeUpload(id, DEVICE);
      await new Promise((r) => setTimeout(r, 20));
      expect((noted as any)?.stagingPart).toMatch(
        new RegExp(`^recordings_raw/.+${PART_SUFFIX.replace('.', '\\.')}$`)
      );
    });

    it('recovery of an expired finalize removes the dead run’s temp copy, then stores one copy', async () => {
      const id = await createAndSend();
      // As left by a run that crashed mid-combine: processing, lease
      // expired, its temp copy half written in the storage folder.
      const stale = `recordings_raw/rec_dead.mp4${PART_SUFFIX}`;
      writeFileSync(join(storageRoot, stale), data.subarray(0, 5000));
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET status = 'processing', lease_owner = 'dead', lease_until = ?, metadata = ? WHERE id = ?`,
          [
            new Date(Date.now() - 60_000).toISOString(),
            JSON.stringify({ stagingPart: stale }),
            id,
          ]
        );

      expect(await processor.recoverExpiredFinalizes()).toEqual([id]);
      expect(existsSync(join(storageRoot, stale))).toBe(false);
      expect(storedRecordings()).toHaveLength(1);
      expect(tempFiles()).toEqual([]);
      expect((await row(id)).status).toBe('complete');
    });

    /** Expire the (dead) run's lease, as 15 min passing would. */
    const expireLease = (id: string) =>
      db
        .getAdapter()
        .execute(`UPDATE broadcast_uploads SET lease_until = ? WHERE id = ?`, [
          new Date(Date.now() - 60_000).toISOString(),
          id,
        ]);

    it('killed after the commit, before the complete CAS: recovery adopts the stored copy (no second copy)', async () => {
      const id = await createAndSend();
      // The "process" that dies: its closing CAS never happens.
      const dead = make({ leaseRenewMs: 1e9 });
      let reached!: () => void;
      const atRelease = new Promise<void>((r) => (reached = r));
      vi.spyOn(dead as any, 'release').mockImplementation(() => {
        reached();
        return new Promise(() => {});
      });
      void dead.finalizeUpload(id, DEVICE).catch(() => {});
      await atRelease;

      // Committed: renamed onto its final name and its storage row inserted.
      expect(storedRecordings()).toHaveLength(1);
      expect(storageDb.files.size).toBe(1);
      const [firstId] = [...storageDb.files.keys()];
      const before = await row(id);
      expect(before.status).toBe('processing');
      expect(JSON.parse(before.metadata).stagingFileId).toBe(firstId);

      await expireLease(id);
      faults.opened = [];
      const streamed = vi.spyOn(storage, 'uploadFileStream');
      expect(await processor.recoverExpiredFinalizes()).toEqual([id]);

      // One copy, one storage row, the row points at the first copy, and
      // nothing was combined again.
      expect(storedRecordings()).toHaveLength(1);
      expect(storageDb.files.size).toBe(1);
      expect(tempFiles()).toEqual([]);
      expect(faults.opened.filter((p) => p.endsWith(PART_SUFFIX))).toEqual([]);
      expect(streamed).not.toHaveBeenCalled();
      const after = await row(id);
      expect(after.status).toBe('complete');
      expect(after.storage_location).toBe(firstId);
      expect(after.link_status).toBe('pending');
      expect(readFileSync(join(storageRoot, storedRecordings()[0]))).toEqual(
        data
      );
      expect(existsSync(uploadDirOf(id))).toBe(false);
      expect(hooks.emit).toHaveBeenCalledWith(
        'broadcast-box:recording:complete',
        expect.objectContaining({ uploadId: id, storageFileId: firstId })
      );
      dead.stop();
    });

    it('killed after the rename, before the storage row insert: recovery removes the unreferenced file and stores one copy', async () => {
      const id = await createAndSend();
      const dead = make({ leaseRenewMs: 1e9 });
      let reached!: () => void;
      const atInsert = new Promise<void>((r) => (reached = r));
      storageDb.hangInsert = () => reached();
      void dead.finalizeUpload(id, DEVICE).catch(() => {});
      await atInsert;
      storageDb.hangInsert = null;

      // Renamed, no row: a full copy nothing points at.
      expect(storedRecordings()).toHaveLength(1);
      const orphan = storedRecordings()[0];
      expect(storageDb.files.size).toBe(0);

      await expireLease(id);
      expect(await processor.recoverExpiredFinalizes()).toEqual([id]);

      expect(existsSync(join(storageRoot, orphan))).toBe(false);
      expect(storedRecordings()).toHaveLength(1);
      expect(storageDb.files.size).toBe(1);
      expect(tempFiles()).toEqual([]);
      const after = await row(id);
      expect(after.status).toBe('complete');
      expect(storageDb.files.has(after.storage_location)).toBe(true);
      expect(readFileSync(join(storageRoot, storedRecordings()[0]))).toEqual(
        data
      );
      dead.stop();
    });

    it('a recorded copy whose file is not whole is dropped (row and bytes) and stored afresh', async () => {
      const id = await createAndSend();
      const dead = make({ leaseRenewMs: 1e9 });
      let reached!: () => void;
      const atRelease = new Promise<void>((r) => (reached = r));
      vi.spyOn(dead as any, 'release').mockImplementation(() => {
        reached();
        return new Promise(() => {});
      });
      void dead.finalizeUpload(id, DEVICE).catch(() => {});
      await atRelease;
      const [firstId] = [...storageDb.files.keys()];
      // Damaged afterwards (truncated).
      writeFileSync(join(storageRoot, storedRecordings()[0]), 'short');

      await expireLease(id);
      expect(await processor.recoverExpiredFinalizes()).toEqual([id]);
      expect(storageDb.files.has(firstId)).toBe(false);
      expect(storageDb.files.size).toBe(1);
      expect(storedRecordings()).toHaveLength(1);
      expect(readFileSync(join(storageRoot, storedRecordings()[0]))).toEqual(
        data
      );
      const after = await row(id);
      expect(after.status).toBe('complete');
      expect(after.storage_location).not.toBe(firstId);
      dead.stop();
    });

    it('a failed staging note fails the run (retryable) before any byte is written', async () => {
      const id = await createAndSend();
      const model = (processor as any).uploadModel;
      const realUpdate = model.update.bind(model);
      const spy = vi
        .spyOn(model, 'update')
        .mockImplementation(async (rid: any, patch: any) => {
          if (patch?.metadata?.stagingFileId) {
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), {
              code: 'SQLITE_BUSY',
            });
          }
          return realUpdate(rid, patch);
        });
      const err = await processor.finalizeUpload(id, DEVICE).catch((e) => e);
      expect(err?.httpStatus).toBe(503);
      expect(err?.code).toBe('ERR_TRANSIENT');
      expect(faults.opened.some((p) => p.endsWith(PART_SUFFIX))).toBe(false);
      await expectRetryable(id, 'ERR_TRANSIENT');
      spy.mockRestore();
      await expectRetrySucceeds(id);
    });

    it('a storage refusal at staging (folder missing) is 503 slow-retry, not 500, chunks kept', async () => {
      const id = await createAndSend();
      const spy = vi
        .spyOn(storage, 'beginLocalStagedUpload')
        .mockRejectedValueOnce(
          new Error("Storage folder 'recordings_raw' not found")
        );
      const err = await processor.finalizeUpload(id, DEVICE).catch((e) => e);
      expect(err).toBeInstanceOf(UploadHttpError);
      expect(err.httpStatus).toBe(503);
      expect(err.code).toBe('ERR_TRANSIENT');
      expect(err.retryAfterSeconds).toBe(300);
      await expectRetryable(id, 'ERR_TRANSIENT');
      expect(alerts.finalizeFailed).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      await expectRetrySucceeds(id);
    });

    it('never removes a recorded path outside the storage root or without the temp suffix', async () => {
      const id = await createAndSend();
      const outside = join(dir, `outside${PART_SUFFIX}`);
      writeFileSync(outside, 'keep');
      const notTemp = 'recordings_raw/keep.mp4';
      writeFileSync(join(storageRoot, notTemp), 'keep');
      for (const stagingPart of [`../outside${PART_SUFFIX}`, notTemp]) {
        await db
          .getAdapter()
          .execute(`UPDATE broadcast_uploads SET metadata = ? WHERE id = ?`, [
            JSON.stringify({ stagingPart }),
            id,
          ]);
        await (processor as any).removeStaleStaging(
          await (processor as any).uploadModel.getById(id)
        );
      }
      expect(readFileSync(outside, 'utf-8')).toBe('keep');
      expect(readFileSync(join(storageRoot, notTemp), 'utf-8')).toBe('keep');
    });

    it('GET does not expose the temp path or the link bookkeeping', async () => {
      const up = await processor.createUpload(req({ recovered: true }), DEVICE);
      await db
        .getAdapter()
        .execute(`UPDATE broadcast_uploads SET metadata = ? WHERE id = ?`, [
          JSON.stringify({ recovered: true, stagingPart: 'x' }),
          up.id,
        ]);
      const view = (await processor.getUploadView(up.id)) as any;
      expect(view.metadata).toEqual({ recovered: true });
      for (const k of [
        'linkStatus',
        'linkAttempts',
        'linkNextAt',
        'linkError',
      ]) {
        expect(view).not.toHaveProperty(k);
      }
    });
  });
});
