/**
 * Resilience P0-A (G05 / PP-01) fault injection: a failed finalize used to
 * leave `tmp/uploads/<id>/` — every chunk plus the partial or full combined
 * file, up to 2x the recording — on disk forever, so the next attempt hit
 * ENOSPC sooner. The finalize catch now removes the upload directory, even
 * when marking the row failed itself fails.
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

  afterEach(async () => {
    vi.mocked(fs.open).mockReset();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('ENOSPC while combining chunks: row failed, upload directory removed', async () => {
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

    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(/ENOSPC/);

    expect(model.update).toHaveBeenLastCalledWith(
      uploadId,
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('ENOSPC'),
      })
    );
    await expect(fs.stat(uploadDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(storage.uploadFileStream).not.toHaveBeenCalled();
  });

  it('ENOSPC during the storage copy: row failed, upload directory removed', async () => {
    storage.uploadFileStream.mockResolvedValue({
      success: false,
      error: 'ENOSPC: no space left on device, write',
    });

    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(/ENOSPC/);

    expect(model.update).toHaveBeenLastCalledWith(
      uploadId,
      expect.objectContaining({ status: 'failed' })
    );
    await expect(fs.stat(uploadDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a hash mismatch also cleans up', async () => {
    model.getById.mockResolvedValue({
      ...(await model.getById()),
      fileHash: 'not-the-hash',
    });
    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(
      /Hash mismatch/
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
    await expect(fs.stat(uploadDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a successful finalize never rolls back', async () => {
    storage.deleteFile = vi.fn();
    await expect(processor.finalizeUpload(uploadId)).resolves.toBe('file-1');
    expect(storage.deleteFile).not.toHaveBeenCalled();
  });

  it('when marking the row failed also fails (SQLITE_FULL), the ORIGINAL error surfaces and the directory is still removed', async () => {
    storage.uploadFileStream.mockRejectedValue(enospc());
    model.update.mockImplementation(async (_id: string, patch: any) => {
      if (patch.status === 'failed') {
        throw Object.assign(new Error('database or disk is full'), {
          code: 'SQLITE_FULL',
        });
      }
    });

    await expect(processor.finalizeUpload(uploadId)).rejects.toThrow(/ENOSPC/);
    await expect(fs.stat(uploadDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
