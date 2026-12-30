/**
 * Resilience P0-A fault injection, end to end through the REAL storage
 * service (local provider): finalize an upload while the disk fills, at each
 * step, and assert nothing is left behind:
 *  - no combined file in `tmp/uploads/<id>/` — only the chunks stay (P1-A,
 *    D3: a transient failure keeps them so the retry needs no re-send),
 *  - no file under the storage root (no partial under its final name, no
 *    `.part`),
 *  - no storage_files row,
 *  - the upload row is back to `uploading` with the cause in its error.
 *
 * ENOSPC is injected into the storage module's own `fs-extra` instance (the
 * one its dist imports), so the failure happens inside the real atomic-write
 * path rather than in a stub of it. The streamed-copy case runs with staging
 * switched off (the P1-B fallback); the staged path (combine straight into
 * the storage temp file) has its own faults in upload-disk-faults.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { Writable } from 'stream';
import { createRequire } from 'module';
import { CloudUuidStorageService, PART_SUFFIX } from '@civicpress/storage';
import { STORAGE_TEMP_SUFFIX } from '../services/temp-sweeper.js';
import { UploadProcessor } from '../services/upload-processor.js';

// The fs-extra the storage dist resolves (CJS module cache is shared with
// its ESM default import, so spying on this object reaches it).
const storageRequire = createRequire(
  path.resolve(__dirname, '../../../storage/package.json')
);
const storageFsExtra = storageRequire('fs-extra') as {
  createWriteStream: (p: string) => NodeJS.WritableStream;
};

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const enospc = () =>
  Object.assign(new Error('ENOSPC: no space left on device, write'), {
    code: 'ENOSPC',
  });

class StorageDb {
  files = new Map<string, any>();
  failInsert: Error | null = null;
  async createStorageFile(f: any) {
    if (this.failInsert) throw this.failInsert;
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

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  await walk(dir).catch(() => {});
  return out;
}

describe('finalizeUpload through real storage: nothing leaks on ENOSPC', () => {
  const uploadId = 'upload-e2e-fault';
  const data = Buffer.alloc(256 * 1024, 9);
  let root: string;
  let uploadDir: string;
  let storageRoot: string;
  let storageDb: StorageDb;
  let storage: CloudUuidStorageService;
  let model: any;
  let processor: UploadProcessor;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-finalize-e2e-'));
    expect(root.startsWith(os.tmpdir())).toBe(true);
    uploadDir = path.join(root, 'tmp', 'uploads', uploadId);
    storageRoot = path.join(root, 'storage');
    await fs.mkdir(uploadDir, { recursive: true });
    await fs.mkdir(path.join(storageRoot, 'recordings_raw'), {
      recursive: true,
    });
    const half = data.length / 2;
    await fs.writeFile(path.join(uploadDir, 'chunk-0'), data.subarray(0, half));
    await fs.writeFile(path.join(uploadDir, 'chunk-1'), data.subarray(half));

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
      root
    );
    (storage as any).logger = logger;
    storageDb = new StorageDb();
    storage.setDatabaseService(storageDb as any);

    const rowState: Record<string, unknown> = {};
    model = {
      getById: vi.fn().mockResolvedValue({
        id: uploadId,
        sessionId: 's-1',
        deviceId: 'd-1',
        fileName: 'rec.mp4',
        fileSize: data.length,
        fileHash: crypto.createHash('sha256').update(data).digest('hex'),
        mimeType: 'video/mp4',
        status: 'uploading',
      }),
      update: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
        Object.assign(rowState, patch);
      }),
      rowState,
    };
    processor = new UploadProcessor({} as any, storage, root, logger);
    (processor as any).uploadModel = model;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function expectNothingLeft() {
    expect((await fs.readdir(uploadDir)).sort()).toEqual([
      'chunk-0',
      'chunk-1',
    ]);
    expect(await listFiles(storageRoot)).toEqual([]);
    expect(storageDb.files.size).toBe(0);
  }

  it('the temp sweeper keys on the exact suffix storage writes to', () => {
    // If these drift, the sweeper either never reclaims a crashed write or,
    // worse, starts matching real stored files.
    expect(STORAGE_TEMP_SUFFIX).toBe(PART_SUFFIX);
    expect(PART_SUFFIX).toMatch(/[^a-zA-Z0-9.]/);
  });

  it('control: a clean finalize stores exactly one file and one row', async () => {
    const id = await processor.finalizeUpload(uploadId);
    expect(storageDb.files.has(id)).toBe(true);
    const files = (await listFiles(storageRoot)).filter(
      (f) => !f.endsWith('.meta.json')
    );
    expect(files).toHaveLength(1);
    expect(files[0].endsWith(PART_SUFFIX)).toBe(false);
    await expect(fs.stat(uploadDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(model.rowState.status).toBe('complete');
  });

  it('ENOSPC part-way through the storage copy (provider that cannot stage)', async () => {
    // P1-B: the local provider is normally written in place (see
    // upload-disk-faults.test.ts). Without staging the processor falls back
    // to combining into tmp/uploads and streaming a copy; keep that covered.
    (storage as any).beginLocalStagedUpload = undefined;
    const real = storageFsExtra.createWriteStream.bind(storageFsExtra);
    vi.spyOn(storageFsExtra, 'createWriteStream').mockImplementation(
      (p: string) => {
        const target = real(p) as unknown as Writable;
        let written = 0;
        return new Writable({
          write(chunk, enc, cb) {
            if (written > 0) return cb(enospc()); // the disk fills
            written += chunk.length;
            target.write(chunk, enc, () => cb());
          },
          final(cb) {
            target.end(cb);
          },
          destroy(err, cb) {
            target.destroy();
            cb(err);
          },
        }) as never;
      }
    );

    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(/ENOSPC/);
    expect(storageFsExtra.createWriteStream).toHaveBeenCalled();
    // The write went to a temp file, never to the final name.
    const target = vi.mocked(storageFsExtra.createWriteStream).mock.calls[0][0];
    expect(String(target).endsWith(PART_SUFFIX)).toBe(true);
    await expectNothingLeft();
    expect(model.rowState.status).toBe('uploading');
    expect(String(model.rowState.error)).toMatch(/ENOSPC/);
  });

  it('ENOSPC when the storage row is inserted (SQLITE_FULL)', async () => {
    storageDb.failInsert = Object.assign(
      new Error('SQLITE_FULL: database or disk is full'),
      { code: 'SQLITE_FULL' }
    );
    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
      /SQLITE_FULL/
    );
    await expectNothingLeft();
    expect(model.rowState.status).toBe('uploading');
  });

  it("the upload's 'complete' write fails: the stored copy and its row are rolled back", async () => {
    model.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => {
        if (patch.status === 'complete') {
          throw Object.assign(new Error('database or disk is full'), {
            code: 'SQLITE_FULL',
          });
        }
        Object.assign(model.rowState, patch);
      }
    );
    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
      /disk is full/
    );
    await expectNothingLeft();
    expect(model.rowState.status).toBe('uploading');
  });
});
