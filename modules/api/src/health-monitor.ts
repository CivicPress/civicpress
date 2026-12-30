/**
 * Dependency-aware health (resilience P0-E, G18).
 *
 * `/health/detailed` used to say "healthy" whatever happened: a full disk, a
 * database that could no longer be written, a worker loop that had stopped.
 * This checks the three things the recording path depends on:
 *
 *  - database: a real write (a one-row probe table), so SQLITE_FULL /
 *    read-only / locked shows up — a read would still succeed;
 *  - disk: free space where the instance keeps its data and its system data
 *    (`statfs`), against the D3 watermarks: warn 80 %, degraded from 90 %
 *    (the level at which new uploads are to be refused), 95 % critical;
 *  - workers: each registered background loop's heartbeat. A loop that is
 *    running, not inside a cycle, and has not finished one for
 *    max(3 x poll interval, 5 min) is stale. (A long encode is `busy`, not
 *    stale.)
 *
 * Any failed check makes the report `degraded`, which the route answers with
 * 503 so a supervisor or load balancer can act on it.
 *
 * The monitor also raises `bb:disk-low` in the operator inbox when the disk
 * crosses a watermark (warning at 80 %, critical at 90 %; the inbox escalates
 * the open row in place), once per crossing.
 *
 * The report names checks, not paths: the endpoint is unauthenticated.
 */

import { promises as fsp } from 'fs';

export const DISK_WARN_PERCENT = 80;
export const DISK_DEGRADED_PERCENT = 90;
export const DISK_CRITICAL_PERCENT = 95;
/** Usage must fall this far below a watermark before it alerts again. */
const DISK_HYSTERESIS_PERCENT = 5;
const MIN_STALE_MS = 5 * 60_000;
const CACHE_MS = 5_000;
export const DISK_LOW_KEY = 'bb:disk-low';

export type CheckStatus = 'ok' | 'warning' | 'fail';

export interface WorkerHeartbeatLike {
  running: boolean;
  busy: boolean;
  lastBeatAt: number | null;
  pollIntervalMs: number | null;
}

export interface StatfsLike {
  bsize: number;
  blocks: number;
  bavail: number;
}

export interface HealthNotifier {
  systemError(input: {
    title: string;
    body?: string;
    data?: Record<string, unknown>;
    dedupeKey?: string;
    severity?: 'warning' | 'critical';
  }): Promise<number | null>;
}

export interface HealthMonitorOptions {
  /** Performs one small write; rejects when the database cannot be written. */
  dbWrite?: () => Promise<void>;
  /** Labelled directories whose filesystem is checked. */
  diskPaths?: () => Array<{ label: string; path: string }>;
  /** Injected for tests; defaults to fs.promises.statfs. */
  statfs?: (path: string) => Promise<StatfsLike>;
  /** Resolved on each alert (null = no inbox). */
  notifier?: () => HealthNotifier | null | undefined;
  now?: () => number;
  /** Cache the report this long (the route is unauthenticated). */
  cacheMs?: number;
}

export interface DiskReport {
  label: string;
  status: CheckStatus;
  usedPercent: number | null;
  freeBytes: number | null;
  totalBytes: number | null;
  level: 'ok' | 'warning' | 'degraded' | 'critical';
  error?: string;
}

export interface WorkerReport {
  name: string;
  status: CheckStatus | 'stopped';
  running: boolean;
  busy: boolean;
  lastBeatAt: string | null;
  ageMs: number | null;
}

export interface HealthReport {
  status: 'healthy' | 'degraded';
  checkedAt: string;
  checks: {
    database: { status: CheckStatus; latencyMs: number | null; error?: string };
    disk: DiskReport[];
    workers: WorkerReport[];
  };
  /** Human-readable reasons for `degraded`. */
  problems: string[];
}

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** Classify a usage percentage against the watermarks. */
export function diskLevel(usedPercent: number): DiskReport['level'] {
  if (usedPercent >= DISK_CRITICAL_PERCENT) return 'critical';
  if (usedPercent >= DISK_DEGRADED_PERCENT) return 'degraded';
  if (usedPercent >= DISK_WARN_PERCENT) return 'warning';
  return 'ok';
}

