/**
 * Typed outcomes of the upload path (resilience P1-A, P1 contract section 4).
 *
 * Every known failure carries the HTTP status, the error code the device acts
 * on, and (when retryable) a Retry-After. The route turns it into
 * `{ success:false, error:{ message, code, retryAfter?, ... } }`; only a truly
 * unexpected error is answered 500.
 */
import { InsufficientStorageError } from '../utils/disk-admission.js';

export type UploadErrorCode =
  | 'ERR_UPLOAD_NOT_FOUND'
  | 'ERR_FORBIDDEN'
  | 'ERR_INVALID_REQUEST'
  | 'ERR_UPLOAD_STATE'
  | 'ERR_FINALIZE_IN_PROGRESS'
  | 'ERR_MISSING_CHUNKS'
  | 'ERR_HASH_MISMATCH'
  | 'ERR_SIZE_MISMATCH'
  | 'ERR_TRANSIENT'
  | 'ERR_INSUFFICIENT_STORAGE'
  | 'ERR_INTERNAL'
  // P2 contract sections 1-2
  | 'ERR_CHUNK_HASH_MISMATCH'
  | 'ERR_CHUNK_HASH_INVALID'
  | 'ERR_CHUNK_LAYOUT'
  | 'ERR_CHUNK_OUT_OF_RANGE'
  | 'ERR_CHUNK_SIZE';

export class UploadHttpError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: UploadErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
    /** Extra fields merged into the `error` object of the response body. */
    readonly details: Record<string, unknown> = {},
    readonly cause?: unknown
  ) {
    super(message);
    this.name = 'UploadHttpError';
  }
}

/** Retry-After for a transient finalize failure (seconds). */
export const TRANSIENT_RETRY_AFTER_SECONDS = 60;
/** Retry-After while another finalize holds the lease (seconds). */
export const IN_PROGRESS_RETRY_AFTER_SECONDS = 30;
/** Retry-After of a 202 (the device polls GET this often). */
export const POLL_RETRY_AFTER_SECONDS = 5;

const TRANSIENT_ERRNO = new Set([
  'EIO',
  'EBUSY',
  'EAGAIN',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EMFILE',
  'ENFILE',
  'ESTALE',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_IOERR',
]);
const DISK_ERRNO = new Set(['ENOSPC', 'EDQUOT', 'SQLITE_FULL']);

const DISK_TEXT =
  /\b(ENOSPC|EDQUOT|SQLITE_FULL)\b|no space left|disk is full|quota exceeded/i;
const TRANSIENT_TEXT =
  /\b(EIO|EBUSY|EAGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EMFILE|ENFILE|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_IOERR)\b|timed? ?out|lock (timeout|acquisition)|could not acquire lock|database is locked|service unavailable|bad gateway|gateway time-?out|\b(?:status|HTTP)\s*:?\s*5\d\d\b/i;

export type ErrorClass = 'disk' | 'transient' | 'unknown';

/**
 * Classify an error that is not already an {@link UploadHttpError}: a full
 * disk, a transient fault (I/O, busy, lock timeout, storage provider 5xx or
 * timeout), or unknown.
 */
export function classifyError(error: unknown): ErrorClass {
  if (error instanceof InsufficientStorageError) return 'disk';
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  if (DISK_ERRNO.has(code)) return 'disk';
  if (TRANSIENT_ERRNO.has(code)) return 'transient';
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (DISK_TEXT.test(text)) return 'disk';
  if (TRANSIENT_TEXT.test(text)) return 'transient';
  return 'unknown';
}

/** The retryable answer for an unclassified-or-transient error. */
export function retryableUploadError(error: unknown): UploadHttpError {
  if (error instanceof UploadHttpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  switch (classifyError(error)) {
    case 'disk':
      return new UploadHttpError(
        507,
        'ERR_INSUFFICIENT_STORAGE',
        message,
        error instanceof InsufficientStorageError
          ? error.retryAfterSeconds
          : 300,
        {},
        error
      );
    case 'transient':
      return new UploadHttpError(
        503,
        'ERR_TRANSIENT',
        message,
        TRANSIENT_RETRY_AFTER_SECONDS,
        {},
        error
      );
    default:
      return new UploadHttpError(
        500,
        'ERR_INTERNAL',
        message,
        undefined,
        {},
        error
      );
  }
}
