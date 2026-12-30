/**
 * Manifest HTTP fallback (resilience P1-D, P1 contract section 6).
 *
 *   POST /api/v1/broadcast-box/sessions/:sessionId/manifest
 *
 * A device surface: device bearer token (the same middleware as uploads),
 * body = exactly the WebSocket `session.manifest` frame payload (signature
 * fields and digest included). Validation and apply go through the same
 * intake as the WebSocket frame (services/manifest-intake.ts).
 *
 *   200 { success:true, data:{ status:'applied'|'duplicate', digest, server_time } }
 *   409 ERR_SESSION_UNKNOWN, 403 ERR_NOT_OWNER,
 *   422 ERR_SIGNATURE_STALE / ERR_SIGNATURE_INVALID,
 *   503 ERR_TRANSIENT (+ Retry-After); 401/503 from the device middleware.
 * Every nack body carries `error.server_time` (ISO ms): over HTTP it is the
 * device's only clock source while the socket is down, and a skewed device
 * needs it to re-sign after ERR_SIGNATURE_STALE.
 *
 * Mounted on the sessions prefix AHEAD of the operator sessions router; only
 * POST /:sessionId/manifest is handled here, every other request falls
 * through to the operator routes and their user authentication.
 */

import { Router, type RequestHandler, type Response } from 'express';
import type { Logger } from '@civicpress/core';
import type { DeviceAuthenticatedRequest } from '../middleware/device-auth.js';
import {
  MANIFEST_NACK_HTTP_STATUS,
  MANIFEST_TRANSIENT_RETRY_AFTER_S,
  processSessionManifest,
  type ManifestIntakeDeps,
} from '../services/manifest-intake.js';

export function createSessionManifestRouter(
  deps: ManifestIntakeDeps,
  authenticateDevice: RequestHandler,
  logger: Logger
): Router {
  const router = Router();

  router.post(
    '/:sessionId/manifest',
    authenticateDevice,
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const device = req.device;
      if (!device) {
        // Only reachable if the middleware let a request through without
        // a device; fail closed.
        res.status(401).json({
          success: false,
          error: {
            message: 'Device authentication required',
            code: 'UNAUTHENTICATED',
          },
        });
        return;
      }

      const body = req.body;
      const bodySessionId =
        body && typeof body === 'object' ? body.session_id : undefined;
      if (bodySessionId !== req.params.sessionId) {
        res.status(422).json({
          success: false,
          error: {
            message: 'session_id in the body does not match the URL',
            code: 'ERR_SIGNATURE_INVALID',
            server_time: new Date().toISOString(),
          },
        });
        return;
      }

      try {
        const outcome = await processSessionManifest(
          body,
          device.deviceId,
          deps
        );
        if (outcome.ok) {
          res.status(200).json({
            success: true,
            data: {
              status: outcome.status,
              digest: outcome.digest,
              server_time: outcome.serverTime,
            },
          });
          return;
        }
        const status = MANIFEST_NACK_HTTP_STATUS[outcome.code];
        const error: Record<string, unknown> = {
          message: outcome.message,
          code: outcome.code,
          server_time: outcome.serverTime,
        };
        if (outcome.code === 'ERR_TRANSIENT') {
          res.setHeader('Retry-After', String(MANIFEST_TRANSIENT_RETRY_AFTER_S));
          error.retryAfter = MANIFEST_TRANSIENT_RETRY_AFTER_S;
        }
        res.status(status).json({ success: false, error });
      } catch (error) {
        // processSessionManifest does not throw; never answer a known
        // condition with a 500.
        logger.error('Manifest route failed', {
          operation: 'broadcast-box:api:session-manifest:error',
          error: error instanceof Error ? error.message : String(error),
        });
        res.setHeader('Retry-After', String(MANIFEST_TRANSIENT_RETRY_AFTER_S));
        res.status(503).json({
          success: false,
          error: {
            message: 'The manifest could not be stored right now',
            code: 'ERR_TRANSIENT',
            retryAfter: MANIFEST_TRANSIENT_RETRY_AFTER_S,
            server_time: new Date().toISOString(),
          },
        });
      }
    }
  );

  return router;
}
