/**
 * Temp sweeper (resilience P0-A, G05 / PP-01 / PP-20).
 *
 * Every failure path used to leak scratch files, and nothing ever swept them:
 *  - `<systemData>/tmp/uploads/<id>/`: chunks + combined file of a failed or
 *    abandoned upload (up to 2x the recording);
 *  - `redaction-*`, `transcribe-av-*`, `whisper-*` in the OS temp dir: the
 *    work dirs of a redaction / transcription job whose process died before
 *    its `finally` ran (each up to 1x the recording);
 *  - `*.civicpress-tmp` under local storage: an atomic storage write
 *    interrupted by a crash.
 * So crash recovery started with LESS disk than before the crash, and the next
 * attempt hit ENOSPC sooner. This runs once shortly after boot and then hourly.
 *
 * It never touches live work: an upload row still `pending` / `uploading` /
 * `processing` is left alone unless BOTH its row and its files have been idle
 * for `maxAgeMs` (24 h); temp dirs and `.civicpress-tmp` files only go once older than
 * that. It also runs the storage orphan scan as a DRY-RUN report (log only,
 * nothing deleted) at boot and once a day.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { coreInfo, coreWarn } from '@civicpress/core';
import type { UploadJob } from '../types/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const UUIDISH = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/**
 * Suffix of an in-progress atomic local-storage write. MUST equal storage's
 * `PART_SUFFIX` (broadcast-box does not depend on @civicpress/storage). It is
 * deliberately one no stored file can carry: stored extensions keep only
 * `[a-zA-Z0-9.]`, so the hyphen rules out a real upload (a plain `.part` did
 * not: `backup.part` is stored as `backup_<uuid>.part`, and deleting it by name
 * was silent data loss).
 */
export const STORAGE_TEMP_SUFFIX = '.civicpress-tmp';

export const DEFAULT_TEMP_PREFIXES = [
  'redaction-',
  'transcribe-av-',
  'whisper-',
] as const;

/** The upload-row access the sweeper needs (UploadJobModel satisfies it). */
export interface SweeperUploadStore {
  getById(id: string): Promise<UploadJob | null>;
  update(id: string, patch: Partial<UploadJob>): Promise<unknown>;
}

/** Shape of the storage module's dry-run orphan report. */
export interface SweeperOrphanReport {
  provider: string;
  inStorage: number;
  inStorageBytes: number;
  inDatabase: number;
  mismatched: number;
  sample: Array<{ type: string; path: string; size?: number }>;
}

/** The storage access the sweeper needs (CloudUuidStorageService satisfies it). */
export interface SweeperStorage {
  getLocalStorageRoot?(): string | null;
  getOrphanedFileCleaner?(): {
    reportOrphans(provider: string): Promise<SweeperOrphanReport>;
  } | null;
  config?: { active_provider?: string };
}

export interface TempSweeperOptions {
  uploadsDir: string;
  uploads: SweeperUploadStore;
  storage?: SweeperStorage | null;
  /** Directory holding the job work dirs (default os.tmpdir()). */
  tmpDir?: string;
  tmpPrefixes?: readonly string[];
  /** Age after which idle leftovers are removed (default 24 h). */
  maxAgeMs?: number;
  /** Run the orphan dry-run report every N sweeps (default 24 → daily). */
  orphanReportEvery?: number;
  now?: () => number;
}

export interface SweepResult {
  uploadDirsRemoved: string[];
  uploadsMarkedFailed: string[];
  tempDirsRemoved: string[];
  partFilesRemoved: string[];
  bytesFreed: number;
  orphanReport?: SweeperOrphanReport | null;
  errors: Array<{ path: string; error: string }>;
}

/** Newest mtime of `p` and (for a directory) its direct entries; and total size. */
async function inspect(p: string): Promise<{ newest: number; bytes: number }> {
  const st = await fs.stat(p);
  let newest = st.mtimeMs;
  let bytes = st.isFile() ? st.size : 0;
  if (st.isDirectory()) {
    for (const name of await fs.readdir(p)) {
      try {
        const cs = await fs.stat(path.join(p, name));
        newest = Math.max(newest, cs.mtimeMs);
        if (cs.isFile()) bytes += cs.size;
      } catch {
        // vanished while we looked — fine
      }
    }
  }
  return { newest, bytes };
}

export class TempSweeper {
  private readonly maxAgeMs: number;
  private readonly prefixes: readonly string[];
  private readonly tmpDir: string;
  private readonly now: () => number;
  private readonly orphanEvery: number;
  private sweeps = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<SweepResult> | null = null;

  constructor(private readonly opts: TempSweeperOptions) {
    this.maxAgeMs = opts.maxAgeMs ?? DAY_MS;
    this.prefixes = opts.tmpPrefixes ?? DEFAULT_TEMP_PREFIXES;
    this.tmpDir = opts.tmpDir ?? os.tmpdir();
    this.now = opts.now ?? Date.now;
    this.orphanEvery = Math.max(1, opts.orphanReportEvery ?? 24);
  }

