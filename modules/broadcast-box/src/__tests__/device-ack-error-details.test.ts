/**
 * What a device says about a refused command reaches the caller: from the raw
 * ack message, through the handler and the command service. Without it a start
 * refused for a missing camera cannot name the camera or offer another one.
 */
import { describe, it, expect, vi } from 'vitest';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';
import { DeviceCommandService } from '../services/device-command-service.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;
const details = {
  missing: [{ kind: 'video', role: null, configured: 'cam_a' }],
  available: { video: [{ identifier: 'cam_b', name: 'Webcam' }], audio: [] },
};
const refusal = { success: false, errorCode: 'ERR_SOURCE_MISSING' };

describe('the details of a refused command', () => {
  it.each([
    [
      'beside the error code',
      { ...refusal, error: 'x', errorDetails: details },
    ],
    [
      'in the payload',
      { payload: { ...refusal, error: 'x', errorDetails: details } },
    ],
    [
      'in an error object',
      {
        success: false,
        error: { code: 'ERR_SOURCE_MISSING', message: 'x', details },
      },
    ],
  ])('reach whoever sent it (%s)', async (_where, ack) => {
    const commandService: any = Object.create(DeviceCommandService.prototype);
    const settled = new Promise((resolve, reject) => {
      commandService.pendingCommands = new Map([['c-1', { resolve, reject }]]);
    });
    const handler = createDeviceRoomHandler({
      logger,
      deviceCommandService: commandService,
    } as any);
    settled.catch(() => {});
    await (handler as any).handleDeviceMessage(
      {
        clientId: 'c',
        auth: { deviceAuth: { deviceId: 'bb-001', deviceUuid: 'u-1' } },
        broadcastToRoom: vi.fn(),
      },
      { type: 'ack', id: 'a-1', commandId: 'c-1', ...ack }
    );
    await expect(settled).rejects.toMatchObject({
      code: 'ERR_SOURCE_MISSING',
      details,
    });
  });
});
