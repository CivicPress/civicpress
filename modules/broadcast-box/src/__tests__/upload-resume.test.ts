/**
 * Resilience P1-A, platform side (P1 contract sections 2-4): idempotent
 * create, resumable chunks, CAS finalize with a lease, async 202 + poll,
 * boot/periodic recovery of crashed finalizes.
 *
 * Runs against a real SQLite database (migrations 001 + 007) and real upload
 * directories, all under os.tmpdir(). Storage is an in-memory fake that
 * counts stored copies, so "one stored copy" is asserted directly; statfs and
 * the clock are injected.
 *
 * Fault injection covered here (plan P1-A):
 *  - crash mid-finalize -> lease expires -> recovery re-runs -> one copy
 *    (also with the "crashed" run waking up afterwards: it rolls back);
 *  - two concurrent finalizes -> one copy;
 *  - the same chunk twice -> no change;
 *  - resume via receivedChunks after a device restart.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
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
  type UploadProcessorOptions,
} from '../services/upload-processor.js';
import { UploadHttpError, classifyError } from '../services/upload-errors.js';
import { createUploadsRouter, prefersAsync } from '../api/uploads.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

const DEVICE = 'dev-1';
const OTHER = 'dev-2';
const SESSION = '11111111-2222-4333-8444-555555555555';
const SESSION2 = '11111111-2222-4333-8444-666666666666';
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

/** In-memory storage that counts stored copies; can hang or fail on demand. */
class FakeStorage {
  files = new Map<string, Buffer>();
  calls = 0;
  /** Awaited after the stream is read and before the file is stored. */
  gate: (() => Promise<void>) | null = null;
  failNext: unknown = null;
  async uploadFileStream(opts: { stream: AsyncIterable<Buffer> }) {
    this.calls++;
    const parts: Buffer[] = [];
    for await (const c of opts.stream) parts.push(c as Buffer);
    if (this.gate) await this.gate();
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const id = crypto.randomUUID();
    this.files.set(id, Buffer.concat(parts));
    return { success: true, file: { id } };
  }
  async deleteFile(id: string) {
    return this.files.delete(id);
  }
}

/** A gate the test opens by hand. */
function manualGate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  return {
    fn: async () => {
      entered();
      await opened;
    },
    open,
    reached,
  };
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
const fullStatfs = async () => ({
  bsize: 4096,
  blocks: 1_000_000,
  bavail: 40_000, // 96 % used
});

