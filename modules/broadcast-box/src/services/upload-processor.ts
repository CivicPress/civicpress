/**
 * Upload Processor Service
 *
 * Handles chunked file uploads from Broadcast Box devices.
 *
 * Resilience P1-A (P1 contract sections 2-4):
 *  - create is idempotent per recording (device, session, hash): a repeat
 *    create returns the existing upload, so a device resumes instead of
 *    re-sending everything;
 *  - a chunk already received with the same bytes is a no-op, different
 *    bytes overwrite atomically, and chunks are refused unless the upload is
 *    pending/uploading;
 *  - finalize is a compare-and-set `uploading -> processing` with a lease.
 *    A transient failure puts the row back to `uploading` with the chunks
 *    kept, a hash/size mismatch fails it, `complete` answers idempotently,
 *    and a crash leaves an expired lease that boot recovery and a periodic
 *    sweep re-run. The final `complete` write is a CAS on the lease owner,
 *    so a run that lost its lease rolls its stored copy back: one copy.
 *
 * Resilience P1-B (disk-efficient finalize, D3): with the local storage
 * provider the chunks are combined and hashed in ONE pass straight into the
 * storage `.civicpress-tmp` file next to the final name, which is renamed
 * into place on the same filesystem once the hash is verified. Peak use is
 * the chunks plus one copy (about 2S, was 3S). The chunks are kept until the
 * stored copy is committed. Free space is checked before create, chunk and
 * finalize (507 ERR_INSUFFICIENT_STORAGE + Retry-After), and an ENOSPC at
 * any step leaves no orphan and a retryable (`uploading`) row.
 *
 * Resilience P1-G: a completed upload starts with `link_status = pending`;
 * the link reconciler (link-reconciler.ts) links it to its session record.
 */

import type { Logger, HookSystem } from '@civicpress/core';
import {
  coreInfo,
  coreWarn,
  coreError,
  resolveChild,
  resolveInside,
} from '@civicpress/core';
import * as fs from 'fs/promises';
import { createReadStream } from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { UploadJobModel } from '../models/upload-job.js';
import type { BroadcastBoxAlerts } from './operator-alerts.js';
import type {
  UploadJob,
  UploadStatus,
  CreateUploadRequest,
} from '../types/index.js';
import {
  assertDiskAdmission,
  InsufficientStorageError,
  type AdmissionOptions,
} from '../utils/disk-admission.js';
import {
  UploadHttpError,
  IN_PROGRESS_RETRY_AFTER_SECONDS,
  retryableUploadError,
  classifyError,
} from './upload-errors.js';
import { STORAGE_TEMP_SUFFIX } from './temp-sweeper.js';
// @ts-ignore - @civicpress/storage may not be available in all environments
import type { CloudUuidStorageService } from '@civicpress/storage';

/**
 * A storage upload whose bytes this processor writes itself (P1-B; see
 * CloudUuidStorageService.beginLocalStagedUpload). Declared here so the
 * module does not need the storage types at build time.
 */
interface StagedUpload {
  fileId: string;
  partPath: string;
  relativePartPath: string;
  commit(): Promise<{
    success: boolean;
    file?: { id: string };
    error?: string;
  }>;
  abort(): Promise<void>;
}

interface StagingStorage {
  beginLocalStagedUpload(request: {
    filename: string;
    folder: string;
    size?: number;
    contentType?: string;
    description?: string;
    uploaded_by?: string;
  }): Promise<StagedUpload | null>;
  getLocalStorageRoot?(): string | null;
}

/** Upload-row metadata key of the storage temp file a finalize run writes. */
const STAGING_META_KEY = 'stagingPart';
/**
 * Upload-row metadata key of the storage file id that run commits under. It
 * is written BEFORE the commit, so a crash between the commit and the row's
 * `complete` CAS leaves a durable pointer: the next run adopts that copy
 * (or removes it) instead of storing a second one.
 */
const STAGING_FILE_ID_KEY = 'stagingFileId';
const INTERNAL_META_KEYS = [STAGING_META_KEY, STAGING_FILE_ID_KEY] as const;

/** Retry-After when the storage service refuses a verified recording. */
export const STORAGE_REFUSED_RETRY_AFTER_SECONDS = 300;

/**
 * An upload row without its internal bookkeeping (lease owner, link state,
 * the storage temp path / file id): what a device may see.
 */
export function withoutInternals<T extends UploadJob>(upload: T): T {
  const {
    leaseOwner: _leaseOwner,
    linkStatus: _linkStatus,
    linkAttempts: _linkAttempts,
    linkNextAt: _linkNextAt,
    linkError: _linkError,
    receivedBytes: _receivedBytes,
    declaredTotalChunks: _declaredTotalChunks,
    ...rest
  } = upload;
  if (
    rest.metadata &&
    INTERNAL_META_KEYS.some((k) => k in (rest.metadata as object))
  ) {
    const meta: Record<string, unknown> = { ...rest.metadata };
    for (const k of INTERNAL_META_KEYS) delete meta[k];
    rest.metadata = Object.keys(meta).length > 0 ? meta : undefined;
  }
  return rest as T;
}

/**
 * The storage service refused a recording whose hash and size were verified
 * (no folder, provider missing, folder size limit...). That is a
 * configuration problem the operator fixes, not a bad upload: the chunks are
 * kept and the device retries slowly (503 ERR_TRANSIENT, not a 500 and not a
 * permanent failure). Disk and transient errors keep their own class.
 */
function storageRefusal(error: unknown): unknown {
  if (error instanceof UploadHttpError) return error;
  if (classifyError(error) !== 'unknown') return error;
  const message = error instanceof Error ? error.message : String(error);
  return new UploadHttpError(
    503,
    'ERR_TRANSIENT',
    `Storage refused the recording: ${message}`,
    STORAGE_REFUSED_RETRY_AFTER_SECONDS,
    {},
    error
  );
}

/**
 * FA-BB-007: hard cap on a single upload's declared (and actual) size.
 * A long council meeting at a few Mbps is single-digit GB; 16 GiB leaves
 * generous headroom while stopping an authenticated-but-malicious device
 * from filling the disk. Override via BROADCAST_BOX_MAX_UPLOAD_BYTES.
 */
const DEFAULT_MAX_UPLOAD_BYTES = 16 * 1024 * 1024 * 1024;

/** Finalize lease (P1 contract section 4): 15 min, renewed while working. */
export const FINALIZE_LEASE_MS = 15 * 60 * 1000;
/** Boot recovery delay and periodic sweep of expired finalize leases. */
export const RECOVERY_BOOT_DELAY_MS = 5_000;
export const RECOVERY_INTERVAL_MS = 60_000;

const CHUNK_NAME = /^chunk-(\d+)$/;
/** A longer list is cut (the device re-asks after sending these). */
const MAX_MISSING_LISTED = 10_000;

/** P2 contract section 1: lowercase (any case accepted) hex SHA-256. */
const SHA256_HEX = /^[0-9a-f]{64}$/i;

/**
 * P2 contract section 1: parse an `X-Chunk-SHA256` header. `undefined` when
 * absent (legacy: no check); throws 400 ERR_CHUNK_HASH_INVALID when present
 * but not 64 hex characters; otherwise the lowercased digest.
 */
export function parseChunkSha256Header(
  header: string | string[] | undefined
): string | undefined {
  if (header === undefined) return undefined;
  const raw = (Array.isArray(header) ? header.join(',') : header).trim();
  if (!SHA256_HEX.test(raw)) {
    throw new UploadHttpError(
      400,
      'ERR_CHUNK_HASH_INVALID',
      'X-Chunk-SHA256 must be 64 hexadecimal characters'
    );
  }
  return raw.toLowerCase();
}

/** A declared layout field: a positive safe integer (number or digits). */
function layoutInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/** Size chunk `index` must have under a declared layout. */
function expectedChunkSize(
  index: number,
  fileSize: number,
  chunkSize: number,
  totalChunks: number
): number {
  return index < totalChunks - 1
    ? chunkSize
    : fileSize - chunkSize * (totalChunks - 1);
}

