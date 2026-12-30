/**
 * Resilience P0-A (G05 / PP-01) fault injection, updated for P1-A (D3): a
 * failed finalize used to leave `tmp/uploads/<id>/` — every chunk plus the
 * partial or full combined file — on disk forever, so the next attempt hit
 * ENOSPC sooner. Since P1-A a TRANSIENT failure (ENOSPC, SQLITE_FULL, ...)
 * puts the row back to `uploading` and keeps the chunks (so the retry needs
 * no re-send) but always removes the combined file; a verified-bad upload
 * (hash mismatch) is failed and its directory removed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, default: actual, open: vi.fn(actual.open) };
});

import * as fs from 'fs/promises';
import { UploadProcessor } from '../services/upload-processor.js';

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

describe('finalizeUpload failure cleanup', () => {
  let testDir: string;
  let uploadDir: string;
  let storage: any;
  let model: any;
  let processor: UploadProcessor;
  const uploadId = 'upload-fault';
  const data = Buffer.alloc(64 * 1024, 7);

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-finalize-fault-'));
    uploadDir = path.join(testDir, 'tmp', 'uploads', uploadId);
    await fs.mkdir(uploadDir, { recursive: true });
    await fs.writeFile(
      path.join(uploadDir, 'chunk-0'),
      data.subarray(0, 32768)
    );
    await fs.writeFile(path.join(uploadDir, 'chunk-1'), data.subarray(32768));

    storage = {
      uploadFileStream: vi.fn().mockResolvedValue({
        success: true,
        file: { id: 'file-1' },
      }),
    };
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
      update: vi.fn().mockResolvedValue(undefined),
    };
    processor = new UploadProcessor({} as any, storage, testDir, logger);
    (processor as any).uploadModel = model;
  });

  /** Only the chunks are left: the combined (run-private) file is gone. */
  async function expectOnlyChunks() {
    expect((await fs.readdir(uploadDir)).sort()).toEqual([
      'chunk-0',
      'chunk-1',
    ]);
  }

  afterEach(async () => {
    vi.mocked(fs.open).mockReset();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('ENOSPC while combining chunks: row back to uploading, chunks kept, combined file removed', async () => {
    const realOpen = (
      await vi.importActual<typeof import('fs/promises')>('fs/promises')
    ).open;
    vi.mocked(fs.open).mockImplementationOnce(async (p: any, flags: any) => {
      const h = await realOpen(p, flags);
      let writes = 0;
      return {
        write: async (buf: Buffer) => {
          if (writes++ === 0) return h.write(buf); // first chunk lands
          throw enospc(); // the disk fills on the second
        },
        close: () => h.close(),
      } as any;
    });

    await expect(processor.finalizeUpload(uploadId)).rejects.toMatchObject({
      httpStatus: 507,
      code: 'ERR_INSUFFICIENT_STORAGE',
      message: expect.stringMatching(/ENOSPC/),
    });

    expect(model.update).toHaveBeenLastCalledWith(
      uploadId,
      expect.objectContaining({
        status: 'uploading',
        error: expect.stringContaining('ENOSPC'),
      })
    );
    await expectOnlyChunks();
    expect(storage.uploadFileStream).not.toHaveBeenCalled();
  });

  it('ENOSPC during the storage copy: row back to uploading, chunks kept', async () => {
    storage.uploadFileStream.mockResolvedValue({
      success: false,
      error: 'ENOSPC: no space left on device, write',
    });

    await expect(processor.finalizeUpload(uploadId)).rejects.toMatchObject({
      code: 'ERR_INSUFFICIENT_STORAGE',
    });

    expect(model.update).toHaveBeenLastCalledWith(
      uploadId,
      expect.objectContaining({ status: 'uploading' })
    );
    await expectOnlyChunks();
  });

  it('a hash mismatch also cleans up', async () => {
    model.getById.mockResolvedValue({
      ...(await model.getById()),
      fileHash: 'not-the-hash',
    });
    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
      /Hash mismatch/
    );
    expect(model.update).toHaveBeenLastCalledWith(
      uploadId,
      expect.objectContaining({ status: 'failed' })
    );
    await expect(fs.stat(uploadDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it("the 'complete' row write fails after storing: the stored copy is rolled back", async () => {
    storage.deleteFile = vi.fn().mockResolvedValue(true);
    model.update.mockImplementation(async (_id: string, patch: any) => {
      if (patch.status === 'complete') {
        throw Object.assign(new Error('database or disk is full'), {
          code: 'SQLITE_FULL',
        });
      }
    });

    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
      /disk is full/
    );
    expect(storage.deleteFile).toHaveBeenCalledWith('file-1');
    // Transient: back to uploading, chunks kept for the retry.
    expect(model.update).toHaveBeenLastCalledWith(
      uploadId,
      expect.objectContaining({ status: 'uploading' })
    );
    await expectOnlyChunks();
  });

  it('a successful finalize never rolls back', async () => {
    storage.deleteFile = vi.fn();
    await expect(processor.finalizeUpload(uploadId)).resolves.toBe('file-1');
    expect(storage.deleteFile).not.toHaveBeenCalled();
  });

  it('when recording the outcome also fails (SQLITE_FULL), the ORIGINAL error surfaces and the combined file is still removed', async () => {
    storage.uploadFileStream.mockRejectedValue(enospc());
    model.update.mockImplementation(async (_id: string, patch: any) => {
      if (patch.status === 'uploading') {
        throw Object.assign(new Error('database or disk is full'), {
          code: 'SQLITE_FULL',
        });
      }
    });

    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(/ENOSPC/);
    await expectOnlyChunks();
  });
});