describe('P1-A resumable upload + async finalize (platform)', () => {
  let dir: string;
  let db: DatabaseService;
  let storage: FakeStorage;
  let hooks: { emit: ReturnType<typeof vi.fn> };
  let alerts: { finalizeFailed: ReturnType<typeof vi.fn> };
  let processor: UploadProcessor;
  const data = crypto.randomBytes(CHUNK * 9 + 300); // 10 chunks, last short
  const parts = chunksOf(data);

  const make = (options: UploadProcessorOptions = {}) =>
    new UploadProcessor(
      db,
      storage as any,
      dir,
      logger,
      hooks as any,
      alerts as any,
      {
        statfs: plentyStatfs,
        ...options,
      }
    );

  const req = (over: Record<string, unknown> = {}) => ({
    sessionId: SESSION,
    fileName: 'rec.mp4',
    fileSize: data.length,
    fileHash: sha(data),
    mimeType: 'video/mp4',
    ...over,
  });

  const rows = () =>
    db
      .getAdapter()
      .query<any>('SELECT * FROM broadcast_uploads ORDER BY created_at');

  async function sendAll(p: UploadProcessor, id: string, idx?: number[]) {
    for (const i of idx ?? parts.map((_, k) => k)) {
      await p.processChunk(id, parts[i], i, DEVICE);
    }
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bb-upload-resume-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    db = new DatabaseService({
      type: 'sqlite',
      sqlite: { file: join(dir, 'test.db') },
    });
    await db.initialize();
    await applyMigration(db, '001_initial_schema.sql');
    await applyMigration(db, '007_upload_resume.sql');
    await applyMigration(db, '009_chunk_layout.sql');
    for (const id of [DEVICE, OTHER]) {
      await db
        .getAdapter()
        .execute(
          `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES (?, ?, ?, 'active', '{}')`,
          [id, `uuid-${id}`, `Box ${id}`]
        );
    }
    for (const [sid, dev] of [
      [SESSION, DEVICE],
      [SESSION2, DEVICE],
    ]) {
      await db
        .getAdapter()
        .execute(
          `INSERT INTO broadcast_sessions (id, device_id, civicpress_session_id, status) VALUES (?, ?, ?, 'stopping')`,
          [sid, dev, `rec-${sid}`]
        );
    }
    storage = new FakeStorage();
    hooks = { emit: vi.fn().mockResolvedValue(undefined) };
    alerts = { finalizeFailed: vi.fn().mockResolvedValue(1) };
    processor = make();
    await processor.initialize();
  });

  afterEach(async () => {
    await processor.waitForIdle();
    processor.stop();
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  describe('migration 007', () => {
    it('adds the lease/metadata columns and the active-recording unique index', async () => {
      const cols = (
        await db.getAdapter().query<any>(`PRAGMA table_info(broadcast_uploads)`)
      ).map((c: any) => c.name);
      expect(cols).toEqual(
        expect.arrayContaining([
          'lease_until',
          'lease_owner',
          'last_error_code',
          'metadata',
        ])
      );
      const idx = await db
        .getAdapter()
        .query<any>(
          `SELECT sql FROM sqlite_master WHERE name = 'idx_broadcast_uploads_active_recording'`
        );
      expect(idx[0].sql).toMatch(/UNIQUE/);
    });

    it('keeps the newest of pre-existing duplicate active rows and fails the older ones', async () => {
      // Fresh DB with only 001, then pre-P1 style duplicates, then 007.
      const dir2 = mkdtempSync(join(tmpdir(), 'bb-upload-mig-'));
      const db2 = new DatabaseService({
        type: 'sqlite',
        sqlite: { file: join(dir2, 'm.db') },
      });
      try {
        await db2.initialize();
        await applyMigration(db2, '001_initial_schema.sql');
        await db2
          .getAdapter()
          .execute(
            `INSERT INTO broadcast_devices (id, device_uuid, name, status, capabilities) VALUES ('d', 'u', 'n', 'active', '{}')`
          );
        await db2
          .getAdapter()
          .execute(
            `INSERT INTO broadcast_sessions (id, device_id, civicpress_session_id, status) VALUES ('s', 'd', 'r', 'stopping')`
          );
        const ins = (
          id: string,
          status: string,
          created: string,
          hash = 'ABC'
        ) =>
          db2.getAdapter().execute(
            `INSERT INTO broadcast_uploads (id, session_id, device_id, file_path, file_name, file_size, file_hash, mime_type, status, created_at, updated_at)
             VALUES (?, 's', 'd', '/x', 'f', 1, ?, 'video/mp4', ?, ?, ?)`,
            [id, hash, status, created, created]
          );
        await ins('old', 'uploading', '2026-12-01T00:00:00.000Z');
        await ins('older', 'pending', '2026-11-01T00:00:00.000Z', 'abc');
        await ins('newest', 'uploading', '2026-12-02T00:00:00.000Z');
        await ins('done', 'complete', '2026-10-01T00:00:00.000Z');
        await applyMigration(db2, '007_upload_resume.sql');
        const after = await db2
          .getAdapter()
          .query<any>(
            `SELECT id, status, last_error_code FROM broadcast_uploads ORDER BY id`
          );
        expect(
          Object.fromEntries(after.map((r: any) => [r.id, r.status]))
        ).toEqual({
          done: 'complete',
          newest: 'uploading',
          old: 'failed',
          older: 'failed',
        });
        // And the index now holds: a second active row is refused.
        await expect(
          ins('dup', 'pending', '2026-12-03T00:00:00.000Z', 'abc')
        ).rejects.toThrow(/UNIQUE/);
      } finally {
        await db2.close().catch(() => {});
        rmSync(dir2, { recursive: true, force: true });
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('create is idempotent per recording', () => {
    it('a repeat create (hash in another case) returns the same upload, no new row', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      expect(a.created).toBe(true);
      const b = await processor.createOrResumeUpload(
        req({ fileHash: sha(data).toUpperCase() }),
        DEVICE
      );
      expect(b.created).toBe(false);
      expect(b.upload.id).toBe(a.upload.id);
      expect(b.upload).toMatchObject({
        status: 'pending',
        receivedChunks: [],
        totalChunks: null,
        storageLocation: null,
        lastError: null,
      });
      expect(await rows()).toHaveLength(1);
    });

    it('two concurrent creates produce one row', async () => {
      const all = await Promise.all(
        [1, 2, 3, 4, 5].map(() => processor.createOrResumeUpload(req(), DEVICE))
      );
      expect(new Set(all.map((r) => r.upload.id)).size).toBe(1);
      expect(all.filter((r) => r.created)).toHaveLength(1);
      expect(await rows()).toHaveLength(1);
    });

    it('a failed row does not match; a complete one does (with its location)', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET status = 'failed' WHERE id = ?`,
          [a.upload.id]
        );
      const b = await processor.createOrResumeUpload(req(), DEVICE);
      expect(b.created).toBe(true);
      expect(b.upload.id).not.toBe(a.upload.id);

      await sendAll(processor, b.upload.id);
      const loc = await processor.finalizeUpload(b.upload.id, DEVICE);
      const c = await processor.createOrResumeUpload(req(), DEVICE);
      expect(c).toMatchObject({
        created: false,
        upload: { id: b.upload.id, status: 'complete', storageLocation: loc },
      });
    });

    it('other session or other hash is a different recording', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      const b = await processor.createOrResumeUpload(
        req({ sessionId: SESSION2 }),
        DEVICE
      );
      const c = await processor.createOrResumeUpload(
        req({ fileHash: 'f'.repeat(64) }),
        DEVICE
      );
      expect(new Set([a.upload.id, b.upload.id, c.upload.id]).size).toBe(3);
    });

    it('ownership is still checked before any lookup', async () => {
      await processor.createOrResumeUpload(req(), DEVICE);
      await expect(
        processor.createOrResumeUpload(req(), OTHER)
      ).rejects.toMatchObject({
        httpStatus: 403,
      });
    });

    it('recovered: true is stored and travels to the recording-complete hook', async () => {
      const a = await processor.createOrResumeUpload(
        req({ recovered: true }),
        DEVICE
      );
      expect(a.upload.metadata).toEqual({ recovered: true });
      await sendAll(processor, a.upload.id);
      await processor.finalizeUpload(a.upload.id, DEVICE);
      expect(hooks.emit).toHaveBeenCalledWith(
        'broadcast-box:recording:complete',
        expect.objectContaining({ uploadId: a.upload.id, recovered: true })
      );
    });

    it('recovered on a resumed create flags the existing row', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      const b = await processor.createOrResumeUpload(
        req({ recovered: true }),
        DEVICE
      );
      expect(b.upload.id).toBe(a.upload.id);
      expect((await processor.getUploadView(a.upload.id))?.metadata).toEqual({
        recovered: true,
      });
    });

    it('no recovered flag: none on the hook either', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, a.upload.id);
      await processor.finalizeUpload(a.upload.id, DEVICE);
      expect(hooks.emit.mock.calls[0][1]).not.toHaveProperty('recovered');
    });
  });

  // -------------------------------------------------------------------------
  describe('disk admission (D3)', () => {
    it('create above the refuse watermark: 507 ERR_INSUFFICIENT_STORAGE, no row', async () => {
      const p = make({ statfs: fullStatfs });
      await expect(p.createOrResumeUpload(req(), DEVICE)).rejects.toMatchObject(
        {
          name: 'InsufficientStorageError',
          code: 'ERR_INSUFFICIENT_STORAGE',
          retryAfterSeconds: 300,
        }
      );
      expect(await rows()).toHaveLength(0);
    });

    it('create refused when free space < fileSize * 2 + reserve', async () => {
      const p = make({
        statfs: async () => ({
          bsize: 1,
          blocks: 100_000_000,
          bavail: 50_000_000,
        }),
        diskReserveBytes: 50_000_000 - data.length, // 2S does not fit, S would
      });
      await expect(p.createOrResumeUpload(req(), DEVICE)).rejects.toMatchObject(
        {
          code: 'ERR_INSUFFICIENT_STORAGE',
        }
      );
    });

    it('a resumed create is not refused (nothing new to store)', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      const p = make({ statfs: fullStatfs });
      await expect(
        p.createOrResumeUpload(req(), DEVICE)
      ).resolves.toMatchObject({
        created: false,
        upload: { id: a.upload.id },
      });
    });

    it('chunk and finalize refused at the watermark; finalize leaves the row uploading', async () => {
      const a = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, a.upload.id, [0, 1]);
      const full = make({ statfs: fullStatfs });
      await expect(
        full.processChunk(a.upload.id, parts[2], 2, DEVICE)
      ).rejects.toMatchObject({ code: 'ERR_INSUFFICIENT_STORAGE' });
      // the same chunk again needs no space: still accepted as a no-op
      await expect(
        full.processChunk(a.upload.id, parts[1], 1, DEVICE)
      ).resolves.toEqual({ unchanged: true });

      await sendAll(processor, a.upload.id);
      await expect(
        full.finalizeUpload(a.upload.id, DEVICE)
      ).rejects.toMatchObject({
        httpStatus: 507,
        code: 'ERR_INSUFFICIENT_STORAGE',
        retryAfterSeconds: 300,
      });
      const v = await processor.getUploadView(a.upload.id);
      expect(v).toMatchObject({
        status: 'uploading',
        lastError: { code: 'ERR_INSUFFICIENT_STORAGE' },
      });
      expect(v?.receivedChunks).toHaveLength(10);
      expect(storage.calls).toBe(0);
      // Disk freed: the same upload finalizes without a re-send.
      await expect(
        processor.finalizeUpload(a.upload.id, DEVICE)
      ).resolves.toEqual(expect.any(String));
    });
  });

  // -------------------------------------------------------------------------
  describe('chunks', () => {
    it('the same chunk twice: 200 no-op, file and row untouched', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await processor.processChunk(upload.id, parts[0], 0, DEVICE);
      const chunkPath = join(dir, 'tmp', 'uploads', upload.id, 'chunk-0');
      const before = await fs.stat(chunkPath);
      const rowBefore = (await rows())[0];
      await new Promise((r) => setTimeout(r, 15));

      await expect(
        processor.processChunk(upload.id, Buffer.from(parts[0]), 0, DEVICE)
      ).resolves.toEqual({ unchanged: true });

      const after = await fs.stat(chunkPath);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.ino).toBe(before.ino);
      expect((await rows())[0].updated_at).toBe(rowBefore.updated_at);
      expect(await fs.readFile(chunkPath)).toEqual(parts[0]);
    });

    it('different bytes for a received index overwrite it atomically, no temp left', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await processor.processChunk(
        upload.id,
        Buffer.alloc(CHUNK, 1),
        0,
        DEVICE
      );
      await expect(
        processor.processChunk(upload.id, parts[0], 0, DEVICE)
      ).resolves.toEqual({ unchanged: false });
      const updir = join(dir, 'tmp', 'uploads', upload.id);
      expect(await fs.readdir(updir)).toEqual(['chunk-0']);
      expect(await fs.readFile(join(updir, 'chunk-0'))).toEqual(parts[0]);
    });

    it('refused with 409 ERR_UPLOAD_STATE (+ status) unless pending/uploading', async () => {
      await db
        .getAdapter()
        .execute(`UPDATE broadcast_devices SET capabilities = ? WHERE id = ?`, [
          JSON.stringify({ protocol: { resume: 1 } }),
          DEVICE,
        ]);
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      for (const status of ['processing', 'complete', 'failed']) {
        await db
          .getAdapter()
          .execute(`UPDATE broadcast_uploads SET status = ? WHERE id = ?`, [
            status,
            upload.id,
          ]);
        const err = await processor
          .processChunk(upload.id, parts[0], 0, DEVICE)
          .catch((e) => e);
        expect(err).toBeInstanceOf(UploadHttpError);
        expect(err).toMatchObject({
          httpStatus: 409,
          code: 'ERR_UPLOAD_STATE',
          details: { status },
        });
      }
    });

    it('a legacy device re-sending chunks to an already-complete upload gets 200s and reaches its finalize', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      const loc = await processor.finalizeUpload(upload.id, DEVICE);
      // The legacy device lost the finalize response: create again (same
      // upload, now complete), re-send everything, finalize again.
      const again = await processor.createOrResumeUpload(req(), DEVICE);
      expect(again.upload).toMatchObject({ id: upload.id, status: 'complete' });
      await expect(
        processor.processChunk(upload.id, parts[0], 0, DEVICE)
      ).resolves.toEqual({ unchanged: true });
      await expect(processor.finalizeUpload(upload.id, DEVICE)).resolves.toBe(
        loc
      );
      expect(storage.files.size).toBe(1);

      // A resume-aware device gets the contract's 409 instead.
      await db
        .getAdapter()
        .execute(`UPDATE broadcast_devices SET capabilities = ? WHERE id = ?`, [
          JSON.stringify({ protocol: { outbox: 1, resume: 1 } }),
          DEVICE,
        ]);
      await expect(
        processor.processChunk(upload.id, parts[0], 0, DEVICE)
      ).rejects.toMatchObject({
        httpStatus: 409,
        code: 'ERR_UPLOAD_STATE',
        details: { status: 'complete' },
      });
    });

    it('progress is real (bytes received / declared size)', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id, [0, 1, 2, 3, 4]);
      const v = await processor.getUploadView(upload.id);
      expect(v?.progressPercent).toBe(
        Math.floor(((5 * CHUNK) / data.length) * 100)
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('resume via receivedChunks', () => {
    it('a device restart mid-upload resumes from what the server has', async () => {
      const first = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, first.upload.id, [0, 1, 2, 3, 4, 6]);

      // The device restarts and only knows its recording: create again.
      const again = await processor.createOrResumeUpload(req(), DEVICE);
      expect(again.created).toBe(false);
      expect(again.upload).toMatchObject({
        id: first.upload.id,
        status: 'uploading',
        receivedChunks: [0, 1, 2, 3, 4, 6],
        totalChunks: 10,
      });

      // It sends only what is missing.
      const spy = vi.spyOn(processor, 'processChunk');
      const missing = parts
        .map((_, i) => i)
        .filter((i) => !again.upload.receivedChunks.includes(i));
      await sendAll(processor, first.upload.id, missing);
      expect(spy).toHaveBeenCalledTimes(4);

      const loc = await processor.finalizeUpload(first.upload.id, DEVICE);
      expect(storage.files.get(loc)).toEqual(data);
      expect(storage.files.size).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('finalize outcomes', () => {
    it('missing chunks: 409 ERR_MISSING_CHUNKS with the list, row stays uploading', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id, [0, 1, 3, 5, 6, 7, 8]);
      const err = await processor
        .finalizeUpload(upload.id, DEVICE)
        .catch((e) => e);
      expect(err).toMatchObject({
        httpStatus: 409,
        code: 'ERR_MISSING_CHUNKS',
        details: { missingChunks: [2, 4, 9] },
      });
      const v = await processor.getUploadView(upload.id);
      expect(v).toMatchObject({
        status: 'uploading',
        lastError: { code: 'ERR_MISSING_CHUNKS' },
      });
      expect(storage.calls).toBe(0);
      expect(alerts.finalizeFailed).not.toHaveBeenCalled();
      // Without chunk-0 the count is unknown: 0 and the gaps are reported.
      const other = await processor.createOrResumeUpload(
        req({ sessionId: SESSION2 }),
        DEVICE
      );
      await sendAll(processor, other.upload.id, [2]);
      await expect(
        processor.finalizeUpload(other.upload.id, DEVICE)
      ).rejects.toMatchObject({
        details: { missingChunks: [0, 1] },
      });
      expect(
        (await processor.getUploadView(other.upload.id))?.totalChunks
      ).toBeNull();
    });

    it('complete is idempotent: 200 with the same location, one copy, one hook', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      const a = await processor.finalizeUpload(upload.id, DEVICE);
      const b = await processor.finalizeUpload(upload.id, DEVICE);
      const c = await processor.requestFinalize(upload.id, DEVICE, {
        async: true,
      });
      expect(b).toBe(a);
      expect(c).toEqual({ state: 'complete', storageLocation: a });
      expect(storage.files.size).toBe(1);
      expect(hooks.emit).toHaveBeenCalledTimes(1);
      expect(await processor.getUploadView(upload.id)).toMatchObject({
        status: 'complete',
        storageLocation: a,
        lastError: null,
        receivedChunks: [],
      });
      await expect(
        fs.stat(join(dir, 'tmp', 'uploads', upload.id))
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('hash mismatch: 422, row failed (permanent), chunks removed', async () => {
      const { upload } = await processor.createOrResumeUpload(
        req({ fileHash: 'a'.repeat(64) }),
        DEVICE
      );
      await sendAll(processor, upload.id);
      await expect(
        processor.finalizeUpload(upload.id, DEVICE)
      ).rejects.toMatchObject({
        httpStatus: 422,
        code: 'ERR_HASH_MISMATCH',
      });
      expect(await processor.getUploadView(upload.id)).toMatchObject({
        status: 'failed',
        lastError: { code: 'ERR_HASH_MISMATCH' },
      });
      await expect(
        fs.stat(join(dir, 'tmp', 'uploads', upload.id))
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(storage.files.size).toBe(0);
      expect(alerts.finalizeFailed).toHaveBeenCalledTimes(1);
      // A new create after a failed one makes a new row.
      const again = await processor.createOrResumeUpload(
        req({ fileHash: 'a'.repeat(64) }),
        DEVICE
      );
      expect(again.created).toBe(true);
    });

    it('size mismatch after all chunks: 422 ERR_SIZE_MISMATCH, failed', async () => {
      const { upload } = await processor.createOrResumeUpload(
        req({ fileSize: data.length + 10 }),
        DEVICE
      );
      await sendAll(processor, upload.id);
      await expect(
        processor.finalizeUpload(upload.id, DEVICE)
      ).rejects.toMatchObject({
        httpStatus: 422,
        code: 'ERR_SIZE_MISMATCH',
      });
      expect((await processor.getUploadView(upload.id))?.status).toBe('failed');
    });

    it('transient storage error: 503 ERR_TRANSIENT, back to uploading, retry needs no re-send', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      storage.failNext = Object.assign(new Error('EIO: i/o error, write'), {
        code: 'EIO',
      });
      await expect(
        processor.finalizeUpload(upload.id, DEVICE)
      ).rejects.toMatchObject({
        httpStatus: 503,
        code: 'ERR_TRANSIENT',
        retryAfterSeconds: 60,
      });
      const v = await processor.getUploadView(upload.id);
      expect(v).toMatchObject({
        status: 'uploading',
        lastError: { code: 'ERR_TRANSIENT' },
      });
      expect(v?.receivedChunks).toHaveLength(10);
      expect(
        await fs.readdir(join(dir, 'tmp', 'uploads', upload.id))
      ).toHaveLength(10);
      const spy = vi.spyOn(processor, 'processChunk');
      const loc = await processor.finalizeUpload(upload.id, DEVICE);
      expect(spy).not.toHaveBeenCalled();
      expect(storage.files.get(loc)).toEqual(data);
      expect(await processor.getUploadView(upload.id)).toMatchObject({
        status: 'complete',
        lastError: null,
      });
    });

    it('an unclassified error is a 500 but still keeps the chunks (row uploading)', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      storage.failNext = new Error('something odd');
      const err = await processor
        .finalizeUpload(upload.id, DEVICE)
        .catch((e) => e);
      // Typed (so the route cannot re-map it by its message), original on
      // `cause`.
      expect(err).toBeInstanceOf(UploadHttpError);
      expect(err.httpStatus).toBe(500);
      expect(err.code).toBe('ERR_INTERNAL');
      expect(err.message).toBe('something odd');
      expect(err.cause).toBeInstanceOf(Error);
      expect((err.cause as Error).message).toBe('something odd');
      expect((await processor.getUploadView(upload.id))?.status).toBe(
        'uploading'
      );
    });

    it('classifies disk / transient / unknown errors', () => {
      expect(
        classifyError(Object.assign(new Error('x'), { code: 'ENOSPC' }))
      ).toBe('disk');
      expect(
        classifyError(new Error('SQLITE_FULL: database or disk is full'))
      ).toBe('disk');
      expect(
        classifyError(Object.assign(new Error('x'), { code: 'EBUSY' }))
      ).toBe('transient');
      expect(classifyError(new Error('Lock timeout after 60 attempts'))).toBe(
        'transient'
      );
      expect(classifyError(new Error('S3 responded with status 503'))).toBe(
        'transient'
      );
      expect(classifyError(new Error('rec-503.mp4 rejected'))).toBe('unknown');
      expect(classifyError(new Error('boom'))).toBe('unknown');
    });
  });

  // -------------------------------------------------------------------------
  describe('concurrency and leases', () => {
    it('two concurrent sync finalizes: one copy; the other is 409 in progress or 200', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      const results = await Promise.allSettled([
        processor.finalizeUpload(upload.id, DEVICE),
        processor.finalizeUpload(upload.id, DEVICE),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const bad = results.filter(
        (r) => r.status === 'rejected'
      ) as PromiseRejectedResult[];
      expect(ok.length).toBeGreaterThanOrEqual(1);
      for (const r of bad) {
        expect(r.reason).toMatchObject({
          httpStatus: 409,
          code: 'ERR_FINALIZE_IN_PROGRESS',
        });
      }
      expect(storage.files.size).toBe(1);
      expect(storage.calls).toBe(1);
    });

    it('two finalizes from two processes (shared DB): one copy', async () => {
      const other = make();
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      const results = await Promise.allSettled([
        processor.finalizeUpload(upload.id, DEVICE),
        other.finalizeUpload(upload.id, DEVICE),
      ]);
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expect(storage.files.size).toBe(1);
      await other.waitForIdle();
    });

    it('async: 202-style processing, a second async finalize is also processing, poll reaches complete', async () => {
      const gate = manualGate();
      storage.gate = gate.fn;
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);

      await expect(
        processor.requestFinalize(upload.id, DEVICE, { async: true })
      ).resolves.toEqual({ state: 'processing' });
      await gate.reached;
      await expect(
        processor.requestFinalize(upload.id, DEVICE, { async: true })
      ).resolves.toEqual({ state: 'processing' });
      // A legacy (sync) finalize meanwhile: 409 in progress.
      await expect(
        processor.finalizeUpload(upload.id, DEVICE)
      ).rejects.toMatchObject({
        code: 'ERR_FINALIZE_IN_PROGRESS',
        retryAfterSeconds: 30,
      });
      const mid = await processor.getUploadView(upload.id);
      expect(mid?.status).toBe('processing');
      expect(mid).not.toHaveProperty('leaseOwner');

      gate.open();
      await processor.waitForIdle();
      const done = await processor.getUploadView(upload.id);
      expect(done).toMatchObject({ status: 'complete', lastError: null });
      expect(storage.files.get(done!.storageLocation!)).toEqual(data);
      expect(storage.files.size).toBe(1);
    });

    it('async failure lands in GET status + lastError', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      storage.failNext = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      await processor.requestFinalize(upload.id, DEVICE, { async: true });
      await processor.waitForIdle();
      expect(await processor.getUploadView(upload.id)).toMatchObject({
        status: 'uploading',
        lastError: { code: 'ERR_TRANSIENT' },
      });
    });

    it('crash mid-finalize: lease expires, recovery re-runs it, one stored copy (and the woken zombie rolls back)', async () => {
      let clock = Date.parse('2026-12-30T10:00:00.000Z');
      const now = () => new Date(clock);
      // "Process A": its storage write hangs, and it never renews (it is dead).
      const hang = manualGate();
      const storageA = new FakeStorage();
      storageA.files = storage.files; // the same backing store
      storageA.gate = hang.fn;
      const procA = new UploadProcessor(
        db,
        storageA as any,
        dir,
        logger,
        hooks as any,
        alerts as any,
        {
          statfs: plentyStatfs,
          now,
          leaseRenewMs: 3_600_000,
        }
      );
      const { upload } = await procA.createOrResumeUpload(req(), DEVICE);
      await sendAll(procA, upload.id);
      await procA.requestFinalize(upload.id, DEVICE, { async: true });
      await hang.reached;
      expect((await rows())[0]).toMatchObject({ status: 'processing' });

      // "Process B" boots: before the lease expires recovery leaves it alone.
      const procB = new UploadProcessor(
        db,
        storage as any,
        dir,
        logger,
        hooks as any,
        alerts as any,
        {
          statfs: plentyStatfs,
          now,
        }
      );
      clock += 5 * 60_000;
      await expect(procB.recoverExpiredFinalizes()).resolves.toEqual([]);
      // A legacy finalize to B while the lease is live: in progress.
      await expect(
        procB.finalizeUpload(upload.id, DEVICE)
      ).rejects.toMatchObject({
        code: 'ERR_FINALIZE_IN_PROGRESS',
      });

      clock += 11 * 60_000; // 16 min after the claim: lease expired
      await expect(procB.recoverExpiredFinalizes()).resolves.toEqual([
        upload.id,
      ]);
      const v = await procB.getUploadView(upload.id);
      expect(v).toMatchObject({ status: 'complete' });
      expect(storage.files.size).toBe(1);
      expect(storage.files.get(v!.storageLocation!)).toEqual(data);

      // The "dead" run wakes up and stores a second copy: its CAS fails and it
      // rolls that copy back.
      hang.open();
      await procA.waitForIdle();
      expect(storage.files.size).toBe(1);
      expect((await procB.getUploadView(upload.id))?.storageLocation).toBe(
        v!.storageLocation
      );
      expect(hooks.emit).toHaveBeenCalledTimes(1);
      procB.stop();
    });

    it('a processing row with no lease (pre-P1 crash) is recovered, sync finalize takes it over too', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET status = 'processing' WHERE id = ?`,
          [upload.id]
        );
      // A leftover combined file from the crashed run does not confuse it.
      await fs.writeFile(
        join(dir, 'tmp', 'uploads', upload.id, 'rec.mp4'),
        'partial'
      );
      const loc = await processor.finalizeUpload(upload.id, DEVICE);
      expect(storage.files.get(loc)).toEqual(data);

      const second = await processor.createOrResumeUpload(
        req({ sessionId: SESSION2 }),
        DEVICE
      );
      await sendAll(processor, second.upload.id);
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET status = 'processing' WHERE id = ?`,
          [second.upload.id]
        );
      await expect(processor.recoverExpiredFinalizes()).resolves.toEqual([
        second.upload.id,
      ]);
      expect((await processor.getUploadView(second.upload.id))?.status).toBe(
        'complete'
      );
      expect(storage.files.size).toBe(2);
    });

    it('recovery of an expired row whose chunks are gone sends it back to uploading (missing chunks)', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id, [0, 1]);
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET status = 'processing' WHERE id = ?`,
          [upload.id]
        );
      await processor.recoverExpiredFinalizes();
      expect(await processor.getUploadView(upload.id)).toMatchObject({
        status: 'uploading',
        receivedChunks: [0, 1],
        lastError: { code: 'ERR_MISSING_CHUNKS' },
      });
    });

    it('a running finalize renews its lease, so a slow one is never taken over', async () => {
      const gate = manualGate();
      storage.gate = gate.fn;
      const p = make({ leaseMs: 300, leaseRenewMs: 40 });
      const { upload } = await p.createOrResumeUpload(req(), DEVICE);
      await sendAll(p, upload.id);
      await p.requestFinalize(upload.id, DEVICE, { async: true });
      await gate.reached;
      const other = make({ leaseMs: 300 });
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 100));
        await expect(other.recoverExpiredFinalizes()).resolves.toEqual([]);
      }
      gate.open();
      await p.waitForIdle();
      expect((await p.getUploadView(upload.id))?.status).toBe('complete');
      expect(storage.files.size).toBe(1);
      p.stop();
    });

    it('startRecovery runs at boot after the delay and stops cleanly', async () => {
      const { upload } = await processor.createOrResumeUpload(req(), DEVICE);
      await sendAll(processor, upload.id);
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET status = 'processing' WHERE id = ?`,
          [upload.id]
        );
      const spy = vi.spyOn(processor, 'recoverExpiredFinalizes');
      processor.startRecovery(60_000, 10);
      await vi.waitFor(async () => {
        expect((await processor.getUploadView(upload.id))?.status).toBe(
          'complete'
        );
      });
      expect(spy).toHaveBeenCalledTimes(1);
      processor.stopRecovery();
    });
  });

  // -------------------------------------------------------------------------
  describe('HTTP route (P1 contract wire shapes)', () => {
    let server: Server;
    let base: string;
    let deviceId: string;

    beforeEach(async () => {
      deviceId = DEVICE;
      const app = express();
      app.use(express.json());
      app.use((r: any, _res, next) => {
        r.device = { deviceId };
        next();
      });
      app.use(
        '/api/v1/broadcast-box/uploads',
        createUploadsRouter(processor, logger)
      );
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => resolve());
      });
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/broadcast-box/uploads`;
    });
    afterEach(async () => {
      await new Promise((r) => server.close(r));
    });

    const create = (body: Record<string, unknown> = req()) =>
      fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const chunk = (id: string, n: number, bytes: Buffer) => {
      const fd = new FormData();
      fd.append('chunkNumber', String(n));
      fd.append('chunk', new Blob([bytes]), `chunk-${n}`);
      return fetch(`${base}/${id}/chunks`, { method: 'POST', body: fd });
    };
    const finalize = (id: string, prefer?: string) =>
      fetch(`${base}/${id}/finalize`, {
        method: 'POST',
        headers: prefer ? { prefer } : {},
      });

    it('prefersAsync parses the Prefer header', () => {
      expect(prefersAsync('respond-async')).toBe(true);
      expect(prefersAsync('return=minimal, Respond-Async; wait=10')).toBe(true);
      expect(prefersAsync(['wait=5', 'respond-async'])).toBe(true);
      expect(prefersAsync(undefined)).toBe(false);
      expect(prefersAsync('return=minimal')).toBe(false);
    });

    it('create 201 then 200 (same upload + resume fields); recovered must be boolean', async () => {
      const r1 = await create();
      expect(r1.status).toBe(201);
      const b1 = await r1.json();
      const r2 = await create();
      expect(r2.status).toBe(200);
      const b2 = await r2.json();
      expect(b2.upload.id).toBe(b1.upload.id);
      expect(b2.upload).toMatchObject({
        status: 'pending',
        receivedChunks: [],
        totalChunks: null,
        storageLocation: null,
        lastError: null,
      });
      expect(b2.uploadUrl).toBe(
        `/api/v1/broadcast-box/uploads/${b1.upload.id}/chunks`
      );
      expect((await create(req({ recovered: 'yes' }))).status).toBe(400);
    });

    it('create on a full disk: 507 + Retry-After', async () => {
      (processor as any).options.statfs = fullStatfs;
      const r = await create();
      expect(r.status).toBe(507);
      expect(r.headers.get('retry-after')).toBe('300');
      expect((await r.json()).error).toMatchObject({
        code: 'ERR_INSUFFICIENT_STORAGE',
        retryAfter: 300,
      });
    });

    it('chunks, GET receivedChunks, missing-chunks 409, async 202 + poll, complete 200', async () => {
      const { upload } = await (await create()).json();
      for (const i of [0, 1, 2, 4]) {
        expect((await chunk(upload.id, i, parts[i])).status).toBe(200);
      }
      const dup = await chunk(upload.id, 1, parts[1]);
      expect(dup.status).toBe(200);
      expect((await dup.json()).message).toBe('Chunk already received');

      const g = await (await fetch(`${base}/${upload.id}`)).json();
      expect(g.upload).toMatchObject({
        status: 'uploading',
        receivedChunks: [0, 1, 2, 4],
        totalChunks: 10,
      });

      const miss = await finalize(upload.id, 'respond-async');
      expect(miss.status).toBe(409);
      expect((await miss.json()).error).toMatchObject({
        code: 'ERR_MISSING_CHUNKS',
        missingChunks: [3, 5, 6, 7, 8, 9],
      });

      for (const i of [3, 5, 6, 7, 8, 9]) await chunk(upload.id, i, parts[i]);
      const gate = manualGate();
      storage.gate = gate.fn;
      const acc = await finalize(upload.id, 'respond-async');
      expect(acc.status).toBe(202);
      expect(acc.headers.get('retry-after')).toBe('5');
      expect(await acc.json()).toEqual({
        success: true,
        status: 'processing',
        pollUrl: `/api/v1/broadcast-box/uploads/${upload.id}`,
      });
      await gate.reached;
      // again while processing: 202 (async) / 409 + Retry-After (legacy)
      expect((await finalize(upload.id, 'respond-async')).status).toBe(202);
      const legacy = await finalize(upload.id);
      expect(legacy.status).toBe(409);
      expect(legacy.headers.get('retry-after')).toBe('30');
      expect((await legacy.json()).error.code).toBe('ERR_FINALIZE_IN_PROGRESS');
      // chunk while processing: 409 ERR_UPLOAD_STATE with the status
      const late = await chunk(upload.id, 0, parts[0]);
      expect(late.status).toBe(409);
      expect((await late.json()).error).toMatchObject({
        code: 'ERR_UPLOAD_STATE',
        status: 'processing',
      });

      gate.open();
      await processor.waitForIdle();
      const polled = await (await fetch(`${base}/${upload.id}`)).json();
      expect(polled.upload.status).toBe('complete');
      expect(typeof polled.upload.storageLocation).toBe('string');

      for (const prefer of ['respond-async', undefined]) {
        const done = await finalize(upload.id, prefer);
        expect(done.status).toBe(200);
        expect(await done.json()).toMatchObject({
          success: true,
          storageLocation: polled.upload.storageLocation,
        });
      }
      expect(storage.files.size).toBe(1);
    });

    it('legacy sync finalize: 200 + storageLocation as before; known permanent errors are not 500', async () => {
      const { upload } = await (await create()).json();
      for (let i = 0; i < parts.length; i++)
        await chunk(upload.id, i, parts[i]);
      const r = await finalize(upload.id);
      expect(r.status).toBe(200);
      expect((await r.json()).storageLocation).toEqual(expect.any(String));

      const bad = await (
        await create(req({ sessionId: SESSION2, fileHash: 'b'.repeat(64) }))
      ).json();
      for (let i = 0; i < parts.length; i++)
        await chunk(bad.upload.id, i, parts[i]);
      const mm = await finalize(bad.upload.id);
      expect(mm.status).toBe(422);
      expect((await mm.json()).error.code).toBe('ERR_HASH_MISMATCH');
      // then: chunk on failed -> 409 with status failed; finalize -> 409 state
      const c = await chunk(bad.upload.id, 0, parts[0]);
      expect(c.status).toBe(409);
      expect((await c.json()).error).toMatchObject({
        code: 'ERR_UPLOAD_STATE',
        status: 'failed',
      });
      const f = await finalize(bad.upload.id);
      expect(f.status).toBe(409);
      expect((await f.json()).error.code).toBe('ERR_UPLOAD_STATE');
    });

    it('transient finalize: 503 ERR_TRANSIENT + Retry-After', async () => {
      const { upload } = await (await create()).json();
      for (let i = 0; i < parts.length; i++)
        await chunk(upload.id, i, parts[i]);
      storage.failNext = Object.assign(new Error('ETIMEDOUT'), {
        code: 'ETIMEDOUT',
      });
      const r = await finalize(upload.id);
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('60');
      expect((await r.json()).error).toMatchObject({
        code: 'ERR_TRANSIENT',
        retryAfter: 60,
      });
    });

    it("a storage error mentioning 'not found' after the claim is not answered as 'upload not found'", async () => {
      const { upload } = await (await create()).json();
      for (let i = 0; i < parts.length; i++)
        await chunk(upload.id, i, parts[i]);
      // An unexpected throw from storage whose text happens to say 'not found'.
      storage.failNext = new Error("Active provider 'x' not found");
      const r = await finalize(upload.id);
      expect(r.status).toBe(500);
      expect((await r.json()).error.code).toBe('ERR_INTERNAL');
      // The upload exists and keeps its chunks.
      const g = await (await fetch(`${base}/${upload.id}`)).json();
      expect(g.upload.status).toBe('uploading');
      expect(g.upload.receivedChunks).toHaveLength(parts.length);
    });

    it('a storage refusal of a verified recording is 503 ERR_TRANSIENT (slow retry), chunks kept', async () => {
      const { upload } = await (await create()).json();
      for (let i = 0; i < parts.length; i++)
        await chunk(upload.id, i, parts[i]);
      const real = storage.uploadFileStream.bind(storage);
      storage.uploadFileStream = (async (opts: any) => {
        for await (const _ of opts.stream) void _;
        return {
          success: false,
          error: "Storage folder 'recordings_raw' not found",
        };
      }) as any;
      const r = await finalize(upload.id);
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('300');
      const body = await r.json();
      expect(body.error).toMatchObject({
        code: 'ERR_TRANSIENT',
        retryAfter: 300,
      });
      expect(body.error.message).toMatch(/Storage refused the recording/);
      const g = await (await fetch(`${base}/${upload.id}`)).json();
      expect(g.upload.status).toBe('uploading');
      expect(g.upload.lastError.code).toBe('ERR_TRANSIENT');
      expect(g.upload.receivedChunks).toHaveLength(parts.length);

      // Operator fixed the storage: the retry completes with no re-send.
      storage.uploadFileStream = real as any;
      const ok = await finalize(upload.id);
      expect(ok.status).toBe(200);
    });

    it('GET /uploads (list) has the same internal fields stripped as GET /:id', async () => {
      const { upload } = await (await create()).json();
      await db
        .getAdapter()
        .execute(
          `UPDATE broadcast_uploads SET lease_owner = 'run-x', link_status = 'pending', link_attempts = 2, link_error = 'e', metadata = ? WHERE id = ?`,
          [
            JSON.stringify({
              recovered: true,
              stagingPart: 'recordings_raw/a.mp4.civicpress-tmp',
              stagingFileId: 'f-1',
            }),
            upload.id,
          ]
        );
      const list = await (await fetch(`${base}?sessionId=${SESSION}`)).json();
      expect(list.uploads).toHaveLength(1);
      const row = list.uploads[0];
      for (const k of [
        'leaseOwner',
        'linkStatus',
        'linkAttempts',
        'linkNextAt',
        'linkError',
      ]) {
        expect(row).not.toHaveProperty(k);
      }
      expect(row.metadata).toEqual({ recovered: true });
      const one = (await (await fetch(`${base}/${upload.id}`)).json()).upload;
      expect(one.metadata).toEqual({ recovered: true });
      expect(one).not.toHaveProperty('leaseOwner');
    });

    it('404 unknown upload, 403 another device', async () => {
      const { upload } = await (await create()).json();
      const unknown = '99999999-8888-4777-8666-555555555555';
      expect((await finalize(unknown)).status).toBe(404);
      expect((await chunk(unknown, 0, parts[0])).status).toBe(404);
      deviceId = OTHER;
      const f = await finalize(upload.id);
      expect(f.status).toBe(403);
      expect((await f.json()).error.code).toBe('ERR_FORBIDDEN');
      expect((await chunk(upload.id, 0, parts[0])).status).toBe(403);
      expect((await fetch(`${base}/${upload.id}`)).status).toBe(403);
    });
  });
});
