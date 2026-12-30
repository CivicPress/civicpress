/**
 * Resilience P2, platform side (P2 contract sections 1-2): per-chunk
 * SHA-256 (`X-Chunk-SHA256`), a declared chunk layout at create
 * (`chunkSize` + `totalChunks`), and the running byte total that replaces the
 * O(n^2) per-chunk directory re-scan of the FA-BB-007 size budget.
 *
 * Source of truth for the byte total: the chunk FILES on disk.
 * `broadcast_uploads.received_bytes` is a cache that may run HIGH, never
 * LOW: a chunk's bytes are reserved by one atomic `+ delta` (that also
 * checks the budget) before its file is written, given back if the write
 * fails, and left counted after a crash. A refused reservation (unknown
 * total or over budget) is decided on the directory scan, and finalize
 * re-checks the bytes on disk.
 *
 * Real SQLite (migrations 001 + 007 + 009) and real upload directories, all
 * under os.tmpdir().
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs';
import * as fs from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as crypto from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import { DatabaseService } from '@civicpress/core';
import {
  UploadProcessor,
  parseChunkSha256Header,
} from '../services/upload-processor.js';
import { UploadHttpError } from '../services/upload-errors.js';
import { createUploadsRouter } from '../api/uploads.js';
import { runMigrationFile } from '../storage/migration-runner.js';

const faults = vi.hoisted(() => ({
  /** Error for a processor-side rename. */
  rename: null as null | ((from: string, to: string) => Error | null),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const rename = async (a: any, b: any) => {
    const e = faults.rename?.(String(a), String(b));
    if (e) throw e;
    return real.rename(a, b);
  };
  return { ...real, rename, default: { ...real, rename } };
});

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const SESSION = '11111111-2222-4333-8444-555555555555';
const CHUNK = 1024;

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

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const chunksOf = (b: Buffer, size = CHUNK) => {
  const out: Buffer[] = [];
  for (let i = 0; i < b.length; i += size) out.push(b.subarray(i, i + size));
  return out;
};
const plentyStatfs = async () => ({
  bsize: 4096,
  blocks: 1_000_000_000,
  bavail: 900_000_000,
});

async function makeDb(dir: string, migrations: string[]) {
  const db = new DatabaseService({
    type: 'sqlite',
    sqlite: { file: join(dir, `t-${crypto.randomUUID()}.db`) },
  });
  await db.initialize();
  for (const m of migrations) await applyMigration(db, m);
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
  return db;
}

const ALL = [
  '001_initial_schema.sql',
  '007_upload_resume.sql',
  '009_chunk_layout.sql',
];

