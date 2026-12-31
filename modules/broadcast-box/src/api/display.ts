/**
 * Room screen API: the town default, one box's own settings, and the image
 * a box downloads.
 *
 * Seeing needs `broadcast-box:devices:view`; changing a box needs
 * `broadcast-box:devices:manage`, changing the town default `config:manage`.
 */

import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import type { Logger } from '@civicpress/core';
import { requirePermission } from '../middleware/require-permission.js';
import type { DeviceAuthenticatedRequest } from '../middleware/device-auth.js';
import type { DisplayImage } from '../models/display-settings.js';
import type { DeviceManager } from '../services/device-manager.js';
import {
  isInUse,
  type DisplayDelivery,
  type DisplayService,
} from '../services/display-service.js';
import {
  DisplayImageError,
  IMAGE_MAX_BYTES,
} from '../services/display-image.js';
import {
  DisplayValidationError,
  SHA256_HEX,
} from '../services/display-settings.js';
import type { BroadcastDevice } from '../types/index.js';

type UserRequest = Request & { user?: { id: number; username?: string } };

const VIEW = 'broadcast-box:devices:view';
const MANAGE_BOX = 'broadcast-box:devices:manage';
const MANAGE_TOWN = 'config:manage';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const who = (req: UserRequest): string =>
  req.user?.username || String(req.user?.id ?? 'unknown');

function refuse(
  res: Response,
  status: number,
  code: string,
  message: string
): void {
  res.status(status).json({ success: false, error: { code, message } });
}

/** Run a handler; known refusals keep their status, anything else is 500. */
function handler(
  logger: Logger,
  run: (req: UserRequest, res: Response) => Promise<void>
): RequestHandler {
  return (req, res) => {
    run(req, res).catch((error: unknown) => {
      if (error instanceof DisplayValidationError) {
        return refuse(res, 400, 'VALIDATION_ERROR', error.message);
      }
      if (error instanceof DisplayImageError) {
        return refuse(res, error.httpStatus, error.code, error.message);
      }
      logger.error('Room screen request failed', {
        operation: 'broadcast-box:api:display',
        method: req.method,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        refuse(res, 500, 'INTERNAL_ERROR', 'The room screen request failed');
      }
    });
  };
}

const parseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: IMAGE_MAX_BYTES, files: 1, fields: 0, parts: 2 },
}).single('image');

/** One file in the form field `image`. Mounted after the permission check. */
function receiveImage(req: Request, res: Response, next: NextFunction): void {
  parseUpload(req, res, (error: unknown) => {
    if (error) {
      if ((error as { code?: string }).code === 'LIMIT_FILE_SIZE') {
        refuse(res, 413, 'IMAGE_TOO_LARGE', 'The image is larger than 10 MB');
      } else {
        refuse(
          res,
          400,
          'IMAGE_MISSING',
          'Send one image in the field "image"'
        );
      }
      return;
    }
    if (!req.file) {
      refuse(res, 400, 'IMAGE_MISSING', 'Send one image in the field "image"');
      return;
    }
    next();
  });
}

function sendImage(
  res: Response,
  found: { data: Buffer; image: DisplayImage } | null
): void {
  if (!found) {
    refuse(res, 404, 'NOT_FOUND', 'Not found');
    return;
  }
  res.setHeader('Content-Type', found.image.content_type);
  res.setHeader('Content-Length', String(found.data.length));
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(found.data);
}

/** `/display-defaults`: what every box shows unless it replaces it. */
export function createDisplayDefaultsRouter(
  display: DisplayService,
  logger: Logger
): Router {
  const router = Router();

  router.get(
    '/',
    requirePermission(VIEW, logger),
    handler(logger, async (_req, res) => {
      res.json({ success: true, defaults: await display.getDefaults() });
    })
  );

  // Body: any of image_fit, widgets, ended_text, ended_seconds, language.
  // What is left out keeps its value.
  router.put(
    '/',
    requirePermission(MANAGE_TOWN, logger),
    handler(logger, async (req, res) => {
      const defaults = await display.updateDefaults(req.body, who(req));
      res.json({ success: true, defaults });
    })
  );

  router.get(
    '/image',
    requirePermission(VIEW, logger),
    handler(logger, async (_req, res) => {
      sendImage(res, await display.readImage());
    })
  );

  router.post(
    '/image',
    requirePermission(MANAGE_TOWN, logger),
    receiveImage,
    handler(logger, async (req, res) => {
      const defaults = await display.setDefaultImage(
        req.file!.buffer,
        who(req)
      );
      res.json({ success: true, defaults });
    })
  );

  router.delete(
    '/image',
    requirePermission(MANAGE_TOWN, logger),
    handler(logger, async (req, res) => {
      const defaults = await display.removeDefaultImage(who(req));
      res.json({ success: true, defaults });
    })
  );

  return router;
}

