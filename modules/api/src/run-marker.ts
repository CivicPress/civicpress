/**
 * Unclean-boot detection (resilience P0-E).
 *
 * The API writes a small marker file when it starts serving and removes it
 * on a graceful shutdown (SIGINT / SIGTERM). If the marker is still there at
 * the next boot, the previous process died without shutting down — a crash,
 * an uncaught exception, OOM, `kill -9`, a power cut — and anything it was
 * doing (an upload finalize, a redaction, a transcription) was cut off. The
 * operator is told under `bb:unclean-boot`.
 *
 * A marker left by a process that is still alive (a second API on the same
 * instance) is not an unclean boot. "Still alive" means the same process,
 * not just the same PID: after a power cut or reboot the old PID is often
 * reused by an unrelated daemon, which used to suppress the alert exactly
 * when it mattered. So the marker also records the kernel boot id and the
 * process start time (Linux /proc); a different boot id, or a live PID whose
 * start time differs, is a dead previous run. Where /proc is unavailable the
 * check falls back to the PID alone.
 */

import { promises as fsp, unlinkSync, readFileSync } from 'fs';
import path from 'path';

export const UNCLEAN_BOOT_KEY = 'bb:unclean-boot';

export interface RunMarker {
  pid: number;
  startedAt: string;
}

/** What is stored on disk (RunMarker plus process identity). */
interface StoredRunMarker extends RunMarker {
  bootId?: string | null;
  procStart?: string | null;
}

/** This kernel boot's id (Linux), or null. */
export function currentBootId(): string | null {
  try {
    const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return id || null;
  } catch {
    return null;
  }
}

/**
 * A process's start time in clock ticks since boot (Linux /proc/<pid>/stat
 * field 22), or null. Together with the boot id it identifies one process.
 */
export function processStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm (field 2) is parenthesised and may contain spaces / ')'.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = rest[19]; // field 22 = index 19 after field 2
    return start && /^\d+$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

export interface ArmResult {
  /** The previous run's marker when it did not shut down cleanly. */
  unclean: RunMarker | null;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Read any marker left by a previous run, then write this run's. Never
 * throws: a marker that cannot be written only means the next boot cannot
 * tell.
 */
export async function armRunMarker(
  markerPath: string,
  options: {
    pid?: number;
    now?: Date;
    isAlive?: (pid: number) => boolean;
    /** Injected for tests; defaults to the kernel boot id (null if unknown). */
    bootId?: string | null;
    /** Injected for tests; defaults to /proc/<pid>/stat start time. */
    startTimeOf?: (pid: number) => string | null;
  } = {}
): Promise<ArmResult> {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? pidAlive;
  const bootId =
    options.bootId !== undefined ? options.bootId : currentBootId();
  const startTimeOf = options.startTimeOf ?? processStartTime;
  let unclean: RunMarker | null = null;
  try {
    const raw = await fsp.readFile(markerPath, 'utf8');
    let prior: Partial<StoredRunMarker> = {};
    try {
      prior = JSON.parse(raw) as Partial<StoredRunMarker>;
    } catch {
      prior = {};
    }
    const priorPid = typeof prior.pid === 'number' ? prior.pid : 0;
    if (!(priorPid && priorPid !== pid && sameLiveProcess(prior, priorPid))) {
      unclean = {
        pid: priorPid,
        startedAt: typeof prior.startedAt === 'string' ? prior.startedAt : '',
      };
    }
  } catch {
    // no marker: the last run shut down cleanly (or this is the first)
  }

  function sameLiveProcess(
    prior: Partial<StoredRunMarker>,
    priorPid: number
  ): boolean {
    // Another boot: nothing from the previous one can still be running.
    if (prior.bootId && bootId && prior.bootId !== bootId) return false;
    if (!isAlive(priorPid)) return false;
    // Same boot, PID in use: is it the SAME process, or a reused PID?
    if (prior.procStart) {
      const now = startTimeOf(priorPid);
      if (now !== null && now !== prior.procStart) return false;
    }
    return true;
  }
  try {
    await fsp.mkdir(path.dirname(markerPath), { recursive: true });
    const tmp = `${markerPath}.${pid}.tmp`;
    await fsp.writeFile(
      tmp,
      JSON.stringify({
        pid,
        startedAt: (options.now ?? new Date()).toISOString(),
        bootId,
        procStart: startTimeOf(pid),
      } satisfies StoredRunMarker)
    );
    await fsp.rename(tmp, markerPath);
  } catch {
    // best effort
  }
  return { unclean };
}

/** Remove the marker (graceful shutdown). Synchronous: safe in exit paths. */
export function clearRunMarker(markerPath: string): void {
  try {
    unlinkSync(markerPath);
  } catch {
    // already gone
  }
}

/** Tell the operator about an unclean previous run. Never throws. */
export async function reportUncleanBoot(
  notifier:
    | {
        systemError(input: {
          title: string;
          body?: string;
          data?: Record<string, unknown>;
          dedupeKey?: string;
          severity?: 'warning' | 'critical';
        }): Promise<number | null>;
      }
    | null
    | undefined,
  prior: RunMarker
): Promise<number | null> {
  if (!notifier) return null;
  try {
    return await notifier.systemError({
      title: 'CivicPress restarted after an unclean stop',
      body:
        'The previous CivicPress server process ended without shutting down ' +
        '(a crash, a kill, or a power cut)' +
        (prior.startedAt
          ? `; it had been running since ${prior.startedAt}`
          : '') +
        '. Work it was doing (an upload finalize, redaction or transcription) ' +
        'was interrupted and is retried where possible. Check the server log ' +
        'for the cause.',
      data: {
        previousPid: prior.pid || null,
        previousStartedAt: prior.startedAt || null,
      },
      dedupeKey: UNCLEAN_BOOT_KEY,
      severity: 'warning',
    });
  } catch {
    return null;
  }
}
