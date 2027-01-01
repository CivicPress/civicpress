/**
 * Device Management API Routes
 *
 * REST API endpoints for Broadcast Box device management
 */

import { Router, Response, Request } from 'express';
import { body, param, query, validationResult } from 'express-validator';
import type { Logger } from '@civicpress/core';
import { coreWarn } from '@civicpress/core';
import { requirePermission } from '../middleware/require-permission.js';

// Type for authenticated requests
interface AuthenticatedRequest extends Request {
  user?: {
    id: number;
    username: string;
    role: string;
  };
}
import {
  DeviceManager,
  DeviceRevokedError,
} from '../services/device-manager.js';
import { DeviceAuthService } from '../services/device-auth.js';
import type { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import type { SourceReadiness } from '../services/source-readiness.js';
import type { ControlPageStatus } from '../services/control-page.js';
import {
  rearmedCount,
  type DeviceCommandService,
} from '../services/device-command-service.js';
import { hasProtocolFlag } from '../services/recording-status.js';
import type { DeviceRegistrationRateLimiter } from '../middleware/rate-limiter.js';
import type {
  CreateDeviceRequest,
  UpdateDeviceRequest,
  DeviceStatus,
  BroadcastDevice,
  LastControl,
} from '../types/index.js';
import { BroadcastBoxErrorCode } from '../types/errors.js';
import { clientIp } from '../utils/client-ip.js';
import { isCameraPreview } from '../utils/camera-preview.js';

const getClientIp = clientIp;

/**
 * The 409 answered for a revoked device: by default for a status change, or
 * with `message` for another refused action.
 */
function deviceRevokedBody(
  deviceId: string,
  message = `Device ${deviceId} is revoked; revoked is final and its status cannot be changed. Enroll the hardware again as a new device`
) {
  return {
    success: false,
    error: {
      code: 'DEVICE_REVOKED',
      message,
    },
  };
}

/** The 409 message for an enrollment code asked for a revoked device. */
function noEnrollmentCodeMessage(deviceId: string): string {
  return `Device ${deviceId} is revoked; revoked is final, so no enrollment code is issued for it. Enroll the hardware again as a new device`;
}

/**
 * A device as the API answers it: the stored row, plus whether its chosen
 * camera and microphone are connected and where its control page is, while the
 * device itself is connected. Until it says so again, `lastControl` is where
 * that page was open at its last report.
 */
function deviceView(
  { lastControl, ...device }: BroadcastDevice,
  connectionTracker?: DeviceConnectionTracker
): Omit<BroadcastDevice, 'lastControl'> & {
  sourceReadiness?: SourceReadiness;
  control?: ControlPageStatus;
  lastControl?: Pick<LastControl, 'running' | 'port' | 'addresses'>;
} {
  const live = connectionTracker?.getConnectionState(device.id);
  const control = live?.connected ? live.control : undefined;
  const view = {
    ...device,
    ...(!control && lastControl?.running
      ? {
          lastControl: {
            running: true,
            port: lastControl.port,
            addresses: lastControl.addresses,
          },
        }
      : {}),
  };
  return live?.connected
    ? {
        ...view,
        ...(live.sourceReadiness
          ? { sourceReadiness: live.sourceReadiness }
          : {}),
        ...(control ? { control } : {}),
      }
    : view;
}

export function createDevicesRouter(
  deviceManager: DeviceManager,
  deviceAuth: DeviceAuthService,
  logger: Logger,
  connectionTracker?: DeviceConnectionTracker,
  rateLimiter?: DeviceRegistrationRateLimiter,
  deviceCommandService?: DeviceCommandService
): Router {
  const router = Router();

  /**
   * GET /api/v1/broadcast-box/devices
   * List all devices
   */
  router.get(
    '/',
    [
      query('status').optional().isString(),
      query('room').optional().isString(),
      query('limit').optional().isInt({ min: 1, max: 100 }),
      query('offset').optional().isInt({ min: 0 }),
    ],
    requirePermission('broadcast-box:devices:view', logger),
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

        // Validate and cast status to DeviceStatus type
        const status = req.query.status as string | undefined;
        const validStatuses = [
          'enrolled',
          'active',
          'suspended',
          'revoked',
          'decommissioned',
        ] as const;
        const deviceStatus =
          status && validStatuses.includes(status as any)
            ? (status as DeviceStatus)
            : undefined;

        const filters = {
          status: deviceStatus,
          limit: req.query.limit
            ? parseInt(req.query.limit as string)
            : undefined,
          offset: req.query.offset
            ? parseInt(req.query.offset as string)
            : undefined,
        };

        const devices = await deviceManager.listDevices(filters);

        res.json({
          success: true,
          devices: devices.map((d) => deviceView(d, connectionTracker)),
        });
      } catch (error) {
        logger.error('Error listing devices', {
          operation: 'broadcast-box:api:devices:list',
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to list devices',
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/devices/:id
   * Get device details
   */
  router.get(
    '/:id',
    [param('id').isUUID().withMessage('Device ID must be a valid UUID')],
    requirePermission('broadcast-box:devices:view', logger),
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

        // Try to find device by UUID first (most common case)
        // If that fails, try by database ID (for backward compatibility)
        // The URL parameter could be either a device UUID or a database ID
        let device = await deviceManager.getDeviceByUuid(req.params.id);

        // If not found by UUID, try by database ID
        if (!device) {
          device = await deviceManager.getDevice(req.params.id);
        }

        if (!device) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Device not found',
            },
          });
        }

        // Get connection state if tracker is available
        const connectionState = connectionTracker
          ? connectionTracker.getConnectionState(device.id)
          : null;

        // Get enrollment code status (gracefully handle errors)
        let enrollmentStatus = {
          exists: false,
          isExpired: false,
          isUsed: false,
          expiresAt: null as Date | null,
          createdAt: null as Date | null,
          usedAt: null as Date | null,
        };

        try {
          enrollmentStatus = await deviceManager.getEnrollmentCodeStatus(
            device.deviceUuid
          );
        } catch (err) {
          // Log but don't fail the request if enrollment code lookup fails
          logger.warn('Failed to get enrollment code status', {
            operation: 'broadcast-box:api:devices:get:enrollment-status',
            deviceId: req.params.id,
            deviceUuid: device.deviceUuid,
            error: err instanceof Error ? err.message : String(err),
          });
        }

        res.json({
          success: true,
          device: deviceView(device, connectionTracker),
          connection: connectionState
            ? {
                connected: connectionState.connected,
                endpoint: connectionState.endpoint,
                lastHeartbeat: connectionState.lastHeartbeat?.toISOString(),
                state: connectionState.state,
              }
            : undefined,
          enrollmentCode: enrollmentStatus.exists
            ? {
                exists: true,
                isExpired: enrollmentStatus.isExpired,
                isUsed: enrollmentStatus.isUsed,
                expiresAt: enrollmentStatus.expiresAt?.toISOString() || null,
                createdAt: enrollmentStatus.createdAt?.toISOString() || null,
                usedAt: enrollmentStatus.usedAt?.toISOString() || null,
              }
            : {
                exists: false,
                isExpired: false,
                isUsed: false,
                expiresAt: null,
                createdAt: null,
                usedAt: null,
              },
          // TODO: Add recent sessions
        });
      } catch (error) {
        logger.error('Error getting device', {
          operation: 'broadcast-box:api:devices:get',
          deviceId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to get device',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/devices/enroll
   * Enroll a new device (generate device UUID and enrollment code)
   */
  // Add error handling wrapper for validation middleware
  const enrollValidation = [
    body('name').isString().notEmpty().withMessage('Device name is required'),
    body('roomLocation').optional().isString(),
    // Add a handler to check validation results
    (req: any, res: any, next: any) => {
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
      next();
    },
  ];

  router.post(
    '/enroll',
    enrollValidation,
    requirePermission('broadcast-box:devices:enroll', logger),
    async (req: AuthenticatedRequest, res: Response, next: any) => {
      try {
        // Check validation errors
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          logger.warn('Validation errors found', {
            operation: 'broadcast-box:api:devices:enroll',
            errors: errors.array(),
          });
          return res.status(400).json({
            success: false,
            error: {
              message: 'Validation failed',
              details: errors.array(),
            },
          });
        }

        // Validate request body exists
        if (!req.body) {
          logger.warn('Request body missing', {
            operation: 'broadcast-box:api:devices:enroll',
          });
          return res.status(400).json({
            success: false,
            error: {
              message: 'Request body is required',
            },
          });
        }

        // Validate name exists and is a string
        if (!req.body.name || typeof req.body.name !== 'string') {
          logger.warn('Invalid name field', {
            operation: 'broadcast-box:api:devices:enroll',
            name: req.body.name,
            nameType: typeof req.body.name,
          });
          return res.status(400).json({
            success: false,
            error: {
              message: 'Device name is required and must be a string',
            },
          });
        }

        logger.info('Enrolling device', {
          operation: 'broadcast-box:api:devices:enroll',
          name: req.body.name,
          roomLocation: req.body.roomLocation,
        });

        // Get client IP and user ID (if authenticated)
        const ipAddress = getClientIp(req);
        const userId = (req as AuthenticatedRequest).user?.id || null;

        const enrollment = await deviceManager.enrollDevice({
          name: req.body.name,
          roomLocation: req.body.roomLocation,
          createdByUserId: userId,
          ipAddress,
        });

        logger.info('Device enrolled successfully', {
          operation: 'broadcast-box:api:devices:enroll',
          deviceUuid: enrollment.deviceUuid,
        });

        res.status(201).json({
          success: true,
          enrollment: {
            deviceUuid: enrollment.deviceUuid,
            enrollmentCode: enrollment.enrollmentCode,
            expiresAt: enrollment.expiresAt.toISOString(),
          },
        });
      } catch (error) {
        const errorObj =
          error instanceof Error ? error : new Error(String(error));

        logger.error('Error enrolling device', {
          operation: 'broadcast-box:api:devices:enroll',
          error: {
            message: errorObj.message,
            name: errorObj.name,
            stack: errorObj.stack,
            ...((error as any).code && { code: (error as any).code }),
          },
        });

        // Set status code on error object
        (errorObj as any).statusCode = 500;

        // Pass error to next middleware (error handler)
        next(errorObj);
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/devices
   * Register new device (after enrollment)
   */
  router.post(
    '/',
    [
      body('deviceUuid')
        .isUUID()
        .withMessage('Device UUID must be a valid UUID'),
      body('enrollmentCode')
        .isString()
        .notEmpty()
        .withMessage('Enrollment code is required'),
      body('name').isString().notEmpty().withMessage('Device name is required'),
      body('roomLocation').optional().isString(),
      body('capabilities').optional().isObject(),
      body('config').optional().isObject(),
    ],
    // Device self-registration via enrollment code (no user token). Superseded by
    // the public registration router in api/index.ts, which intercepts POST / before
    // this auth-mounted router — kept for parity but effectively unreachable.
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

        // Get client IP for audit logging
        const registrationIp = getClientIp(req);

        const createRequest: CreateDeviceRequest & {
          enrollmentCode: string;
          registrationIp?: string | null;
        } = {
          deviceUuid: req.body.deviceUuid,
          enrollmentCode: req.body.enrollmentCode,
          name: req.body.name,
          roomLocation: req.body.roomLocation,
          capabilities: req.body.capabilities,
          config: req.body.config,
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
      } catch (error) {
        const registrationIp = getClientIp(req);
        logger.error('Error registering device', {
          operation: 'broadcast-box:api:devices:register',
          error: error instanceof Error ? error.message : String(error),
          ip: registrationIp,
        });

        // Return generic error message for security (don't leak code existence)
        let statusCode = 500;
        let errorMessage = 'Failed to register device';
        let errorCode: string = BroadcastBoxErrorCode.ERR_UNKNOWN;

        if (error instanceof Error) {
          if (error.message.includes('already registered')) {
            statusCode = 409;
            errorMessage = 'Device already registered';
            errorCode = BroadcastBoxErrorCode.ERR_DEVICE_ALREADY_ENROLLED;
          } else if (
            error.message.includes('Invalid enrollment code') ||
            error.message.includes('Enrollment code expired') ||
            error.message.includes('Enrollment code already used')
          ) {
            statusCode = 401;
            errorMessage = 'Invalid enrollment credentials';
            errorCode = BroadcastBoxErrorCode.ERR_INVALID_ENROLLMENT_CODE;
          } else if (error.message.includes('Device UUID mismatch')) {
            statusCode = 401;
            errorMessage = 'Invalid enrollment credentials';
            errorCode = BroadcastBoxErrorCode.ERR_INVALID_REQUEST;
          }
        }

        res.status(statusCode).json({
          success: false,
          error: {
            code: errorCode,
            message: errorMessage,
          },
        });
      }
    }
  );

  /**
   * PATCH /api/v1/broadcast-box/devices/:id
   * Update device configuration
   */
  router.patch(
    '/:id',
    [
      param('id').isUUID().withMessage('Device ID must be a valid UUID'),
      body('name').optional().isString(),
      body('roomLocation').optional().isString(),
      body('config').optional().isObject(),
      body('status')
        .optional()
        .isIn(['enrolled', 'active', 'suspended', 'revoked', 'decommissioned']),
    ],
    requirePermission('broadcast-box:devices:manage', logger),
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

        // Try to find device by UUID first, then by database ID
        let device = await deviceManager.getDeviceByUuid(req.params.id);
        if (!device) {
          device = await deviceManager.getDevice(req.params.id);
        }

        if (!device) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Device not found',
            },
          });
        }

        // 'revoked' is final (D2): switching a revoked row back on would
        // re-admit every unexpired token of the device. updateDevice refuses
        // too (DeviceRevokedError, mapped below); answering here first keeps
        // the refusal out of the error log.
        if (
          device.status === 'revoked' &&
          req.body.status !== undefined &&
          req.body.status !== 'revoked'
        ) {
          return res.status(409).json(deviceRevokedBody(device.id));
        }

        const updateRequest: UpdateDeviceRequest = {
          name: req.body.name,
          roomLocation: req.body.roomLocation,
          config: req.body.config,
          status: req.body.status,
        };

        const updatedDevice = await deviceManager.updateDevice(
          device.id, // Use database ID for update
          updateRequest
        );

        res.json({
          success: true,
          device: updatedDevice,
        });
      } catch (error) {
        if (error instanceof DeviceRevokedError) {
          // Revoked at the same moment as this request (or by another path).
          return res.status(409).json(deviceRevokedBody(error.deviceId));
        }
        logger.error('Error updating device', {
          operation: 'broadcast-box:api:devices:update',
          deviceId: req.params.id,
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
                : 'Failed to update device',
          },
        });
      }
    }
  );

  /**
   * DELETE /api/v1/broadcast-box/devices/:id
   * Revoke device
   */
  router.delete(
    '/:id',
    [param('id').isUUID().withMessage('Device ID must be a valid UUID')],
    requirePermission('broadcast-box:devices:manage', logger),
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

        // Try to find device by UUID first, then by database ID
        let device = await deviceManager.getDeviceByUuid(req.params.id);
        if (!device) {
          device = await deviceManager.getDevice(req.params.id);
        }

        if (!device) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Device not found',
            },
          });
        }

        await deviceManager.revokeDevice(device.id); // Use database ID for revoke

        res.json({
          success: true,
          message: 'Device revoked successfully',
        });
      } catch (error) {
        logger.error('Error revoking device', {
          operation: 'broadcast-box:api:devices:revoke',
          deviceId: req.params.id,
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
                : 'Failed to revoke device',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/devices/:id/enroll
   * Regenerate enrollment code for an existing device
   */
  router.post(
    '/:id/enroll',
    [param('id').isUUID().withMessage('Device ID must be a valid UUID')],
    requirePermission('broadcast-box:devices:enroll', logger),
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

        // Try to find device by UUID first, then by database ID
        let device = await deviceManager.getDeviceByUuid(req.params.id);
        if (!device) {
          device = await deviceManager.getDevice(req.params.id);
        }

        if (!device) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Device not found',
            },
          });
        }

        // 'revoked' is final (D2): a code would only lead the box to a token
        // the gate refuses on every use. regenerateEnrollmentCode refuses too
        // (DeviceRevokedError, mapped below).
        if (device.status === 'revoked') {
          return res
            .status(409)
            .json(
              deviceRevokedBody(device.id, noEnrollmentCodeMessage(device.id))
            );
        }

        // Get client IP and user ID (if authenticated)
        const ipAddress = getClientIp(req);
        const userId = (req as AuthenticatedRequest).user?.id || null;

        // Verify method exists (for debugging)
        if (typeof deviceManager.regenerateEnrollmentCode !== 'function') {
          const availableMethods = Object.getOwnPropertyNames(
            Object.getPrototypeOf(deviceManager)
          ).filter(
            (name) =>
              name !== 'constructor' &&
              typeof (deviceManager as any)[name] === 'function'
          );

          logger.error(
            'regenerateEnrollmentCode method not found on deviceManager',
            {
              operation: 'broadcast-box:api:devices:regenerate-enroll',
              deviceId: device.id,
              deviceUuid: device.deviceUuid,
              deviceManagerType: deviceManager.constructor.name,
              availableMethods: availableMethods,
              hasEnrollDevice: typeof deviceManager.enrollDevice === 'function',
              hasRegisterDevice:
                typeof deviceManager.registerDevice === 'function',
              hasActivateDevice:
                typeof deviceManager.activateDevice === 'function',
            }
          );
          return res.status(500).json({
            success: false,
            error: {
              message:
                'Enrollment code regeneration not available. Please restart the server.',
              details:
                'The regenerateEnrollmentCode method is not available on the DeviceManager instance. This usually means the server is running old code. Available methods: ' +
                availableMethods.join(', '),
            },
          });
        }

        const enrollment = await deviceManager.regenerateEnrollmentCode(
          device.id, // Use database ID for regenerate
          {
            createdByUserId: userId,
            ipAddress,
          }
        );

        logger.info('Enrollment code regenerated successfully', {
          operation: 'broadcast-box:api:devices:regenerate-enroll',
          deviceId: req.params.id,
          deviceUuid: enrollment.deviceUuid,
        });

        res.json({
          success: true,
          enrollment: {
            deviceUuid: enrollment.deviceUuid,
            enrollmentCode: enrollment.enrollmentCode,
            expiresAt: enrollment.expiresAt.toISOString(),
          },
        });
      } catch (error) {
        if (error instanceof DeviceRevokedError) {
          // Revoked at the same moment as this request.
          return res
            .status(409)
            .json(
              deviceRevokedBody(
                error.deviceId,
                noEnrollmentCodeMessage(error.deviceId)
              )
            );
        }
        logger.error('Error regenerating enrollment code', {
          operation: 'broadcast-box:api:devices:regenerate-enroll',
          deviceId: req.params.id,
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
                : 'Failed to regenerate enrollment code',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/devices/:id/command
   * Execute a command on a device
   */
  router.post(
    '/:id/command',
    [
      param('id').isUUID().withMessage('Device ID must be a valid UUID'),
      body('action')
        .isString()
        .notEmpty()
        .withMessage('Command action is required'),
      body('payload')
        .optional()
        .isObject()
        .withMessage('Payload must be an object'),
    ],
    requirePermission('broadcast-box:devices:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        // A camera picture is not kept anywhere.
        if (isCameraPreview(req.body?.action)) {
          res.setHeader('Cache-Control', 'no-store');
        }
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

        // Check if DeviceCommandService is available
        if (!deviceCommandService) {
          return res.status(503).json({
            success: false,
            error: {
              message: 'Device command service not available',
            },
          });
        }

        // Validate device exists
        // Try to find device by UUID first (most common case)
        // If that fails, try by database ID (for backward compatibility)
        let device = await deviceManager.getDeviceByUuid(req.params.id);

        // If not found by UUID, try by database ID
        if (!device) {
          device = await deviceManager.getDevice(req.params.id);
        }

        if (!device) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Device not found',
            },
          });
        }

        // Use device UUID for command execution (DeviceCommandService expects UUID)
        const deviceUuid = device.deviceUuid;

        // Validate action is one of allowed actions
        const allowedActions = [
          'sources.set',
          'switch_source',
          'set_pip',
          'configure_pip',
          'pip.configure',
          'update_config',
          'get_status',
          'list_sources',
          'start_session',
          'stop_session',
          'preview.start',
          'preview.stop',
          'record.start',
          'record.stop',
          'record.list',
          'record.get',
          'stream.configure',
          'stream.start',
          'stream.stop',
          'stream.status',
          'quality.set',
          'watermark.upload',
          'watermark.set',
          'watermark.remove',
          'watermark.status',
          'upload.retry',
          'camera.controls.get',
          'camera.controls.set',
          'camera.controls.reset',
          'camera.preview.frame',
          'camera.preview.stop',
        ];
        if (req.body.action === 'set_visibility') {
          return res.status(400).json({
            success: false,
            error: {
              message:
                'set_visibility is no longer a device command. Use POST /api/v1/broadcast-box/sessions/:id/visibility with {"visibility": "in_camera" | "public", "record_private"?: boolean}',
            },
          });
        }
        if (!allowedActions.includes(req.body.action)) {
          return res.status(400).json({
            success: false,
            error: {
              message: `Invalid action: ${req.body.action}. Allowed actions: ${allowedActions.join(', ')}`,
            },
          });
        }

        // Extract user info for command source
        const userId = req.user?.id;
        if (!userId) {
          return res.status(401).json({
            success: false,
            error: {
              message: 'Authentication required',
            },
          });
        }

        // Deprecated: switch_source → sources.set (log and rewrite so device receives sources.set)
        let action = req.body.action;
        let payload = req.body.payload || {};
        if (action === 'switch_source') {
          coreWarn('switch_source is deprecated, use sources.set instead', {
            operation: 'broadcast-box:api:switch-source-deprecated',
            deviceId: deviceUuid,
          });
          action = 'sources.set';
          payload = {
            video: payload.videoSource,
            audio: payload.audioSource,
          };
        }

        // Execute command
        // Use device UUID for command execution (DeviceCommandService expects UUID)
        const commandResponse = await deviceCommandService.executeCommand({
          deviceId: deviceUuid, // Use device UUID, not the URL parameter
          action,
          payload,
          source: {
            type: 'user',
            userId,
            metadata: {
              ip: getClientIp(req),
              userAgent: req.headers['user-agent'],
            },
          },
        });

        // Return response
        if (commandResponse.success) {
          // Persist config to DB so it is recalled when user navigates back (device ACK only sends updated_keys, not values)
          if (action === 'update_config' && payload?.config) {
            try {
              await deviceManager.updateDevice(device.id, {
                config: payload.config,
              });
            } catch (persistErr) {
              logger.warn(
                'Failed to persist device config after update_config',
                {
                  operation: 'broadcast-box:api:devices:command-persist-config',
                  deviceId: device.id,
                  error:
                    persistErr instanceof Error
                      ? persistErr.message
                      : String(persistErr),
                }
              );
            }
          }
          // Persist RTMP url/platform (not stream_key) so UI can recall when user navigates back
          if (action === 'stream.configure' && payload?.url) {
            try {
              await deviceManager.updateDevice(device.id, {
                config: {
                  streaming: {
                    url: payload.url,
                    platform: payload.platform ?? 'generic',
                  },
                },
              });
            } catch (persistErr) {
              logger.warn(
                'Failed to persist stream config after stream.configure',
                {
                  operation: 'broadcast-box:api:devices:command-persist-stream',
                  deviceId: device.id,
                  error:
                    persistErr instanceof Error
                      ? persistErr.message
                      : String(persistErr),
                }
              );
            }
          }

          res.json({
            success: true,
            commandId: commandResponse.commandId,
            ack: commandResponse.ack,
            timestamp: commandResponse.timestamp.toISOString(),
          });
        } else {
          const isUnavailable =
            commandResponse.errorCode ===
            BroadcastBoxErrorCode.ERR_PREVIEW_UNAVAILABLE;
          const isTimeout =
            !isUnavailable &&
            (commandResponse.errorCode === 'TIMEOUT' ||
              (commandResponse.error &&
                /timeout|timed out/i.test(commandResponse.error)));
          const status = isUnavailable ? 409 : isTimeout ? 504 : 500;
          const message = isTimeout
            ? 'Device did not respond in time. Try again or check that the device is connected.'
            : commandResponse.error || 'Command execution failed';
          res.status(status).json({
            success: false,
            error: {
              code: commandResponse.errorCode ?? 'ERR_UNKNOWN',
              message,
              type: commandResponse.errorType ?? 'BroadcastBoxError',
              ...(commandResponse.errorDetails && {
                details: commandResponse.errorDetails,
              }),
            },
            commandId: commandResponse.commandId,
            timestamp: commandResponse.timestamp.toISOString(),
          });
        }
      } catch (error) {
        logger.error('Error executing device command', {
          operation: 'broadcast-box:api:devices:command',
          deviceId: req.params.id,
          action: req.body?.action,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            code: 'ERR_SERVICE_UNAVAILABLE',
            message: 'Failed to execute device command',
            type: 'BroadcastBoxError',
          },
        });
      }
    }
  );

  /**
   * POST /api/v1/broadcast-box/devices/:id/uploads/retry
   * Ask the device to retry its stuck uploads now (`upload.retry`, P0
   * contract section 4). Body: `{ session_id?: string }` — one recording
   * (the device's session id, i.e. the broadcast session id) or, without it,
   * every recording that needs attention. Only devices that advertise
   * `protocol.outbox` understand it; others get 409.
   */
  router.post(
    '/:id/uploads/retry',
    [
      param('id').isUUID().withMessage('Device ID must be a valid UUID'),
      body('session_id')
        .optional()
        .isString()
        .isLength({ min: 1, max: 128 })
        .matches(/^[A-Za-z0-9._:-]+$/)
        .withMessage('session_id must be a session id'),
    ],
    requirePermission('broadcast-box:devices:manage', logger),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({
            success: false,
            error: { message: 'Validation failed', details: errors.array() },
          });
        }
        if (!deviceCommandService) {
          return res.status(503).json({
            success: false,
            error: { message: 'Device command service not available' },
          });
        }
        let device = await deviceManager.getDeviceByUuid(req.params.id);
        if (!device) device = await deviceManager.getDevice(req.params.id);
        if (!device) {
          return res.status(404).json({
            success: false,
            error: { message: 'Device not found' },
          });
        }
        const userId = req.user?.id;
        if (!userId) {
          return res.status(401).json({
            success: false,
            error: { message: 'Authentication required' },
          });
        }

        // The live connection's flags win; before the device has reported on
        // this connection, fall back to the last flags stored on its row.
        const live = connectionTracker?.getProtocol?.(device.id);
        const flags =
          live !== undefined ? live : (device.capabilities?.protocol ?? null);
        if (!hasProtocolFlag(flags, 'outbox')) {
          return res.status(409).json({
            success: false,
            error: {
              code: BroadcastBoxErrorCode.ERR_INVALID_COMMAND,
              message:
                'This device does not support upload retry (its firmware has no durable upload queue). Restart the device to make it send its recordings again.',
              type: 'BroadcastBoxError',
            },
          });
        }

        const sessionId =
          typeof req.body?.session_id === 'string'
            ? req.body.session_id
            : undefined;
        const commandResponse = await deviceCommandService.retryUploads(
          device.deviceUuid,
          sessionId,
          {
            type: 'user',
            userId,
            metadata: {
              ip: getClientIp(req),
              userAgent: req.headers['user-agent'],
            },
          }
        );

        if (commandResponse.success) {
          return res.json({
            success: true,
            data: { rearmed: rearmedCount(commandResponse.ack) },
            commandId: commandResponse.commandId,
            timestamp: commandResponse.timestamp.toISOString(),
          });
        }
        const isTimeout =
          commandResponse.errorCode === 'TIMEOUT' ||
          (commandResponse.error &&
            /timeout|timed out/i.test(commandResponse.error));
        return res.status(isTimeout ? 504 : 500).json({
          success: false,
          error: {
            code: commandResponse.errorCode ?? 'ERR_UNKNOWN',
            message: isTimeout
              ? 'Device did not respond in time. Try again or check that the device is connected.'
              : commandResponse.error || 'Upload retry failed',
            type: commandResponse.errorType ?? 'BroadcastBoxError',
          },
          commandId: commandResponse.commandId,
          timestamp: commandResponse.timestamp.toISOString(),
        });
      } catch (error) {
        logger.error('Error requesting upload retry', {
          operation: 'broadcast-box:api:devices:upload-retry',
          deviceId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return res.status(500).json({
          success: false,
          error: {
            code: 'ERR_SERVICE_UNAVAILABLE',
            message: 'Failed to request upload retry',
            type: 'BroadcastBoxError',
          },
        });
      }
    }
  );

  /**
   * GET /api/v1/broadcast-box/devices/:id/health
   * Get device health status
   */
  router.get(
    '/:id/health',
    [param('id').isUUID().withMessage('Device ID must be a valid UUID')],
    requirePermission('broadcast-box:devices:view', logger),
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

        // Try to find device by UUID first (most common case)
        // If that fails, try by database ID (for backward compatibility)
        let device = await deviceManager.getDeviceByUuid(req.params.id);

        // If not found by UUID, try by database ID
        if (!device) {
          device = await deviceManager.getDevice(req.params.id);
        }

        if (!device) {
          return res.status(404).json({
            success: false,
            error: {
              message: 'Device not found',
            },
          });
        }

        // Activate device on first health check if enrolled (safety net for HTTP-only connections)
        if (device.status === 'enrolled') {
          try {
            await deviceManager.activateDevice(device.id);
            logger.debug('Device activated on first health check', {
              operation: 'broadcast-box:api:devices:health:activated',
              deviceId: device.id,
            });
            // Refresh device data after activation
            const refreshedDevice = await deviceManager.getDevice(device.id);
            if (refreshedDevice) {
              device.status = refreshedDevice.status;
            }
          } catch (error) {
            // Log but don't fail the health check
            logger.warn('Failed to activate device on health check', {
              operation: 'broadcast-box:api:devices:health:activation-failed',
              deviceId: device.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        // Get connection state if tracker is available
        const connectionState = connectionTracker
          ? connectionTracker.getConnectionState(device.id)
          : null;

        // What the device last reported. Until it has reported, its health
        // is not known — say so rather than answer "100, healthy".
        const reportedHealth = (
          connectionState?.state as { health?: unknown } | undefined
        )?.health;

        res.json({
          success: true,
          health: reportedHealth ?? {
            score: null,
            status: 'unknown',
            metrics: null,
          },
          connection: {
            connected: connectionState?.connected || false,
            endpoint: connectionState?.endpoint,
            lastHeartbeat:
              connectionState?.lastHeartbeat?.toISOString() ||
              device.lastSeenAt?.toISOString(),
            state: connectionState?.state,
          },
          lastUpdated: new Date().toISOString(),
        });
      } catch (error) {
        logger.error('Error getting device health', {
          operation: 'broadcast-box:api:devices:health',
          deviceId: req.params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            message: 'Failed to get device health',
          },
        });
      }
    }
  );

  return router;
}
