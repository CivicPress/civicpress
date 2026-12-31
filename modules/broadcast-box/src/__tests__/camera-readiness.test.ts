/**
 * Camera reliability: the box says whether its chosen camera and microphone
 * are connected (`sources.readiness`), the API repeats it while the box is
 * connected, and the picture settings commands reach the box and come back.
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
import { DeviceConnectionTracker } from '../services/device-connection-tracker.js';
import { parseSourceReadiness } from '../services/source-readiness.js';
import {
  type EventHandlerRegistry,
  createDefaultEventHandlers,
} from '../websocket/event-handlers.js';

const ID = '11111111-2222-4333-8444-555555555555';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
const CHECKED = 1798700000;

const report = (over: Record<string, unknown> = {}) => ({
  ready: false,
  checked_at: CHECKED,
  missing: [{ kind: 'video', role: 'main', configured: 'cam_a' }],
  ...over,
});
const parsed = {
  ready: false,
  checkedAt: new Date(CHECKED * 1000).toISOString(),
  missing: [{ kind: 'video', role: 'main', configured: 'cam_a' }],
};

describe('parseSourceReadiness', () => {
  it('reads a report, with or without a role', () => {
    expect(parseSourceReadiness(report())).toEqual(parsed);
    expect(
      parseSourceReadiness(
        report({ missing: [{ kind: 'audio', configured: 'mic' }] })
      )?.missing
    ).toEqual([{ kind: 'audio', role: null, configured: 'mic' }]);
    expect(
      parseSourceReadiness(report({ ready: true, missing: [] }))?.ready
    ).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['text', 'ready'],
    ['no verdict', report({ ready: 'no' })],
    ['no time', report({ checked_at: null })],
    ['an impossible time', report({ checked_at: 1e300 })],
    ['no list', report({ missing: undefined })],
    ['a list that is too long', report({ missing: Array(9).fill({}) })],
    ['another kind', report({ missing: [{ kind: 'tv', configured: 'x' }] })],
    [
      'another role',
      report({ missing: [{ kind: 'video', role: 'x', configured: 'x' }] }),
    ],
    ['no identifier', report({ missing: [{ kind: 'video' }] })],
    ['an empty entry', report({ missing: [null] })],
    ['ready with something missing', report({ ready: true })],
    ['not ready with nothing missing', report({ missing: [] })],
  ])('drops %s', (_name, input) => {
    expect(parseSourceReadiness(input)).toBeNull();
  });
});

describe('the devices API', () => {
  let roleDir: string;
  let server: Server;
  let base: string;
  let role: string;
  let tracker: DeviceConnectionTracker;
  let registry: EventHandlerRegistry;
  const executeCommand = vi.fn();
  const device: any = {
    id: ID,
    deviceUuid: ID,
    name: 'Box',
    status: 'active',
  };
  const deviceManager = {
    getDeviceByUuid: vi.fn(async () => device),
    getDevice: vi.fn(async () => device),
    listDevices: vi.fn(async () => [device]),
    getEnrollmentCodeStatus: vi.fn(async () => ({ exists: false })),
    activateDevice: vi.fn(),
    updateLastSeen: vi.fn(),
    updateDevice: vi.fn(async (_id: string, change: object) =>
      Object.assign(device, change)
    ),
  } as any;
  const deviceEventModel = { create: vi.fn(async () => undefined) } as any;

  beforeAll(async () => {
    roleDir = mkdtempSync(join(tmpdir(), 'bb-camera-'));
    initializeRoleManager(roleDir);
    tracker = new DeviceConnectionTracker(
      deviceManager,
      deviceEventModel,
      logger
    );
    registry = createDefaultEventHandlers(logger);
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
        { executeCommand } as any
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
  beforeEach(async () => {
    role = 'admin';
    executeCommand.mockReset();
    await tracker.unregisterConnection(ID);
    await tracker.registerConnection(ID, 'client-1', 'cloud');
  });

  const status = (payload: Record<string, unknown>) =>
    registry.handleEvent(
      {
        type: 'status',
        id: 's',
        timestamp: '',
        event: 'status',
        payload,
      } as any,
      {
        deviceId: ID,
        clientId: 'client-1',
        connectionTracker: tracker,
        deviceManager,
        deviceEventModel,
        logger,
      }
    );
  const seen = async () => {
    const list = await (await fetch(`${base}/devices`)).json();
    const one = await (await fetch(`${base}/devices/${ID}`)).json();
    expect(one.device.sourceReadiness).toEqual(list.devices[0].sourceReadiness);
    return list.devices[0].sourceReadiness;
  };

  it('repeats what the box last reported', async () => {
    expect(await seen()).toBeUndefined();
    await status({ sources: { readiness: report() } });
    expect(await seen()).toEqual(parsed);
    // A frame that is not about sources says nothing about them.
    await status({ state: 'idle' });
    expect(await seen()).toEqual(parsed);
    await status({
      sources: { readiness: report({ ready: true, missing: [] }) },
    });
    expect((await seen()).ready).toBe(true);
  });

  it.each([
    ['no longer says', {}],
    ['sends something malformed', { readiness: { ready: false } }],
  ])('claims nothing once the box %s', async (_name, sources) => {
    await status({ sources: { readiness: report() } });
    expect(await seen()).toEqual(parsed);
    await status({ sources });
    expect(await seen()).toBeUndefined();
  });

  it('claims nothing about a box that is not connected', async () => {
    await status({ sources: { readiness: report() } });
    expect(await seen()).toEqual(parsed);
    await tracker.unregisterConnection(ID, 'client-1');
    expect(await seen()).toBeUndefined();
    // …nor right after it comes back, before it has reported.
    await tracker.registerConnection(ID, 'client-2', 'cloud');
    expect(await seen()).toBeUndefined();
  });

  it('keeps the name of a camera that is no longer connected', async () => {
    const cam = { id: 2, identifier: 'cam_a', name: 'Razer Kiyo Pro' };
    const other = { id: 0, identifier: 'cam_b', name: 'Webcam' };
    const sources = (video: object[]) => ({
      sources: {
        video,
        audio: [],
        active: { video: { id: null, identifier: 'cam_a' }, audio: null },
        pip: {
          configured: true,
          main_source: { id: 'cam_a', identifier: 'cam_a' },
          pip_source: { id: 'cam_b', identifier: 'cam_b' },
        },
      },
    });
    await status(sources([cam, other]));
    await status(sources([cam, other]));
    for (let i = 0; i < 3; i++) await status(sources([other]));
    expect(device.activeSources.video.name).toBe('Razer Kiyo Pro');
    expect(device.pipConfig.mainSource.name).toBe('Razer Kiyo Pro');
  });

  const command = (action: string, payload: unknown) =>
    fetch(`${base}/devices/${ID}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, payload }),
    });

  it.each(['get', 'set', 'reset'])(
    "sends camera.controls.%s and returns the box's answer",
    async (verb) => {
      const answer = { camera: 'cam_a', connected: true, controls: [] };
      executeCommand.mockResolvedValue({
        success: true,
        commandId: 'c1',
        ack: { payload: answer },
        timestamp: new Date(),
      });
      const payload = { camera: 'cam_a', controls: { gain: 3 }, save: false };
      const res = await command(`camera.controls.${verb}`, payload);
      expect(res.status).toBe(200);
      expect((await res.json()).ack.payload).toEqual(answer);
      expect(executeCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          action: `camera.controls.${verb}`,
          payload,
        })
      );
    }
  );

  it("returns the box's error code, so the page can explain it", async () => {
    executeCommand.mockResolvedValue({
      success: false,
      commandId: 'c1',
      error: 'Unknown command type: camera.controls.get',
      errorCode: 'ERR_INVALID_COMMAND',
      timestamp: new Date(),
    });
    const res = await command('camera.controls.get', { camera: 'cam_a' });
    expect(res.ok).toBe(false);
    expect((await res.json()).error.code).toBe('ERR_INVALID_COMMAND');
  });

  it('refuses picture settings without broadcast-box:devices:manage', async () => {
    role = 'public';
    const res = await command('camera.controls.set', { camera: 'cam_a' });
    expect(res.status).toBe(403);
    expect(executeCommand).not.toHaveBeenCalled();
  });
});
