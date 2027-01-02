/**
 * Session Management API Routes
 *
 * REST API endpoints for Broadcast Box session control
 */

import { Router, Response, Request } from 'express';
import { body, param, query, validationResult } from 'express-validator';
import type { Logger } from '@civicpress/core';

// Type for authenticated requests
interface AuthenticatedRequest extends Request {
  user?: {
    id: number;
    username: string;
    role: string;
  };
}

import {
  SessionLostOnDeviceError,
  SourceMissingError,
  SwitchRefusedError,
  PublishRefusedError,
  VisibilityNotConfirmedError,
  cleanSourceOverride,
  type SessionController,
} from '../services/session-controller.js';
import type { StartSessionRequest, SessionStatus } from '../types/index.js';
import { requirePermission } from '../middleware/require-permission.js';

/**
 * 409 body for a start the device refused because the chosen camera or
 * microphone is not connected: the device's {missing, available}, and the
 * record a retry with `sourceOverride` starts into.
 */
function sourceMissingBody(error: SourceMissingError) {
  return {
    success: false,
    error: {
      code: error.code,
      message: error.message,
      details: error.details,
      ...(error.civicpressSessionId
        ? { civicpressSessionId: error.civicpressSessionId }
        : {}),
    },
  };
}

export function createSessionsRouter(
  sessionController: SessionController,
  logger: Logger
): Router {
  const router = Router();

  /**
   * POST /api/v1/broadcast-box/sessions
   * Start recording into an existing CivicPress `session` record — published,
   * or a draft never published (the agenda written before the meeting). 409
   * when the device is busy or offline, or the record is being recorded,
   * already has a recording, or has a final status; 400 for another type.
   */
  router.post(
    '/',
    [
      body('deviceId').isUUID().withMessage('Device ID must be a valid UUID'),
      body('civicpressSessionId')
        .isString()
        .notEmpty()
        .withMessage('CivicPress session ID is required'),
      body('metadata').optional().isObject(),
      body('metadata.videoSource').optional().isString(),
      body('metadata.audioSource').optional().isString(),
      body('metadata.quality').optional().isString(),
      body('metadata.pip').optional().isObject(),
      body('sourceOverride').optional().isObject(),
    ],
    requirePermission('broadcast-box:sessions:create', logger),
    async (req: AuthenticatedRequest, res: Response) => {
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

        const { sourceOverride: _ignored, ...metadata } =
          req.body.metadata || {};
        const sourceOverride = cleanSourceOverride(req.body.sourceOverride);
        const request: StartSessionRequest = {
          deviceId: req.body.deviceId,
          civicpressSessionId: req.body.civicpressSessionId,
          metadata: {
            ...metadata,
            ...(sourceOverride ? { sourceOverride } : {}),
          },
        };

        // An operator records into a record that has no recording yet:
        // recording again would replace the one it has.
        const session = await sessionController.startSession(request, {
          refuseIfRecorded: true,
        });

        res.status(201).json({
          success: true,
          session,
        });
      } catch (error) {
        logger.error('Error starting session', {
          operation: 'broadcast-box:api:sessions:start',
          error: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof SourceMissingError) {
          return res.status(409).json(sourceMissingBody(error));
        }

        const msg = error instanceof Error ? error.message : '';
        const statusCode = msg.includes('not found')
          ? 404
          : msg.includes('is not a session record')
            ? 400
            : [
                  'not active',
                  'not connected',
                  'already recording',
                  'already being recorded',
                  'already has a recording',
                  'cannot be recorded',
                ].some((m) => msg.includes(m))
              ? 409
              : 500;

        res.status(statusCode).json({
          success: false,
          error: {
            message:
              error instanceof Error
                ? error.message
                : 'Failed to start session',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/sessions/quick-start
   * Create-on-demand: draft a `session` record then start recording against it.
   * Optionally attach to a `meeting` (meetingId) so the meeting owns the recording.
   */
  router.post(
    '/quick-start',
    [
      body('deviceId').isUUID().withMessage('Device ID must be a valid UUID'),
      body('title').optional().isString(),
      body('meetingId').optional().isString(),
      body('sourceOverride').optional().isObject(),
    ],
    requirePermission('broadcast-box:sessions:create', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: { message: 'Validation failed', details: errors.array() },
          });
        }
        const result = await sessionController.quickStartSession({
          deviceId: req.body.deviceId,
          title: req.body.title,
          meetingId: req.body.meetingId,
          user: req.user,
          sourceOverride: cleanSourceOverride(req.body.sourceOverride),
        });
        res.status(201).json({ success: true, ...result });
      } catch (error) {
        logger.error('Error quick-starting session', {
          operation: 'broadcast-box:api:sessions:quick-start',
          error: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof SourceMissingError) {
          return res.status(409).json(sourceMissingBody(error));
        }
        const msg = error instanceof Error ? error.message : '';
        const statusCode =
          msg.includes('not connected') || msg.includes('already recording')
            ? 409
            : msg.includes('not found')
              ? 404
              : 500;
        // The draft the failed start already made, so a retry goes into it.
        const draftId = (error as { civicpressSessionId?: unknown } | null)
          ?.civicpressSessionId;
        res.status(statusCode).json({
          success: false,
          error: {
            message: msg || 'Failed to quick-start session',
            ...(typeof draftId === 'string'
              ? { civicpressSessionId: draftId }
              : {}),
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/sessions/by-meeting/:meetingId
   * The session recordings that belong to a meeting (the meeting↔session model).
   */
  router.get(
    '/by-meeting/:meetingId',
    [param('meetingId').isString().notEmpty()],
    requirePermission('broadcast-box:sessions:view', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const sessions = await sessionController.getSessionsForMeeting(
          req.params.meetingId
        );
        res.json({ success: true, meetingId: req.params.meetingId, sessions });
      } catch (error) {
        logger.error('Error listing meeting sessions', {
          operation: 'broadcast-box:api:sessions:by-meeting',
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message:
              error instanceof Error
                ? error.message
                : 'Failed to list meeting sessions',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/sessions/:id/stop
   * Stop a recording session
   */
  router.post(
    '/:id/stop',
    [param('id').isUUID().withMessage('Session ID must be a valid UUID')],
    requirePermission('broadcast-box:sessions:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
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

        const session = await sessionController.stopSession(req.params.id);

        res.json({
          success: true,
          session,
        });
      } catch (error) {
        logger.error('Error stopping session', {
          operation: 'broadcast-box:api:sessions:stop',
          sessionId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });

        const statusCode =
          error instanceof Error && error.message.includes('not found')
            ? 404
            : error instanceof Error && error.message.includes('not recording')
              ? 409
              : 500;

        res.status(statusCode).json({
          success: false,
          error: {
            message:
              error instanceof Error ? error.message : 'Failed to stop session',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/sessions/:id/visibility
   * Switch a recording session between public and in-camera. Succeeds only
   * once the device has confirmed the change. 502 otherwise: the visibility is
   * unchanged, and the time of an unconfirmed switch to in camera is kept.
   * Optional: `record_private` (closing; only `true` records the closed part),
   * `after_seq` (return; the switch number the page shows) and
   * `source_override` (return; inputs chosen after a refusal). 409 with a code
   * and details when a return is refused; the session stays closed.
   */
  router.post(
    '/:id/visibility',
    [
      param('id').isUUID().withMessage('Session ID must be a valid UUID'),
      body('visibility')
        .isIn(['public', 'in_camera'])
        .withMessage("visibility must be 'public' or 'in_camera'"),
      // A closing is never refused for what comes with it.
      body('after_seq')
        .if(body('visibility').equals('public'))
        .optional({ nullable: true })
        .isInt({ min: 0 })
        .toInt()
        .withMessage('after_seq must be a whole number'),
    ],
    requirePermission('broadcast-box:sessions:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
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

        const session = await sessionController.setSessionVisibility(
          req.params.id,
          req.body.visibility,
          req.user?.id,
          req.body.visibility === 'in_camera'
            ? { recordPrivate: req.body.record_private === true }
            : {
                afterSeq: req.body.after_seq ?? undefined,
                sourceOverride: cleanSourceOverride(req.body.source_override),
              }
        );

        // P2 section 5: the device is restarting and holds the recording;
        // the switch is applied when the recording resumes.
        const pendingResume =
          session?.metadata?.visibilityPendingResume?.visibility ===
          req.body.visibility;
        res.json({
          success: true,
          session,
          ...(pendingResume ? { pendingResume: true } : {}),
        });
      } catch (error) {
        logger.error('Error changing session visibility', {
          operation: 'broadcast-box:api:sessions:visibility',
          sessionId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });

        // Refused, and still closed.
        if (
          error instanceof SwitchRefusedError ||
          error instanceof SourceMissingError
        ) {
          return res.status(409).json({
            success: false,
            error: {
              code: error.code,
              message: error.message,
              details: error.details ?? null,
            },
          });
        }

        // The device has lost the session: it is now `failed`, and the client
        // must stop offering controls for it (a retry cannot succeed).
        if (error instanceof SessionLostOnDeviceError) {
          return res.status(409).json({
            success: false,
            error: {
              code: 'SESSION_LOST_ON_DEVICE',
              message: error.message,
            },
          });
        }

        const statusCode =
          error instanceof VisibilityNotConfirmedError
            ? 502
            : error instanceof Error && error.message.includes('not found')
              ? 404
              : error instanceof Error &&
                  error.message.includes('not recording')
                ? 409
                : 500;

        res.status(statusCode).json({
          success: false,
          error: {
            message:
              error instanceof Error
                ? error.message
                : 'Failed to change session visibility',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/sessions/:id/abandon
   * The operator gives up on a stopped session whose recording never arrived
   * (P0 contract section 7): it becomes `failed`; no file is deleted and a
   * recording that still arrives is kept. 409 unless the session is
   * stopping / encoding / uploading.
   */
  router.post(
    '/:id/abandon',
    [param('id').isUUID().withMessage('Session ID must be a valid UUID')],
    requirePermission('broadcast-box:sessions:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: { message: 'Validation failed', details: errors.array() },
          });
        }
        const session = await sessionController.abandonSession(
          req.params.id,
          req.user?.username ?? 'unknown'
        );
        res.json({ success: true, session });
      } catch (error) {
        logger.error('Error abandoning session', {
          operation: 'broadcast-box:api:sessions:abandon',
          sessionId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        const message = error instanceof Error ? error.message : '';
        const statusCode = message.includes('not found')
          ? 404
          : message.includes('cannot be abandoned')
            ? 409
            : 500;
        res.status(statusCode).json({
          success: false,
          error: { message: message || 'Failed to abandon session' },
        });
      }
    }
  );

  /**
   * DELETE /api/v1/broadcast-box/sessions/:id
   * Delete a broadcast session (removes from list)
   */
  router.delete(
    '/:id',
    [param('id').isUUID().withMessage('Session ID must be a valid UUID')],
    requirePermission('broadcast-box:sessions:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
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

        await sessionController.deleteSession(req.params.id);

        res.status(200).json({
          success: true,
        });
      } catch (error) {
        logger.error('Error deleting session', {
          operation: 'broadcast-box:api:sessions:delete',
          sessionId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });

        const statusCode =
          error instanceof Error && error.message.includes('not found')
            ? 404
            : 500;

        res.status(statusCode).json({
          success: false,
          error: {
            message:
              error instanceof Error
                ? error.message
                : 'Failed to delete session',
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/sessions/:id
   * Get session details
   */
  router.get(
    '/:id',
    [param('id').isUUID().withMessage('Session ID must be a valid UUID')],
    requirePermission('broadcast-box:sessions:view', logger),
    async (req: AuthenticatedRequest, res: Response) => {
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

        const session = await sessionController.getSession(req.params.id);

        if (!session) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Session not found',
            },
          });
        }

        // TODO: Add upload information
        res.json({
          success: true,
          session,
        });
      } catch (error) {
        logger.error('Error getting session', {
          operation: 'broadcast-box:api:sessions:get',
          sessionId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to get session',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/sessions/records/:recordId/redaction
   * Manual redaction override (FA-BB-002 G) for a CivicPress `session` RECORD
   * stuck `awaiting_visibility` (manifest lost / attempts exhausted).
   * Gated on `storage:manage` — the same authority that governs storage
   * configuration. Actions:
   *   - retry           → re-queue the redaction (attempts reset)
   *   - publish_public  → operator vouches for the time nobody declared;
   *                       declared closed segments stay hidden. 409 with a
   *                       code (PublishRefusal) when it cannot be done.
   * Publishing always flows through the worker's verified path.
   */
  router.post(
    '/records/:recordId/redaction',
    [
      param('recordId').isString().notEmpty(),
      body('action')
        .isIn(['retry', 'publish_public'])
        .withMessage("action must be 'retry' or 'publish_public'"),
    ],
    requirePermission('storage:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: { message: 'Validation failed', details: errors.array() },
          });
        }

        const capture = await sessionController.overrideRedaction(
          req.params.recordId,
          req.body.action,
          req.user?.username ?? 'unknown'
        );

        res.json({ success: true, capture });
      } catch (error) {
        logger.error('Error applying redaction override', {
          operation: 'broadcast-box:api:sessions:redaction-override',
          recordId: req.params.recordId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof PublishRefusedError) {
          return res.status(409).json({
            success: false,
            error: { code: error.code, message: error.message },
          });
        }
        const statusCode =
          error instanceof Error && error.message.includes('not found')
            ? 404
            : error instanceof Error && error.message.includes('no captured')
              ? 409
              : 500;
        res.status(statusCode).json({
          success: false,
          error: {
            message:
              error instanceof Error
                ? error.message
                : 'Failed to apply redaction override',
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/sessions/records/:recordId/media-jobs
   * P1-C: the record's redaction/transcription job states (state and
   * counters only), so staff can see a transcription that needs attention.
   * Gated like the override. 503 without the media-job queue.
   */
  router.get(
    '/records/:recordId/media-jobs',
    [param('recordId').isString().notEmpty()],
    requirePermission('storage:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const jobs = await sessionController.getMediaJobStates(
          req.params.recordId
        );
        if (jobs === null) {
          return res.status(503).json({
            success: false,
            error: {
              message: 'Media-job queue unavailable',
              code: 'ERR_TRANSIENT',
            },
          });
        }
        res.json({ success: true, data: { jobs } });
      } catch (error) {
        logger.error('Error reading media jobs', {
          operation: 'broadcast-box:api:sessions:media-jobs',
          recordId: req.params.recordId,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: { message: 'Failed to read media jobs' },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/sessions/records/:recordId/transcription
   * P1-C: staff Retry for a transcription that ran out of automatic attempts
   * (job `needs_attention`): a fresh attempt budget. `{ action: 'retry' }`.
   * 409 when the job is not in needs_attention, 404 for an unknown record.
   */
  router.post(
    '/records/:recordId/transcription',
    [
      param('recordId').isString().notEmpty(),
      body('action').isIn(['retry']).withMessage("action must be 'retry'"),
    ],
    requirePermission('storage:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          error: { message: 'Validation failed', details: errors.array() },
        });
      }
      try {
        const rearmed = await sessionController.retryTranscription(
          req.params.recordId,
          req.user?.username ?? 'unknown'
        );
        res.json({ success: true, data: { rearmed } });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const statusCode = message.includes('not found')
          ? 404
          : message.includes('not retryable')
            ? 409
            : message.includes('unavailable')
              ? 503
              : 500;
        if (statusCode === 500) {
          logger.error('Error retrying transcription', {
            operation: 'broadcast-box:api:sessions:transcription-retry',
            recordId: req.params.recordId,
            error: message,
          });
        }
        res.status(statusCode).json({
          success: false,
          error: {
            message:
              statusCode === 500
                ? 'Failed to retry the transcription'
                : message,
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/sessions
   * List sessions with filters
   */
  router.get(
    '/',
    [
      query('deviceId').optional().isUUID(),
      query('civicpressSessionId').optional().isString(),
      query('status').optional().isString(),
      query('limit').optional().isInt({ min: 1, max: 100 }),
      query('offset').optional().isInt({ min: 0 }),
    ],
    requirePermission('broadcast-box:sessions:view', logger),
    async (req: AuthenticatedRequest, res: Response) => {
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
          deviceId: req.query.deviceId as string | undefined,
          civicpressSessionId: req.query.civicpressSessionId as
            | string
            | undefined,
          status:
            (req.query.status as SessionStatus | undefined) &&
            [
              'pending',
              'recording',
              'stopping',
              'encoding',
              'uploading',
              'complete',
              'failed',
            ].includes(req.query.status as string)
              ? (req.query.status as SessionStatus)
              : undefined,
          limit: req.query.limit
            ? parseInt(req.query.limit as string)
            : undefined,
          offset: req.query.offset
            ? parseInt(req.query.offset as string)
            : undefined,
        };

        const sessions = await sessionController.listSessions(filters);

        res.json({
          success: true,
          sessions,
        });
      } catch (error) {
        logger.error('Error listing sessions', {
          operation: 'broadcast-box:api:sessions:list',
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to list sessions',
          },
        });
      }
    }
  );

  return router;
}
