/**
 * Broadcast Box API Routes
 *
 * Exports API router registration function
 */

import type { Logger } from '@civicpress/core';
import type { DeviceManager } from '../services/device-manager.js';
import type { DeviceAuthService } from '../services/device-auth.js';
import type { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import type { DeviceCommandService } from '../services/device-command-service.js';
import type { SessionController } from '../services/session-controller.js';
import type { UploadProcessor } from '../services/upload-processor.js';
import type { DisplayService } from '../services/display-service.js';
import {
  createDeviceDisplayRouter,
  createDisplayDefaultsRouter,
  createDisplayImageRouter,
} from './display.js';
import { createControlPageRouter } from './control-page.js';
import { createDevicesRouter } from './devices.js';
import { createSessionsRouter } from './sessions.js';
import { createUploadsRouter } from './uploads.js';
import { createDeviceTokenRouter } from './device-token.js';
import { createSessionManifestRouter } from './session-manifest.js';
import { DeviceTokenRenewalService } from '../services/device-token-renewal.js';
import { DeviceRegistrationRateLimiter } from '../middleware/rate-limiter.js';
import { clientIp } from '../utils/client-ip.js';
import { deviceAuthMiddleware } from '../middleware/device-auth.js';
import { isValidEd25519PublicKeyPem } from '../services/manifest-signature.js';
import { requirePermission } from '../middleware/require-permission.js';

/**
 * Register broadcast-box API routes
 *
 * This function should be called from the API module to register
 * broadcast-box routes. The auth middleware should be applied by the
 * calling code (API module).
 *
 * @param app - Express application
 * @param deviceManager - DeviceManager service instance
 * @param deviceAuth - DeviceAuthService instance
 * @param logger - Logger instance
 * @param authMiddleware - Optional auth middleware function
 */
export async function registerBroadcastBoxRoutes(
  app: any,
  deviceManager: DeviceManager,
  deviceAuth: DeviceAuthService,
  logger: Logger,
  authMiddleware?: any,
  connectionTracker?: DeviceConnectionTracker,
  deviceCommandService?: DeviceCommandService,
  sessionController?: SessionController,
  uploadProcessor?: UploadProcessor,
  displayService?: DisplayService
): Promise<void> {
  // Create rate limiter for device registration
  const rateLimiter = new DeviceRegistrationRateLimiter(logger);

  const devicesRouter = createDevicesRouter(
    deviceManager,
    deviceAuth,
    logger,
    connectionTracker,
    rateLimiter,
    deviceCommandService
  );

  // Admin endpoint to reset rate limits (for development/testing)
  // In production, this should require proper admin authentication
  const resetRateLimitsHandler = (req: any, res: any) => {
    try {
      rateLimiter.clearAll();
      logger.info('Rate limits cleared via admin endpoint', {
        operation: 'broadcast-box:admin:reset-rate-limits',
        userId: req.user?.id,
        ip: req.ip,
      });
      res.json({
        success: true,
        message: 'All rate limits have been cleared',
      });
    } catch (error) {
      logger.error('Failed to clear rate limits', {
        operation: 'broadcast-box:admin:reset-rate-limits-error',
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        success: false,
        error: {
          message: 'Failed to clear rate limits',
          code: 'INTERNAL_ERROR',
        },
      });
    }
  };

  // Fail-closed user auth for operator-facing routes: if no auth middleware was
  // provided, mount a deny-all guard rather than leaving routes public.
  const auth: any =
    authMiddleware ??
    ((_req: any, res: any) =>
      res.status(503).json({
        success: false,
        error: {
          message: 'Broadcast Box authentication is not configured',
          code: 'AUTH_NOT_CONFIGURED',
        },
      }));
  if (!authMiddleware) {
    logger.warn(
      'Broadcast Box auth middleware not provided - operator routes deny all (fail-closed)',
      { operation: 'broadcast-box:auth:not-configured' }
    );
  }

  // Admin endpoint (reset rate limits) - authenticated + permissioned.
  app.post(
    '/api/v1/broadcast-box/admin/reset-rate-limits',
    auth,
    requirePermission('broadcast-box:admin', logger),
    resetRateLimitsHandler
  );

  // Device registration (POST /) is a DEVICE surface: the device presents its
  // one-time enrollment code (not a user token), like uploads. Mounted publicly
  // + rate-limited, before the authenticated operator device routes below.
  {
    const express = await import('express');
    const publicRouter = express.default.Router();

    // Manually create the registration route handler (copy from devicesRouter)
    // We'll import the validation and handler logic
    const { body, validationResult } = await import('express-validator');

    const getClientIp = clientIp;

    // Apply rate limiting ONLY to the POST registration endpoint
    publicRouter.post(
      '/',
      rateLimiter.middleware(), // Rate limiter applied only to this route
      [
        body('deviceUuid')
          .isUUID()
          .withMessage('Device UUID must be a valid UUID'),
        body('enrollmentCode')
          .isString()
          .notEmpty()
          .withMessage('Enrollment code is required'),
        body('name')
          .isString()
          .notEmpty()
          .withMessage('Device name is required'),
        body('roomLocation').optional().isString(),
        body('capabilities').optional().isObject(),
        body('config').optional().isObject(),
        // FA-BB-001: optional Ed25519 manifest-signing key (PEM/SPKI).
        body('publicKey').optional().isString().isLength({ max: 4096 }),
      ],
      async (req: any, res: any) => {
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

          // A malformed key must fail HERE, not silently disable signing.
          if (
            req.body.publicKey &&
            !isValidEd25519PublicKeyPem(req.body.publicKey)
          ) {
            return res.status(400).json({
              success: false,
              error: {
                message: 'publicKey must be a PEM (SPKI) Ed25519 public key',
              },
            });
          }

          const registrationIp = getClientIp(req);
          const createRequest = {
            deviceUuid: req.body.deviceUuid,
            enrollmentCode: req.body.enrollmentCode,
            name: req.body.name,
            roomLocation: req.body.roomLocation,
            capabilities: req.body.capabilities,
            config: req.body.config,
            publicKey: req.body.publicKey,
            registrationIp,
          };

          // Register device (returns existing device if already registered)
          // Device is created with status 'enrolled' - activation happens on first connection
          const device = await deviceManager.registerDevice(createRequest);

          // Generate device token (always generate new token for re-registration)
          // Note: Device activation happens on first WebSocket connection or health check
          const tokenResult = await deviceAuth.generateToken({
            deviceId: device.id,
            deviceUuid: device.deviceUuid,
            organizationId: device.organizationId,
          });

          res.status(201).json({
            success: true,
            device: device,
            credentials: {
              token: tokenResult.token,
              expiresAt: tokenResult.expiresAt.toISOString(),
            },
          });
        } catch (error: any) {
          logger.error('Error registering device', {
            operation: 'broadcast-box:api:devices:register',
            error: error instanceof Error ? error.message : String(error),
            ip: getClientIp(req),
          });

          // Return generic error message for security (don't leak code existence)
          let statusCode = 500;
          let errorMessage = 'Failed to register device';

          if (error instanceof Error) {
            if (error.message.includes('already registered')) {
              statusCode = 409;
              errorMessage = 'Device already registered';
            } else if (
              error.message.includes('Invalid enrollment code') ||
              error.message.includes('Enrollment code expired') ||
              error.message.includes('Enrollment code already used') ||
              error.message.includes('Device UUID mismatch')
            ) {
              statusCode = 422;
              errorMessage = 'Invalid enrollment credentials';
            }
          }

          res.status(statusCode).json({
            success: false,
            error: {
              message: errorMessage,
            },
          });
        }
      }
    );

    // Register the public registration endpoint (enrollment-code auth).
    app.use('/api/v1/broadcast-box/devices', publicRouter);
  }

  // All other device routes (list/view/enroll/update/delete/command/health) are
  // operator routes: authenticated + per-route permissions (enforced in the router).
  app.use('/api/v1/broadcast-box/devices', auth, devicesRouter);

  // The control page on a box: its PIN and certificate.
  if (connectionTracker && deviceCommandService) {
    app.use(
      '/api/v1/broadcast-box/devices',
      auth,
      createControlPageRouter(
        deviceManager,
        connectionTracker,
        deviceCommandService,
        logger
      )
    );
  }

  // Room screen: operator routes for one box and for the town default, and
  // the device route a box fetches its background image from.
  if (displayService) {
    app.use(
      '/api/v1/broadcast-box/devices',
      auth,
      createDeviceDisplayRouter(displayService, deviceManager, logger)
    );
    app.use(
      '/api/v1/broadcast-box/display-defaults',
      auth,
      createDisplayDefaultsRouter(displayService, logger)
    );
    app.use(
      '/api/v1/broadcast-box/device/display-image',
      createDisplayImageRouter(
        displayService,
        deviceAuthMiddleware(deviceAuth, deviceManager, logger),
        logger
      )
    );
  }

  // Sessions router - operator routes: authenticated + per-route permissions.
  if (sessionController) {
    // P1-D manifest HTTP fallback: a DEVICE route on the sessions prefix
    // (device bearer token), mounted first; it handles only
    // POST /:sessionId/manifest and lets everything else fall through to
    // the operator router below.
    app.use(
      '/api/v1/broadcast-box/sessions',
      createSessionManifestRouter(
        { sessionController, deviceManager },
        deviceAuthMiddleware(deviceAuth, deviceManager, logger),
        logger
      )
    );
    const sessionsRouter = createSessionsRouter(sessionController, logger);
    app.use('/api/v1/broadcast-box/sessions', auth, sessionsRouter);
  }

  // Register uploads router if uploadProcessor is provided. Uploads are a
  // device surface (the appliance pushes its own recording), so they
  // authenticate with the device's bearer token via deviceAuthMiddleware — NOT
  // the user authMiddleware used by the operator-facing device/session routes.
  // The middleware is always applied: an unauthenticated upload is never
  // allowed (the device + session ownership is then enforced per-route).
  if (uploadProcessor) {
    const uploadsRouter = createUploadsRouter(uploadProcessor, logger);
    app.use(
      '/api/v1/broadcast-box/uploads',
      deviceAuthMiddleware(deviceAuth, deviceManager, logger),
      uploadsRouter
    );
  }

  // Device token renewal - a device surface like uploads (device bearer
  // token via deviceAuthMiddleware), but mounted OUTSIDE the uploads block:
  // it needs no storage, and a box must be able to renew on an instance
  // without it. ONE renewal service per process (its allowance and refusal
  // throttle live in it). The router applies Cache-Control: no-store and then
  // the device middleware to POST /renew only, so the middleware's 401s carry
  // no-store too (uploads keep their headers unchanged), and every other path
  // under this prefix falls through to the API's JSON 404.
  const tokenRenewal = new DeviceTokenRenewalService(
    deviceAuth,
    deviceManager,
    logger
  );
  app.use(
    '/api/v1/broadcast-box/device-token',
    createDeviceTokenRouter(
      tokenRenewal,
      deviceAuthMiddleware(deviceAuth, deviceManager, logger),
      logger
    )
  );
}
