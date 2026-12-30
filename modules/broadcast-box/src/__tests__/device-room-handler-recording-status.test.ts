/**
 * DeviceRoomHandler → RecordingStatusService routing (P0-D): a device's
 * `status` frame (protocol + outbox), `recording.status` and `upload.failed`
 * events must reach the service with the authenticated device id, through
 * the handler's real message dispatch.
 */
import { describe, it, expect, vi } from 'vitest';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';
import { DeviceConnectionTracker } from '../services/device-connection-tracker.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

function setup() {
  const recordingStatus = {
    recordProtocol: vi.fn().mockResolvedValue(null),
    applyOutbox: vi.fn().mockResolvedValue(0),
    applyStatus: vi.fn().mockResolvedValue({ applied: true }),
    handleUploadFailed: vi.fn().mockResolvedValue(true),
  };
  const deviceManager = {
    getDevice: vi.fn().mockResolvedValue(null),
    updateLastSeen: vi.fn().mockResolvedValue(undefined),
  };
  const deviceEventModel = { create: vi.fn().mockResolvedValue(undefined) };
  const connectionTracker = new DeviceConnectionTracker(
    deviceManager as any,
    deviceEventModel as any,
    logger
  );
  const handler = createDeviceRoomHandler({
    logger,
    deviceManager,
    connectionTracker,
    deviceEventModel,
    recordingStatus,
  } as any);
  const send = (message: any) =>
    (handler as any).handleDeviceMessage(
      {
        clientId: 'c-1',
        auth: { deviceAuth: { deviceId: 'bb-001', deviceUuid: 'u-1' } },
        broadcastToRoom: vi.fn(),
      },
      message
    );
  return { recordingStatus, send };
}

const outboxRow = {
  session_id: 's-1',
  civicpress_session_id: 'rec-1',
  state: 'uploading',
  attempts: 2,
  last_error: '',
  next_attempt_at: '',
  file_size: 10,
  updated_at: '2026-12-30T10:00:00Z',
};

describe('DeviceRoomHandler recording-status routing', () => {
  it('a status frame passes its protocol flags and outbox to the service', async () => {
    const { recordingStatus, send } = setup();
    const payload = {
      state: 'idle',
      protocol: { outbox: 1, cmd_dedupe: 1, capture_alert: 1 },
      outbox: [outboxRow],
    };
    await send({ type: 'status', payload });
    expect(recordingStatus.recordProtocol).toHaveBeenCalledWith(
      'bb-001',
      expect.objectContaining({ protocol: payload.protocol })
    );
    expect(recordingStatus.applyOutbox).toHaveBeenCalledWith('bb-001', [
      outboxRow,
    ]);
  });

  it('recording.status and upload.failed events reach the service', async () => {
    const { recordingStatus, send } = setup();
    await send({
      type: 'event',
      event: 'recording.status',
      id: 'e1',
      payload: outboxRow,
    });
    expect(recordingStatus.applyStatus).toHaveBeenCalledWith(
      'bb-001',
      outboxRow
    );
    const failed = { session_id: 's-1', error: 'boom', retry_count: 5 };
    await send({
      type: 'event',
      event: 'upload.failed',
      id: 'e2',
      payload: failed,
    });
    expect(recordingStatus.handleUploadFailed).toHaveBeenCalledWith(
      'bb-001',
      failed
    );
  });

  it('a legacy status frame without outbox does not touch the outbox', async () => {
    const { recordingStatus, send } = setup();
    await send({ type: 'status', payload: { state: 'idle' } });
    expect(recordingStatus.recordProtocol).toHaveBeenCalledTimes(1);
    expect(recordingStatus.applyOutbox).not.toHaveBeenCalled();
  });
});
