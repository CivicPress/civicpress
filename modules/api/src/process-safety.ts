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