/** `/devices/:id/display`: one box. */
export function createDeviceDisplayRouter(
  display: DisplayService,
  devices: Pick<DeviceManager, 'getDevice' | 'getDeviceByUuid'>,
  logger: Logger
): Router {
  const router = Router();

  const find = async (
    req: Request,
    res: Response
  ): Promise<BroadcastDevice | null> => {
    const id = req.params.id;
    const device = UUID.test(id)
      ? ((await devices.getDeviceByUuid(id)) ?? (await devices.getDevice(id)))
      : null;
    if (!device) refuse(res, 404, 'NOT_FOUND', 'Device not found');
    return device;
  };

  /** The box, when its screen may be changed. */
  const findForChange = async (
    req: Request,
    res: Response
  ): Promise<BroadcastDevice | null> => {
    const device = await find(req, res);
    if (!device) return null;
    if (!isInUse(device)) {
      refuse(res, 409, 'DEVICE_REVOKED', 'This device is no longer in use');
      return null;
    }
    if (!display.isSupported(device)) {
      refuse(
        res,
        409,
        'DISPLAY_NOT_SUPPORTED',
        'This device does not support a room screen'
      );
      return null;
    }
    return device;
  };

  const answer = async (
    res: Response,
    device: BroadcastDevice,
    delivery: DisplayDelivery
  ) => {
    res.json({
      success: true,
      display: await display.getDevice(device),
      delivery,
    });
  };

  router.get(
    '/:id/display',
    requirePermission(VIEW, logger),
    handler(logger, async (req, res) => {
      const device = await find(req, res);
      if (!device) return;
      res.json({ success: true, display: await display.getDevice(device) });
    })
  );

  // Body: { enabled?, overrides? }. `overrides` replaces all of the box's own
  // choices; {} makes it follow the town default again.
  router.put(
    '/:id/display',
    requirePermission(MANAGE_BOX, logger),
    handler(logger, async (req, res) => {
      const device = await findForChange(req, res);
      if (!device) return;
      const { enabled, overrides } = (req.body ?? {}) as Record<
        string,
        unknown
      >;
      const delivery = await display.updateDevice(
        device,
        { enabled, overrides },
        who(req)
      );
      await answer(res, device, delivery);
    })
  );

  router.get(
    '/:id/display/image',
    requirePermission(VIEW, logger),
    handler(logger, async (req, res) => {
      const device = await find(req, res);
      if (device) sendImage(res, await display.readImage(device));
    })
  );

  router.post(
    '/:id/display/image',
    requirePermission(MANAGE_BOX, logger),
    receiveImage,
    handler(logger, async (req, res) => {
      const device = await findForChange(req, res);
      if (!device) return;
      const delivery = await display.setDeviceImage(
        device,
        req.file!.buffer,
        who(req)
      );
      await answer(res, device, delivery);
    })
  );

  router.delete(
    '/:id/display/image',
    requirePermission(MANAGE_BOX, logger),
    handler(logger, async (req, res) => {
      const device = await findForChange(req, res);
      if (!device) return;
      const delivery = await display.removeDeviceImage(device, who(req));
      await answer(res, device, delivery);
    })
  );

  return router;
}

/**
 * `/device/display-image/:sha256`, for the box itself (device token). It gets
 * the image it should be showing now; any other hash is a plain 404.
 */
export function createDisplayImageRouter(
  display: DisplayService,
  deviceAuth: RequestHandler,
  logger: Logger
): Router {
  const router = Router();
  router.get(
    '/:sha256',
    deviceAuth,
    handler(logger, async (req, res) => {
      const { device } = req as DeviceAuthenticatedRequest;
      const { sha256 } = req.params;
      sendImage(
        res,
        device && SHA256_HEX.test(sha256)
          ? await display.readImageForBox(device.deviceId, sha256)
          : null
      );
    })
  );
  return router;
}