  /** Sweep shortly after boot, then every `intervalMs` (default 1 h). */
  start(intervalMs = HOUR_MS, bootDelayMs = 5_000): void {
    this.stop();
    const run = () => {
      void this.sweep().catch((error) => {
        coreWarn('Temp sweep failed', {
          operation: 'broadcast-box:temp-sweeper:failed',
          error,
        });
      });
    };
    this.bootTimer = setTimeout(run, bootDelayMs);
    this.bootTimer.unref?.();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.timer) clearInterval(this.timer);
    this.bootTimer = null;
    this.timer = null;
  }

  /** One pass. Concurrent calls share the pass in progress. */
  sweep(): Promise<SweepResult> {
    if (!this.running) {
      this.running = this.doSweep().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async doSweep(): Promise<SweepResult> {
    const result: SweepResult = {
      uploadDirsRemoved: [],
      uploadsMarkedFailed: [],
      tempDirsRemoved: [],
      partFilesRemoved: [],
      bytesFreed: 0,
      errors: [],
    };
    const reportEvery = this.sweeps % this.orphanEvery === 0;
    this.sweeps += 1;

    await this.sweepUploads(result);
    await this.sweepTempDirs(result);
    await this.sweepPartFiles(result);
    if (reportEvery) {
      result.orphanReport = await this.orphanReport(result);
    }

    const removed =
      result.uploadDirsRemoved.length +
      result.tempDirsRemoved.length +
      result.partFilesRemoved.length;
    if (removed > 0 || result.errors.length > 0) {
      coreInfo('Temp sweep removed stale files', {
        operation: 'broadcast-box:temp-sweeper:swept',
        uploadDirs: result.uploadDirsRemoved.length,
        uploadsMarkedFailed: result.uploadsMarkedFailed,
        tempDirs: result.tempDirsRemoved,
        partFiles: result.partFilesRemoved.length,
        bytesFreed: result.bytesFreed,
        errors: result.errors,
      });
    }
    return result;
  }

  private isOld(mtimeMs: number): boolean {
    return this.now() - mtimeMs > this.maxAgeMs;
  }

  private async remove(
    p: string,
    bytes: number,
    into: string[],
    result: SweepResult
  ): Promise<void> {
    try {
      await fs.rm(p, { recursive: true, force: true });
      into.push(p);
      result.bytesFreed += bytes;
    } catch (error) {
      result.errors.push({
        path: p,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async sweepUploads(result: SweepResult): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.opts.uploadsDir);
    } catch {
      return; // no uploads dir yet
    }
    for (const name of names) {
      if (!UUIDISH.test(name)) continue;
      const dir = path.join(this.opts.uploadsDir, name);
      let info: { newest: number; bytes: number };
      try {
        const st = await fs.stat(dir);
        if (!st.isDirectory()) continue;
        info = await inspect(dir);
      } catch {
        continue;
      }

      let row: UploadJob | null;
      try {
        row = await this.opts.uploads.getById(name);
      } catch (error) {
        // Can't tell whether it is live: leave it.
        result.errors.push({
          path: dir,
          error: `upload lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      if (!row) {
        // A directory is created just before its row; only a long-idle one
        // without a row is a leftover.
        if (this.isOld(info.newest)) {
          await this.remove(dir, info.bytes, result.uploadDirsRemoved, result);
        }
        continue;
      }

      if (row.status === 'complete' || row.status === 'failed') {
        // Terminal: nothing will ever read these chunks again.
        await this.remove(dir, info.bytes, result.uploadDirsRemoved, result);
        continue;
      }

      // pending / uploading / processing: live unless idle for maxAge on BOTH
      // the row (every chunk bumps updated_at) and the files.
      const rowTouched = new Date(row.updatedAt).getTime();
      if (
        Number.isFinite(rowTouched) &&
        this.isOld(rowTouched) &&
        this.isOld(info.newest)
      ) {
        try {
          await this.opts.uploads.update(name, {
            status: 'failed',
            error: `Abandoned: no activity for ${Math.round(this.maxAgeMs / HOUR_MS)} h (was ${row.status}); temporary files removed`,
          });
          result.uploadsMarkedFailed.push(name);
        } catch (error) {
          // Could not record it: keep the files so state and disk agree.
          result.errors.push({
            path: dir,
            error: `mark failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        await this.remove(dir, info.bytes, result.uploadDirsRemoved, result);
      }
    }
  }

  private async sweepTempDirs(result: SweepResult): Promise<void> {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(this.tmpDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!this.prefixes.some((p) => e.name.startsWith(p))) continue;
      const p = path.join(this.tmpDir, e.name);
      try {
        const info = await inspect(p);
        if (this.isOld(info.newest)) {
          await this.remove(p, info.bytes, result.tempDirsRemoved, result);
        }
      } catch {
        // gone or not ours (EACCES) — skip
      }
    }
  }

  private async sweepPartFiles(result: SweepResult): Promise<void> {
    let root: string | null = null;
    try {
      root = this.opts.storage?.getLocalStorageRoot?.() ?? null;
    } catch {
      root = null;
    }
    if (!root) return;

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 8) return;
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(p, depth + 1);
        } else if (e.isFile() && e.name.endsWith(STORAGE_TEMP_SUFFIX)) {
          try {
            const st = await fs.stat(p);
            if (this.isOld(st.mtimeMs)) {
              await this.remove(p, st.size, result.partFilesRemoved, result);
            }
          } catch {
            // vanished — fine
          }
        }
      }
    };
    await walk(root, 0);
  }

  private async orphanReport(
    result: SweepResult
  ): Promise<SweepResult['orphanReport']> {
    const storage = this.opts.storage;
    const cleaner = storage?.getOrphanedFileCleaner?.();
    if (!cleaner) return null;
    const provider = storage?.config?.active_provider || 'local';
    try {
      const report = await cleaner.reportOrphans(provider);
      const total = report.inStorage + report.inDatabase + report.mismatched;
      if (total > 0) {
        coreWarn('Storage orphan report (dry run, nothing deleted)', {
          operation: 'broadcast-box:temp-sweeper:orphans',
          ...report,
        });
      } else {
        coreInfo('Storage orphan report: none found', {
          operation: 'broadcast-box:temp-sweeper:orphans',
          provider,
        });
      }
      return report;
    } catch (error) {
      result.errors.push({
        path: `orphan-report:${provider}`,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
