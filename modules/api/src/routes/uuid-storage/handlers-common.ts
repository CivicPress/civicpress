import multer from 'multer';
import {
  CloudUuidStorageService,
  StorageConfigManager,
  initializeStorageService,
} from '@civicpress/storage';
import { CentralConfigManager, userCan } from '@civicpress/core';
import { canSeeUnpublished } from '../../services/records-service/visibility.js';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { AuthenticatedRequest } from '../../middleware/auth.js';
import { logApiError } from '../../utils/api-logger.js';

/**
 * Decision returned by {@link checkFileAccess}. `ok:true` means serve; otherwise
 * `status`/`code`/`message` describe the deny response to send.
 */
export interface StorageAccessDecision {
  ok: boolean;
  status?: number;
  code?: string;
  message?: string;
  required?: string;
  /**
   * Refuse with the SAME response as a missing file, so the answer does not
   * tell the caller that an unpublished record owns it.
   */
  notFound?: boolean;
}

/**
 * The single three-tier storage access gate (FA-STOR-002). Consulted by every
 * read surface — file download, file `/info`, and folder listing — so the access
 * model can't drift between handlers (the check used to be hand-copied in three
 * places and only the download path was ever tightened).
 *
 *   public        → open to everyone, including anonymous callers
 *   authenticated → any logged-in user holding `storage:download`
 *   private / *   → `storage:read_private`, a permission NOT granted to the
 *                   default `public` role or to `clerk` (admin-only by default).
 *
 * Unknown/missing access levels fall through to the private tier — fail closed.
 */
export async function checkFileAccess(
  folderAccess: string | undefined,
  user: AuthenticatedRequest['user']
): Promise<StorageAccessDecision> {
  const access = folderAccess ?? 'private';

  if (access === 'public') {
    return { ok: true };
  }

  if (!user) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHENTICATED',
      message: 'Authentication required',
    };
  }

  // 'authenticated' keeps the historical storage:download requirement (so
  // clerks/citizens keep permit access); anything else — private or an
  // unrecognized level — demands the stronger confidential permission.
  const required =
    access === 'authenticated' ? 'storage:download' : 'storage:read_private';
  const allowed = await userCan(user, required, { action: 'view' });
  if (!allowed) {
    return {
      ok: false,
      status: 403,
      code: 'INSUFFICIENT_PERMISSIONS',
      message:
        required === 'storage:read_private'
          ? 'Permission denied: confidential storage requires storage:read_private'
          : 'Permission denied: Cannot access storage resource',
      required,
    };
  }
  return { ok: true };
}

/**
 * Folders whose files are site assets rather than record files: map icons,
 * referenced by geography layers (GeographyMap), which are not records. A
 * clerk who also drops such an icon into a draft must not take it off every
 * public map until the draft is published, so the record lookup is skipped
 * and the folder tier alone decides.
 */
const SITE_ASSET_FOLDERS: ReadonlySet<string> = new Set(['icons']);

/**
 * Folders that exist only to hold record artifacts: the BroadcastBox public
 * video (`recordings`), the rendered transcript (`transcripts`), meeting
 * materials (`sessions`) and editor attachments (`attachments`). Only staff
 * upload there, and a file no record references yet — the moment between
 * upload and link, a superseded transcript, a rejected redaction, an
 * attachment taken off a draft — still holds unpublished record content.
 *
 * So a file there that no record references is served only to callers who
 * may see unpublished records (`records:view_unpublished`), whatever the
 * folder tier says: not to guests (even when an old storage.yml still marks
 * the folder `public`) and not to a free self-registered `public` account
 * whose storage:download satisfies the `authenticated` tier. The same set
 * gates folder LISTING (listing-handlers.ts), which is what hands out the ids.
 */
export const RECORD_FILE_FOLDERS: ReadonlySet<string> = new Set([
  'recordings',
  'transcripts',
  'sessions',
  'attachments',
]);

