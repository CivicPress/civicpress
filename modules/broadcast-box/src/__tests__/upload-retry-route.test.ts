/**
 * `upload.retry` (P0 contract section 4): the command service method, the
 * ack reader, and POST /devices/:id/uploads/retry — gated like the other
 * device-command routes (broadcast-box:devices:manage) and refused with 409
 * for a device that does not advertise `protocol.outbox`.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { initializeRoleManager } from '@civicpress/core';
import { createDevicesRouter } from '../api/devices.js';
import {
  DeviceCommandService,
  rearmedCount,
} from '../services/device-command-service.js';

const UUID = '11111111-2222-4333-8444-555555555555';
const SESSION = '99999999-8888-4777-8666-555555555555';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

describe('DeviceCommandService.retryUploads', () => {
  it('sends upload.retry with session_id, or no filter', async () => {
    const svc = new DeviceCommandService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      logger
    );
    const exec = vi
      .spyOn(svc, 'executeCommand')
      .mockResolvedValue({ success: true } as any);
    await svc.retryUploads(UUID, SESSION, { type: 'api' });
    expect(exec).toHaveBeenLastCalledWith({
      deviceId: UUID,
      action: 'upload.retry',
      payload: { session_id: SESSION },
      source: { type: 'api' },
    });
    await svc.retryUploads(UUID, undefined, { type: 'api' });
    expect(exec.mock.lastCall?.[0].payload).toEqual({});
  });

  it('reads rearmed from the ack in any of its normalised shapes', () => {
    expect(
      rearmedCount({ payload: { success: true, data: { rearmed: 3 } } })
    ).toBe(3);
    expect(rearmedCount({ data: { rearmed: 2 } })).toBe(2);
    expect(rearmedCount({ payload: { rearmed: 1 } })).toBe(1);
    expect(rearmedCount({ payload: { data: { rearmed: -1 } } })).toBeNull();
    expect(rearmedCount(undefined)).toBeNull();
  });
});

describe('POST /devices/:id/uploads/retry', () => {
  let roleDir: string;
  let server: Server;
  let base: string;
  let role = 'admin';
  let liveProtocol: any;
  let device: any;
  const commandService = { retryUploads: vi.fn() } as any;
  const deviceManager = {
    getDeviceByUuid: vi.fn(async (id: string) =>
      device && id === UUID ? device : null
    ),
    getDevice: vi.fn(async () => null),
  } as any;
  const tracker = { getProtocol: vi.fn(() => liveProtocol) } as any;

  beforeAll(async () => {
    roleDir = mkdtempSync(join(tmpdir(), 'bb-upload-retry-'));
    initializeRoleManager(roleDir);
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = { id: 7, username: 'op', role };
      next();
    });
    app.use(
      '/devices',
      createDevicesRouter(
        deviceManager,
        {} as any,
        logger,
        tracker,
        undefined,
        commandService
      )
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(roleDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    role = 'admin';
    liveProtocol = { outbox: 1, cmd_dedupe: 1, capture_alert: 1 };
    device = { id: 'db-1', deviceUuid: UUID, capabilities: {} };
    commandService.retryUploads.mockReset();
    commandService.retryUploads.mockResolvedValue({
      success: true,
      commandId: 'cmd-1',
      ack: { payload: { success: true, data: { rearmed: 2 } } },
      timestamp: new Date('2026-12-30T12:00:00Z'),
    });
  });

  const post = (body: unknown = {}, id = UUID) =>
    fetch(`${base}/devices/${id}/uploads/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('sends upload.retry for one session and returns rearmed', async () => {
    const res = await post({ session_id: SESSION });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      success: true,
      data: { rearmed: 2 },
      commandId: 'cmd-1',
    });
    expect(commandService.retryUploads).toHaveBeenCalledWith(
      UUID,
      SESSION,
      expect.objectContaining({ type: 'user', userId: 7 })
    );
  });

  it('without session_id retries everything that needs attention', async () => {
    const res = await post({});
    expect(res.status).toBe(200);
    expect(commandService.retryUploads.mock.lastCall?.[1]).toBeUndefined();
  });

  it('403 for a role without broadcast-box:devices:manage', async () => {
    role = 'public';
    const res = await post({});
    expect(res.status).toBe(403);
    expect(commandService.retryUploads).not.toHaveBeenCalled();
  });

  it('409 for a legacy device (reported without protocol)', async () => {
    liveProtocol = null;
    device.capabilities = { protocol: { outbox: 1 } }; // stale row ignored
    const res = await post({});
    expect(res.status).toBe(409);
    expect(commandService.retryUploads).not.toHaveBeenCalled();
  });

  it('falls back to the stored flags before the device has reported', async () => {
    liveProtocol = undefined;
    device.capabilities = { protocol: { outbox: 1 } };
    expect((await post({})).status).toBe(200);
    device.capabilities = {};
    expect((await post({})).status).toBe(409);
  });

  it('400 on a malformed session_id, 404 on an unknown device', async () => {
    expect((await post({ session_id: '../../etc' })).status).toBe(400);
    expect((await post({ session_id: 42 })).status).toBe(400);
    device = null;
    expect((await post({})).status).toBe(404);
  });

  it('504 when the device does not answer in time', async () => {
    commandService.retryUploads.mockResolvedValue({
      success: false,
      commandId: 'cmd-2',
      error: 'Command timeout',
      errorCode: 'TIMEOUT',
      timestamp: new Date(),
    });
    const res = await post({});
    expect(res.status).toBe(504);
  });

  it('a switch to or from in camera is not a generic device command', async () => {
    role = 'admin';
    device = { id: 'dev-1', deviceUuid: UUID };
    const res = await fetch(`${base}/devices/${UUID}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'set_visibility',
        payload: { visibility: 'public' },
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toMatch(
      /^Invalid action: set_visibility.*\/sessions\/:id\/visibility/
    );
  });
});
