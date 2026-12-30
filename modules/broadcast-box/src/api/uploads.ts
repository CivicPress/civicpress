/**
 * Upload Management API Routes
 *
 * REST API endpoints for Broadcast Box file uploads.
 *
 * These are a device surface: the appliance pushes its own recording. The
 * router is mounted behind `deviceAuthMiddleware` (see registerBroadcastBoxRoutes),
 * so every handler can rely on `req.device` being the authenticated device.
 * Each handler additionally enforces resource ownership — a device may only
 * create/upload/finalize/read uploads for a session it owns — by passing its
 * device id down to the UploadProcessor (which knows each upload's owner).
 */

import { Router, Response } from 'express';
import { body, param, query, validationResult } from 'express-validator';
import type { Logger } from '@civicpress/core';
import multer from 'multer';
import {
  parseChunkSha256Header,
  type UploadProcessor,
} from '../services/upload-processor.js';
import type { CreateUploadRequest, UploadStatus } from '../types/index.js';
import type { DeviceAuthenticatedRequest } from '../middleware/device-auth.js';
import {
  UploadHttpError,
  POLL_RETRY_AFTER_SECONDS,
  retryableUploadError,
} from '../services/upload-errors.js';

/** True when the request carries `Prefer: respond-async` (RFC 7240). */
export function prefersAsync(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  return raw
    .split(',')
    .some((p) => p.split(';')[0].trim().toLowerCase() === 'respond-async');
}

/**
 * Answer an upload-path error (P1 contract: `{ success:false, error:{
 * message, code, retryAfter?, ... } }` plus a `Retry-After` header when
 * retryable). Known failures carry their status; a legacy plain Error is
 * mapped by its message as before; ENOSPC / transient errno become 507 / 503;
 * only an unclassified error is 500.
 */
function sendUploadError(
  res: Response,
  error: unknown,
  fallbackMessage: string
): Response {
  let e: UploadHttpError;
  if (error instanceof UploadHttpError) {
    e = error;
  } else {
    const message = error instanceof Error ? error.message : fallbackMessage;
    if (message.startsWith('Forbidden')) {
      e = new UploadHttpError(403, 'ERR_FORBIDDEN', message);
    } else if (message.includes('not found')) {
      e = new UploadHttpError(404, 'ERR_UPLOAD_NOT_FOUND', message);
    } else {
      e = retryableUploadError(error);
    }
  }
  if (e.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(e.retryAfterSeconds));
  }
  return res.status(e.httpStatus).json({
    success: false,
    error: {
      ...e.details,
      message:
        e.httpStatus === 500 && !(error instanceof Error)
          ? fallbackMessage
          : e.message,
      code: e.code,
      ...(e.retryAfterSeconds !== undefined
        ? { retryAfter: e.retryAfterSeconds }
        : {}),
    },
  });
}

// Configure multer for chunk uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB per chunk
  },
});

