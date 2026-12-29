/**
 * Device token renewal route (BroadcastBox).
 *
 *   POST /api/v1/broadcast-box/device-token/renew
 *   Authorization: Bearer <device token>     Content-Type: application/json
 *   body {}                                  first call
 *   body { challenge, signature }            second call
 *
 * A device surface: POST /renew runs behind `deviceAuthMiddleware` (passed in
 * by api/index.ts), so `req.device` is the device row's identity plus the
 * presented token's issue time and expiry and the row's public key. The decision is
 * `DeviceTokenRenewalService.renew()`; this file only maps it to the wire:
 *
 *   200 { success: true, renewed: false, reason: 'not_due' }
 *   200 { success: true, renewed: false, reason: 'proof_required', challenge }
 *   200 { success: true, renewed: true, credentials: { token, expiresAt } }
 *   403 { success: false, error: { code: 'SIGNING_KEY_REQUIRED' | 'INVALID_PROOF', message } }
 *   429 { success: false, error: { code: 'RENEWAL_RATE_LIMITED', message } }
 *   500 { success: false, error: { code: 'RENEWAL_FAILED', message } }
 *
 * Every answer of this route carries `Cache-Control: no-store`. It is set in
 * front of the device middleware, so the middleware's 401s carry it too. Two
 * answers on this path come from layers in front of the module and do not:
 * the API's 400 MALFORMED_JSON for a body that is not JSON, and the API's
 * general rate limiter's 429 (modules/api/src/index.ts). Neither holds a
 * token. Only POST /renew is a route: any other path or method under the
 * mount falls through to the API's JSON 404.
 *
 * Errors are answered here and never passed on with next(err): the API's
 * generic error handler logs request bodies. The failure log line holds the
 * device id and the error message only; no token, signature or challenge.
 */

import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { Logger } from '@civicpress/core';
import type { DeviceAuthenticatedRequest } from '../middleware/device-auth.js';
import type { DeviceTokenRenewalService } from '../services/device-token-renewal.js';

/** Cache-Control: no-store on every answer, the device middleware's too. */
function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

/**
 * Build the renewal router.
 *
 * @param renewal - the ONE renewal service of this process (its allowance and
 *   refusal throttle live in it)
 * @param authenticateDevice - the device middleware (`deviceAuthMiddleware`),
 *   which sets `req.device` or answers 401
 * @param logger - logger for unexpected failures
 */
export function createDeviceTokenRouter(
  renewal: DeviceTokenRenewalService,
  authenticateDevice: RequestHandler,
  logger: Logger
): Router {
  const router = Router();

  router.post(
    '/renew',
    noStore,
    authenticateDevice,
    async (req: DeviceAuthenticatedRequest, res: Response) => {
      const device = req.device;
      try {
        if (!device) {
          // Only reachable if the device middleware let a request through
          // without setting req.device; fail closed.
          throw new Error('the request carries no authenticated device');
        }
        // The token exactly as the device middleware read it
        // (middleware/device-auth.ts).
        const [, token] = (req.headers.authorization ?? '').split(' ');

        const result = await renewal.renew(device, token ?? '', req.body);
        switch (result.outcome) {
          case 'not_due':
            res.status(200).json({
              success: true,
              renewed: false,
              reason: 'not_due',
            });
            return;
          case 'proof_required':
            res.status(200).json({
              success: true,
              renewed: false,
              reason: 'proof_required',
              challenge: result.challenge,
            });
            return;
          case 'refused':
            res.status(result.status).json({
              success: false,
              error: { code: result.code, message: result.message },
            });
            return;
          case 'issued':
            res.status(200).json({
              success: true,
              renewed: true,
              credentials: {
                token: result.token,
                expiresAt: result.expiresAt.toISOString(),
              },
            });
            return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const deviceId = device?.deviceId ?? 'unknown';
        logger.error(
          `Device token renewal failed: device ${deviceId.slice(0, 8)}, ${message}`,
          {
            operation: 'broadcast-box:device-token:renewal-failed',
            deviceId,
            error: message,
          }
        );
        if (!res.headersSent) {
          res.status(500).json({
            success: false,
            error: {
              code: 'RENEWAL_FAILED',
              message: 'Token renewal failed on the server; try again later',
            },
          });
        }
      }
    }
  );

  return router;
}
