/**
 * Process-level safety net for the API server (resilience P0-A, G06).
 *
 * Before this there was no `unhandledRejection` / `uncaughtException` handler
 * anywhere in the server. Node's default for an unhandled rejection is to
 * throw, so ONE floating promise — a device disconnect whose bookkeeping
 * insert failed with SQLITE_FULL — killed the whole process: API, realtime,
 * redaction and transcription together, with nothing restarting it.
 *
 * Policy:
 *  - unhandledRejection: log it WITH the error text and keep serving. A
 *    rejected promise has already unwound; the request or job it belonged to
 *    failed, but the process state is intact. Each one is a bug to fix (the
 *    log says where), not a reason to take every other user down.
 *  - uncaughtException: log it, try a bounded graceful shutdown, then exit(1)
 *    so the supervisor (systemd `Restart=always`, Docker `restart:`, or
 *    `civic serve`) starts a clean process. After a synchronous throw escaped
 *    to the top, the process state is unknown; continuing is not safe.
 */

/** The logger surface used here (the core Logger satisfies it). */
export interface SafetyNetLogger {
  error(message: string, data?: unknown): void;
}

export interface ProcessSafetyNetOptions {
  logger: SafetyNetLogger;
  /** Best-effort graceful shutdown before exiting on an uncaught exception. */
  shutdown?: () => Promise<void>;
  /** Upper bound on that shutdown (default 10 s). */
  shutdownTimeoutMs?: number;
  /** Injected for tests; defaults to process.exit. */
  exit?: (code: number) => void;
  /** Injected for tests; defaults to the global process. */
  proc?: NodeJS.Process;
}

export interface ProcessSafetyNet {
  /** Rejections logged and survived since install. */
  readonly unhandledRejections: number;
  /** Remove the handlers (tests). */
  uninstall(): void;
}

function describe(reason: unknown): Record<string, unknown> {
  if (reason instanceof Error) {
    return { error: reason };
  }
  return { error: { name: typeof reason, message: String(reason) } };
}

export function installProcessSafetyNet(
  options: ProcessSafetyNetOptions
): ProcessSafetyNet {
  const proc = options.proc ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.shutdownTimeoutMs ?? 10_000;
  let rejections = 0;
  let exiting = false;

  const onRejection = (reason: unknown): void => {
    rejections += 1;
    try {
      options.logger.error(
        'Unhandled promise rejection (process kept alive — this is a bug, fix the call site)',
        {
          operation: 'api:process:unhandled-rejection',
          count: rejections,
          ...describe(reason),
        }
      );
    } catch {
      // A broken logger must not turn a survivable rejection into a crash.
    }
  };

  const onException = (error: unknown): void => {
    try {
      options.logger.error(
        'Uncaught exception — exiting so the supervisor restarts a clean process',
        {
          operation: 'api:process:uncaught-exception',
          ...describe(error),
        }
      );
    } catch {
      // ignore — we are exiting anyway
    }
    if (exiting) return;
    exiting = true;

    const done = (): void => exit(1);
    if (!options.shutdown) {
      done();
      return;
    }
    // Deliberately NOT unref'd: if shutdown hangs on a promise with nothing
    // else holding the event loop, an unref'd timer would let the process
    // drain and exit 0, which reads as a clean stop to the supervisor.
    const timer = setTimeout(done, timeoutMs);
    options
      .shutdown()
      .catch(() => {
        // shutdown failed: exit regardless
      })
      .finally(() => {
        clearTimeout(timer);
        done();
      });
  };

  proc.on('unhandledRejection', onRejection);
  proc.on('uncaughtException', onException);

  return {
    get unhandledRejections() {
      return rejections;
    },
    uninstall() {
      proc.off('unhandledRejection', onRejection);
      proc.off('uncaughtException', onException);
    },
  };
}

/**
 * Wrap a shutdown so concurrent and repeated calls share ONE run. systemd's
 * cgroup SIGTERM and `civic serve`'s forwarded SIGTERM both reach the API
 * child, and an uncaught exception can arrive mid-stop; a second, overlapping
 * `CivicPressAPI.shutdown()` closed things twice and could reject.
 */
export function shutdownOnce(
  shutdown: () => Promise<void>
): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => {
    if (!running) running = Promise.resolve().then(shutdown);
    return running;
  };
}