/**
 * The read gate for a SINGLE file (download + `/info`), layered on top of
 * {@link checkFileAccess}.
 *
 * Maintainer decision S4 (2026-12-28): nothing that belongs to a record — the
 * video, the transcript, the attachments, any other file — is reachable by
 * guests before the record is public. "Public" is the record status list
 * (CentralConfigManager.getPublicRecordStatuses(): published, archived and
 * expired by default), the same list the record routes use. This replaces the
 * earlier "A/V is public regardless" rule.
 *
 * So, for the `public` and `authenticated` tiers, the records index decides
 * first (RecordStore.fileRecordVisibility):
 *   - 'public' (a public record references the file) → served to everyone,
 *     without the bytes moving between folders when the record goes live;
 *   - 'unpublished' (only records that are not public yet reference it) →
 *     served only to callers who may see unpublished records
 *     (`records:view_unpublished`, as on the record routes) and whom the
 *     folder tier admits. Everyone else — a guest, a bad token, a
 *     self-registered `public` account — gets the same 404 as a missing file,
 *     as the record routes answer for a draft, so the answer does not reveal
 *     that an unpublished record owns the file;
 *   - 'none' → the folder tier decides, except in a record-file folder
 *     (RECORD_FILE_FOLDERS), where it is served only to callers with
 *     `records:view_unpublished`: a guest gets the 401 of the authenticated
 *     tier, a signed-in account without the permission the 404.
 * This holds whatever an instance's storage.yml says about those folders.
 *
 * Deliberately narrow where it can turn a deny into a serve:
 *   - `private` (and any unrecognized level, which falls through to private)
 *     is never opened by publishing a record — `recordings_raw` holds
 *     unredacted closed-session A/V and attaching it to a published record
 *     must not expose it (FA-BB-002). The lookup is not even consulted.
 *   - NEVER used for folder listing: enumeration stays authenticated
 *     (FA-STOR-001), so this cannot become a way to walk a folder.
 *   - Fails CLOSED: if the lookup throws, nothing is served on its account —
 *     503 where the folder tier would have served, the folder's own deny
 *     otherwise.
 */
export async function checkFileReadAccess(
  folder: { name: string; access: string | undefined },
  fileId: string,
  req: AuthenticatedRequest
): Promise<StorageAccessDecision> {
  const tier = folder.access ?? 'private';
  const user = req.user;
  const decision = await checkFileAccess(tier, user);

  if (tier !== 'public' && tier !== 'authenticated') return decision;
  if (SITE_ASSET_FOLDERS.has(folder.name)) return decision;
  // Staff who review drafts, admitted by the folder: no lookup needed.
  if (decision.ok && (await canSeeUnpublished(user))) return decision;

  let visibility: 'public' | 'unpublished' | 'none';
  try {
    const civicPress = req.context?.civicPress || req.civicPress;
    const db = civicPress?.getDatabaseService?.();
    if (!db) throw new Error('records index unavailable');
    visibility = await db.fileRecordVisibility(
      fileId,
      CentralConfigManager.getPublicRecordStatuses()
    );
  } catch (error: unknown) {
    // Fail closed — an unreachable index must not open a file up. Not a 401
    // when the folder would have served: the caller did nothing wrong.
    logApiError('file_record_visibility', error, req, { file_id: fileId });
    return decision.ok
      ? {
          ok: false,
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          message: 'File access could not be checked; try again',
        }
      : decision;
  }

  if (visibility === 'public') return { ok: true };
  if (visibility === 'unpublished') {
    // A reviewer the folder tier refused keeps that tier's own answer.
    if (await canSeeUnpublished(user)) return decision;
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      message: 'File not found',
      notFound: true,
    };
  }
  if (RECORD_FILE_FOLDERS.has(folder.name)) {
    // Reviewers the folder admits returned above, before the lookup.
    const signedIn = await checkFileAccess('authenticated', user);
    if (!signedIn.ok) return signedIn;
    if (!decision.ok) return decision;
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      message: 'File not found',
      notFound: true,
    };
  }
  return decision;
}

// FA-API-016: buffer uploads in a temp DIR, not in the heap. memoryStorage held
// each in-flight upload (≤100 MB single, ≤50×100 MB batch) entirely in memory,
// so a few concurrent uploads could exhaust the Node heap. diskStorage spills to
// os.tmpdir(); handlers stream the temp file into storage and unlink it after.
const uploadTmpDir =
  process.env.CIVIC_UPLOAD_TMP_DIR ||
  path.join(os.tmpdir(), 'civicpress-uploads');
try {
  fs.mkdirSync(uploadTmpDir, { recursive: true });
} catch {
  // best-effort; multer surfaces a clear error if the dir is unusable
}

