import { Router, Response } from 'express';
import { HttpError } from '../../utils/http-error.js';
import { param, validationResult } from 'express-validator';
import {
  AuthenticatedRequest,
  requireRecordPermission,
  authMiddleware,
} from '../../middleware/auth.js';
import { RecordsService } from '../../services/records-service.js';
import {
  sendSuccess,
  handleApiError,
  logApiRequest,
} from '../../utils/api-logger.js';
import { handleRecordsValidationError } from './handlers-common.js';
import { auditFor, actorOf } from '../../utils/audit.js';
import { lockHolderKey } from '../../services/records-service/locks.js';

export function registerLockRoutes(
  router: Router,
  recordsService: RecordsService
): void {
  // POST /api/v1/records/:id/lock - Acquire lock (authenticated only)
  router.post(
    '/:id/lock',
    authMiddleware(recordsService.getCivicPress()),
    requireRecordPermission('edit'),
    param('id').isString().notEmpty(),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'acquire_lock' });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return handleRecordsValidationError(
          'acquire_lock',
          errors.array(),
          req,
          res
        );
      }

      try {
        const { id } = req.params;
        const user = req.user;

        if (!user) {
          throw new HttpError(401, 'User authentication required');
        }

        const acquired = await recordsService.acquireLock(id, user);
        if (acquired) {
          await auditFor(req).log({
            source: 'api',
            actor: actorOf(req),
            action: 'records:lock',
            target: { type: 'record', id },
            outcome: 'success',
          });
        }

        if (!acquired) {
          const lock = await recordsService.getLock(id);
          const lockedByName = await recordsService.lockHolderName(
            lock?.locked_by
          );
          await auditFor(req).log({
            source: 'api',
            actor: actorOf(req),
            action: 'records:lock',
            target: { type: 'record', id },
            outcome: 'failure',
            message: `Locked by ${lock?.locked_by || 'another user'}`,
          });
          throw new HttpError(
            409,
            `Record is locked by ${lock?.locked_by || 'another user'}`,
            'RECORD_LOCKED',
            {
              details: {
                lockedBy: lock?.locked_by,
                lockedByName,
                lockedAt: lock?.locked_at,
                expiresAt: lock?.expires_at,
                heldByMe: false,
              },
            }
          );
        }

        const lock = await recordsService.getLock(id);
        sendSuccess(
          {
            locked: true,
            recordId: id,
            heldByMe: true,
            lockedBy: lock?.locked_by ?? lockHolderKey(user),
            lockedByName: await recordsService.lockHolderName(
              lock?.locked_by ?? lockHolderKey(user)
            ),
            lockedAt: lock?.locked_at ?? null,
            expiresAt: lock?.expires_at ?? null,
          },
          req,
          res,
          { operation: 'acquire_lock' }
        );
      } catch (error) {
        handleApiError(
          'acquire_lock',
          error,
          req,
          res,
          'Failed to acquire lock'
        );
      }
    }
  );

  // DELETE /api/v1/records/:id/lock - Release lock (authenticated only)
  router.delete(
    '/:id/lock',
    authMiddleware(recordsService.getCivicPress()),
    requireRecordPermission('edit'),
    param('id').isString().notEmpty(),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'release_lock' });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return handleRecordsValidationError(
          'release_lock',
          errors.array(),
          req,
          res
        );
      }

      try {
        const { id } = req.params;
        const user = req.user;

        if (!user) {
          throw new HttpError(401, 'User authentication required');
        }

        const released = await recordsService.releaseLock(id, user);
        await auditFor(req).log({
          source: 'api',
          actor: actorOf(req),
          action: 'records:unlock',
          target: { type: 'record', id },
          outcome: released ? 'success' : 'failure',
          message: released ? undefined : 'No lock held by this user',
        });

        sendSuccess({ locked: !released, recordId: id }, req, res, {
          operation: 'release_lock',
        });
      } catch (error) {
        handleApiError(
          'release_lock',
          error,
          req,
          res,
          'Failed to release lock'
        );
      }
    }
  );

  // GET /api/v1/records/:id/lock - Get lock status (authenticated only)
  router.get(
    '/:id/lock',
    authMiddleware(recordsService.getCivicPress()),
    requireRecordPermission('edit'),
    param('id').isString().notEmpty(),
    async (req: AuthenticatedRequest, res: Response) => {
      logApiRequest(req, { operation: 'get_lock' });

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return handleRecordsValidationError(
          'get_lock',
          errors.array(),
          req,
          res
        );
      }

      try {
        const { id } = req.params;
        const user = req.user;
        if (!user) {
          throw new HttpError(401, 'User authentication required');
        }
        const lock = await recordsService.getLock(id);

        sendSuccess(
          {
            locked: !!lock,
            // Whether the caller holds it: the UI must never treat its own
            // lock as someone else's (locked_by is a user id, not a name).
            heldByMe: !!lock && lock.locked_by === lockHolderKey(user),
            lockedBy: lock?.locked_by || null,
            lockedByName: lock
              ? await recordsService.lockHolderName(lock.locked_by)
              : null,
            lockedAt: lock?.locked_at || null,
            expiresAt: lock?.expires_at || null,
          },
          req,
          res,
          { operation: 'get_lock' }
        );
      } catch (error) {
        handleApiError(
          'get_lock',
          error,
          req,
          res,
          'Failed to get lock status'
        );
      }
    }
  );
}