export interface SignalShutdownOptions {
  logger: SafetyNetLogger & { info?(message: string, data?: unknown): void };
  shutdown: () => Promise<void>;
  /** Runs only after a SUCCESSFUL shutdown (clears the run marker). */
  onClean?: () => void;
  /**
   * Upper bound on the shutdown before exit(1) anyway (default 25 s, under
   * the systemd unit's TimeoutStopSec=30 so we exit before the SIGKILL).
   */
  timeoutMs?: number;
  signals?: readonly NodeJS.Signals[];
  exit?: (code: number) => void;
  proc?: NodeJS.Process;
}

/**
 * SIGINT / SIGTERM handling that ALWAYS ends the process. The old handlers
 * were `async () => { await api.shutdown(); clearRunMarker(); exit(0) }`: once
 * the safety net started swallowing unhandled rejections, a throwing shutdown
 * left the process half-stopped with the HTTP listener still open, Ctrl-C
 * under `civic serve` hung, systemd waited for its SIGKILL, and the marker
 * stayed behind. Now: one shutdown per process, exit 0 after a clean one
 * (marker cleared), exit 1 after a failed or overlong one (marker kept, so
 * the next boot reports it — the stop really was not clean).
 */
export function installSignalShutdown(options: SignalShutdownOptions): {
  uninstall(): void;
} {
  const proc = options.proc ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.timeoutMs ?? 25_000;
  const signals = options.signals ?? (['SIGINT', 'SIGTERM'] as const);
  let stopping = false;

  const onSignal = (signal: NodeJS.Signals): void => {
    try {
      options.logger.info?.(`Received ${signal}, shutting down gracefully...`);
    } catch {
      // ignore
    }
    if (stopping) return;
    stopping = true;

    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      exit(code);
    };
    // Ref'd on purpose (see the uncaught-exception path above).
    const timer = setTimeout(() => {
      try {
        options.logger.error('Graceful shutdown timed out; exiting', {
          operation: 'api:process:shutdown-timeout',
          timeoutMs,
        });
      } catch {
        // ignore
      }
      finish(1);
    }, timeoutMs);

    Promise.resolve()
      .then(() => options.shutdown())
      .then(
        () => {
          try {
            options.onClean?.();
          } catch (error) {
            try {
              options.logger.error('Post-shutdown cleanup failed', {
                operation: 'api:process:shutdown-cleanup',
                ...describe(error),
              });
            } catch {
              // ignore
            }
          }
          finish(0);
        },
        (error: unknown) => {
          try {
            options.logger.error('Graceful shutdown failed; exiting', {
              operation: 'api:process:shutdown-failed',
              ...describe(error),
            });
          } catch {
            // ignore
          }
          finish(1);
        }
      );
  };

  for (const s of signals) proc.on(s, onSignal);
  return {
    uninstall() {
      for (const s of signals) proc.off(s, onSignal);
    },
  };
}

export interface ParentWatchOptions {
  /** The supervisor's pid (`civic serve` passes CIVIC_SERVE_PARENT_PID). */
  parentPid: number;
  logger: SafetyNetLogger;
  /** Called once when the parent is gone (default: SIGTERM to ourselves,
   * which runs the normal graceful shutdown). */
  onParentGone?: () => void;
  intervalMs?: number;
  /** Injected for tests: true while the parent exists. */
  isAlive?: (pid: number) => boolean;
  proc?: NodeJS.Process;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but is not ours (cannot happen for our own parent,
    // but never treat it as gone).
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Stop when the supervisor is gone. `civic serve` runs the API as a child;
 * when the supervisor was killed with SIGKILL (or crashed) the child kept
 * running, re-parented to init, still holding the port, so every later
 * `civic serve` failed with EADDRINUSE while the orphan kept serving an old
 * build. The child now checks its parent every 2 s (also catches a
 * re-parent: `process.ppid` changes) and shuts down gracefully.
 */
export function watchParent(options: ParentWatchOptions): { stop(): void } {
  const proc = options.proc ?? process;
  const isAlive = options.isAlive ?? pidAlive;
  const onGone = options.onParentGone ?? (() => proc.kill(proc.pid, 'SIGTERM'));
  let fired = false;
  const timer = setInterval(() => {
    if (fired) return;
    const reparented = proc.ppid !== options.parentPid;
    if (!reparented && isAlive(options.parentPid)) return;
    fired = true;
    clearInterval(timer);
    try {
      options.logger.error('Supervisor (civic serve) is gone; shutting down', {
        operation: 'api:process:parent-gone',
        parentPid: options.parentPid,
        ppid: proc.ppid,
      });
    } catch {
      // ignore
    }
    onGone();
  }, options.intervalMs ?? 2_000);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
