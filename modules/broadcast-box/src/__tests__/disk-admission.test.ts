import { describe, it, expect } from 'vitest';
import {
  checkDiskAdmission,
  assertDiskAdmission,
  InsufficientStorageError,
} from '../utils/disk-admission.js';

const GiB = 1024 ** 3;
// 100 GiB filesystem with `free` GiB available.
const fs = (free: number) => async () => ({
  bsize: 4096,
  blocks: (100 * GiB) / 4096,
  bavail: (free * GiB) / 4096,
});

describe('disk admission', () => {
  it('admits an upload below the 90% watermark with room for it', async () => {
    const r = await checkDiskAdmission('/x', 'upload', {
      statfs: fs(20),
      neededBytes: 5 * GiB,
    });
    expect(r.ok).toBe(true);
    expect(r.usage?.usedPercent).toBeCloseTo(80);
  });

  it('refuses an upload at 90% used', async () => {
    const r = await checkDiskAdmission('/x', 'upload', { statfs: fs(10) });
    expect(r.ok).toBe(false);
    expect(r.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('lets a heavy job run at 90% but stops it at 95%', async () => {
    expect(
      (await checkDiskAdmission('/x', 'heavy', { statfs: fs(9) })).ok
    ).toBe(true);
    expect(
      (await checkDiskAdmission('/x', 'heavy', { statfs: fs(5) })).ok
    ).toBe(false);
  });

  it('refuses when the write would eat into the reserve', async () => {
    const r = await checkDiskAdmission('/x', 'upload', {
      statfs: fs(30),
      neededBytes: 29.5 * GiB,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/reserve/);
  });

  it('fails open when statfs throws', async () => {
    const r = await checkDiskAdmission('/x', 'upload', {
      statfs: async () => {
        throw new Error('EIO');
      },
    });
    expect(r).toEqual({ ok: true, usage: null });
  });

  it('assert form throws a coded error', async () => {
    await expect(
      assertDiskAdmission('/x', 'upload', { statfs: fs(1) })
    ).rejects.toBeInstanceOf(InsufficientStorageError);
    await expect(
      assertDiskAdmission('/x', 'upload', { statfs: fs(1) })
    ).rejects.toMatchObject({ code: 'ERR_INSUFFICIENT_STORAGE' });
  });

  it('works against the real filesystem', async () => {
    const r = await checkDiskAdmission(process.cwd(), 'heavy', {
      reserveBytes: 0,
    });
    expect(r.usage === null || r.usage.totalBytes > 0).toBe(true);
  });
});
