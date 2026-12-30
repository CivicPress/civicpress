/**
 * Device Authentication Middleware (HTTP)
 *
 * Express middleware that authenticates Broadcast Box devices on the HTTP upload
 * routes using their device bearer token — the same credential the device uses
 * for its WebSocket connection. It mirrors the WS path (validate token → load
 * device → check status) via the shared `authenticateDeviceToken` helper, so the
 * two transports share one definition of "an authenticated device".
 *
 * Devices send `Authorization: Bearer <deviceToken>` (header-only, per
 * BB-HW-010). On success the authenticated device identity is attached to
 * `req.device`; a refused credential is a 401 with its code (TOKEN_EXPIRED,
 * TOKEN_REVOKED, TOKEN_INVALID, ...), and a check that could not be made
 * (database error, timeout) is a 503 AUTH_UNAVAILABLE with Retry-After.
 */

import type { Request, Response, NextFunction } from 'express';
import type { Logger } from '@civicpress/core';
import type { DeviceAuthService } from '../services/device-auth.js';
import type { DeviceManager } from '../services/device-manager.js';
import {
  authenticateDeviceToken,
  DeviceAuthenticationError,
  DeviceAuthUnavailableError,
  type AuthenticatedDeviceConnection,
} from '../services/device-websocket-auth.js';

/** Retry-After (seconds) when the credential check itself failed. */
export const AUTH_UNAVAILABLE_RETRY_AFTER_S = 30;

/**
 * An Express request carrying the authenticated device (set by
 * `deviceAuthMiddleware`). Distinct from the user-auth `req.user`: the upload
 * routes are a device surface, authenticated by device token rather than by a
 * user session.
 */
export interface DeviceAuthenticatedRequest extends Request {
  device?: AuthenticatedDeviceConnection;
}

function unauthorized(res: Response, message: string, code: string): void {
  res.status(401).json({
    success: false,
    error: { message, code },
  });
}

/**
 * Build the device-auth middleware from the device services.
 *
 * @param deviceAuthService - validates the device bearer token
 * @param deviceManager - resolves + status-checks the device
 * @param logger - logger for unexpected failures
 */
export function deviceAuthMiddleware(
  deviceAuthService: DeviceAuthService,
  deviceManager: DeviceManager,
  logger: Logger
) {
  return async (
    req: DeviceAuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      unauthorized(res, 'Device authentication required', 'UNAUTHENTICATED');
      return;
    }

    const [scheme, token] = authHeader.split(' ');
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
      unauthorized(
        res,
        'Use Bearer device-token authentication',
        'INVALID_AUTH_SCHEME'
      );
      return;
    }

    try {
      const device = await authenticateDeviceToken(
        token,
        deviceAuthService,
        deviceManager,
        logger
      );
      req.device = device;
      next();
    } catch (error) {
      // Expected auth failures (bad token / unknown device / wrong status) →
      // 401, surfacing the specific code from the shared helper
      // (TOKEN_EXPIRED / TOKEN_REVOKED / TOKEN_INVALID, ...).
      if (error instanceof DeviceAuthenticationError) {
        unauthorized(res, error.message, error.code);
        return;
      }
      // Anything else means the credential could not be CHECKED (database
      // error, timeout): 503 AUTH_UNAVAILABLE with Retry-After, never a 401 —
      // a device told its token is bad stops, one told to retry recovers on
      // its own once the server does (P1 contract section 7).
      const retryAfter =
        error instanceof DeviceAuthUnavailableError
          ? error.retryAfterSeconds
          : AUTH_UNAVAILABLE_RETRY_AFTER_S;
      logger.error('Device auth could not be checked', {
        operation: 'broadcast-box:device-auth:middleware-unavailable',
        error: error instanceof Error ? error.message : String(error),
      });
      res.setHeader('Retry-After', String(retryAfter));
      res.status(503).json({
        success: false,
        error: {
          message: 'Device authentication is temporarily unavailable',
          code: 'AUTH_UNAVAILABLE',
          retryAfter,
        },
      });
    }
  };
}