describe('P2 chunk integrity + declared layout (platform)', () => {
  let dir: string;
  let db: DatabaseService;
  let storage: FakeStorage;
  let processor: UploadProcessor;
  let server: Server;
  let base: string;
  const data = crypto.randomBytes(CHUNK * 9 + 300); // 10 chunks, last short
  const parts = chunksOf(data);

  const layoutReq = (over: Record<string, unknown> = {}) => ({
    sessionId: SESSION,
    fileName: 'rec.mp4',
    fileSize: data.length,
    fileHash: sha(data),
    mimeType: 'video/mp4',
    chunkSize: CHUNK,
    totalChunks: parts.length,
    ...over,
  });
  const legacyReq = () => {
    const { chunkSize: _c, totalChunks: _t, ...rest } = layoutReq();
    return rest;
  };

  const row = async (id: string) =>
    (
      await db
        .getAdapter()
        .query<any>('SELECT * FROM broadcast_uploads WHERE id = ?', [id])
    )[0];
  const dirOf = (id: string) => join(dir, 'tmp', 'uploads', id);
  const filesIn = async (id: string) =>
    (await fs.readdir(dirOf(id)).catch(() => [] as string[])).sort();

  const create = (body: Record<string, unknown>) =>
    fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const chunk = (
    id: string,
    n: number,
    bytes: Buffer,
    headers: Record<string, string> = {}
  ) => {
    const fd = new FormData();
    fd.append('chunkNumber', String(n));
    fd.append('chunk', new Blob([bytes]), `chunk-${n}`);
    return fetch(`${base}/${id}/chunks`, {
      method: 'POST',
      body: fd,
      headers,
    });
  };
  const get = (id: string) => fetch(`${base}/${id}`);
  const finalize = (id: string) =>
    fetch(`${base}/${id}/finalize`, { method: 'POST' });

  async function listen(p: UploadProcessor) {
    const app = express();
    app.use(express.json());
    app.use((r: any, _res, next) => {
      r.device = { deviceId: DEVICE };
      next();
    });
    app.use('/api/v1/broadcast-box/uploads', createUploadsRouter(p, logger));
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/broadcast-box/uploads`;
  }

  const make = () =>
    new UploadProcessor(db, storage as any, dir, logger, undefined, undefined, {
      statfs: plentyStatfs,
      trackLinks: false,
    });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-upload-p2-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = await makeDb(dir, ALL);
    storage = new FakeStorage();
    processor = make();
    await processor.initialize();
    await listen(processor);
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    await processor.waitForIdle();
    processor.stop();
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    faults.rename = null;
  });

  // -------------------------------------------------------------------------
  describe('section 1: X-Chunk-SHA256', () => {
    it('parseChunkSha256Header: absent, valid (any case), malformed', () => {
      const h = sha(Buffer.from('x'));
      expect(parseChunkSha256Header(undefined)).toBeUndefined();
      expect(parseChunkSha256Header(h)).toBe(h);
      expect(parseChunkSha256Header(` ${h.toUpperCase()} `)).toBe(h);
      for (const bad of [
        '',
        'abc',
        h.slice(1),
        h + '0',
        'g'.repeat(64),
        [h, h],
      ]) {
        try {
          parseChunkSha256Header(bad as any);
          throw new Error('accepted ' + String(bad));
        } catch (e) {
          expect(e).toBeInstanceOf(UploadHttpError);
          expect((e as UploadHttpError).httpStatus).toBe(400);
          expect((e as UploadHttpError).code).toBe('ERR_CHUNK_HASH_INVALID');
        }
      }
    });

    it('a matching digest (lower or upper case) stores the chunk', async () => {
      const { upload } = await (await create(layoutReq())).json();
      const r0 = await chunk(upload.id, 0, parts[0], {
        'X-Chunk-SHA256': sha(parts[0]),
      });
      expect(r0.status).toBe(200);
      const r1 = await chunk(upload.id, 1, parts[1], {
        'x-chunk-sha256': sha(parts[1]).toUpperCase(),
      });
      expect(r1.status).toBe(200);
      expect(await filesIn(upload.id)).toEqual(['chunk-0', 'chunk-1']);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
    });

    it('a mismatch is 422 ERR_CHUNK_HASH_MISMATCH: nothing written, row unchanged (stays pending)', async () => {
      const { upload } = await (await create(layoutReq())).json();
      const before = await row(upload.id);
      const r = await chunk(upload.id, 0, parts[0], {
        'X-Chunk-SHA256': sha(parts[1]),
      });
      expect(r.status).toBe(422);
      const body = await r.json();
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('ERR_CHUNK_HASH_MISMATCH');
      expect(r.headers.get('retry-after')).toBeNull();
      expect(await filesIn(upload.id)).toEqual([]); // no chunk, no temp file
      expect(await row(upload.id)).toEqual(before);
    });

    it('a mismatch while uploading leaves the row uploading and an existing chunk untouched', async () => {
      const { upload } = await (await create(layoutReq())).json();
      expect((await chunk(upload.id, 0, parts[0])).status).toBe(200);
      const before = await row(upload.id);
      expect(before.status).toBe('uploading');
      const other = Buffer.alloc(CHUNK, 7);
      const r = await chunk(upload.id, 0, other, {
        'X-Chunk-SHA256': sha(parts[0]), // header of the old bytes
      });
      expect(r.status).toBe(422);
      expect((await r.json()).error.code).toBe('ERR_CHUNK_HASH_MISMATCH');
      expect(await row(upload.id)).toEqual(before);
      expect(await fs.readFile(join(dirOf(upload.id), 'chunk-0'))).toEqual(
        parts[0]
      );
      expect(await filesIn(upload.id)).toEqual(['chunk-0']);
    });

    it('a malformed header is 400 ERR_CHUNK_HASH_INVALID and writes nothing', async () => {
      const { upload } = await (await create(layoutReq())).json();
      const before = await row(upload.id);
      for (const bad of ['nothex', sha(parts[0]).slice(2), 'z'.repeat(64)]) {
        const r = await chunk(upload.id, 0, parts[0], {
          'X-Chunk-SHA256': bad,
        });
        expect(r.status).toBe(400);
        expect((await r.json()).error.code).toBe('ERR_CHUNK_HASH_INVALID');
      }
      expect(await filesIn(upload.id)).toEqual([]);
      expect(await row(upload.id)).toEqual(before);
    });

    it('resend after a mismatch succeeds and the upload completes; absent header = legacy', async () => {
      const { upload } = await (await create(layoutReq())).json();
      const corrupt = Buffer.from(parts[3]);
      corrupt[10] ^= 0xff;
      expect(
        (
          await chunk(upload.id, 3, corrupt, {
            'X-Chunk-SHA256': sha(parts[3]),
          })
        ).status
      ).toBe(422);
      for (let i = 0; i < parts.length; i++) {
        // even chunks with the header, odd ones without (legacy path)
        const h: Record<string, string> =
          i % 2 === 0 ? { 'X-Chunk-SHA256': sha(parts[i]) } : {};
        expect((await chunk(upload.id, i, parts[i], h)).status).toBe(200);
      }
      const f = await finalize(upload.id);
      expect(f.status).toBe(200);
      const [stored] = [...storage.files.values()];
      expect(stored.equals(data)).toBe(true);
    });

    it('the header is checked before the declared-size budget (a corrupt chunk never fails the upload)', async () => {
      const { upload } = await (await create(legacyReq())).json();
      const huge = Buffer.alloc(data.length + 1, 1);
      const r = await chunk(upload.id, 0, huge, {
        'X-Chunk-SHA256': sha(parts[0]),
      });
      expect(r.status).toBe(422);
      expect((await r.json()).error.code).toBe('ERR_CHUNK_HASH_MISMATCH');
      expect((await row(upload.id)).status).toBe('pending');
    });
  });

  // -------------------------------------------------------------------------
  describe('section 2: declared chunk layout', () => {
    it('create stores chunkSize/totalChunks; GET and create-200 report the stored totalChunks', async () => {
      const r1 = await create(layoutReq());
      expect(r1.status).toBe(201);
      const b1 = await r1.json();
      expect(b1.upload.totalChunks).toBe(parts.length);
      expect(b1.upload.chunkSize).toBe(CHUNK);
      // internals stay off the wire
      expect(b1.upload).not.toHaveProperty('receivedBytes');
      expect(b1.upload).not.toHaveProperty('declaredTotalChunks');
      const r = await row(b1.upload.id);
      expect(r.chunk_size).toBe(CHUNK);
      expect(r.total_chunks).toBe(parts.length);
      expect(r.received_bytes).toBe(0);

      // before chunk-0 a legacy upload cannot know its count; this one can
      const g = await (await get(b1.upload.id)).json();
      expect(g.upload.totalChunks).toBe(parts.length);
      expect(g.upload.receivedChunks).toEqual([]);

      const r2 = await create(layoutReq());
      expect(r2.status).toBe(200);
      expect((await r2.json()).upload.totalChunks).toBe(parts.length);

      for (let i = 0; i < parts.length; i++) {
        await chunk(b1.upload.id, i, parts[i]);
      }
      expect((await finalize(b1.upload.id)).status).toBe(200);
      const done = await (await get(b1.upload.id)).json();
      expect(done.upload.status).toBe('complete');
      expect(done.upload.totalChunks).toBe(parts.length);
    });

    it('resume with a different declared layout: create-200 carries the STORED chunkSize/totalChunks, and chunks of that layout are accepted', async () => {
      const first = await (await create(layoutReq())).json();
      await chunk(first.upload.id, 0, parts[0]);
      // the device comes back declaring another (consistent) layout
      const other = {
        chunkSize: CHUNK * 2,
        totalChunks: Math.ceil(data.length / (CHUNK * 2)),
      };
      const r = await create(layoutReq(other));
      expect(r.status).toBe(200);
      const b = await r.json();
      expect(b.upload.id).toBe(first.upload.id);
      expect(b.upload.chunkSize).toBe(CHUNK);
      expect(b.upload.totalChunks).toBe(parts.length);
      // the declared layout's chunks are refused, the stored one's accepted
      const big = data.subarray(CHUNK * 2, CHUNK * 4);
      const refused = await chunk(first.upload.id, 1, big);
      expect((await refused.json()).error.code).toBe('ERR_CHUNK_SIZE');
      for (let i = 1; i < parts.length; i++) {
        expect((await chunk(first.upload.id, i, parts[i])).status).toBe(200);
      }
      expect((await finalize(first.upload.id)).status).toBe(200);
      // a legacy row has no chunkSize to adopt: the field is simply absent
      const legacy = await (
        await create({
          ...legacyReq(),
          sessionId: SESSION,
          fileHash: sha(Buffer.from('x')),
          fileSize: 1,
        })
      ).json();
      expect(legacy.upload).not.toHaveProperty('chunkSize');
    });

    it('an inconsistent or partial layout is 400 ERR_CHUNK_LAYOUT and creates nothing', async () => {
      const bad = [
        { totalChunks: parts.length + 1 },
        { totalChunks: parts.length - 1 },
        { chunkSize: CHUNK * 2 },
        { chunkSize: undefined },
        { totalChunks: undefined },
        { chunkSize: 0, totalChunks: 0 },
        { chunkSize: -1 },
        { chunkSize: 1.5 },
        { chunkSize: 'big' },
      ];
      for (const over of bad) {
        const r = await create(layoutReq(over));
        expect(r.status, JSON.stringify(over)).toBe(400);
        expect((await r.json()).error.code).toBe('ERR_CHUNK_LAYOUT');
      }
      expect(
        await db.getAdapter().query<any>('SELECT id FROM broadcast_uploads')
      ).toEqual([]);
      // a chunk larger than the file: one chunk, the whole file
      const one = await create(
        layoutReq({ chunkSize: data.length * 4, totalChunks: 1 })
      );
      expect(one.status).toBe(201);
    });

    it('chunkNumber >= totalChunks is 400 ERR_CHUNK_OUT_OF_RANGE; nothing written, row not failed', async () => {
      const { upload } = await (await create(layoutReq())).json();
      for (const n of [parts.length, parts.length + 5]) {
        const r = await chunk(upload.id, n, parts[1]);
        expect(r.status).toBe(400);
        expect((await r.json()).error.code).toBe('ERR_CHUNK_OUT_OF_RANGE');
      }
      expect(await filesIn(upload.id)).toEqual([]);
      expect((await row(upload.id)).status).toBe('pending');
    });

    it('a chunk of the wrong size is 400 ERR_CHUNK_SIZE (full chunks and the exact remainder)', async () => {
      const { upload } = await (await create(layoutReq())).json();
      const last = parts.length - 1;
      const cases: Array<[number, Buffer]> = [
        [0, parts[0].subarray(0, CHUNK - 1)], // short, not last
        [2, Buffer.concat([parts[2], Buffer.alloc(1)])], // long
        [last, parts[0]], // last must be the 300-byte remainder
        [last, parts[last].subarray(0, 299)],
      ];
      for (const [n, bytes] of cases) {
        const r = await chunk(upload.id, n, bytes);
        expect(r.status, `chunk ${n} len ${bytes.length}`).toBe(400);
        expect((await r.json()).error.code).toBe('ERR_CHUNK_SIZE');
      }
      expect(await filesIn(upload.id)).toEqual([]);
      expect((await row(upload.id)).status).toBe('pending');
      expect((await chunk(upload.id, last, parts[last])).status).toBe(200);
    });

    it('legacy create (no layout): count inferred from chunk-0, budget enforced as before', async () => {
      const r1 = await create(legacyReq());
      const { upload } = await r1.json();
      expect(upload.totalChunks).toBeNull();
      expect((await row(upload.id)).chunk_size).toBeNull();
      expect((await row(upload.id)).received_bytes).toBeNull();
      // any size is fine without a layout
      expect((await chunk(upload.id, 0, parts[0])).status).toBe(200);
      expect((await (await get(upload.id)).json()).upload.totalChunks).toBe(
        parts.length
      );
      expect((await chunk(upload.id, 20, Buffer.alloc(100))).status).toBe(200);
      // the budget: everything so far + this would exceed fileSize
      const r = await chunk(upload.id, 21, Buffer.alloc(data.length));
      expect(r.status).toBe(422);
      expect((await r.json()).error.code).toBe('ERR_SIZE_MISMATCH');
      expect((await row(upload.id)).status).toBe('failed');
    });
  });

  // -------------------------------------------------------------------------
  describe('section 2: running byte total (no O(n^2) re-scan)', () => {
    it('does not re-scan the chunk directory per chunk', async () => {
      const scan = vi.spyOn(processor as any, 'bytesOnDisk');
      const legacy = await (await create(legacyReq())).json();
      for (let i = 0; i < parts.length; i++) {
        await chunk(legacy.upload.id, i, parts[i]);
      }
      // NULL at create (legacy row): one scan on the first chunk, then cached
      expect(scan).toHaveBeenCalledTimes(1);
      expect((await row(legacy.upload.id)).received_bytes).toBe(data.length);
      expect((await row(legacy.upload.id)).progress_percent).toBe(99);
    });

    it('with a declared layout no scan at all', async () => {
      const scan = vi.spyOn(processor as any, 'bytesOnDisk');
      const { upload } = await (await create(layoutReq())).json();
      for (let i = 0; i < parts.length; i++) {
        await chunk(upload.id, i, parts[i]);
      }
      expect(scan).not.toHaveBeenCalled();
      expect((await row(upload.id)).received_bytes).toBe(data.length);
    });

    it('stays right across a re-sent chunk (same bytes, different bytes, different size)', async () => {
      const { upload } = await (await create(legacyReq())).json();
      await chunk(upload.id, 0, parts[0]);
      await chunk(upload.id, 1, parts[1]);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
      const same = await chunk(upload.id, 1, parts[1]);
      expect((await same.json()).message).toBe('Chunk already received');
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
      await chunk(upload.id, 1, Buffer.alloc(CHUNK, 9)); // overwrite
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
      await chunk(upload.id, 1, Buffer.alloc(10, 9)); // shorter (legacy)
      expect((await row(upload.id)).received_bytes).toBe(CHUNK + 10);
      await chunk(upload.id, 1, parts[1]);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
    });

    it('a crash between the reservation and the file rename leaves the total HIGH (never low); the upload still completes', async () => {
      const { upload } = await (await create(layoutReq())).json();
      await chunk(upload.id, 0, parts[0]);
      const model = (processor as any).uploadModel;
      // "crash": the rename never happens and the give-back never runs
      faults.rename = (_from, to) =>
        to.endsWith('chunk-1')
          ? Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
          : null;
      const release = vi
        .spyOn(model, 'releaseReceivedBytes')
        .mockRejectedValueOnce(new Error('process died'));
      expect((await chunk(upload.id, 1, parts[1])).status).toBe(503);
      faults.rename = null;
      release.mockRestore();
      expect(await filesIn(upload.id)).toEqual(['chunk-0']);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK); // high
      // the device re-sends it, and the rest
      for (let i = 1; i < parts.length; i++) {
        expect((await chunk(upload.id, i, parts[i])).status).toBe(200);
      }
      // high by exactly the lost chunk; the budget decision near the end
      // was taken on the disk, so nothing was refused
      const r = await row(upload.id);
      expect(r.received_bytes).toBeGreaterThanOrEqual(data.length);
      expect(r.status).toBe('uploading');
      expect((await finalize(upload.id)).status).toBe(200);
      expect([...storage.files.values()][0].equals(data)).toBe(true);
    });

    it('two API processes on one DB writing chunks at once: their reservations add up (no lost update)', async () => {
      const { upload } = await (await create(layoutReq())).json();
      const other = make(); // a second process: own lock map, same DB
      await other.initialize();
      // Interleave: both reach the reservation before either runs it (the
      // old read-modify-write lost one of the two here).
      const gate = (() => {
        let arrived = 0;
        let open!: () => void;
        const opened = new Promise<void>((r) => (open = r));
        return async () => {
          if (++arrived === 2) open();
          await opened;
        };
      })();
      for (const p of [processor, other]) {
        const m = (p as any).uploadModel;
        const real = m.reserveReceivedBytes.bind(m);
        vi.spyOn(m, 'reserveReceivedBytes').mockImplementation(
          async (id: any, d: any) => {
            await gate();
            return real(id, d);
          }
        );
      }
      await Promise.all([
        processor.processChunk(upload.id, parts[3], 3, DEVICE),
        other.processChunk(upload.id, parts[4], 4, DEVICE),
      ]);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
      other.stop();
    });

    it('two processes rescanning an unknown (NULL) total at once keep both chunks (MAX + delta)', async () => {
      const { upload } = await (await create(legacyReq())).json();
      expect((await row(upload.id)).received_bytes).toBeNull();
      const other = make();
      await other.initialize();
      const gate = (() => {
        let arrived = 0;
        let open!: () => void;
        const opened = new Promise<void>((r) => (open = r));
        return async () => {
          if (++arrived === 2) open();
          await opened;
        };
      })();
      for (const p of [processor, other]) {
        const real = (p as any).bytesOnDisk.bind(p);
        vi.spyOn(p as any, 'bytesOnDisk').mockImplementation(async (d: any) => {
          const v = await real(d); // both scan an empty directory ...
          await gate(); // ... before either stores its result
          return v;
        });
      }
      await Promise.all([
        processor.processChunk(upload.id, parts[0], 0, DEVICE),
        other.processChunk(upload.id, parts[1], 1, DEVICE),
      ]);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
      other.stop();
    });

    it('finalize re-checks the disk: a cache drifted LOW cannot let an over-budget upload through', async () => {
      const { upload } = await (await create(legacyReq())).json();
      for (let i = 0; i < parts.length; i++) {
        await chunk(upload.id, i, parts[i]);
      }
      // force a drifted-low cache, then sneak in an extra chunk
      await db
        .getAdapter()
        .execute(
          'UPDATE broadcast_uploads SET received_bytes = 0 WHERE id = ?',
          [upload.id]
        );
      expect((await chunk(upload.id, 50, Buffer.alloc(100, 1))).status).toBe(
        200
      );
      const f = await finalize(upload.id);
      expect(f.status).toBe(422);
      expect((await f.json()).error.code).toBe('ERR_SIZE_MISMATCH');
      expect(storage.files.size).toBe(0);
      expect((await row(upload.id)).status).toBe('failed');
    });

    it('a process restart after the crash (fresh processor) also re-derives it', async () => {
      const { upload } = await (await create(legacyReq())).json();
      await chunk(upload.id, 0, parts[0]);
      // simulate the crash state directly: a chunk on disk, cache NULL
      await fs.writeFile(join(dirOf(upload.id), 'chunk-1'), parts[1]);
      await db
        .getAdapter()
        .execute(
          'UPDATE broadcast_uploads SET received_bytes = NULL WHERE id = ?',
          [upload.id]
        );
      await new Promise((r) => server.close(r));
      processor.stop();
      processor = make();
      await processor.initialize();
      await listen(processor);
      await chunk(upload.id, 2, parts[2]);
      expect((await row(upload.id)).received_bytes).toBe(3 * CHUNK);
    });

    it('a stale-high cache never fails an upload on its own, and is resynced DOWN to the disk total', async () => {
      const { upload } = await (await create(legacyReq())).json();
      await chunk(upload.id, 0, parts[0]);
      await db
        .getAdapter()
        .execute(
          'UPDATE broadcast_uploads SET received_bytes = ? WHERE id = ?',
          [data.length, upload.id]
        );
      const scan = vi.spyOn(processor as any, 'bytesOnDisk');
      expect((await chunk(upload.id, 1, parts[1])).status).toBe(200);
      expect(scan).toHaveBeenCalledTimes(1); // the refusal was re-checked
      const r = await row(upload.id);
      expect(r.status).toBe('uploading');
      // set to exactly what the scan proved (review L4), not MAX
      expect(r.received_bytes).toBe(2 * CHUNK);
    });

    it('two processes rewriting one existing chunk shorter at once cannot push the total low', async () => {
      const { upload } = await (await create(legacyReq())).json();
      await chunk(upload.id, 0, parts[0]);
      await chunk(upload.id, 1, parts[1]);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
      const other = make();
      await other.initialize();
      const reserve = vi.fn();
      const gate = (() => {
        let arrived = 0;
        let open!: () => void;
        const opened = new Promise<void>((r) => (open = r));
        return async () => {
          if (++arrived === 2) open();
          await opened;
        };
      })();
      for (const p of [processor, other]) {
        const m = (p as any).uploadModel;
        const realReserve = m.reserveReceivedBytes.bind(m);
        vi.spyOn(m, 'reserveReceivedBytes').mockImplementation(
          async (id: any, d: any) => {
            reserve(d);
            return realReserve(id, d);
          }
        );
        const real = (p as any).bytesOnDisk.bind(p);
        vi.spyOn(p as any, 'bytesOnDisk').mockImplementation(async (d: any) => {
          const v = await real(d); // both see the old full chunk-1 ...
          await gate(); // ... before either writes
          return v;
        });
      }
      await Promise.all([
        processor.processChunk(upload.id, Buffer.alloc(10, 1), 1, DEVICE),
        other.processChunk(upload.id, Buffer.alloc(10, 2), 1, DEVICE),
      ]);
      // a rewrite is never reserved as a (negative) delta ...
      expect(reserve).not.toHaveBeenCalled();
      // ... so the old -(CHUNK-10) twice (total 20) cannot happen: exact
      expect((await row(upload.id)).received_bytes).toBe(CHUNK + 10);
      other.stop();
    });

    it('a failed rewrite restores the disk total', async () => {
      const { upload } = await (await create(legacyReq())).json();
      await chunk(upload.id, 0, parts[0]);
      await chunk(upload.id, 1, parts[1]);
      faults.rename = (_from, to) =>
        to.endsWith('chunk-1')
          ? Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
          : null;
      const r = await chunk(upload.id, 1, Buffer.alloc(10, 1));
      faults.rename = null;
      expect(r.status).toBe(503);
      expect((await row(upload.id)).received_bytes).toBe(2 * CHUNK);
    });

    it('a failed file write restores the previous total (no rescan needed)', async () => {
      const { upload } = await (await create(layoutReq())).json();
      await chunk(upload.id, 0, parts[0]);
      faults.rename = (_from, to) =>
        to.endsWith('chunk-1')
          ? Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
          : null;
      const r = await chunk(upload.id, 1, parts[1]);
      faults.rename = null;
      expect(r.status).toBe(503);
      expect((await r.json()).error.code).toBe('ERR_TRANSIENT');
      expect(await filesIn(upload.id)).toEqual(['chunk-0']);
      const after = await row(upload.id);
      expect(after.received_bytes).toBe(CHUNK);
      expect(after.status).toBe('uploading');
    });

    it('concurrent chunks of one upload keep the total exact', async () => {
      const { upload } = await (await create(legacyReq())).json();
      const rs = await Promise.all(parts.map((p, i) => chunk(upload.id, i, p)));
      expect(rs.map((r) => r.status)).toEqual(parts.map(() => 200));
      expect((await row(upload.id)).received_bytes).toBe(data.length);
      expect((await finalize(upload.id)).status).toBe(200);
    });

    it('the budget still fails an oversize upload with 422 ERR_SIZE_MISMATCH (tracked total)', async () => {
      const small = Buffer.alloc(CHUNK * 2, 3);
      const { upload } = await (
        await create({
          ...legacyReq(),
          fileSize: small.length,
          fileHash: sha(small),
        })
      ).json();
      expect((await chunk(upload.id, 0, small.subarray(0, CHUNK))).status).toBe(
        200
      );
      expect((await chunk(upload.id, 1, small.subarray(CHUNK))).status).toBe(
        200
      );
      const r = await chunk(upload.id, 2, Buffer.alloc(1));
      expect(r.status).toBe(422);
      expect((await r.json()).error.code).toBe('ERR_SIZE_MISMATCH');
      const after = await row(upload.id);
      expect(after.status).toBe('failed');
      expect(after.last_error_code).toBe('ERR_SIZE_MISMATCH');
    });
  });

  // -------------------------------------------------------------------------
  describe('migration 009', () => {
    it('applies on an existing DB with rows; old rows keep working (NULL = legacy)', async () => {
      const db2 = await makeDb(dir, [
        '001_initial_schema.sql',
        '007_upload_resume.sql',
      ]);
      try {
        await db2.getAdapter().execute(
          `INSERT INTO broadcast_uploads (id, session_id, device_id, file_path, file_name, file_size, file_hash, mime_type, status, progress_percent, created_at, updated_at)
           VALUES ('u-old', ?, ?, '/x', 'a.mp4', 10, 'h', 'video/mp4', 'uploading', 40, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          [SESSION, DEVICE]
        );
        await applyMigration(db2, '009_chunk_layout.sql');
        const r = (
          await db2
            .getAdapter()
            .query<any>("SELECT * FROM broadcast_uploads WHERE id = 'u-old'")
        )[0];
        expect(r).toMatchObject({
          status: 'uploading',
          progress_percent: 40,
          chunk_size: null,
          total_chunks: null,
          received_bytes: null,
        });
        // the REAL runner (as at boot) skips the duplicate columns of a
        // re-run: no error logged, every statement attempted, row intact
        const runLog = { warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
        const file = join(
          __dirname,
          '../storage/migrations/009_chunk_layout.sql'
        );
        await runMigrationFile(db2, file, '009_chunk_layout', runLog);
        expect(runLog.error).not.toHaveBeenCalled();
        const skipped = runLog.debug.mock.calls.filter((c) =>
          /skipped \(already exists\)/.test(String(c[0]))
        );
        expect(skipped).toHaveLength(3);
        expect(
          (
            await db2
              .getAdapter()
              .query<any>(
                "SELECT status FROM broadcast_uploads WHERE id = 'u-old'"
              )
          )[0].status
        ).toBe('uploading');
      } finally {
        await db2.close().catch(() => {});
      }
    });

    it('the real runner applies 009 to a DB with rows, and logs a statement that truly fails', async () => {
      const db2 = await makeDb(dir, [
        '001_initial_schema.sql',
        '007_upload_resume.sql',
      ]);
      try {
        const runLog = { warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
        await runMigrationFile(
          db2,
          join(__dirname, '../storage/migrations/009_chunk_layout.sql'),
          '009_chunk_layout',
          runLog
        );
        expect(runLog.error).not.toHaveBeenCalled();
        const cols = (
          await db2
            .getAdapter()
            .query<any>('PRAGMA table_info(broadcast_uploads)')
        ).map((c: any) => c.name);
        expect(cols).toEqual(
          expect.arrayContaining([
            'chunk_size',
            'total_chunks',
            'received_bytes',
          ])
        );
        const bad = join(dir, 'bad.sql');
        writeFileSync(bad, 'ALTER TABLE no_such_table ADD COLUMN x INTEGER;\n');
        await runMigrationFile(db2, bad, 'bad', runLog);
        expect(runLog.error).toHaveBeenCalledTimes(1);
      } finally {
        await db2.close().catch(() => {});
      }
    });

    it('a DB without 009: a create WITH a layout falls back to a legacy upload (201, not 500)', async () => {
      await new Promise((r) => server.close(r));
      processor.stop();
      await db.close();
      db = await makeDb(dir, [
        '001_initial_schema.sql',
        '007_upload_resume.sql',
      ]);
      processor = make();
      await processor.initialize();
      await listen(processor);
      const r = await create(layoutReq());
      expect(r.status).toBe(201);
      const { upload } = await r.json();
      expect(upload.totalChunks).toBeNull(); // not stored: legacy, inferred
      expect(upload.chunkSize).toBeUndefined();
      for (let i = 0; i < parts.length; i++) {
        expect((await chunk(upload.id, i, parts[i])).status).toBe(200);
      }
      expect((await finalize(upload.id)).status).toBe(200);
    });

    it('a DB without 009 still accepts legacy chunks (falls back to the scan)', async () => {
      await new Promise((r) => server.close(r));
      processor.stop();
      await db.close();
      db = await makeDb(dir, [
        '001_initial_schema.sql',
        '007_upload_resume.sql',
      ]);
      processor = make();
      await processor.initialize();
      await listen(processor);
      const { upload } = await (await create(legacyReq())).json();
      for (let i = 0; i < parts.length; i++) {
        expect((await chunk(upload.id, i, parts[i])).status).toBe(200);
      }
      expect((await finalize(upload.id)).status).toBe(200);
    });
  });
});
