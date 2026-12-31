import type { Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { apiPath } from '../constants.js';

const COMMAND_PATH = new RegExp(
  `^${apiPath('broadcast-box')}/devices/[^/]+/command/?$`,
  'i'
);

/**
 * A request for one frame of a device's camera preview: up to five per second
 * while somebody has the picture settings open.
 */
export function isCameraFrameRequest(req: Request): boolean {
  return (
    req.method === 'POST' &&
    COMMAND_PATH.test(req.path) &&
    req.body?.action === 'camera.preview.frame'
  );
}

/**
 * Frames have their own window. In the general one, three minutes of preview
 * would use up everything the user's address may ask for in fifteen, and lock
 * them out of the whole application. Room for two people watching all along.
 */
export const cameraPreviewLimit = () =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_CAMERA_PREVIEW_MAX) || 10_000,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => !isCameraFrameRequest(req),
  });
