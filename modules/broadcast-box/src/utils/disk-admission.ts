/**
 * Free-space admission control for the recording path (resilience P1, D3).
 *
 * Watermarks (percent of the filesystem used):
 *  - 80 %  warn (health + operator alert, handled by the API health monitor)
 *  - 90 %  refuse new upload work (create / chunk / finalize)
 *  - 95 %  stop heavy media jobs (redaction, transcription)
 *
 * On top of the percentage, an operation that knows how many bytes it will
 * write must leave `reserveBytes` free afterwards.
 */

import { promises as fsp } from 'fs';

export const DISK_REFUSE_UPLOAD_PERCENT = 90;
export const DISK_STOP_HEAVY_PERCENT = 95;
/** Default space that must stay free after an operation: 1 GiB. */
export const DEFAULT_RESERVE_BYTES = 1024 ** 3;
/** Retry-After (seconds) suggested to a client refused for disk space. */
export const DISK_RETRY_AFTER_SECONDS = 300;

export type AdmissionKind = 'upload' | 'heavy';

export interface DiskUsage {
  totalBytes: number;
  freeBytes: number;
  usedPercent: number;
}

export interface AdmissionResult {
  ok: boolean;
  usage: DiskUsage | null;
  /** Human-readable reason when refused (no paths: it can reach clients). */
  reason?: string;
  retryAfterSeconds?: number;
}

export interface AdmissionOptions {
  /** Bytes the operation is about to write (0 when unknown). */
  neededBytes?: number;
  reserveBytes?: number;
  /** Override the percentage watermark (tests, config). */
  maxUsedPercent?: number;
  /** Injected for tests. */
  statfs?: (
    path: string
  ) => Promise<{ bsize: number; blocks: number; bavail: number }>;
}

/** Thrown by callers that turn a refusal into an HTTP 507 / a job back-off. */
export class InsufficientStorageError extends Error {
  readonly code = 'ERR_INSUFFICIENT_STORAGE';
  constructor(
    message: string,
    readonly retryAfterSeconds: number = DISK_RETRY_AFTER_SECONDS
  ) {
    super(message);
    this.name = 'InsufficientStorageError';
  }
}

const realStatfs: NonNullable<AdmissionOptions['statfs']> = (p) =>
  fsp.statfs(p);
let defaultStatfs = realStatfs;

/**
 * Tests only: the statfs used when a caller injects none. The module's test
 * setup installs a healthy fake disk, so a test does not depend on how full
 * the machine running it is (a developer's 96 % full disk failed ~20 tests
 * with "Disk 96.9% full"). `null` puts the real one back.
 */
export function setDefaultStatfsForTests(
  statfs: AdmissionOptions['statfs'] | null
): void {
  defaultStatfs = statfs ?? realStatfs;
}

export async function diskUsage(
  path: string,
  statfs: AdmissionOptions['statfs'] = defaultStatfs
): Promise<DiskUsage> {
  const s = await statfs(path);
  const totalBytes = s.blocks * s.bsize;
  const freeBytes = s.bavail * s.bsize;
  const usedPercent =
    totalBytes > 0 ? ((totalBytes - freeBytes) / totalBytes) * 100 : 0;
  return { totalBytes, freeBytes, usedPercent };
}

/**
 * Decide whether an operation of `kind` may write into the filesystem
 * holding `path`. A statfs failure admits the operation (fail-open: the
 * write itself will surface ENOSPC, and a broken probe must not stop
 * every recording) but returns `usage: null` so callers can log it.
 */
export async function checkDiskAdmission(
  path: string,
  kind: AdmissionKind,
  options: AdmissionOptions = {}
): Promise<AdmissionResult> {
  const maxUsed =
    options.maxUsedPercent ??
    (kind === 'upload' ? DISK_REFUSE_UPLOAD_PERCENT : DISK_STOP_HEAVY_PERCENT);
  const reserve = options.reserveBytes ?? DEFAULT_RESERVE_BYTES;
  const needed = Math.max(0, options.neededBytes ?? 0);

  let usage: DiskUsage;
  try {
    usage = await diskUsage(path, options.statfs);
  } catch {
    return { ok: true, usage: null };
  }

  if (usage.usedPercent >= maxUsed) {
    return {
      ok: false,
      usage,
      reason: `Disk ${usage.usedPercent.toFixed(1)}% full (limit ${maxUsed}%)`,
      retryAfterSeconds: DISK_RETRY_AFTER_SECONDS,
    };
  }
  if (usage.freeBytes - needed < reserve) {
    return {
      ok: false,
      usage,
      reason: `Not enough free disk: ${needed} bytes needed plus ${reserve} reserve, ${usage.freeBytes} free`,
      retryAfterSeconds: DISK_RETRY_AFTER_SECONDS,
    };
  }
  return { ok: true, usage };
}

/** Throwing form of {@link checkDiskAdmission}. */
export async function assertDiskAdmission(
  path: string,
  kind: AdmissionKind,
  options: AdmissionOptions = {}
): Promise<DiskUsage | null> {
  const r = await checkDiskAdmission(path, kind, options);
  if (!r.ok) {
    throw new InsufficientStorageError(
      r.reason ?? 'Insufficient storage',
      r.retryAfterSeconds
    );
  }
  return r.usage;
}
