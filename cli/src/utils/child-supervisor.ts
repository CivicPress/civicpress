/**
 * Minimal process supervisor for `civic serve` (resilience P0-A, G06).
 *
 * `civic serve` used to run the API as a child and simply exit when it exited,
 * so one crash left the platform down until someone noticed. This restarts the
 * child with capped exponential backoff — the development / bare-metal
 * counterpart to systemd's `Restart=always` (deploy/systemd/civicpress-api.service)
 * and Docker's `restart: unless-stopped`, which deployments should use.
 *
 * Semantics:
 *  - a child exit we did not ask for → restart after the current delay; the
 *    delay doubles each time up to `maxBackoffMs`, and resets once a child has
 *    stayed up for `stableAfterMs` (a crash loop backs off, a rare crash
 *    restarts quickly);
 *  - stop(signal) → forward the signal, never restart, finish with the
 *    child's exit code;
 *  - restart disabled → the old behaviour: finish when the child exits.
 */
import type { ChildProcess } from 'child_process';

/** A signal name, as `ChildProcess.kill` takes it. */
export type StopSignal = Exclude<
  Parameters<ChildProcess['kill']>[0],
  number | undefined
>;

export interface ChildSupervisorOptions {
  /** Start one child process. */
  spawnChild: () => ChildProcess;
  /** Called once, when supervision ends, with the exit code to use. */
  onFinish: (code: number) => void;
  /** Human-readable progress lines (restart notices). */
  log?: (message: string) => void;
  /** Restart on unexpected exit (default true). */
  restart?: boolean;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  stableAfterMs?: number;
}

export interface ChildSupervisor {
  /** Forward `signal` to the child and finish when it exits; no restart. */
  stop(signal?: StopSignal): void;
  /** How many children have been started (tests / diagnostics). */
  readonly starts: number;
  /** The current child, if one is running. */
  readonly child: ChildProcess | null;
}

/** "250ms", "1s", "1.5s", "30s". */
export function formatDelay(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)}s`;
}

export function superviseChild(opts: ChildSupervisorOptions): ChildSupervisor {
  const log = opts.log ?? (() => {});
  const restart = opts.restart !== false;
  const initial = opts.initialBackoffMs ?? 1_000;
  const max = opts.maxBackoffMs ?? 30_000;
  const stableAfter = opts.stableAfterMs ?? 60_000;

  let delay = initial;
  let starts = 0;
  let child: ChildProcess | null = null;
  let stopping = false;
  let finished = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    opts.onFinish(code);
  };

  const start = (): void => {
    restartTimer = null;
    if (stopping) {
      finish(0);
      return;
    }
    const startedAt = Date.now();
    const current = opts.spawnChild();
    child = current;
    starts += 1;

    current.on('error', (err) => {
      // A spawn failure (no pid) means the command itself cannot run —
      // restarting would only loop. Any other error is followed by 'exit'.
      if (current.pid === undefined) {
        log(`Failed to start the server: ${err.message}`);
        child = null;
        finish(1);
      }
    });

    current.on('exit', (code, signal) => {
      if (child === current) child = null;
      if (finished) return;
      if (stopping || !restart) {
        finish(code ?? (signal ? 1 : 0));
        return;
      }
      if (Date.now() - startedAt >= stableAfter) {
        delay = initial;
      }
      const why = signal ? `signal ${signal}` : `code ${code}`;
      log(
        `Server exited unexpectedly (${why}); restarting in ${formatDelay(delay)}`
      );
      restartTimer = setTimeout(start, delay);
      delay = Math.min(delay * 2, max);
    });
  };

  start();

  return {
    stop(signal: StopSignal = 'SIGTERM') {
      stopping = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      } else {
        finish(0);
      }
    },
    get starts() {
      return starts;
    },
    get child() {
      return child;
    },
  };
}
