/**
 * The control page on a box: create, replace and remove its PIN, and download
 * its certificate. All need `broadcast-box:devices:manage`. What the box
 * reports about the page is part of the device (`control`).
 */

import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type { Logger } from '@civicpress/core';
import { requirePermission } from '../middleware/require-permission.js';
import type { DeviceCommandService } from '../services/device-command-service.js';
import type { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import type { DeviceManager } from '../services/device-manager.js';
import {
  controlAck,
  fetchControlCertificate,
  newControlPin,
} from '../services/control-page.js';
import { isInUse } from '../services/display-service.js';
import { hasProtocolFlag } from '../services/recording-status.js';
import type { BroadcastDevice } from '../types/index.js';

const CERTIFICATE_REFUSALS = {
  mismatch: [
    'CERTIFICATE_MISMATCH',
    'The certificate found is not the one this device reported',
  ],
  not_limited: [
    'CERTIFICATE_NOT_LIMITED',
    'The certificate is not limited to the addresses of this device',
  ],
  unreachable: [
    'CERTIFICATE_UNREACHABLE',
    'CivicPress could not reach the control page of this device',
  ],
} as const;

type UserRequest = Request & { user?: { id: number } };

const MANAGE = 'broadcast-box:devices:manage';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function refuse(
  res: Response,
  status: number,
  code: string,
  message: string
): void {
  res.status(status).json({ success: false, error: { code, message } });
}

export function createControlPageRouter(
  devices: Pick<DeviceManager, 'getDevice' | 'getDeviceByUuid'>,
  tracker: Pick<
    DeviceConnectionTracker,
    'isConnected' | 'getConnectionState' | 'updateExtendedStatus'
  >,
  commands: Pick<DeviceCommandService, 'executeCommand'>,
  logger: Logger
): Router {
  const router = Router();

  /** The box of the request, when it is connected and has such a page. */
  const handler =
    (
      run: (
        req: UserRequest,
        res: Response,
        device: BroadcastDevice
      ) => Promise<void>
    ): RequestHandler =>
    async (req, res) => {
      // A PIN is in the answer once, and nowhere else.
      res.setHeader('Cache-Control', 'no-store');
      try {
        const id = req.params.id;
        const device = UUID.test(id)
          ? ((await devices.getDeviceByUuid(id)) ??
            (await devices.getDevice(id)))
          : null;
        if (!device) return refuse(res, 404, 'NOT_FOUND', 'Device not found');
        if (!isInUse(device)) {
          return refuse(
            res,
            409,
            'DEVICE_REVOKED',
            'This device is no longer in use'
          );
        }
        if (!tracker.isConnected(device.id)) {
          return refuse(
            res,
            409,
            'DEVICE_NOT_CONNECTED',
            'This device is offline'
          );
        }
        const flags =
          tracker.getConnectionState(device.id)?.protocol ??
          device.capabilities?.protocol;
        if (!hasProtocolFlag(flags, 'control_page')) {
          return refuse(
            res,
            409,
            'CONTROL_PAGE_NOT_SUPPORTED',
            'This device has no control page'
          );
        }
        await run(req, res, device);
      } catch (error) {
        logger.error('Control page request failed', {
          operation: 'broadcast-box:api:control-page',
          method: req.method,
          error: error instanceof Error ? error.message : String(error),
        });
        refuse(res, 500, 'INTERNAL_ERROR', 'The control page request failed');
      }
    };

  /** Send the hash (null: switch the page off); what the box then says. */
  const setPin = async (
    req: UserRequest,
    device: BroadcastDevice,
    pinHash: string | null
  ) => {
    const result = await commands.executeCommand({
      deviceId: device.deviceUuid,
      action: 'control.set_pin',
      payload: { pin_hash: pinHash },
      source: { type: 'user', userId: req.user?.id },
    });
    const ack = result.success ? controlAck(result.ack?.payload) : null;
    if (!ack) return null;
    // Shown at once; the next report brings the rest.
    const known = tracker.getConnectionState(device.id)?.control;
    tracker.updateExtendedStatus(device.id, {
      control: {
        running: false,
        addresses: [],
        fingerprint: null,
        wrong_pins: false,
        error: null,
        ...known,
        enabled: ack.enabled,
        ...(ack.enabled ? {} : { running: false }),
        port: ack.port ?? known?.port ?? 0,
      },
    });
    return ack;
  };

  router.post(
    '/:id/control-pin',
    requirePermission(MANAGE, logger),
    handler(async (req, res, device) => {
      const { pin, pinHash } = await newControlPin();
      const ack = await setPin(req, device, pinHash);
      if (!ack) {
        return refuse(
          res,
          502,
          'PIN_NOT_CONFIRMED',
          'The device did not confirm the new PIN. Create another one.'
        );
      }
      res.json({ success: true, pin, enabled: ack.enabled });
    })
  );

  router.delete(
    '/:id/control-pin',
    requirePermission(MANAGE, logger),
    handler(async (req, res, device) => {
      const ack = await setPin(req, device, null);
      if (!ack || ack.enabled) {
        return refuse(
          res,
          502,
          'PIN_NOT_CONFIRMED',
          'The device did not confirm that its control page is off'
        );
      }
      res.json({ success: true });
    })
  );

  // Takes no address: the server connects only to those the box reported.
  router.get(
    '/:id/control-certificate',
    requirePermission(MANAGE, logger),
    handler(async (_req, res, device) => {
      const control = tracker.getConnectionState(device.id)?.control;
      if (!control?.running || !control.fingerprint || !control.port) {
        return refuse(
          res,
          409,
          'CONTROL_PAGE_OFF',
          'The control page of this device is not running'
        );
      }
      const found = await fetchControlCertificate(control);
      if ('error' in found) {
        logger.warn('Control page certificate not given out', {
          operation: 'broadcast-box:api:control-certificate',
          deviceId: device.id,
          reason: found.error,
        });
        const [code, message] = CERTIFICATE_REFUSALS[found.error];
        return refuse(res, 502, code, message);
      }
      res.setHeader('Content-Type', 'application/x-x509-ca-cert');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="broadcast-box.crt"'
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(found.pem);
    })
  );

  return router;
}
