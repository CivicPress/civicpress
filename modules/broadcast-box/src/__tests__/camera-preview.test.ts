/**
 * Camera preview: the command service on its own. The whole way through the
 * real sockets is in tests/broadcast-box/device-ws-camera-preview.test.ts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DeviceCommandService,
  redactSecretFields,
} from '../services/device-command-service.js';
import { carriesPicture } from '../utils/camera-preview.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function make(list: () => Promise<any[]> = async () => []) {
  const sendToDevice = vi.fn((_command: any) => true);
  const create = vi.fn(async (_event: any): Promise<any> => undefined);
  const device = { id: 'dev-1', deviceUuid: 'uuid-1' };
  const service = new DeviceCommandService(
    {
      createCommand: (action: string, payload: any, id: string) => ({
        action,
        payload,
        id,
      }),
    } as any,
    { isConnected: () => true, getCurrentClientId: () => 'c-1' } as any,
    { create } as any,
    { getDeviceByUuid: async () => device } as any,
    logger,
    { resolve: () => ({ getRoom: () => ({ sendToDevice }) }) } as any,
    { list } as any
  );
  const frame = () =>
    service.executeCommand({
      deviceId: 'uuid-1',
      action: 'camera.preview.frame',
      payload: { camera: 'cam_a' },
      source: { type: 'user', userId: 7 },
    });
  return { service, frame, sendToDevice, create };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('camera preview commands', () => {
  it('gives up on a frame after 8 seconds', async () => {
    vi.useFakeTimers();
    const { frame } = make();
    let result: any;
    void frame().then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(7999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toMatchObject({ success: false, errorCode: 'TIMEOUT' });
  });

  it('asks for no picture when the sessions cannot be read', async () => {
    const { frame, sendToDevice } = make(async () => {
      throw new Error('database is locked');
    });
    expect((await frame()).success).toBe(false);
    expect(sendToDevice).not.toHaveBeenCalled();
  });

  it('tries again to log who watches when that failed', async () => {
    const { service, frame, sendToDevice, create } = make();
    sendToDevice.mockImplementation(({ id }) => {
      queueMicrotask(() =>
        service.handleAckResponse({ commandId: id, success: true } as any)
      );
      return true;
    });
    create.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    for (let i = 0; i < 4; i++) expect((await frame()).success).toBe(true);
    // The one that failed and the one that worked; none for the frames after.
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.lastCall?.[0]).toMatchObject({
      eventType: 'camera.preview.started',
    });
  });

  it.each([
    [{ payload: { jpeg: 'x' } }],
    [{ result: { jpeg: 'x' } }],
    [{ payload: { result: { jpeg: 'x' } } }],
  ])('finds a picture in %j, and keeps it out of logs', (ack) => {
    expect(carriesPicture(ack)).toBe(true);
    expect(JSON.stringify(redactSecretFields(ack))).not.toContain('"x"');
  });

  it('finds none in an ordinary ack', () => {
    expect(carriesPicture({ payload: { camera: 'cam_a', data: [1] } })).toBe(
      false
    );
    expect(carriesPicture(null)).toBe(false);
  });
});
