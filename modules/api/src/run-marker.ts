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
 * instance) is not an unclean boot.
 */

import { promises as fsp, unlinkSync } from 'fs';
import path from 'path';

export const UNCLEAN_BOOT_KEY = 'bb:unclean-boot';

export interface RunMarker {
  pid: number;
  startedAt: string;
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
  options: { pid?: number; now?: Date; isAlive?: (pid: number) => boolean } = {}
): Promise<ArmResult> {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? pidAlive;
  let unclean: RunMarker | null = null;
  try {
    const raw = await fsp.readFile(markerPath, 'utf8');
    let prior: Partial<RunMarker> = {};
    try {
      prior = JSON.parse(raw) as Partial<RunMarker>;
    } catch {
      prior = {};
    }
    const priorPid = typeof prior.pid === 'number' ? prior.pid : 0;
    if (!(priorPid && priorPid !== pid && isAlive(priorPid))) {
      unclean = {
        pid: priorPid,
        startedAt: typeof prior.startedAt === 'string' ? prior.startedAt : '',
      };
    }
  } catch {
    // no marker: the last run shut down cleanly (or this is the first)
  }
  try {
    await fsp.mkdir(path.dirname(markerPath), { recursive: true });
    const tmp = `${markerPath}.${pid}.tmp`;
    await fsp.writeFile(
      tmp,
      JSON.stringify({
        pid,
        startedAt: (options.now ?? new Date()).toISOString(),
      })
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
