/**
 * Resilience P0-A (G05 / PP-02) fault injection: storage writes went straight
 * to the final path with no temp file, rename or unlink, and the DB row was
 * inserted only after the bytes landed. A copy that failed part-way (ENOSPC)
 * left a partial file under its final name with no row — the 1.87 GB public
 * orphan — and a failed row insert orphaned the whole file.
 *
 * Now: local writes go to `<final>` + PART_SUFFIX, are fsync'd and renamed; any
 * failure removes the temp file; a failed row insert removes the stored bytes (local AND
 * remote providers).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable, Writable } from 'stream';
import * as fsp from 'fs/promises';
import fsExtra from 'fs-extra';
import * as path from 'path';
import * as os from 'os';
import { CloudUuidStorageService } from '../cloud-uuid-storage-service.js';
import {
  PART_SUFFIX,
  generateStoredFilenameFromName,
} from '../cloud-uuid-storage/internals.js';
import type {
  StorageConfig,
  StorageDatabaseService,
  StorageFile,
} from '../types/storage.types.js';

vi.mock('../cloud-uuid-storage/sdk-loader.js', () => {
  class Cmd {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }
  class PutObjectCommand extends Cmd {}
  class DeleteObjectCommand extends Cmd {}
  return {
    loadAwsS3Sdk: async () => ({ PutObjectCommand, DeleteObjectCommand }),
    loadAzureBlobSdk: async () => ({}),
    loadGcsStorageSdk: async () => ({}),
  };
});

class Db {
  files = new Map<string, StorageFile>();
  failInsert: Error | null = null;
  async createStorageFile(f: StorageFile): Promise<void> {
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

const enospc = () =>
  Object.assign(new Error('ENOSPC: no space left on device, write'), {
    code: 'ENOSPC',
  });
const sqliteFull = () =>
  Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
    code: 'SQLITE_FULL',
  });

async function listAll(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  await walk(dir).catch(() => {});
  return out;
}

let dir: string;
let storageDir: string;

function makeService(active: 'local' | 's3' = 'local') {
  const config = {
    backend: { type: 'local' },
    active_provider: active,
    providers: {
      local: { type: 'local', enabled: true, path: storageDir },
      s3: { type: 's3', enabled: true, region: 'x', bucket: 'b' },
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
  } as unknown as StorageConfig;
  const service = new CloudUuidStorageService(config, dir);
  service.logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as never;
  const db = new Db();
  service.setDatabaseService(db as unknown as StorageDatabaseService);
  return { service, db };
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'civicpress-atomic-'));
  storageDir = path.join(dir, 'storage');
  await fsp.mkdir(path.join(storageDir, 'recordings_raw'), { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('local provider: atomic stream writes', () => {
  it('a successful stream lands under its final name with no temp file left', async () => {
    const { service, db } = makeService();
    const res = await service.uploadFileStream({
      stream: Readable.from([Buffer.alloc(1000, 1)]),
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 1000,
    });
    expect(res.success).toBe(true);
    const files = await listAll(storageDir);
    expect(files.filter((f) => !f.endsWith('.meta.json'))).toEqual([
      path.join('recordings_raw', res.file!.stored_filename),
    ]);
    expect(db.files.size).toBe(1);
  });

  it('ENOSPC from the write side mid-copy: no final file, no temp file, no row', async () => {
    const { service, db } = makeService();
    const realCreate = fsExtra.createWriteStream.bind(fsExtra);
    vi.spyOn(fsExtra, 'createWriteStream').mockImplementation(((p: string) => {
      const real = realCreate(p);
      let written = 0;
      return new Writable({
        write(chunk, enc, cb) {
          if (written > 0) return cb(enospc()); // disk fills after the 1st chunk
          written += chunk.length;
          real.write(chunk, enc, () => cb());
        },
        final(cb) {
          real.end(cb);
        },
        destroy(err, cb) {
          real.destroy();
          cb(err);
        },
      });
    }) as never);

    const res = await service.uploadFileStream({
      stream: Readable.from([Buffer.alloc(4096, 1), Buffer.alloc(4096, 2)]),
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 8192,
    });

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/ENOSPC/);
    expect(await listAll(storageDir)).toEqual([]);
    expect(db.files.size).toBe(0);
  });

  it('a source stream error mid-copy: nothing left behind', async () => {
    const { service } = makeService();
    const source = new Readable({
      read() {
        this.push(Buffer.alloc(2048, 3));
        this.destroy(enospc());
      },
    });
    const res = await service.uploadFileStream({
      stream: source,
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 4096,
    });
    expect(res.success).toBe(false);
    expect(await listAll(storageDir)).toEqual([]);
  });

  it('the DB insert fails (SQLITE_FULL): the stored file is removed', async () => {
    const { service, db } = makeService();
    db.failInsert = sqliteFull();
    const res = await service.uploadFileStream({
      stream: Readable.from([Buffer.alloc(1000, 1)]),
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 1000,
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/SQLITE_FULL/);
    expect(await listAll(storageDir)).toEqual([]);
  });
});

describe('the temp suffix can never name a real stored file', () => {
  // The temp sweeper deletes stale files by this suffix. A plain `.part` let
  // it delete an uploaded `backup.part` (stored as `backup_<uuid>.part`).
  it.each([
    'backup.part',
    `x${PART_SUFFIX}`,
    `rec.mp4${PART_SUFFIX}`,
    'a.civicpress-tmp',
    '.civicpress-tmp',
    'weird.name.civicpress-tmp',
  ])('stored name for %s does not end with the temp suffix', (name) => {
    const stored = generateStoredFilenameFromName(
      name,
      '0b6f7c1e-4d2a-4c1b-9f3e-2a1d5e6f7a8b'
    );
    expect(stored.endsWith(PART_SUFFIX)).toBe(false);
  });

  it('an uploaded backup.part is stored and kept under its own name', async () => {
    const { service } = makeService();
    const res = await service.uploadFileStream({
      stream: Readable.from([Buffer.alloc(10, 1)]),
      filename: 'backup.part',
      folder: 'recordings_raw',
      size: 10,
    });
    expect(res.success).toBe(true);
    expect(res.file!.stored_filename.endsWith('.part')).toBe(true);
    expect(res.file!.stored_filename.endsWith(PART_SUFFIX)).toBe(false);
  });
});

describe('local provider: atomic buffer writes', () => {
  const file = (buf: Buffer) =>
    ({
      fieldname: 'file',
      originalname: 'a.bin',
      encoding: '7bit',
      mimetype: 'application/octet-stream',
      size: buf.length,
      destination: '',
      filename: 'a.bin',
      path: '',
      buffer: buf,
    }) as never;

  it('the DB insert fails: the stored file is removed', async () => {
    const { service, db } = makeService();
    db.failInsert = sqliteFull();
    const res = await service.uploadFile({
      file: file(Buffer.alloc(10, 1)),
      folder: 'recordings_raw',
    });
    expect(res.success).toBe(false);
    expect(await listAll(storageDir)).toEqual([]);
  });

  it('a successful write leaves no temp file', async () => {
    const { service } = makeService();
    const res = await service.uploadFile({
      file: file(Buffer.alloc(10, 1)),
      folder: 'recordings_raw',
    });
    expect(res.success).toBe(true);
    const files = await listAll(storageDir);
    expect(files.some((f) => f.endsWith(PART_SUFFIX))).toBe(false);
    expect(files).toContain(
      path.join('recordings_raw', res.file!.stored_filename)
    );
  });
});

describe('S3 provider: the DB insert fails', () => {
  it('deletes the object it just PUT', async () => {
    const { service, db } = makeService('s3');
    db.failInsert = sqliteFull();
    const send = vi.fn(async (cmd: { input: { Body?: unknown } }) => {
      const body = cmd.input.Body as Readable | undefined;
      if (body && typeof body.pipe === 'function') {
        for await (const c of body) void c;
      }
      return {};
    });
    service.s3Client = { send } as never;

    const res = await service.uploadFileStream({
      stream: Readable.from([Buffer.alloc(100, 1)]),
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 100,
    });

    expect(res.success).toBe(false);
    const names = send.mock.calls.map(
      (c) => (c[0] as { constructor: { name: string } }).constructor.name
    );
    expect(names).toEqual(['PutObjectCommand', 'DeleteObjectCommand']);
    const put = send.mock.calls[0][0] as { input: { Key: string } };
    const del = send.mock.calls[1][0] as { input: { Key: string } };
    expect(del.input.Key).toBe(put.input.Key);
  });
});

describe('local provider: staged uploads (resilience P1-B)', () => {
  it('the caller writes the temp file next to the final name; commit renames it and adds the row', async () => {
    const { service, db } = makeService();
    const staged = await service.beginLocalStagedUpload({
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 1000,
      contentType: 'video/mp4',
    });
    expect(staged).not.toBeNull();
    expect(staged!.partPath.endsWith(PART_SUFFIX)).toBe(true);
    expect(
      staged!.partPath.startsWith(path.join(storageDir, 'recordings_raw'))
    ).toBe(true);
    expect(path.join(storageDir, staged!.relativePartPath)).toBe(
      staged!.partPath
    );
    // Nothing exists until the caller writes.
    expect(await listAll(storageDir)).toEqual([]);

    await fsp.writeFile(staged!.partPath, Buffer.alloc(1000, 7));
    const res = await staged!.commit();
    expect(res.success).toBe(true);
    expect(res.file!.id).toBe(staged!.fileId);
    expect(res.file!.size).toBe(1000);
    const files = (await listAll(storageDir)).filter(
      (f) => !f.endsWith('.meta.json')
    );
    expect(files).toEqual([
      path.join('recordings_raw', res.file!.stored_filename),
    ]);
    expect(res.file!.provider_path).toBe(path.join(storageDir, files[0]));
    expect(db.files.size).toBe(1);
    // A second settle is refused; abort after commit removes nothing.
    await expect(staged!.commit()).rejects.toThrow(/already/);
    await staged!.abort();
    expect(db.files.size).toBe(1);
    expect(
      (await listAll(storageDir)).filter((f) => !f.endsWith('.meta.json'))
    ).toEqual(files);
  });

  it('abort removes the temp file and leaves no row', async () => {
    const { service, db } = makeService();
    const staged = (await service.beginLocalStagedUpload({
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 10,
    }))!;
    await fsp.writeFile(staged.partPath, 'half');
    await staged.abort();
    await staged.abort(); // idempotent
    expect(await listAll(storageDir)).toEqual([]);
    expect(db.files.size).toBe(0);
  });

  it('rename fails with ENOSPC: no final file, no temp file, no row', async () => {
    const { service, db } = makeService();
    const staged = (await service.beginLocalStagedUpload({
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 10,
    }))!;
    await fsp.writeFile(staged.partPath, '0123456789');
    // internals.ts uses node's shared fs.promises object.
    const nodeFs = await import('fs');
    vi.spyOn(nodeFs.promises, 'rename').mockRejectedValueOnce(enospc());
    await expect(staged.commit()).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await listAll(storageDir)).toEqual([]);
    expect(db.files.size).toBe(0);
  });

  it('the row insert fails (SQLITE_FULL): the renamed file is removed, the error is thrown as-is', async () => {
    const { service, db } = makeService();
    db.failInsert = sqliteFull();
    const staged = (await service.beginLocalStagedUpload({
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 10,
    }))!;
    await fsp.writeFile(staged.partPath, '0123456789');
    await expect(staged.commit()).rejects.toMatchObject({
      code: 'SQLITE_FULL',
    });
    expect(await listAll(storageDir)).toEqual([]);
    expect(db.files.size).toBe(0);
  });

  it('a commit without a written temp file fails and leaves nothing', async () => {
    const { service, db } = makeService();
    const staged = (await service.beginLocalStagedUpload({
      filename: 'rec.mp4',
      folder: 'recordings_raw',
      size: 10,
    }))!;
    await expect(staged.commit()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listAll(storageDir)).toEqual([]);
    expect(db.files.size).toBe(0);
  });

  it('refuses up front (folder, validation) and returns null for a remote provider', async () => {
    const { service } = makeService();
    await expect(
      service.beginLocalStagedUpload({
        filename: 'x.mp4',
        folder: 'nope',
        size: 1,
      })
    ).rejects.toThrow(/not found/);
    await expect(
      service.beginLocalStagedUpload({
        filename: 'x.mp4',
        folder: 'recordings_raw',
        size: 500 * 1024 * 1024, // over the 100MB folder limit
      })
    ).rejects.toThrow();
    expect(await listAll(storageDir)).toEqual([]);

    const remote = makeService('s3');
    await expect(
      remote.service.beginLocalStagedUpload({
        filename: 'x.mp4',
        folder: 'recordings_raw',
        size: 1,
      })
    ).resolves.toBeNull();
  });

  it('reserves quota up front and releases it on commit and on abort', async () => {
    const { service } = makeService();
    const quota = {
      isEnabled: () => true,
      reserve: vi.fn(async () => ({ id: 'r' })),
      release: vi.fn(),
    };
    (service as any).quotaManager = quota;
    const a = (await service.beginLocalStagedUpload({
      filename: 'a.mp4',
      folder: 'recordings_raw',
      size: 10,
    }))!;
    expect(quota.reserve).toHaveBeenCalledWith('recordings_raw', 10);
    await fsp.writeFile(a.partPath, '0123456789');
    await a.commit();
    const b = (await service.beginLocalStagedUpload({
      filename: 'b.mp4',
      folder: 'recordings_raw',
      size: 10,
    }))!;
    await b.abort();
    await b.abort();
    expect(quota.release).toHaveBeenCalledTimes(2);
  });
});
