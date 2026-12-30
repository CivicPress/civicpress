import chalk from 'chalk';

export enum LogLevel {
  SILENT = 0,
  ERROR = 1,
  WARN = 2,
  INFO = 3,
  DEBUG = 4,
  VERBOSE = 5,
}

export interface LoggerOptions {
  level?: LogLevel;
  silent?: boolean;
  quiet?: boolean;
  verbose?: boolean;
  json?: boolean;
  noColor?: boolean;
}

/**
 * Process-wide logger defaults, applied to EVERY Logger that was not given the
 * option explicitly.
 *
 * Why this exists: `--json` is a machine contract — stdout must be exactly one
 * parseable document — but a CLI process is full of `new Logger()` instances
 * created with no options at all, several of them at MODULE level (so they are
 * constructed while the entry point's imports are still being evaluated, long
 * before any flag has been parsed). Those loggers happily printed human lines
 * around the JSON payload: config/secret loading, permission checks, and so on.
 *
 * `CentralConfigManager.setLoggerOptions()` already existed and the CLI already
 * called it at startup "to prevent warnings during config loading" — but
 * nothing ever READ the value back, so it was dead state and the flags had no
 * effect outside the one logger it rebuilt. Routing it here gives it the effect
 * it was always supposed to have.
 *
 * Resolution is LAZY (checked per call, not captured in the constructor)
 * precisely because of those module-level instances: they exist before the
 * defaults are installed and would otherwise never see them.
 *
 * An explicit constructor option always wins, so a Logger deliberately built
 * with `{ json: false }` is never silenced by the global default.
 */
let globalLoggerDefaults: LoggerOptions = {};

export function setGlobalLoggerDefaults(options: LoggerOptions): void {
  globalLoggerDefaults = { ...options };
}

export function getGlobalLoggerDefaults(): LoggerOptions {
  return globalLoggerDefaults;
}

/** Test/reset hook — drops any installed process-wide defaults. */
export function resetGlobalLoggerDefaults(): void {
  globalLoggerDefaults = {};
}

/**
 * Server log format. `CIVIC_LOG_FORMAT=json` makes every logger print one JSON
 * object per line (info/debug on stdout, warn/error on stderr). This is NOT the
 * CLI `--json` flag: that one is an output contract and suppresses logs.
 */
function serverJsonLogs(): boolean {
  return process.env.CIVIC_LOG_FORMAT === 'json';
}

const SECRET_KEY_SUFFIXES = [
  'password',
  'passwd',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'streamkey',
  'privatekey',
  // Cloud storage credentials (S3 secretAccessKey, Azure accountKey /
  // connectionString / SAS token) and stored hashes of secrets.
  'accesskey',
  'accountkey',
  'connectionstring',
  'sastoken',
  'credentials',
  'passwordhash',
  'tokenhash',
];
function isSecretKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[-_]/g, '');
  return SECRET_KEY_SUFFIXES.some((s) => k.endsWith(s));
}
const MAX_DEPTH = 6;
const MAX_STRING = 2000;
const MAX_SUFFIX = 4000;
const MAX_STACK_LINES = 8;

/**
 * Turn arbitrary log `data` into a JSON-safe value. Error instances become
 * `{ name, message, code, errno, syscall, path, cause, stack? }` (JSON.stringify
 * of an Error is `{}`), cycles become "[Circular]", values under secret-looking
 * keys become "[REDACTED]", and `undefined` fields are dropped so an empty
 * context object (`{ context: undefined }`) prints nothing at all.
 *
 * Exported for tests.
 */