export function createUploadsRouter(
  uploadProcessor: UploadProcessor,
  logger: Logger
): Router {
  const router = Router();

  /**
   * POST /api/v1/broadcast-box/uploads
   * Create a new upload job
   */
  router.post(
    '/',
    [
      body('sessionId').isUUID().withMessage('Session ID must be a valid UUID'),
      body('fileName')
        .isString()
        .notEmpty()
        .isLength({ max: 255 })
        // FA-BB-003: a plain basename only — it becomes a disk path server-side.
        .custom(
          (value: string) =>
            !/[/\\\0]/.test(value) && value !== '.' && value !== '..'
        )
        .withMessage('File name must be a plain file name'),
      body('fileSize')
        .isInt({ min: 1 })
        .withMessage('File size must be a positive integer'),
      body('fileHash')
        .isString()
        .notEmpty()
        .withMessage('File hash is required'),
      body('mimeType')
        .isString()
        .notEmpty()
        .withMessage('MIME type is required'),
      body('recovered')
        .optional()
        .isBoolean({ strict: true })
        .withMessage('recovered must be a boolean'),
    ],
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Validation failed',
              details: errors.array(),
            },
          });
        }

        const request: CreateUploadRequest = {
          sessionId: req.body.sessionId,
          fileName: req.body.fileName,
          fileSize: req.body.fileSize,
          fileHash: req.body.fileHash,
          mimeType: req.body.mimeType,
          ...(req.body.recovered === true ? { recovered: true } : {}),
          // P2 contract section 2: optional declared layout, validated
          // (400 ERR_CHUNK_LAYOUT) by the processor.
          ...(req.body.chunkSize !== undefined
            ? { chunkSize: req.body.chunkSize }
            : {}),
          ...(req.body.totalChunks !== undefined
            ? { totalChunks: req.body.totalChunks }
            : {}),
        };

        // Authorization: the device may only create an upload for a session it
        // owns (enforced inside createUpload via the authenticated device id).
        // Idempotent per recording (P1 contract section 2): an upload of the
        // same device/session/hash is returned with 200 instead of a new row.
        const { upload, created } = await uploadProcessor.createOrResumeUpload(
          request,
          req.device!.deviceId
        );

        res.status(created ? 201 : 200).json({
          success: true,
          upload,
          uploadUrl: `/api/v1/broadcast-box/uploads/${upload.id}/chunks`,
        });
      } catch (error) {
        logger.error('Error creating upload', {
          operation: 'broadcast-box:api:uploads:create',
          error,
        });
        sendUploadError(res, error, 'Failed to create upload');
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/uploads/:id/chunks
   * Upload a chunk
   */
  router.post(
    '/:id/chunks',
    // multer MUST run before the body validators — it parses the multipart form,
    // so `chunkNumber` (a text field) isn't on req.body until after this.
    upload.single('chunk'),
    [
      param('id').isUUID().withMessage('Upload ID must be a valid UUID'),
      body('chunkNumber')
        .isInt({ min: 0 })
        .withMessage('Chunk number must be a non-negative integer'),
    ],
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Validation failed',
              details: errors.array(),
            },
          });
        }

        if (!req.file) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Chunk file is required',
            },
          });
        }

        const chunkNumber = parseInt(req.body.chunkNumber);
        const chunk = req.file.buffer;

        // P2 contract section 1: optional per-chunk digest. Malformed -> 400
        // ERR_CHUNK_HASH_INVALID here; a mismatch is 422
        // ERR_CHUNK_HASH_MISMATCH from the processor, before any write.
        const sha256 = parseChunkSha256Header(req.headers['x-chunk-sha256']);

        // Authorization: the device may only upload to its own upload job.
        const result = await uploadProcessor.processChunk(
          req.params.id,
          chunk,
          chunkNumber,
          req.device!.deviceId,
          sha256 !== undefined ? { sha256 } : {}
        );

        res.json({
          success: true,
          message:
            result && result.unchanged
              ? 'Chunk already received'
              : 'Chunk uploaded successfully',
        });
      } catch (error) {
        logger.error('Error uploading chunk', {
          operation: 'broadcast-box:api:uploads:chunk',
          uploadId: req.params.id,
          error,
        });
        sendUploadError(res, error, 'Failed to upload chunk');
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/uploads/:id/finalize
   * Finalize upload (combine chunks and store)
   */
  router.post(
    '/:id/finalize',
    [param('id').isUUID().withMessage('Upload ID must be a valid UUID')],
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Validation failed',
              details: errors.array(),
            },
          });
        }

        // Authorization: the device may only finalize its own upload job.
        // `Prefer: respond-async` (new devices): claim, answer 202 and run in
        // the background; the device polls GET. Without it: synchronous as
        // before. Either way a `complete` upload answers 200 + its location.
        const wantsAsync = prefersAsync(req.headers.prefer);
        const answer = await uploadProcessor.requestFinalize(
          req.params.id,
          req.device!.deviceId,
          { async: wantsAsync }
        );

        if (answer.state === 'processing') {
          res.setHeader('Retry-After', String(POLL_RETRY_AFTER_SECONDS));
          res.setHeader('Preference-Applied', 'respond-async');
          return res.status(202).json({
            success: true,
            status: 'processing',
            pollUrl: `/api/v1/broadcast-box/uploads/${req.params.id}`,
          });
        }

        res.json({
          success: true,
          storageLocation: answer.storageLocation,
          message: 'Upload finalized successfully',
        });
      } catch (error) {
        // The Error itself (not just its message): the logger expands it to
        // name/message/code, so an ENOSPC is visible as such.
        logger.error('Error finalizing upload', {
          operation: 'broadcast-box:api:uploads:finalize',
          uploadId: req.params.id,
          error,
        });
        sendUploadError(res, error, 'Failed to finalize upload');
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/uploads/:id
   * Get upload status
   */
  router.get(
    '/:id',
    [param('id').isUUID().withMessage('Upload ID must be a valid UUID')],
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Validation failed',
              details: errors.array(),
            },
          });
        }

        // With the resume fields (P1 contract section 3): receivedChunks,
        // totalChunks, storageLocation, lastError.
        const upload = await uploadProcessor.getUploadView(req.params.id);

        if (!upload) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Upload not found',
            },
          });
        }

        // Authorization: a device may only read its own upload job.
        if (upload.deviceId !== req.device!.deviceId) {
          return res.status(403).json({
            success: false,
            error: {
              message: 'Forbidden: device does not own this upload',
            },
          });
        }

        res.json({
          success: true,
          upload,
        });
      } catch (error) {
        logger.error('Error getting upload', {
          operation: 'broadcast-box:api:uploads:get',
          uploadId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to get upload',
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/uploads
   * List uploads (scoped to the authenticated device)
   */
  router.get(
    '/',
    [
      query('sessionId').optional().isUUID(),
      query('status').optional().isString(),
      query('limit').optional().isInt({ min: 1, max: 100 }),
      query('offset').optional().isInt({ min: 0 }),
    ],
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Validation failed',
              details: errors.array(),
            },
          });
        }

        const filters = {
          sessionId: req.query.sessionId as string | undefined,
          // A device only ever sees its own uploads: the authenticated device
          // scopes the list, so any client-supplied deviceId filter is ignored.
          deviceId: req.device!.deviceId,
          status:
            (req.query.status as UploadStatus | undefined) &&
            [
              'pending',
              'uploading',
              'processing',
              'complete',
              'failed',
            ].includes(req.query.status as string)
              ? (req.query.status as UploadStatus)
              : undefined,
          limit: req.query.limit
            ? parseInt(req.query.limit as string)
            : undefined,
          offset: req.query.offset
            ? parseInt(req.query.offset as string)
            : undefined,
        };

        const uploads = await uploadProcessor.listUploads(filters);

        res.json({
          success: true,
          uploads,
        });
      } catch (error) {
        logger.error('Error listing uploads', {
          operation: 'broadcast-box:api:uploads:list',
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to list uploads',
          },
        });
      }
    }
  );

  return router;
}