export class HealthMonitor {
  private readonly heartbeats = new Map<
    string,
    () => WorkerHeartbeatLike | null | undefined
  >();
  private cached: { at: number; report: HealthReport } | null = null;
  private inFlight: Promise<HealthReport> | null = null;
  private timer?: NodeJS.Timeout;
  /** Highest disk alert level raised since usage was last below the mark. */
  private diskAlerted: 'warning' | 'critical' | null = null;

  constructor(private readonly opts: HealthMonitorOptions = {}) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Register (or replace) a background loop's heartbeat. */
  registerHeartbeat(
    name: string,
    get: () => WorkerHeartbeatLike | null | undefined
  ): void {
    this.heartbeats.set(name, get);
    this.cached = null;
  }

  /** The current report (cached for a few seconds). Never throws. */
  async check(options: { fresh?: boolean } = {}): Promise<HealthReport> {
    const cacheMs = this.opts.cacheMs ?? CACHE_MS;
    const now = this.now();
    if (!options.fresh && this.cached && now - this.cached.at < cacheMs) {
      return this.cached.report;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run().finally(() => {
      this.inFlight = null;
    });
    const report = await this.inFlight;
    this.cached = { at: this.now(), report };
    return report;
  }

  private async run(): Promise<HealthReport> {
    const problems: string[] = [];
    const [database, disk] = await Promise.all([
      this.checkDatabase(),
      this.checkDisk(),
    ]);
    if (database.status === 'fail') {
      problems.push(`database not writable: ${database.error ?? 'unknown'}`);
    }
    for (const d of disk) {
      if (d.status === 'fail') {
        problems.push(
          d.usedPercent !== null
            ? `${d.label} disk ${d.usedPercent.toFixed(1)}% used`
            : `${d.label} disk unreadable: ${d.error ?? 'unknown'}`
        );
      }
    }
    const workers = this.checkWorkers();
    for (const w of workers) {
      if (w.status === 'fail') {
        problems.push(`${w.name} worker has not completed a cycle recently`);
      }
    }
    return {
      status: problems.length ? 'degraded' : 'healthy',
      checkedAt: new Date(this.now()).toISOString(),
      checks: { database, disk, workers },
      problems,
    };
  }

  private async checkDatabase(): Promise<HealthReport['checks']['database']> {
    if (!this.opts.dbWrite) return { status: 'ok', latencyMs: null };
    const started = this.now();
    try {
      await this.opts.dbWrite();
      return { status: 'ok', latencyMs: this.now() - started };
    } catch (error) {
      return {
        status: 'fail',
        latencyMs: this.now() - started,
        error: errorText(error),
      };
    }
  }

  private async checkDisk(): Promise<DiskReport[]> {
    const paths = this.opts.diskPaths?.() ?? [];
    const statfs =
      this.opts.statfs ??
      ((p: string) => fsp.statfs(p) as unknown as Promise<StatfsLike>);
    return Promise.all(
      paths.map(async ({ label, path }): Promise<DiskReport> => {
        try {
          const s = await statfs(path);
          const total = s.blocks * s.bsize;
          const free = s.bavail * s.bsize;
          if (!(total > 0)) throw new Error('filesystem reports no size');
          const usedPercent = Math.round((1 - free / total) * 1000) / 10;
          const level = diskLevel(usedPercent);
          return {
            label,
            status:
              level === 'ok' ? 'ok' : level === 'warning' ? 'warning' : 'fail',
            usedPercent,
            freeBytes: free,
            totalBytes: total,
            level,
          };
        } catch (error) {
          return {
            label,
            status: 'fail',
            usedPercent: null,
            freeBytes: null,
            totalBytes: null,
            level: 'ok',
            error: errorText(error),
          };
        }
      })
    );
  }

  private checkWorkers(): WorkerReport[] {
    const now = this.now();
    const out: WorkerReport[] = [];
    for (const [name, get] of this.heartbeats) {
      let hb: WorkerHeartbeatLike | null | undefined;
      try {
        hb = get();
      } catch {
        hb = null;
      }
      if (!hb) continue; // not started on this host
      const age = hb.lastBeatAt !== null ? now - hb.lastBeatAt : null;
      const limit = Math.max(MIN_STALE_MS, 3 * (hb.pollIntervalMs ?? 0));
      const stale = hb.running && !hb.busy && (age === null || age > limit);
      out.push({
        name,
        status: !hb.running ? 'stopped' : stale ? 'fail' : 'ok',
        running: hb.running,
        busy: hb.busy,
        lastBeatAt:
          hb.lastBeatAt !== null ? new Date(hb.lastBeatAt).toISOString() : null,
        ageMs: age,
      });
    }
    return out;
  }

  /**
   * Check the disk and raise `bb:disk-low` when usage crossed a watermark
   * since the last alert. Returns the level raised, if any. Never throws.
   */
  async checkDiskAndAlert(): Promise<'warning' | 'critical' | null> {
    let disks: DiskReport[];
    try {
      disks = await this.checkDisk();
    } catch {
      return null;
    }
    const measured = disks.filter((d) => d.usedPercent !== null);
    if (measured.length === 0) return null;
    const worst = measured.reduce((a, b) =>
      (b.usedPercent ?? 0) > (a.usedPercent ?? 0) ? b : a
    );
    const used = worst.usedPercent!;
    const wanted: 'warning' | 'critical' | null =
      used >= DISK_DEGRADED_PERCENT
        ? 'critical'
        : used >= DISK_WARN_PERCENT
          ? 'warning'
          : null;

    // Re-arm only once usage has clearly dropped below the mark.
    if (
      this.diskAlerted === 'critical' &&
      used < DISK_DEGRADED_PERCENT - DISK_HYSTERESIS_PERCENT
    ) {
      this.diskAlerted = used >= DISK_WARN_PERCENT ? 'warning' : null;
    }
    if (
      this.diskAlerted === 'warning' &&
      used < DISK_WARN_PERCENT - DISK_HYSTERESIS_PERCENT
    ) {
      this.diskAlerted = null;
    }
    if (!wanted) return null;
    if (this.diskAlerted === 'critical') return null;
    if (this.diskAlerted === wanted) return null;

    let notifier: HealthNotifier | null | undefined;
    try {
      notifier = this.opts.notifier?.();
    } catch {
      notifier = null;
    }
    if (!notifier) return null;
    const freeGb =
      worst.freeBytes !== null
        ? (worst.freeBytes / 1024 ** 3).toFixed(1)
        : 'unknown';
    try {
      const id = await notifier.systemError({
        title: `Server disk ${used.toFixed(0)}% full`,
        body:
          `The ${worst.label} disk of the CivicPress server is ${used.toFixed(1)}% ` +
          `used (${freeGb} GB free). ` +
          (wanted === 'critical'
            ? 'Recording uploads and processing will start failing. Free space now.'
            : 'Free space before the next long recording is uploaded.'),
        data: {
          disk: worst.label,
          usedPercent: used,
          freeBytes: worst.freeBytes,
          totalBytes: worst.totalBytes,
        },
        dedupeKey: DISK_LOW_KEY,
        severity: wanted,
      });
      if (id === null) return null; // retried next check
      this.diskAlerted = wanted;
      return wanted;
    } catch {
      return null;
    }
  }

  /** Check the disk every `intervalMs` (unref'd), first run soon after start. */
  start(intervalMs = 60_000, firstRunMs = 10_000): void {
    this.stop();
    const run = () => {
      void this.checkDiskAndAlert();
    };
    const first = setTimeout(run, firstRunMs);
    first.unref?.();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref?.();
    this.firstTimer = first;
  }

  private firstTimer?: NodeJS.Timeout;

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = undefined;
    this.firstTimer = undefined;
  }
}

/**
 * A one-row write that fails whenever the database cannot be written
 * (full disk, read-only file, lock held past the busy timeout).
 */
export function databaseWriteProbe(db: {
  execute(sql: string, params?: unknown[]): Promise<unknown>;
}): () => Promise<void> {
  let created = false;
  return async () => {
    if (!created) {
      await db.execute(
        'CREATE TABLE IF NOT EXISTS health_probe (id INTEGER PRIMARY KEY, checked_at TEXT NOT NULL)'
      );
      created = true;
    }
    await db.execute('DELETE FROM health_probe WHERE id = 1');
    await db.execute(
      'INSERT INTO health_probe (id, checked_at) VALUES (1, ?)',
      [new Date().toISOString()]
    );
  };
}