export function serializeLogData(data: unknown, includeStack = false): unknown {
  const seen = new WeakSet<object>();

  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string') {
      return value.length > MAX_STRING
        ? `${value.slice(0, MAX_STRING)}…(+${value.length - MAX_STRING} chars)`
        : value;
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') {
      return undefined;
    }
    if (typeof value !== 'object') return value;
    if (seen.has(value)) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Object]';
    seen.add(value);

    if (value instanceof Error) {
      const e = value as Error & {
        code?: unknown;
        errno?: unknown;
        syscall?: unknown;
        path?: unknown;
        cause?: unknown;
      };
      const out: Record<string, unknown> = {
        name: e.name,
        message: e.message,
      };
      for (const k of ['code', 'errno', 'syscall', 'path'] as const) {
        if (e[k] !== undefined) out[k] = walk(e[k], depth + 1);
      }
      if (e.cause !== undefined) out.cause = walk(e.cause, depth + 1);
      if (includeStack && typeof e.stack === 'string') {
        out.stack = e.stack.split('\n').slice(0, MAX_STACK_LINES).join('\n');
      }
      return out;
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime())
        ? 'Invalid Date'
        : value.toISOString();
    }
    if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
    if (Array.isArray(value)) {
      const items = value.slice(0, 50).map((v) => {
        const w = walk(v, depth + 1);
        return w === undefined ? null : w;
      });
      if (value.length > 50) items.push(`…(+${value.length - 50} items)`);
      return items;
    }
    if (value instanceof Map) {
      return walk(Object.fromEntries(value), depth);
    }
    if (value instanceof Set) {
      return walk(Array.from(value), depth);
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(k) && v !== undefined && v !== null && v !== '') {
        out[k] = '[REDACTED]';
        continue;
      }
      const w = walk(v, depth + 1);
      if (w !== undefined) out[k] = w;
    }
    return out;
  };

  const result = walk(data, 0);
  if (
    result &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    Object.keys(result).length === 0
  ) {
    return undefined;
  }
  return result;
}

/** Compact one-line rendering of serialised data for text-mode logs. */
function formatDataSuffix(data: unknown): string {
  if (data === undefined) return '';
  let text: string;
  try {
    text = typeof data === 'string' ? data : JSON.stringify(data);
  } catch {
    return '';
  }
  if (!text) return '';
  if (text.length > MAX_SUFFIX) {
    text = `${text.slice(0, MAX_SUFFIX)}…(+${text.length - MAX_SUFFIX} chars)`;
  }
  return ` ${text}`;
}

export class Logger {
  private level: LogLevel;
  private json: boolean;
  private noColor: boolean;
  /** Whether each flag was given explicitly (explicit beats the global default). */
  private readonly explicit: { json: boolean; noColor: boolean };

  /** Effective JSON mode: explicit option, else the process-wide default. */
  private get jsonMode(): boolean {
    return this.explicit.json ? this.json : globalLoggerDefaults.json === true;
  }

  /** Effective colour suppression: explicit option, else the process default. */
  private get noColorMode(): boolean {
    return this.explicit.noColor
      ? this.noColor
      : globalLoggerDefaults.noColor === true;
  }

  constructor(options: LoggerOptions = {}) {
    this.explicit = {
      json: options.json !== undefined,
      noColor: options.noColor !== undefined,
    };
    // Determine log level from options
    if (options.silent) {
      this.level = LogLevel.SILENT;
    } else if (options.quiet) {
      this.level = LogLevel.ERROR;
    } else if (options.verbose) {
      this.level = LogLevel.VERBOSE;
    } else {
      this.level = options.level || LogLevel.INFO;
    }

    this.json = options.json || false;
    this.noColor = options.noColor || false;
  }

  private shouldLog(level: LogLevel): boolean {
    return level <= this.level;
  }

  private formatMessage(
    level: LogLevel,
    message: string,
    data?: unknown
  ): string {
    // Errors (and Errors nested in `data`) are expanded to name/message/code
    // (+ stack at ERROR level); secret-looking keys are redacted. Before this,
    // text mode dropped `data` entirely and JSON mode serialised an Error as
    // `{}`, so every ENOSPC / hash mismatch reached the log without its cause.
    const safeData = serializeLogData(data, level <= LogLevel.ERROR);

    if (this.jsonMode || serverJsonLogs()) {
      return JSON.stringify({
        level: LogLevel[level],
        message,
        timestamp: new Date().toISOString(),
        ...(safeData !== undefined ? { data: safeData } : {}),
      });
    }

    const suffix = formatDataSuffix(safeData);

    if (this.noColorMode) {
      return message + suffix;
    }

    const levelColors: Record<LogLevel, (text: string) => string> = {
      [LogLevel.ERROR]: chalk.red,
      [LogLevel.WARN]: chalk.yellow,
      [LogLevel.INFO]: chalk.blue,
      [LogLevel.DEBUG]: chalk.gray,
      [LogLevel.VERBOSE]: chalk.gray,
      [LogLevel.SILENT]: chalk.white,
    };

    const color = levelColors[level] || chalk.white;
    return color(message) + (suffix ? chalk.gray(suffix) : '');
  }