// Configure multer for file uploads
export const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadTmpDir),
  }),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB default limit
  },
  fileFilter: (req, file, cb) => {
    // Enhanced file type validation for Office documents and other file types
    const allowedExtensions = [
      'jpeg',
      'jpg',
      'png',
      'gif',
      'pdf',
      'doc',
      'docx',
      'txt',
      'md',
      'mp4',
      'webm',
      'mp3',
      'wav',
      'rtf',
      'epub',
      'xls',
      'xlsx',
      'ppt',
      'pptx',
      'geojson',
      'kml',
      'gpx',
      'shp',
      'json',
      'xml',
      'csv',
    ];

    const allowedMimeTypes = [
      'image/jpeg',
      'image/jpg',
      'image/png',
      'image/gif',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
      'text/markdown',
      'text/rtf',
      'video/mp4',
      'video/webm',
      'audio/mpeg',
      'audio/wav',
      'application/epub+zip',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/geo+json',
      'application/vnd.google-earth.kml+xml',
      'application/json',
      'application/xml',
      'text/csv',
    ];

    const fileExtension = path
      .extname(file.originalname)
      .toLowerCase()
      .replace('.', '');
    const hasValidExtension = allowedExtensions.includes(fileExtension);
    const hasValidMimeType = allowedMimeTypes.includes(file.mimetype);

    // Allow if either extension or MIME type is valid (more flexible)
    if (hasValidExtension || hasValidMimeType) {
      return cb(null, true);
    } else {
      cb(new Error(`Invalid file type: ${file.mimetype} (${fileExtension})`));
    }
  },
});

/**
 * Get storage service from DI container
 *
 * This helper function retrieves the storage service from the DI container
 * and ensures it's properly initialized. This follows Pattern 2 (Service Registration)
 * from the Module Integration Guide.
 *
 * @param req - Authenticated request with CivicPress instance
 * @returns Storage service instance
 * @throws Error if CivicPress instance or storage service is not available
 */
export async function getStorageService(
  req: AuthenticatedRequest
): Promise<CloudUuidStorageService> {
  // Get CivicPress instance from request context
  const civicPress = req.context?.civicPress || req.civicPress;
  if (!civicPress) {
    throw new Error('CivicPress instance not available');
  }

  // Get storage service from DI container
  // Using Pattern 2 (Service Registration) from Module Integration Guide
  let storageService: CloudUuidStorageService;
  try {
    // Note: getService supports generics but TypeScript may not infer correctly
    // Using type assertion for now
    storageService = civicPress.getService(
      'storage'
    ) as CloudUuidStorageService;
    if (!storageService) {
      throw new Error('Storage service resolved but is null/undefined');
    }
  } catch (error: unknown) {
    const errorName = error instanceof Error ? error.name : undefined;
    const errorCtorName =
      error instanceof Error ? error.constructor?.name : undefined;
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (
      errorName === 'ServiceNotFoundError' ||
      errorCtorName === 'ServiceNotFoundError'
    ) {
      throw new Error(
        `Storage service not found in DI container. This usually means the storage module was not registered during initialization. Original error: ${errorMessage}`
      );
    }

    throw new Error(
      `Storage service not available. Storage module may not be registered in DI container. Original error: ${errorMessage}`
    );
  }

  // Ensure storage service is initialized (handles async config loading)
  await initializeStorageService(storageService);

  return storageService;
}

/**
 * Get storage config manager from DI container
 *
 * @param req - Authenticated request with CivicPress instance
 * @returns Storage config manager instance
 * @throws Error if CivicPress instance or config manager is not available
 */
export function getStorageConfigManager(
  req: AuthenticatedRequest
): StorageConfigManager {
  // Get CivicPress instance from request context
  const civicPress = req.context?.civicPress || req.civicPress;
  if (!civicPress) {
    throw new Error('CivicPress instance not available');
  }

  // Get storage config manager from DI container
  // Using Pattern 2 (Service Registration) from Module Integration Guide
  try {
    // Note: getService supports generics but TypeScript may not infer correctly
    // Using type assertion for now
    return civicPress.getService(
      'storageConfigManager'
    ) as StorageConfigManager;
  } catch {
    throw new Error(
      'Storage config manager not available. Storage module may not be registered in DI container.'
    );
  }
}