function maxUploadBytes(): number {
  const raw = Number(process.env.BROADCAST_BOX_MAX_UPLOAD_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_UPLOAD_BYTES;
}

export interface UploadProcessorOptions {
  /** Injected for tests (fake statfs). */
  statfs?: AdmissionOptions['statfs'];
  /** Space that must stay free after an upload operation. */
  diskReserveBytes?: number;
  /** Injected for tests (fake clock). */
  now?: () => Date;
  leaseMs?: number;
  /** How often a running finalize renews its lease (default lease / 3). */
  leaseRenewMs?: number;
  /**
   * P1-G: delay before the link reconciler may pick a completed upload up
   * (the recording:complete hook links it first). Default 60 s.
   */
  linkGraceMs?: number;
  /**
   * P1-G: mark a completed upload `link_status = pending` so the link
   * reconciler tracks it (default true). False when the reconciler is
   * switched off: the row then stays untracked like a pre-P1 one, and the
   * session sweeps keep watching the session.
   */
  trackLinks?: boolean;
}

/** Default {@link UploadProcessorOptions.linkGraceMs}. */
export const LINK_GRACE_MS = 60_000;

/** GET / create-200 view of an upload (P1 contract section 3). */
export type UploadView = Omit<
  UploadJob,
  | 'storageLocation'
  | 'leaseOwner'
  | 'linkStatus'
  | 'linkAttempts'
  | 'linkNextAt'
  | 'linkError'
  | 'receivedBytes'
  | 'declaredTotalChunks'
> & {
  status: UploadStatus;
  receivedChunks: number[];
  totalChunks: number | null;
  storageLocation: string | null;
  lastError: { code: string; message: string } | null;
};

export type FinalizeAnswer =
  | { state: 'complete'; storageLocation: string }
  | { state: 'processing' };

interface ChunkInventory {
  indexes: number[];
  bytes: number;
  totalChunks: number | null;
  missing: number[];
  /** All chunks are in but their sizes cannot add up to fileSize. */
  sizeMismatch: boolean;
}

/** Thrown inside a finalize run that lost its lease to another run. */
class LeaseLostError extends Error {
  constructor(uploadId: string) {
    super(`Finalize lease of upload ${uploadId} was taken over`);
    this.name = 'LeaseLostError';
  }
}

export class UploadProcessor {
  private uploadModel: UploadJobModel;
  private uploadsDir: string;
  private readonly now: () => Date;
  private readonly leaseMs: number;
  private readonly leaseRenewMs: number;
  /** Finalize runs in this process, by upload id. */
  private readonly inflight = new Map<string, Promise<string>>();
  private recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryBootTimer: ReturnType<typeof setTimeout> | null = null;
  private recovering: Promise<string[]> | null = null;
  /**
   * Chunk writes of one upload run one at a time (per process), so the
   * running byte total (P2) is read-modify-written without lost updates.
   */
  private readonly chunkLocks = new Map<string, Promise<unknown>>();
  /**
   * False once the DB turned out to lack `received_bytes` (migration 009
   * not applied): chunks then fall back to the directory scan.
   */
  private bytesColumn = true;

  constructor(
    private db: any, // DatabaseService
    private storageService: CloudUuidStorageService,
    private systemDataDir: string,
    private logger: Logger,
    // Optional: emits `broadcast-box:recording:complete` on finalize so the
    // recording is linked to its CivicPress session record (capture block).
    private hookSystem?: HookSystem,
    // Optional (P0-E): operator inbox alert when a finalize fails.
    private alerts?: Pick<BroadcastBoxAlerts, 'finalizeFailed'> &
      Partial<Pick<BroadcastBoxAlerts, 'diskFull'>>,
    private readonly options: UploadProcessorOptions = {}
  ) {
    this.uploadModel = new UploadJobModel(db, logger);
    this.uploadsDir = path.join(systemDataDir, 'tmp', 'uploads');
    this.now = options.now ?? (() => new Date());
    this.leaseMs = options.leaseMs ?? FINALIZE_LEASE_MS;
    this.leaseRenewMs =
      options.leaseRenewMs ?? Math.max(1000, Math.floor(this.leaseMs / 3));
  }

  /**
   * Initialize uploads directory
   */
  async initialize(): Promise<void> {
    try {
      await fs.mkdir(this.uploadsDir, { recursive: true });
    } catch (error) {
      coreError(
        'Failed to create uploads directory',
        'broadcast-box:upload:init-error',
        error instanceof Error ? error.message : String(error),
        {
          operation: 'broadcast-box:upload:init-error',
          error: error instanceof Error ? error.message : String(error),
        }
      );
      throw error;
    }
  }

  /**
   * `<uploadsDir>/<uploadId>` — the directory of ONE upload.
   *
   * The id reaches here validated as a UUID by the route and matched to a row
   * the device owns, so this cannot fail in practice. It is here because the
   * last call in this file that uses the directory is a recursive delete, and
   * that should not rest on a check made somewhere else.
   */
  private uploadDirFor(uploadId: string): string {
    const dir = resolveChild(this.uploadsDir, uploadId);
    if (!dir) {
      throw new Error('Invalid upload id');
    }
    return dir;
  }

  /** `name` inside `uploadDir`, where `name` is a chunk or the final file. */
  private fileIn(uploadDir: string, name: string): string {
    const file = resolveInside(uploadDir, name);
    if (!file || path.dirname(file) !== uploadDir) {
      throw new Error('Invalid fileName: must be a plain file name');
    }
    return file;
  }

  /**
   * FA-BB-003: `fileName` is device-controlled and becomes a DISK path
   * (`path.join(uploadDir, fileName)`) — chunk bytes are written there
   * BEFORE the hash check, so `../` meant an authenticated/compromised
   * device could write attacker-controlled bytes to an arbitrary path
   * (config/hook overwrite → plausible RCE). Only a plain basename is
   * accepted; anything else fails the upload up front.
   */
  private assertSafeFileName(fileName: string): void {
    if (
      typeof fileName !== 'string' ||
      fileName.length === 0 ||
      fileName.length > 255 ||
      fileName === '.' ||
      fileName === '..' ||
      /[/\\\0]/.test(fileName) ||
      fileName !== path.basename(fileName)
    ) {
      throw new UploadHttpError(
        400,
        'ERR_INVALID_REQUEST',
        'Invalid fileName: must be a plain file name'
      );
    }
  }

  private async admission(
    neededBytes: number,
    dir: string = this.uploadsDir,
    context: { uploadId?: string; sessionId?: string } = {}
  ): Promise<unknown> {
    try {
      return await assertDiskAdmission(dir, 'upload', {
        neededBytes,
        statfs: this.options.statfs,
        reserveBytes: this.options.diskReserveBytes,
      });
    } catch (error) {
      if (error instanceof InsufficientStorageError) {
        this.reportDiskFull(error, context);
      }
      throw error;
    }
  }

  /** Last time a disk-full alert was written (one per minute at most). */
  private diskFullAlertedAt = 0;

  /**
   * Tell the operator (inbox, deduped) that data was refused for lack of
   * disk. Never awaited and never throws: the refusal itself must go back to
   * the device at once.
   */
  private reportDiskFull(
    error: InsufficientStorageError,
    context: { uploadId?: string; sessionId?: string }
  ): void {
    const now = Date.now();
    if (!this.alerts?.diskFull || now - this.diskFullAlertedAt < 60_000) return;
    this.diskFullAlertedAt = now;
    this.alerts
      .diskFull({
        reason: error.message,
        uploadId: context.uploadId,
        sessionId: context.sessionId,
      })
      .catch(() => undefined);
  }

  /** The storage service, when it can stage a local upload (P1-B). */
  private stagingStorage(): StagingStorage | null {
    const s = this.storageService as unknown as Partial<StagingStorage>;
    return typeof s?.beginLocalStagedUpload === 'function'
      ? (s as StagingStorage)
      : null;
  }

  /** Root of the local storage provider, or null. */
  private localStorageRoot(): string | null {
    try {
      return this.stagingStorage()?.getLocalStorageRoot?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Remove the storage temp file a previous run of this upload left (a
   * crash or a lost lease mid-combine): without this it would hold a full
   * copy of the recording until the temp sweeper's 24 h age limit. Only a
   * file inside the local storage root that ends with the storage temp
   * suffix is ever removed.
   */
  private async removeStaleStaging(upload: UploadJob): Promise<void> {
    const rel = upload.metadata?.[STAGING_META_KEY];
    if (typeof rel !== 'string' || !rel.endsWith(STORAGE_TEMP_SUFFIX)) return;
    const root = this.localStorageRoot();
    if (!root) return;
    const file = resolveInside(root, rel);
    if (!file) return;
    await fs.rm(file, { force: true }).catch(() => {});
  }

  /**
   * Remember the temp file this run writes and the storage file id it will
   * commit under. Not best-effort: without this note a crash after the
   * commit would leave a second, unreferenced full copy, so a failed note
   * fails the run (retryable; the row write failing usually means a full or
   * busy database).
   */
  private async noteStaging(
    upload: UploadJob,
    staged: Pick<StagedUpload, 'relativePartPath' | 'fileId'>
  ): Promise<void> {
    await this.uploadModel.update(upload.id, {
      metadata: {
        ...(upload.metadata ?? {}),
        [STAGING_META_KEY]: staged.relativePartPath,
        [STAGING_FILE_ID_KEY]: staged.fileId,
      },
    });
  }

  /**
   * A previous run may have committed its copy and died before the row's
   * `complete` CAS (crash, OOM, power loss). Its file id was noted before
   * the commit:
   *  - the storage row exists and its file is whole: adopt it (return its
   *    id): the hash was verified before that commit, so it is the
   *    recording, and no second copy is written;
   *  - the storage row exists but its file is missing or the wrong size:
   *    delete that row (and whatever bytes it has), store afresh;
   *  - no storage row: a crash between the rename and the row insert leaves
   *    the renamed file with nothing pointing at it: remove it.
   * Then the leftover temp file is removed. Only paths inside the local
   * storage root are touched.
   */
  private async resolvePriorRun(upload: UploadJob): Promise<string | null> {
    const fileId = upload.metadata?.[STAGING_FILE_ID_KEY];
    const rel = upload.metadata?.[STAGING_META_KEY];
    const canLookUp =
      typeof (this.storageService as Partial<CloudUuidStorageService>)
        ?.getFileById === 'function';
    if (typeof fileId === 'string' && fileId && canLookUp) {
      type StoredRow = {
        id: string;
        size?: number;
        provider_path?: string;
        folder?: string;
      };
      let stored: StoredRow | null = null;
      try {
        stored = (await this.storageService.getFileById(
          fileId
        )) as StoredRow | null;
      } catch {
        stored = null;
      }
      if (stored) {
        let whole = false;
        try {
          const st = stored.provider_path
            ? await fs.stat(stored.provider_path)
            : null;
          whole =
            !!st &&
            st.size === upload.fileSize &&
            Number(stored.size) === upload.fileSize &&
            stored.folder === 'recordings_raw';
        } catch {
          whole = false;
        }
        if (whole) {
          await this.removeStaleStaging(upload);
          coreInfo('Finalize adopted the copy a crashed run had stored', {
            operation: 'broadcast-box:upload:adopted-prior-copy',
            uploadId: upload.id,
            storageFileId: fileId,
          });
          return fileId;
        }
        try {
          await this.storageService.deleteFile(fileId);
        } catch (error) {
          coreWarn('Could not remove a broken copy of a crashed finalize', {
            operation: 'broadcast-box:upload:prior-copy-delete-error',
            uploadId: upload.id,
            storageFileId: fileId,
            error,
          });
        }
      } else if (typeof rel === 'string' && rel.endsWith(STORAGE_TEMP_SUFFIX)) {
        // Renamed onto its final name, row never inserted.
        const root = this.localStorageRoot();
        const finalRel = rel.slice(0, -STORAGE_TEMP_SUFFIX.length);
        const finalFile =
          root && finalRel.includes(fileId)
            ? resolveInside(root, finalRel)
            : null;
        if (finalFile) await fs.rm(finalFile, { force: true }).catch(() => {});
      }
    }
    await this.removeStaleStaging(upload);
    return null;
  }

  /**
   * Whether the upload store has `method`. The P1 CAS methods are optional
   * so that minimal test doubles of the model (getById/update only) keep
   * working with plain writes.
   */
  private modelHas(method: keyof UploadJobModel): boolean {
    return (
      typeof (this.uploadModel as unknown as Record<string, unknown>)[
        method
      ] === 'function'
    );
  }

  /**
   * True when the device advertises `protocol.resume` (persisted on the
   * device row by the recording-status service). Unknown counts as legacy.
   */
  private async deviceResumes(deviceId: string): Promise<boolean> {
    try {
      const rows = await this.db
        .getAdapter()
        .query('SELECT capabilities FROM broadcast_devices WHERE id = ?', [
          deviceId,
        ]);
      const raw = rows?.[0]?.capabilities;
      const caps = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const v = caps?.protocol?.resume;
      return typeof v === 'number' && v >= 1;
    } catch {
      return false;
    }
  }

  /** Load an upload the caller may act on: 404 / 403 otherwise. */
  private async loadOwned(
    uploadId: string,
    expectedDeviceId?: string
  ): Promise<UploadJob> {
    const upload = await this.uploadModel.getById(uploadId);
    if (!upload) {
      throw new UploadHttpError(
        404,
        'ERR_UPLOAD_NOT_FOUND',
        `Upload job not found: ${uploadId}`
      );
    }
    // Authorization: a device may only act on its own upload job.
    if (
      expectedDeviceId !== undefined &&
      upload.deviceId !== expectedDeviceId
    ) {
      throw new UploadHttpError(
        403,
        'ERR_FORBIDDEN',
        `Forbidden: device does not own upload ${uploadId}`
      );
    }
    return upload;
  }

  // ---------------------------------------------------------------------------
  // Create
  // ---------------------------------------------------------------------------

  /**
   * Create a new upload job, or return the existing one for the same
   * recording (see {@link createOrResumeUpload}).
   */
  async createUpload(
    request: CreateUploadRequest,
    expectedDeviceId?: string
  ): Promise<UploadView> {
    return (await this.createOrResumeUpload(request, expectedDeviceId)).upload;
  }

  /**
   * P1 contract section 2: look for an upload of this recording (device,
   * session, lower(hash)) in pending | uploading | processing | complete and
   * return it (`created: false`); otherwise create one. A UNIQUE partial
   * index on active rows makes two concurrent creates produce one row.
   */
  async createOrResumeUpload(
    request: CreateUploadRequest,
    expectedDeviceId?: string
  ): Promise<{ upload: UploadView; created: boolean }> {
    this.assertSafeFileName(request.fileName);

    // FA-BB-007: the declared size is the budget every later chunk write is
    // checked against, so it must be a sane bounded integer up front.
    const declaredSize = Number(request.fileSize);
    if (
      !Number.isSafeInteger(declaredSize) ||
      declaredSize <= 0 ||
      declaredSize > maxUploadBytes()
    ) {
      throw new UploadHttpError(
        400,
        'ERR_INVALID_REQUEST',
        `Invalid fileSize: must be a positive integer <= ${maxUploadBytes()} bytes`
      );
    }

    // P2 contract section 2: an optional declared chunk layout (both or
    // neither), consistent with the declared size.
    const layout = this.validateLayout(request, declaredSize);

    // Resolve the owning device from the broadcast session up front, so an
    // ownership violation is rejected before any directory or row is created.
    const sessionModel = (this.uploadModel as any).db;
    const sessionRows = await sessionModel
      .getAdapter()
      .query('SELECT device_id FROM broadcast_sessions WHERE id = ?', [
        request.sessionId,
      ]);
    const sessionDeviceId: string =
      sessionRows.length > 0 ? sessionRows[0].device_id : '';

    // Authorization: when an authenticated device is supplied, it may only
    // create uploads for a session it owns. A missing session resolves to no
    // device and so also fails closed. We don't distinguish "not found" from
    // "not yours", to avoid leaking which sessions exist.
    if (
      expectedDeviceId !== undefined &&
      sessionDeviceId !== expectedDeviceId
    ) {
      throw new UploadHttpError(
        403,
        'ERR_FORBIDDEN',
        `Forbidden: device does not own session ${request.sessionId}`
      );
    }

    const recovered = request.recovered === true;
    const existing = await this.findReusable(
      sessionDeviceId,
      request.sessionId,
      request.fileHash
    );
    if (existing) {
      if (
        layout &&
        existing.chunkSize !== undefined &&
        (existing.chunkSize !== layout.chunkSize ||
          existing.declaredTotalChunks !== layout.totalChunks)
      ) {
        // The stored layout wins (chunks already follow it); the device sees
        // it in `totalChunks` of the answer.
        coreWarn('Upload create declared a different chunk layout', {
          operation: 'broadcast-box:upload:layout-differs',
          uploadId: existing.id,
          storedChunkSize: existing.chunkSize,
          storedTotalChunks: existing.declaredTotalChunks,
          chunkSize: layout.chunkSize,
          totalChunks: layout.totalChunks,
        });
      }
      return { upload: await this.resume(existing, recovered), created: false };
    }

    // D3: room for the chunks plus the combined copy, plus the reserve.
    await this.admission(declaredSize * 2);

    const uploadId = uuidv4();
    const uploadDir = this.uploadDirFor(uploadId);

    const upload: Omit<UploadJob, 'createdAt' | 'updatedAt'> = {
      id: uploadId,
      sessionId: request.sessionId,
      deviceId: sessionDeviceId,
      filePath: this.fileIn(uploadDir, request.fileName),
      fileName: request.fileName,
      fileSize: declaredSize,
      fileHash: request.fileHash,
      mimeType: request.mimeType,
      status: 'pending',
      progressPercent: 0,
      ...(recovered ? { metadata: { recovered: true } } : {}),
      ...(layout
        ? {
            chunkSize: layout.chunkSize,
            declaredTotalChunks: layout.totalChunks,
          }
        : {}),
    };

    let created: UploadJob;
    try {
      created = await this.uploadModel.create(upload);
    } catch (error) {
      // Lost a create race to the same recording: return the winner.
      if (/UNIQUE constraint failed/i.test(String((error as Error)?.message))) {
        const winner = await this.findReusable(
          sessionDeviceId,
          request.sessionId,
          request.fileHash
        );
        if (winner) {
          return {
            upload: await this.resume(winner, recovered),
            created: false,
          };
        }
      }
      throw error;
    }

    // Chunk directory after the row: a row without a directory is fine
    // (processChunk creates it), a directory whose insert lost a race is not.
    // Best-effort: a full disk here must not turn a created row into an
    // error the device would retry into a second create.
    await fs.mkdir(uploadDir, { recursive: true }).catch((error) => {
      coreWarn('Could not create the upload directory yet', {
        operation: 'broadcast-box:upload:mkdir-deferred',
        uploadId: created.id,
        error,
      });
    });

    coreInfo('Upload job created', {
      operation: 'broadcast-box:upload:created',
      uploadId: created.id,
      sessionId: request.sessionId,
      fileName: request.fileName,
      recovered,
    });

    return { upload: await this.toView(created), created: true };
  }

  /**
   * P2 contract section 2: `chunkSize` + `totalChunks` must come together,
   * be positive integers and satisfy totalChunks == ceil(fileSize /
   * chunkSize); else 400 ERR_CHUNK_LAYOUT. Null when neither is given.
   */
  private validateLayout(
    request: CreateUploadRequest,
    fileSize: number
  ): { chunkSize: number; totalChunks: number } | null {
    const rawSize = (request as { chunkSize?: unknown }).chunkSize;
    const rawTotal = (request as { totalChunks?: unknown }).totalChunks;
    const given = (v: unknown) => v !== undefined && v !== null;
    if (!given(rawSize) && !given(rawTotal)) return null;
    const chunkSize = layoutInt(rawSize);
    const totalChunks = layoutInt(rawTotal);
    if (chunkSize === null || totalChunks === null) {
      throw new UploadHttpError(
        400,
        'ERR_CHUNK_LAYOUT',
        'chunkSize and totalChunks must both be positive integers'
      );
    }
    const expected = Math.ceil(fileSize / chunkSize);
    if (totalChunks !== expected) {
      throw new UploadHttpError(
        400,
        'ERR_CHUNK_LAYOUT',
        `totalChunks must be ceil(fileSize / chunkSize) = ${expected}, got ${totalChunks}`
      );
    }
    return { chunkSize, totalChunks };
  }

  private async findReusable(
    deviceId: string,
    sessionId: string,
    fileHash: string
  ): Promise<UploadJob | null> {
    // A model without the lookup (an older test double) has nothing to reuse.
    if (!this.modelHas('findReusable')) {
      return null;
    }
    return this.uploadModel.findReusable(deviceId, sessionId, fileHash);
  }

  private async resume(
    existing: UploadJob,
    recovered: boolean
  ): Promise<UploadView> {
    let row = existing;
    if (recovered && existing.metadata?.recovered !== true) {
      try {
        row = await this.uploadModel.update(existing.id, {
          metadata: { ...(existing.metadata ?? {}), recovered: true },
        });
      } catch (error) {
        coreWarn('Could not flag a resumed upload as recovered', {
          operation: 'broadcast-box:upload:recovered-flag-error',
          uploadId: existing.id,
          error,
        });
      }
    }
    coreInfo('Upload create matched an existing upload', {
      operation: 'broadcast-box:upload:resumed',
      uploadId: row.id,
      sessionId: row.sessionId,
      status: row.status,
    });
    return this.toView(row);
  }

  // ---------------------------------------------------------------------------
  // Chunks
  // ---------------------------------------------------------------------------

  /**
   * Store one chunk. Idempotent: the same bytes again change nothing
   * (`unchanged: true`); different bytes for a received index overwrite it
   * atomically (temp + fsync + rename). Refused (409 ERR_UPLOAD_STATE) unless
   * the upload is pending or uploading.
   */
  async processChunk(
    uploadId: string,
    chunk: Buffer,
    chunkNumber: number,
    expectedDeviceId?: string,
    opts: { sha256?: string } = {}
  ): Promise<{ unchanged: boolean } | void> {
    // One chunk write per upload at a time: the running byte total below is
    // read-modify-written (P2). Different uploads still run in parallel.
    const prev = this.chunkLocks.get(uploadId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() =>
        this.processChunkLocked(
          uploadId,
          chunk,
          chunkNumber,
          expectedDeviceId,
          opts
        )
      );
    this.chunkLocks.set(uploadId, run);
    try {
      return await run;
    } finally {
      if (this.chunkLocks.get(uploadId) === run) {
        this.chunkLocks.delete(uploadId);
      }
    }
  }

  private async processChunkLocked(
    uploadId: string,
    chunk: Buffer,
    chunkNumber: number,
    expectedDeviceId: string | undefined,
    opts: { sha256?: string }
  ): Promise<{ unchanged: boolean } | void> {
    const upload = await this.loadOwned(uploadId, expectedDeviceId);

    // A legacy device (no `protocol.resume`) never asks what the server has:
    // after a lost finalize response its repeat create now returns the
    // already-complete upload, and it re-sends every chunk before
    // finalizing again. Answer those chunks as received so it reaches the
    // (idempotent) finalize and gets its storage location, as it would have
    // with a fresh upload before P1. Resume-aware devices get the contract's
    // 409 and act on the status.
    if (
      upload.status === 'complete' &&
      expectedDeviceId !== undefined &&
      !(await this.deviceResumes(expectedDeviceId))
    ) {
      return { unchanged: true };
    }

    if (upload.status !== 'pending' && upload.status !== 'uploading') {
      const what =
        upload.status === 'complete'
          ? 'is already complete'
          : upload.status === 'failed'
            ? 'has failed'
            : 'is being finalized';
      throw new UploadHttpError(
        409,
        'ERR_UPLOAD_STATE',
        `Upload ${uploadId} ${what}`,
        upload.status === 'processing'
          ? IN_PROGRESS_RETRY_AFTER_SECONDS
          : undefined,
        { status: upload.status }
      );
    }

    // FA-BB-007: chunkNumber becomes part of a filename and drives ordering —
    // reject anything that isn't a plain non-negative integer.
    if (!Number.isSafeInteger(chunkNumber) || chunkNumber < 0) {
      throw new UploadHttpError(
        400,
        'ERR_INVALID_REQUEST',
        'Invalid chunkNumber: must be a non-negative integer'
      );
    }

    // P2 contract section 1: verify the declared digest BEFORE anything is
    // written. A mismatch is a transit corruption the device re-sends, not
    // an upload failure: the row stays as it is (status included).
    if (opts.sha256 !== undefined) {
      const expected = parseChunkSha256Header(opts.sha256);
      const actual = crypto.createHash('sha256').update(chunk).digest('hex');
      if (actual !== expected) {
        coreWarn('Upload chunk failed its SHA-256 check', {
          operation: 'broadcast-box:upload:chunk-hash-mismatch',
          uploadId,
          chunkNumber,
          chunkSize: chunk.length,
        });
        throw new UploadHttpError(
          422,
          'ERR_CHUNK_HASH_MISMATCH',
          `Chunk ${chunkNumber} of upload ${uploadId} does not match its X-Chunk-SHA256`
        );
      }
    }

    // P2 contract section 2: a declared layout fixes every chunk's index
    // range and size.
    if (
      upload.chunkSize !== undefined &&
      upload.declaredTotalChunks !== undefined
    ) {
      const total = upload.declaredTotalChunks;
      if (chunkNumber >= total) {
        throw new UploadHttpError(
          400,
          'ERR_CHUNK_OUT_OF_RANGE',
          `Chunk ${chunkNumber} is out of range: the upload has ${total} chunks`
        );
      }
      const want = expectedChunkSize(
        chunkNumber,
        upload.fileSize,
        upload.chunkSize,
        total
      );
      if (chunk.length !== want) {
        throw new UploadHttpError(
          400,
          'ERR_CHUNK_SIZE',
          `Chunk ${chunkNumber} must be ${want} bytes, got ${chunk.length}`
        );
      }
    }

    const uploadDir = this.uploadDirFor(uploadId);
    await fs.mkdir(uploadDir, { recursive: true });
    const chunkName = `chunk-${chunkNumber}`;
    const chunkPath = this.fileIn(uploadDir, chunkName);

    // Same bytes already stored: nothing to do (a device retry after a lost
    // response). Compared byte for byte, not by size.
    const existingSize = await fs
      .stat(chunkPath)
      .then((s) => s.size)
      .catch(() => -1);
    if (existingSize === chunk.length) {
      const stored = await fs.readFile(chunkPath).catch(() => null);
      if (stored && stored.equals(chunk)) {
        return { unchanged: true };
      }
    }

    // FA-BB-007: enforce the declared size as a hard budget — without this,
    // a device could stream unlimited chunks regardless of fileSize.
    //
    // P2: from a running total on the row instead of re-scanning every chunk
    // file per chunk (O(n^2)). The chunk files stay the source of truth; the
    // total is a cache that may run HIGH, and LOW only in the one narrow
    // case named below:
    //  - this chunk's bytes are RESERVED before its file is written, by one
    //    atomic `received_bytes = received_bytes + delta` that also checks the
    //    budget (cross-process safe: two API processes on one DB add their
    //    deltas, they never overwrite each other's);
    //  - a write that fails gives the reservation back; a crash between the
    //    reservation and the rename leaves the total high by one chunk;
    //  - a REWRITE of an existing chunk (different bytes) is never
    //    reserved as a delta: two concurrent rewrites would both subtract
    //    the replaced size. It is decided on a directory scan instead;
    //  - when the reservation is refused the directory is scanned once and
    //    the budget decided on what is on disk. A total that was UNKNOWN
    //    (NULL) is raised to at least the disk value (MAX, so another
    //    writer's first scan is kept); a total refused OVER budget is set to
    //    exactly what the scan proved (DOWN too: it may have run high after
    //    a crash). The only way it can then run low is another process's
    //    chunk reserved but not yet renamed at that moment.
    // Finalize re-checks the bytes on disk (inventory), so even a drifted
    // total can never let an over-budget upload through.
    const tracked = this.bytesColumn && this.modelHas('reserveReceivedBytes');
    const rewrite = existingSize >= 0;
    const ownBytes = rewrite ? existingSize : 0;
    // What a failed write gives back: only a reserved delta (a new chunk).
    let reservedDelta = 0;
    // What a failed write restores after an exact (scan) set: the disk total.
    let restoreTo: number | null = null;
    let reserved = false;
    let newTotal: number | null = null;
    if (tracked && !rewrite) {
      try {
        reserved = await this.uploadModel.reserveReceivedBytes(
          uploadId,
          chunk.length
        );
        if (reserved) reservedDelta = chunk.length;
      } catch (error) {
        if (!this.noBytesColumn(error, uploadId)) throw error;
      }
    }
    if (!reserved) {
      // Was the total unknown, or known and refused / a rewrite?
      let known = false;
      if (tracked && this.bytesColumn && this.modelHas('getReceivedBytes')) {
        try {
          known = (await this.uploadModel.getReceivedBytes(uploadId)) !== null;
        } catch (error) {
          if (!this.noBytesColumn(error, uploadId)) throw error;
        }
      }
      const disk = await this.bytesOnDisk(uploadDir);
      newTotal = Math.max(0, disk - ownBytes) + chunk.length;
      if (newTotal > upload.fileSize) {
        await this.uploadModel.update(uploadId, {
          status: 'failed',
          error: 'Upload exceeded declared fileSize',
          lastErrorCode: 'ERR_SIZE_MISMATCH',
        });
        await this.cleanupUpload(uploadId);
        throw new UploadHttpError(
          422,
          'ERR_SIZE_MISMATCH',
          `Upload ${uploadId} exceeded its declared fileSize (${upload.fileSize} bytes)`
        );
      }
      if (tracked && this.bytesColumn) {
        try {
          if (known && this.modelHas('setReceivedBytesFromDisk')) {
            await this.uploadModel.setReceivedBytesFromDisk(uploadId, newTotal);
            restoreTo = disk;
          } else {
            await this.uploadModel.resyncReceivedBytes(
              uploadId,
              Math.max(0, disk - ownBytes),
              chunk.length
            );
            reservedDelta = chunk.length;
          }
          reserved = true;
        } catch (error) {
          if (!this.noBytesColumn(error, uploadId)) throw error;
        }
      }
    }

    try {
      // D3: refuse new upload bytes above the watermark (Retry-After).
      await this.admission(chunk.length, undefined, { uploadId });

      // Update status to uploading if first chunk (CAS: never resurrects a
      // row that moved on meanwhile).
      if (upload.status === 'pending') {
        if (this.modelHas('markUploadingIfPending')) {
          await this.uploadModel.markUploadingIfPending(uploadId, this.now());
        } else {
          await this.uploadModel.update(uploadId, {
            status: 'uploading',
            startedAt: this.now(),
          });
        }
      }

      // Write atomically: a crash or a concurrent duplicate never leaves a
      // truncated `chunk-N` that GET would report as received.
      const tmp = this.fileIn(
        uploadDir,
        `.${chunkName}.${crypto.randomBytes(6).toString('hex')}.tmp`
      );
      try {
        const fh = await fs.open(tmp, 'w');
        try {
          await fh.write(chunk);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.rename(tmp, chunkPath);
      } catch (error) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    } catch (error) {
      // Nothing was replaced: give the reservation back (if this fails too,
      // the total stays high, which is safe).
      if (reserved && reservedDelta > 0) {
        await this.uploadModel
          .releaseReceivedBytes(uploadId, reservedDelta)
          .catch(() => {});
      } else if (reserved && restoreTo !== null) {
        await this.uploadModel
          .setReceivedBytesFromDisk(uploadId, restoreTo)
          .catch(() => {});
      }
      throw error;
    }

    // Progress travels with the reservation; untracked rows set it here.
    if (!reserved) {
      const progressPercent = Math.min(
        99,
        Math.floor(((newTotal ?? 0) / upload.fileSize) * 100)
      );
      await this.uploadModel.update(uploadId, { progressPercent });
    }

    coreInfo('Upload chunk processed', {
      operation: 'broadcast-box:upload:chunk',
      uploadId,
      chunkNumber,
      chunkSize: chunk.length,
    });
    return { unchanged: false };
  }

  /**
   * True (and tracking switched off from now on) when `error` says the DB
   * has no `received_bytes` column (migration 009 not applied): chunks then
   * fall back to the directory scan.
   */
  private noBytesColumn(error: unknown, uploadId: string): boolean {
    if (
      !/no such column|has no column named/i.test(
        String((error as Error)?.message)
      )
    ) {
      return false;
    }
    this.bytesColumn = false;
    coreWarn('received_bytes column missing (migration 009); scanning', {
      operation: 'broadcast-box:upload:bytes-untracked',
      uploadId,
    });
    return true;
  }

  /** Sum of the stored chunk files of one upload directory. */
  private async bytesOnDisk(uploadDir: string): Promise<number> {
    let bytes = 0;
    let names: string[] = [];
    try {
      names = await fs.readdir(uploadDir);
    } catch {
      return 0;
    }
    for (const f of names) {
      if (!CHUNK_NAME.test(f)) continue;
      try {
        bytes += (await fs.stat(this.fileIn(uploadDir, f))).size;
      } catch {
        // vanished: not stored
      }
    }
    return bytes;
  }

  /**
   * Which chunks are on disk, and which are missing for `fileSize`.
   *
   * The chunk size is not on the wire, so the count is inferred from
   * `chunk-0` (devices send fixed-size chunks; only the last may be short).
   * Without `chunk-0` the count is unknown (`null`) and index 0 plus any gap
   * is reported missing.
   */
  private async inventory(
    uploadId: string,
    fileSize: number,
    declaredTotalChunks?: number
  ): Promise<ChunkInventory> {
    let names: string[] = [];
    try {
      names = await fs.readdir(this.uploadDirFor(uploadId));
    } catch {
      names = [];
    }
    const dir = this.uploadDirFor(uploadId);
    const sizes = new Map<number, number>();
    for (const n of names) {
      const m = CHUNK_NAME.exec(n);
      if (!m) continue;
      const idx = Number(m[1]);
      if (!Number.isSafeInteger(idx)) continue;
      try {
        sizes.set(idx, (await fs.stat(this.fileIn(dir, n))).size);
      } catch {
        // vanished: not received
      }
    }
    const indexes = [...sizes.keys()].sort((a, b) => a - b);
    const bytes = [...sizes.values()].reduce((a, b) => a + b, 0);

    const c0 = sizes.get(0);
    // A layout declared at create (P2) wins over the inference.
    let totalChunks: number | null = declaredTotalChunks ?? null;
    if (totalChunks === null && c0 !== undefined && c0 > 0) {
      totalChunks = c0 >= fileSize ? 1 : Math.ceil(fileSize / c0);
    }

    const missing: number[] = [];
    if (totalChunks !== null) {
      for (
        let i = 0;
        i < totalChunks && missing.length < MAX_MISSING_LISTED;
        i++
      ) {
        if (!sizes.has(i)) missing.push(i);
      }
    } else {
      const top = indexes.length > 0 ? indexes[indexes.length - 1] : 0;
      for (let i = 0; i <= top && missing.length < MAX_MISSING_LISTED; i++) {
        if (!sizes.has(i)) missing.push(i);
      }
    }

    // A short chunk after a run of full ones is the end of the device's
    // file: if nothing is missing before it and the bytes still differ from
    // the declared size, more chunks cannot fix it.
    let sizeMismatch = false;
    if (bytes !== fileSize && indexes.length > 0) {
      const last = indexes[indexes.length - 1];
      const contiguous = indexes.length === last + 1;
      const lastShort =
        c0 !== undefined && last > 0 && (sizes.get(last) ?? 0) < c0;
      if (contiguous && lastShort) sizeMismatch = true;
      if (missing.length === 0) sizeMismatch = true;
      // More bytes on disk than declared can never be fixed by more chunks.
      // This is the disk-truth backstop behind the running total (P2): a
      // drifted cache cannot let an over-budget upload be finalized.
      if (bytes > fileSize) sizeMismatch = true;
    }
    if (sizeMismatch) missing.length = 0;

    return { indexes, bytes, totalChunks, missing, sizeMismatch };
  }

  // ---------------------------------------------------------------------------
  // State view (GET)
  // ---------------------------------------------------------------------------

  /** Upload with the P1 contract section 3 fields, or null. */
  async getUploadView(uploadId: string): Promise<UploadView | null> {
    const upload = await this.uploadModel.getById(uploadId);
    return upload ? this.toView(upload) : null;
  }

  private async toView(upload: UploadJob): Promise<UploadView> {
    const live =
      upload.status === 'pending' ||
      upload.status === 'uploading' ||
      upload.status === 'processing';
    const inv = live
      ? await this.inventory(
          upload.id,
          upload.fileSize,
          upload.declaredTotalChunks
        )
      : null;
    // Internal bookkeeping (lease owner, link state, the storage temp path)
    // is not part of the wire shape.
    const rest = withoutInternals(upload);
    const view: UploadView = {
      ...rest,
      status: upload.status,
      receivedChunks: inv?.indexes ?? [],
      // A declared layout (P2) is reported in every status.
      totalChunks: upload.declaredTotalChunks ?? inv?.totalChunks ?? null,
      storageLocation:
        upload.status === 'complete' ? (upload.storageLocation ?? null) : null,
      lastError:
        upload.error && upload.status !== 'complete'
          ? {
              code:
                upload.lastErrorCode ??
                (upload.status === 'failed'
                  ? 'ERR_UPLOAD_FAILED'
                  : 'ERR_TRANSIENT'),
              message: upload.error,
            }
          : null,
    };
    return view;
  }

  // ---------------------------------------------------------------------------
  // Finalize
  // ---------------------------------------------------------------------------

  /**
   * Synchronous finalize (legacy devices): returns the stored file id, or
   * throws an {@link UploadHttpError}. `complete` returns its location
   * (idempotent); a live finalize elsewhere is 409 ERR_FINALIZE_IN_PROGRESS.
   */
  async finalizeUpload(
    uploadId: string,
    expectedDeviceId?: string
  ): Promise<string> {
    const answer = await this.requestFinalize(uploadId, expectedDeviceId, {
      async: false,
    });
    if (answer.state !== 'complete') {
      // Unreachable in sync mode; kept total for the type.
      throw new UploadHttpError(
        409,
        'ERR_FINALIZE_IN_PROGRESS',
        `Upload ${uploadId} is being finalized`,
        IN_PROGRESS_RETRY_AFTER_SECONDS
      );
    }
    return answer.storageLocation;
  }

  /**
   * Finalize entry point for the route. `async: true` (the device sent
   * `Prefer: respond-async`) claims the upload and runs the work in the
   * background, answering `processing`; the device polls GET.
   */
  async requestFinalize(
    uploadId: string,
    expectedDeviceId: string | undefined,
    opts: { async: boolean }
  ): Promise<FinalizeAnswer> {
    let claim: Awaited<ReturnType<UploadProcessor['claim']>>;
    try {
      claim = await this.claim(uploadId, expectedDeviceId);
    } catch (error) {
      if (
        opts.async &&
        error instanceof UploadHttpError &&
        error.code === 'ERR_FINALIZE_IN_PROGRESS'
      ) {
        return { state: 'processing' };
      }
      throw error;
    }
    if (claim.kind === 'complete') {
      return { state: 'complete', storageLocation: claim.location };
    }

    const run = this.runFinalize(claim.upload, claim.owner);
    this.inflight.set(uploadId, run);
    const settled = run.finally(() => {
      if (this.inflight.get(uploadId) === run) this.inflight.delete(uploadId);
    });

    if (opts.async) {
      settled.catch(() => {
        // Outcome is on the row (status + lastError); logged in runFinalize.
      });
      return { state: 'processing' };
    }
    try {
      return { state: 'complete', storageLocation: await settled };
    } catch (error) {
      if (error instanceof CompleteElsewhere) {
        return { state: 'complete', storageLocation: error.storageLocation };
      }
      throw error;
    }
  }

  /**
   * Validate and take the finalize lease (CAS). Answers `complete` for a
   * finished upload; throws for every other state that cannot be finalized.
   */
  private async claim(
    uploadId: string,
    expectedDeviceId?: string
  ): Promise<
    | { kind: 'complete'; location: string }
    | { kind: 'claimed'; upload: UploadJob; owner: string }
  > {
    const upload = await this.loadOwned(uploadId, expectedDeviceId);
    const now = this.now();

    const settledAnswer = (u: UploadJob) => {
      if (u.status === 'complete' && u.storageLocation) {
        return { kind: 'complete' as const, location: u.storageLocation };
      }
      if (u.status === 'processing') {
        throw new UploadHttpError(
          409,
          'ERR_FINALIZE_IN_PROGRESS',
          `Upload ${uploadId} is already being finalized`,
          IN_PROGRESS_RETRY_AFTER_SECONDS,
          { status: u.status }
        );
      }
      throw new UploadHttpError(
        409,
        'ERR_UPLOAD_STATE',
        `Upload ${uploadId} is not in uploading state. Current status: ${u.status}`,
        undefined,
        { status: u.status }
      );
    };

    if (upload.status === 'complete' || upload.status === 'failed') {
      return settledAnswer(upload);
    }
    if (upload.status === 'processing') {
      const leaseLive =
        this.inflight.has(uploadId) ||
        (upload.leaseUntil !== undefined &&
          upload.leaseUntil.getTime() >= now.getTime());
      if (leaseLive) return settledAnswer(upload);
      // expired lease: fall through and take it over
    }

    if (upload.status === 'pending' || upload.status === 'uploading') {
      // Cheap early answer; the run checks again after the claim.
      const inv = await this.inventory(
        uploadId,
        upload.fileSize,
        upload.declaredTotalChunks
      );
      if (inv.missing.length > 0) {
        await this.recordMissing(uploadId, inv.missing);
        throw this.missingChunksError(uploadId, inv.missing);
      }
    }

    const owner = uuidv4();
    const claimed = await this.claimRow(uploadId, owner, now);
    if (!claimed) {
      const fresh = await this.uploadModel.getById(uploadId);
      if (!fresh) {
        throw new UploadHttpError(
          404,
          'ERR_UPLOAD_NOT_FOUND',
          `Upload job not found: ${uploadId}`
        );
      }
      return settledAnswer(fresh);
    }
    return { kind: 'claimed', upload, owner };
  }

  private async claimRow(
    uploadId: string,
    owner: string,
    now: Date
  ): Promise<boolean> {
    if (this.modelHas('claimFinalize')) {
      return this.uploadModel.claimFinalize(
        uploadId,
        owner,
        new Date(now.getTime() + this.leaseMs),
        now
      );
    }
    // Test double without the CAS methods: plain status write.
    await this.uploadModel.update(uploadId, { status: 'processing' });
    return true;
  }

  private missingChunksError(uploadId: string, missing: number[]) {
    return new UploadHttpError(
      409,
      'ERR_MISSING_CHUNKS',
      `Upload ${uploadId} is missing ${missing.length} chunk(s)`,
      undefined,
      { missingChunks: missing }
    );
  }

  private async recordMissing(uploadId: string, missing: number[]) {
    if (!this.modelHas('setLastError')) return;
    await this.uploadModel
      .setLastError(
        uploadId,
        'ERR_MISSING_CHUNKS',
        `Missing ${missing.length} chunk(s), first ${missing[0]}`
      )
      .catch(() => {});
  }

  /**
   * End the run: CAS on the lease owner. A double without the CAS methods
   * gets a plain update. Returns false when the lease was lost.
   */
  private async release(
    uploadId: string,
    owner: string,
    outcome: {
      status: 'uploading' | 'complete' | 'failed';
      error?: string | null;
      lastErrorCode?: string | null;
      storageLocation?: string;
      completedAt?: Date;
      progressPercent?: number;
      linkPendingFrom?: Date;
    }
  ): Promise<boolean> {
    if (this.modelHas('releaseFinalize')) {
      return this.uploadModel.releaseFinalize(
        uploadId,
        owner,
        outcome,
        this.now()
      );
    }
    await this.uploadModel.update(uploadId, {
      status: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.storageLocation
        ? { storageLocation: outcome.storageLocation }
        : {}),
      ...(outcome.completedAt ? { completedAt: outcome.completedAt } : {}),
      ...(outcome.progressPercent !== undefined
        ? { progressPercent: outcome.progressPercent }
        : {}),
    });
    return true;
  }

  /** Renew the lease while a run works; `lost()` turns true if taken over. */
  private keepLease(uploadId: string, owner: string) {
    let lost = false;
    const timer = this.modelHas('renewLease')
      ? setInterval(() => {
          void this.uploadModel
            .renewLease(
              uploadId,
              owner,
              new Date(this.now().getTime() + this.leaseMs)
            )
            .then((ok) => {
              if (!ok) lost = true;
            })
            .catch(() => {
              // A failed renewal (busy DB) is not a lost lease; the final
              // CAS decides.
            });
        }, this.leaseRenewMs)
      : null;
    timer?.unref?.();
    return {
      lost: () => lost,
      stop: () => {
        if (timer) clearInterval(timer);
      },
    };
  }

  /**
   * The finalize work, holding the lease `owner`. Combines the chunks while
   * hashing them (one pass) into the storage temp file next to the final
   * name (P1-B; or, with a storage provider that cannot stage, into a
   * run-private file that is then streamed), verifies hash and size, commits
   * the stored copy, then CAS-marks the row complete. Every outcome is
   * written to the row; the thrown error is what the sync route answers.
   */
  private async runFinalize(upload: UploadJob, owner: string): Promise<string> {
    const uploadId = upload.id;
    const lease = this.keepLease(uploadId, owner);
    const uploadDir = this.uploadDirFor(uploadId);
    // Fallback target, run-private: two runs (a take-over of a slow one)
    // never truncate each other's file. Does not start with `chunk-`.
    const combinedPath = this.fileIn(uploadDir, `.combined-${owner}`);
    let staged: StagedUpload | null = null;
    let storedFileId: string | null = null;
    // A copy a crashed run committed and this run adopted: never rolled
    // back by this run (it is the only copy).
    let adopted = false;
    let markedComplete = false;

    const checkLease = () => {
      if (lease.lost()) throw new LeaseLostError(uploadId);
    };

    try {
      // A previous run's copy (crash, lost lease) goes first: adopted when
      // it was committed whole, removed otherwise (a whole recording's
      // worth of disk either way).
      const prior = await this.resolvePriorRun(upload);
      if (prior) {
        storedFileId = prior;
        adopted = true;
      } else {
        storedFileId = await this.combineAndStore(upload, {
          combinedPath,
          checkLease,
          onStaged: (s) => {
            staged = s;
          },
        });
        staged = null;
      }
      await fs.rm(combinedPath, { force: true }).catch(() => {});
      checkLease();

      const completedAt = this.now();
      const trackLinks = this.options.trackLinks ?? true;
      const released = await this.release(uploadId, owner, {
        status: 'complete',
        storageLocation: storedFileId,
        completedAt,
        progressPercent: 100,
        error: null,
        lastErrorCode: null,
        // P1-G: linked by the recording:complete hook below; the link
        // reconciler retries from `linkGraceMs` on if that does not happen.
        ...(trackLinks
          ? {
              linkPendingFrom: new Date(
                completedAt.getTime() +
                  (this.options.linkGraceMs ?? LINK_GRACE_MS)
              ),
            }
          : {}),
      });
      if (!released) throw new LeaseLostError(uploadId);
      markedComplete = true;
      return await this.afterComplete(upload, storedFileId);
    } catch (error) {
      const pending = staged as StagedUpload | null;
      throw await this.onFinalizeError(error, {
        upload,
        owner,
        discardScratch: async () => {
          await fs.rm(combinedPath, { force: true }).catch(() => {});
          await pending?.abort().catch(() => {});
        },
        storedFileId: markedComplete || adopted ? null : storedFileId,
      });
    } finally {
      lease.stop();
    }
  }

  /**
   * Combine + hash the chunks, verify, and store one copy. Returns the
   * storage file id. `onStaged` hands the caller the staged upload so a
   * failure can abort it.
   */
  private async combineAndStore(
    upload: UploadJob,
    ctx: {
      combinedPath: string;
      checkLease: () => void;
      onStaged: (staged: StagedUpload | null) => void;
    }
  ): Promise<string> {
    const uploadId = upload.id;
    const uploadDir = this.uploadDirFor(uploadId);
    const { combinedPath, checkLease } = ctx;
    let staged: StagedUpload | null = null;
    {
      // D3: the chunks are already on disk; finalize writes one more copy,
      // on the filesystem that copy lands on.
      const staging = this.stagingStorage();
      await this.admission(
        upload.fileSize,
        (staging && this.localStorageRoot()) || this.uploadsDir,
        { uploadId, sessionId: upload.sessionId }
      );

      const inv = await this.inventory(
        uploadId,
        upload.fileSize,
        upload.declaredTotalChunks
      );
      if (inv.missing.length > 0) {
        throw this.missingChunksError(uploadId, inv.missing);
      }
      if (inv.sizeMismatch) {
        throw new UploadHttpError(
          422,
          'ERR_SIZE_MISMATCH',
          `Size mismatch. Declared: ${upload.fileSize}, Got: ${inv.bytes}`
        );
      }

      const storeRequest = {
        filename: upload.fileName,
        // FA-BB-002: raw originals may contain in-camera (closed-session)
        // A/V, so they land in the PRIVATE recordings_raw folder. Only the
        // redaction worker publishes a verified redacted variant into the
        // public 'recordings' folder.
        folder: 'recordings_raw',
        size: upload.fileSize,
        contentType: upload.mimeType,
        description: `Recording from session ${upload.sessionId}`,
        uploaded_by: 'system', // System upload
      };
      if (staging) {
        try {
          staged = await staging.beginLocalStagedUpload(storeRequest);
        } catch (error) {
          // Validation / config refusal (or a disk / busy errno).
          throw storageRefusal(error);
        }
        ctx.onStaged(staged);
        // Durable BEFORE any byte is written or committed.
        if (staged) await this.noteStaging(upload, staged);
      }
      const target = staged ? staged.partPath : combinedPath;

      // Combine + hash in one pass. FA-BB-012: write through the handle we
      // opened and always close it.
      const h = crypto.createHash('sha256');
      const fileHandle = await fs.open(target, 'w');
      try {
        for (const idx of inv.indexes) {
          const data = await fs.readFile(
            this.fileIn(uploadDir, `chunk-${idx}`)
          );
          h.update(data);
          await fileHandle.write(data);
        }
      } finally {
        await fileHandle.close();
      }
      const hash = h.digest('hex');
      checkLease();

      if (hash.toLowerCase() !== String(upload.fileHash).toLowerCase()) {
        throw new UploadHttpError(
          422,
          'ERR_HASH_MISMATCH',
          `Hash mismatch. Expected: ${upload.fileHash}, Got: ${hash}`
        );
      }

      // FA-BB-007: what arrived must match what was declared at create.
      const { size } = await fs.stat(target);
      if (size !== upload.fileSize) {
        throw new UploadHttpError(
          422,
          'ERR_SIZE_MISMATCH',
          `Size mismatch. Declared: ${upload.fileSize}, Got: ${size}`
        );
      }

      let storageResult: {
        success: boolean;
        file?: { id: unknown };
        error?: string;
      };
      if (staged) {
        // fsync + rename onto the final name + storage row; on failure it
        // removes what it wrote and throws (the errno survives for the
        // 507 / 503 classification).
        // commit() cleans up after itself on failure: not aborted again.
        const commit = staged.commit();
        staged = null;
        ctx.onStaged(null);
        storageResult = await commit;
      } else {
        storageResult = await this.storageService.uploadFileStream({
          stream: createReadStream(combinedPath),
          ...storeRequest,
          size,
        });
      }

      if (!storageResult.success || !storageResult.file) {
        throw storageRefusal(
          new Error(
            storageResult.error || 'Failed to store file in storage service'
          )
        );
      }
      return storageResult.file.id as string;
    }
  }

  /** Everything after the `complete` CAS: cleanup, log, link hook. */
  private async afterComplete(
    upload: UploadJob,
    storedFileId: string
  ): Promise<string> {
    const uploadId = upload.id;
    {
      await this.cleanupUpload(uploadId);

      coreInfo('Upload finalized', {
        operation: 'broadcast-box:upload:finalized',
        uploadId,
        storageLocation: storedFileId,
      });

      // Announce completion so the workflow trigger links the A/V to its
      // CivicPress session record and writes the `capture` block (W2). The
      // hook is best-effort: the recording is already stored, so a link
      // failure must not fail the upload.
      if (this.hookSystem && upload.sessionId) {
        try {
          await this.hookSystem.emit('broadcast-box:recording:complete', {
            sessionId: upload.sessionId,
            storageFileId: storedFileId,
            deviceId: upload.deviceId,
            // Lets a link failure be reported against this upload (P0-E).
            uploadId,
            // P1-F: the recording was recovered after a device crash.
            ...(upload.metadata?.recovered === true ? { recovered: true } : {}),
          });
        } catch (hookError) {
          this.logger.error('Failed to emit recording:complete hook', {
            operation: 'broadcast-box:upload:recording-complete-hook-error',
            uploadId,
            error:
              hookError instanceof Error
                ? hookError.message
                : String(hookError),
          });
        }
      }

      return storedFileId;
    }
  }

  /**
   * Apply the outcome of a failed run to the row and disk, and return the
   * error to answer:
   *  - lease lost: touch nothing of the row, roll back our copy, and answer
   *    the other run's state (complete) or "in progress";
   *  - missing chunks: back to `uploading`, chunks kept, 409;
   *  - hash / size mismatch: `failed`, chunks removed, 422;
   *  - anything else: back to `uploading`, chunks kept, combined file
   *    removed, 507 / 503 (or 500 for an unclassified error).
   * The row write can itself fail (full disk also fails SQLite): then the row
   * stays `processing` and its lease expires into the recovery sweep.
   */
  private async onFinalizeError(
    error: unknown,
    ctx: {
      upload: UploadJob;
      owner: string;
      /** Remove the combined / staged temp file of this run. */
      discardScratch: () => Promise<void>;
      storedFileId: string | null;
    }
  ): Promise<unknown> {
    const { upload, owner } = ctx;
    const uploadId = upload.id;

    await ctx.discardScratch();
    // Never roll back a copy the row already points at: a run that lost its
    // lease while another run adopted this very copy (resolvePriorRun)
    // would otherwise delete the only one.
    const fresh = ctx.storedFileId
      ? await this.uploadModel.getById(uploadId).catch(() => null)
      : null;
    if (ctx.storedFileId && fresh?.storageLocation !== ctx.storedFileId) {
      try {
        await this.storageService.deleteFile(ctx.storedFileId);
      } catch (rollbackError) {
        coreWarn('Failed to roll back the stored file of a failed finalize', {
          operation: 'broadcast-box:upload:stored-rollback-error',
          uploadId,
          storageFileId: ctx.storedFileId,
          error: rollbackError,
        });
      }
    }

    const leaseLost = async () => {
      coreWarn(
        'Finalize lost its lease to another run; its copy was rolled back',
        {
          operation: 'broadcast-box:upload:lease-lost',
          uploadId,
        }
      );
      const fresh = await this.uploadModel.getById(uploadId).catch(() => null);
      if (fresh?.status === 'complete' && fresh.storageLocation) {
        return new CompleteElsewhere(fresh.storageLocation);
      }
      return new UploadHttpError(
        409,
        'ERR_FINALIZE_IN_PROGRESS',
        `Upload ${uploadId} is being finalized by another request`,
        IN_PROGRESS_RETRY_AFTER_SECONDS,
        { status: fresh?.status ?? 'processing' }
      );
    };

    if (error instanceof LeaseLostError) return leaseLost();

    const answer =
      error instanceof UploadHttpError ? error : retryableUploadError(error);
    const permanent =
      answer.code === 'ERR_HASH_MISMATCH' ||
      answer.code === 'ERR_SIZE_MISMATCH';
    const message = error instanceof Error ? error.message : String(error);

    try {
      const released = await this.release(uploadId, owner, {
        status: permanent ? 'failed' : 'uploading',
        error: message,
        lastErrorCode: answer.code,
      });
      // Another run took the upload over while this one failed (its lease
      // had expired): the row and the chunks are that run's now. Recording
      // this outcome, deleting chunks or alerting would undo its work.
      if (!released) return leaseLost();
    } catch (updateError) {
      coreWarn('Failed to record the finalize outcome', {
        operation: 'broadcast-box:upload:mark-outcome-error',
        uploadId,
        outcome: permanent ? 'failed' : 'uploading',
        error: updateError,
      });
    }

    // Chunks are kept until the hash is verified (D3): only a verified-bad
    // upload loses them. A retry then needs no re-send.
    if (permanent) await this.cleanupUpload(uploadId);

    this.logger.error('Upload finalize failed', {
      operation: 'broadcast-box:upload:finalize-failed',
      uploadId,
      code: answer.code,
      error,
    });

    // Tell the operator (P0-E), deduped per upload. Missing chunks are a
    // normal protocol step, not a failure.
    if (
      this.alerts &&
      answer.code !== 'ERR_MISSING_CHUNKS' &&
      !(await this.isRepeatSessionFailure(uploadId, upload.sessionId))
    ) {
      await this.alerts
        .finalizeFailed({
          uploadId,
          sessionId: upload.sessionId,
          deviceId: upload.deviceId,
          fileName: upload.fileName,
          fileSize: upload.fileSize,
          error,
        })
        .catch(() => null);
    }

    // Always the typed answer: a plain Error would be re-mapped by the route
    // from its message ('... not found' -> 404 'upload not found'). The
    // original error stays on `cause` for the logs.
    return answer;
  }

  /**
   * True when another upload of the same session has already failed, so its
   * finalize-failed alert already told the operator. Unknown (no session, a
   * failed query) counts as NOT a repeat: better one extra row than none.
   */
  private async isRepeatSessionFailure(
    uploadId: string,
    sessionId: string | undefined
  ): Promise<boolean> {
    if (!sessionId) return false;
    try {
      const failed = await this.uploadModel.list({
        sessionId,
        status: 'failed',
        limit: 2,
      });
      return failed.some((u) => u.id !== uploadId);
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Recovery of crashed finalizes
  // ---------------------------------------------------------------------------

  /**
   * Re-run every `processing` upload whose lease expired (a crash
   * mid-finalize, or a row left by a pre-P1 crash). One at a time, so
   * recovery never runs several heavy finalizes at once. Returns the ids it
   * re-ran. Concurrent calls share the pass in progress.
   */
  recoverExpiredFinalizes(): Promise<string[]> {
    if (!this.recovering) {
      this.recovering = this.doRecover().finally(() => {
        this.recovering = null;
      });
    }
    return this.recovering;
  }

  private async doRecover(): Promise<string[]> {
    const rerun: string[] = [];
    let ids: string[];
    try {
      ids = await this.uploadModel.listExpiredProcessing(this.now());
    } catch (error) {
      coreWarn('Finalize recovery could not list expired uploads', {
        operation: 'broadcast-box:upload:recovery-list-error',
        error,
      });
      return rerun;
    }
    for (const id of ids) {
      if (this.inflight.has(id)) continue;
      try {
        const upload = await this.uploadModel.getById(id);
        if (!upload) continue;
        const owner = uuidv4();
        const now = this.now();
        if (!(await this.claimRow(id, owner, now))) continue; // someone else
        coreInfo('Re-running a finalize whose lease expired', {
          operation: 'broadcast-box:upload:recovery-rerun',
          uploadId: id,
        });
        rerun.push(id);
        const run = this.runFinalize(upload, owner);
        this.inflight.set(id, run);
        try {
          await run;
        } catch (error) {
          if (!(error instanceof CompleteElsewhere)) {
            coreWarn('Recovered finalize did not complete', {
              operation: 'broadcast-box:upload:recovery-failed',
              uploadId: id,
              code: error instanceof UploadHttpError ? error.code : undefined,
              error,
            });
          }
        } finally {
          if (this.inflight.get(id) === run) this.inflight.delete(id);
        }
      } catch (error) {
        coreWarn('Finalize recovery failed for an upload', {
          operation: 'broadcast-box:upload:recovery-error',
          uploadId: id,
          error,
        });
      }
    }
    return rerun;
  }

  /** Boot recovery after `bootDelayMs`, then a sweep every `intervalMs`. */
  startRecovery(
    intervalMs = RECOVERY_INTERVAL_MS,
    bootDelayMs = RECOVERY_BOOT_DELAY_MS
  ): void {
    this.stopRecovery();
    const run = () => {
      void this.recoverExpiredFinalizes().catch(() => {});
    };
    this.recoveryBootTimer = setTimeout(run, bootDelayMs);
    this.recoveryBootTimer.unref?.();
    this.recoveryTimer = setInterval(run, intervalMs);
    this.recoveryTimer.unref?.();
  }

  stopRecovery(): void {
    if (this.recoveryBootTimer) clearTimeout(this.recoveryBootTimer);
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.recoveryBootTimer = null;
    this.recoveryTimer = null;
  }

  /** Background-service stop hook (host shutdown). */
  stop(): void {
    this.stopRecovery();
  }

  /** Wait for every finalize running in this process (tests, shutdown). */
  async waitForIdle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight.values()]);
    }
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * Get upload job by ID
   */
  async getUpload(uploadId: string): Promise<UploadJob | null> {
    return this.uploadModel.getById(uploadId);
  }

  /**
   * Get upload by session ID
   */
  async getUploadBySessionId(sessionId: string): Promise<UploadJob | null> {
    return this.uploadModel.getBySessionId(sessionId);
  }

  /**
   * List uploads with filters
   */
  async listUploads(filters?: {
    sessionId?: string;
    deviceId?: string;
    status?: UploadStatus;
    limit?: number;
    offset?: number;
  }): Promise<UploadJob[]> {
    // The same wire shape as GET /:id: no lease owner, link state or
    // storage temp path.
    return (await this.uploadModel.list(filters)).map((u) =>
      withoutInternals(u)
    );
  }

  /**
   * Cleanup temporary upload files
   */
  private async cleanupUpload(uploadId: string): Promise<void> {
    try {
      const uploadDir = this.uploadDirFor(uploadId);
      await fs.rm(uploadDir, { recursive: true, force: true });
    } catch (error) {
      coreWarn('Failed to cleanup upload directory', {
        operation: 'broadcast-box:upload:cleanup-error',
        uploadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * A run that lost its lease found the upload completed by the other run:
 * the caller answers 200 with this location.
 */
export class CompleteElsewhere extends Error {
  constructor(readonly storageLocation: string) {
    super('Upload completed by another finalize run');
    this.name = 'CompleteElsewhere';
  }
}