  error(message: string, data?: unknown): void {
    // Suppress all output in CLI JSON mode (`--json`): the CLI's stdout AND
    // stderr each carry exactly one parseable document there. Servers that want
    // machine-readable logs use CIVIC_LOG_FORMAT=json instead (see
    // serverJsonLogs), which never suppresses.
    if (this.jsonMode) {
      return;
    }
    if (this.shouldLog(LogLevel.ERROR)) {
      console.error(this.formatMessage(LogLevel.ERROR, message, data));
    }
  }

  warn(message: string, data?: unknown): void {
    // Suppress warnings in JSON mode or silent mode to avoid polluting stdout
    if (this.jsonMode || this.level === LogLevel.SILENT) {
      return;
    }
    if (this.shouldLog(LogLevel.WARN)) {
      console.warn(this.formatMessage(LogLevel.WARN, message, data));
    }
  }

  info(message: string, data?: unknown): void {
    // Suppress all output in JSON mode to avoid polluting CLI JSON output
    if (this.jsonMode) {
      return;
    }
    if (this.shouldLog(LogLevel.INFO)) {
      console.log(this.formatMessage(LogLevel.INFO, message, data));
    }
  }

  debug(message: string, data?: unknown): void {
    // Suppress all output in JSON mode to avoid polluting CLI JSON output
    if (this.jsonMode) {
      return;
    }
    if (this.shouldLog(LogLevel.DEBUG)) {
      console.log(this.formatMessage(LogLevel.DEBUG, message, data));
    }
  }

  verbose(message: string, data?: unknown): void {
    // Suppress all output in JSON mode to avoid polluting CLI JSON output
    if (this.jsonMode) {
      return;
    }
    if (this.shouldLog(LogLevel.VERBOSE)) {
      console.log(this.formatMessage(LogLevel.VERBOSE, message, data));
    }
  }

  // Convenience methods for common patterns
  success(message: string, data?: unknown): void {
    // Suppress all output in JSON mode to avoid polluting CLI JSON output
    if (this.jsonMode) {
      return;
    }
    if (this.shouldLog(LogLevel.INFO)) {
      const formattedMessage = this.noColorMode
        ? message
        : chalk.green(message);
      console.log(this.formatMessage(LogLevel.INFO, formattedMessage, data));
    }
  }

  // Raw output (always shown unless silent)
  output(message: string): void {
    // Suppress all output in JSON mode to avoid polluting CLI JSON output
    if (this.jsonMode) {
      return;
    }
    if (this.level > LogLevel.SILENT) {
      console.log(message);
    }
  }

  // Error output (always shown unless silent)
  errorOutput(message: string): void {
    // Suppress all output in JSON mode to avoid polluting CLI JSON output
    if (this.jsonMode) {
      return;
    }
    if (this.level > LogLevel.SILENT) {
      console.error(message);
    }
  }

  // Get current log level
  getLevel(): LogLevel {
    return this.level;
  }

  // Check if silent mode is enabled
  isSilent(): boolean {
    return this.level === LogLevel.SILENT;
  }

  // Check if quiet mode is enabled
  isQuiet(): boolean {
    return this.level <= LogLevel.ERROR;
  }

  // Check if verbose mode is enabled
  isVerbose(): boolean {
    return this.level >= LogLevel.VERBOSE;
  }
}

// Global logger instance
let globalLogger: Logger | null = null;

export function getLogger(): Logger {
  if (!globalLogger) {
    globalLogger = new Logger();
  }
  return globalLogger;
}

export function setLogger(logger: Logger): void {
  globalLogger = logger;
}

export function createLogger(options: LoggerOptions): Logger {
  return new Logger(options);
}
