/**
 * Event Handlers Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  EventHandlerRegistry,
  createDefaultEventHandlers,
} from '../websocket/event-handlers.js';
import type { Logger } from '@civicpress/core';
import type { EventMessage } from '../types/index.js';

// coreWarn goes to the core logger, not the context's; watch it here.
const { coreWarnSpy } = vi.hoisted(() => ({ coreWarnSpy: vi.fn() }));
vi.mock('@civicpress/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@civicpress/core')>();
  return {
    ...actual,
    coreWarn: (...args: Parameters<typeof actual.coreWarn>) => {
      coreWarnSpy(...args);
      return actual.coreWarn(...args);
    },
  };
});

describe('EventHandlerRegistry', () => {
  let registry: EventHandlerRegistry;
  let mockLogger: Logger;
  let mockContext: any;

  beforeEach(() => {
    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as any;

    mockContext = {
      deviceId: 'device-id',
      clientId: 'client-id',
      connectionTracker: {
        updateDeviceState: vi.fn(),
        recordMessageReceived: vi.fn(),
        resetStatusFailures: vi.fn(),
        updateExtendedStatus: vi.fn(),
      },
      deviceManager: {},
      deviceEventModel: {
        create: vi.fn().mockResolvedValue(undefined),
      },
      logger: mockLogger,
    };

    registry = new EventHandlerRegistry(mockLogger);
  });

  describe('registerHandler', () => {
    it('should register an event handler', () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      registry.registerHandler('test.event', handler);

      expect(registry.getRegisteredHandlers()).toContain('test.event');
    });
  });

  describe('handleEvent', () => {
    it('should handle registered event', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      registry.registerHandler('test.event', handler);

      const event: EventMessage = {
        type: 'event',
        id: 'event-id',
        timestamp: new Date().toISOString(),
        event: 'test.event',
        payload: {},
      };

      await registry.handleEvent(event, mockContext);

      expect(handler).toHaveBeenCalledWith(event, mockContext);
    });

    it('should ignore unknown events', async () => {
      const event: EventMessage = {
        type: 'event',
        id: 'event-id',
        timestamp: new Date().toISOString(),
        event: 'unknown.event',
        payload: {},
      };

      await registry.handleEvent(event, mockContext);

      // Should not throw, just log warning (coreWarn is used internally)
      // The registry uses coreWarn, not the logger directly
      expect(mockContext.deviceEventModel.create).not.toHaveBeenCalled();
    });

    it('should handle handler errors gracefully', async () => {
      const handler = vi.fn().mockRejectedValue(new Error('Handler error'));
      registry.registerHandler('test.event', handler);

      const event: EventMessage = {
        type: 'event',
        id: 'event-id',
        timestamp: new Date().toISOString(),
        event: 'test.event',
        payload: {},
      };

      // Should not throw
      await expect(
        registry.handleEvent(event, mockContext)
      ).resolves.not.toThrow();

      // Handler should have been called
      expect(handler).toHaveBeenCalled();
    });
  });
});

describe('createDefaultEventHandlers', () => {
  let registry: any;
  let mockContext: any;

  beforeEach(() => {
    const mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as any;

    mockContext = {
      deviceId: 'device-id',
      clientId: 'client-id',
      connectionTracker: {
        updateDeviceState: vi.fn(),
        recordMessageReceived: vi.fn(),
        resetStatusFailures: vi.fn(),
        updateExtendedStatus: vi.fn(),
      },
      deviceManager: {},
      deviceEventModel: {
        create: vi.fn().mockResolvedValue(undefined),
      },
      logger: mockLogger,
    };

    registry = createDefaultEventHandlers(mockLogger);
  });

  it('should handle device.connected event', async () => {
    const event: EventMessage = {
      type: 'event',
      id: 'event-id',
      timestamp: new Date().toISOString(),
      event: 'device.connected',
      payload: {
        deviceId: 'device-id',
        version: '1.0.0',
        capabilities: [],
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(mockContext.deviceEventModel.create).toHaveBeenCalled();
  });

  it('should persist quality presets from device.connected payload', async () => {
    const updateDevice = vi.fn().mockResolvedValue(undefined);
    mockContext.deviceManager = {
      getDevice: vi.fn().mockResolvedValue({
        id: 'device-id',
        capabilities: {},
      }),
      updateDevice,
    };

    const event: EventMessage = {
      type: 'event',
      id: 'event-id',
      timestamp: new Date().toISOString(),
      event: 'device.connected',
      payload: {
        deviceId: 'device-id',
        version: '1.0.0',
        capabilities: {
          quality: {
            presets: [
              {
                name: 'standard',
                video_bitrate_kbps: 4000,
                audio_bitrate_kbps: 192,
                resolution: [1920, 1080],
                framerate: 30,
              },
              {
                name: 'high',
                video_bitrate_kbps: 8000,
                audio_bitrate_kbps: 256,
                resolution: [1920, 1080],
                framerate: 60,
              },
            ],
            defaults: { recording: 'high' },
          },
        },
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(updateDevice).toHaveBeenCalledWith('device-id', {
      capabilities: expect.objectContaining({
        quality: {
          presets: [
            {
              name: 'standard',
              videoBitrateKbps: 4000,
              audioBitrateKbps: 192,
              resolution: [1920, 1080],
              framerate: 30,
            },
            {
              name: 'high',
              videoBitrateKbps: 8000,
              audioBitrateKbps: 256,
              resolution: [1920, 1080],
              framerate: 60,
            },
          ],
          defaults: { recording: 'high' },
        },
      }),
    });
  });

  it('should handle session.started event', async () => {
    const event: EventMessage = {
      type: 'event',
      id: 'event-id',
      timestamp: new Date().toISOString(),
      event: 'session.started',
      payload: {
        sessionId: 'session-id',
        state: 'recording',
        startedAt: new Date().toISOString(),
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(
      mockContext.connectionTracker.updateDeviceState
    ).toHaveBeenCalledWith('device-id', {
      status: 'recording',
      activeSessionId: 'session-id',
    });
    expect(mockContext.deviceEventModel.create).toHaveBeenCalled();
  });

  it('should handle session.complete event', async () => {
    const event: EventMessage = {
      type: 'event',
      id: 'event-id',
      timestamp: new Date().toISOString(),
      event: 'session.complete',
      payload: {
        sessionId: 'session-id',
        filePath: '/path/to/file.mp4',
        fileSize: 1000000,
        hash: 'file-hash',
        durationSeconds: 3600,
        completedAt: new Date().toISOString(),
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(
      mockContext.connectionTracker.updateDeviceState
    ).toHaveBeenCalledWith('device-id', {
      status: 'idle',
      activeSessionId: undefined,
    });
    expect(mockContext.deviceEventModel.create).toHaveBeenCalled();
  });

  it('should handle health.update event', async () => {
    const event: EventMessage = {
      type: 'event',
      id: 'event-id',
      timestamp: new Date().toISOString(),
      event: 'health.update',
      payload: {
        health: {
          score: 95,
          status: 'healthy',
          metrics: {
            cpuPercent: 30,
            memoryPercent: 45,
            diskPercent: 60,
          },
        },
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(mockContext.deviceEventModel.create).toHaveBeenCalled();
  });

  describe('status — the health the appliance reports', () => {
    const status = (payload: Record<string, unknown>): EventMessage => ({
      type: 'status',
      id: 'status-id',
      timestamp: new Date().toISOString(),
      event: 'status',
      payload: { device_id: 'device-id', ...payload },
    });
    const healthUpdates = () =>
      mockContext.connectionTracker.updateDeviceState.mock.calls
        .map((c: any[]) => c[1].health)
        .filter(Boolean);

    it('moves "last seen" on every report, not only on connect', async () => {
      const updateLastSeen = vi.fn().mockResolvedValue(undefined);
      mockContext.deviceManager = { updateLastSeen };

      await registry.handleEvent(status({}), mockContext);
      await registry.handleEvent(status({}), mockContext);

      expect(updateLastSeen).toHaveBeenCalledTimes(2);
      expect(updateLastSeen).toHaveBeenCalledWith(mockContext.deviceId);
    });

    it('still handles the report when "last seen" cannot be saved', async () => {
      mockContext.deviceManager = {
        updateLastSeen: vi.fn().mockRejectedValue(new Error('db locked')),
      };

      await registry.handleEvent(
        status({ resources: { cpu_percent: 1, healthy: true } }),
        mockContext
      );

      expect(healthUpdates()).toHaveLength(1);
    });

    it('reads the resources block the appliance sends', async () => {
      await registry.handleEvent(
        status({
          resources: {
            cpu_percent: 41.5,
            memory_percent: 62,
            disk_percent: 88,
            healthy: true,
          },
        }),
        mockContext
      );

      expect(healthUpdates()).toEqual([
        {
          score: 100,
          status: 'healthy',
          metrics: { cpuPercent: 41.5, memoryPercent: 62, diskPercent: 88 },
        },
      ]);
    });

    it('reports a device that says it is not healthy as unhealthy', async () => {
      await registry.handleEvent(
        status({ resources: { disk_percent: 99, healthy: false } }),
        mockContext
      );

      expect(healthUpdates()[0]).toMatchObject({
        score: 0,
        status: 'unhealthy',
        metrics: { cpuPercent: 0, memoryPercent: 0, diskPercent: 99 },
      });
    });

    it('records no health from a status that carries none', async () => {
      await registry.handleEvent(status({ state: 'idle' }), mockContext);
      expect(healthUpdates()).toEqual([]);
    });
  });

  it('should persist pip config from status with sources.pip.configured', async () => {
    const updateDevice = vi.fn().mockResolvedValue(undefined);
    mockContext.deviceManager = {
      getDevice: vi.fn().mockResolvedValue({
        id: 'device-id',
        capabilities: {
          videoSourceObjects: [
            { id: 0, identifier: 'hdmi1', name: 'HDMI 1' },
            { id: 1, identifier: 'hdmi2', name: 'HDMI 2' },
          ],
        },
      }),
      updateDevice,
    };

    // Use payload.pip (not payload.sources.pip) so only the pip block runs and updateDevice is called once with pipConfig
    const event: EventMessage = {
      type: 'status',
      id: 'status-id',
      timestamp: new Date().toISOString(),
      event: 'status',
      payload: {
        device_id: 'device-id',
        pip: {
          configured: true,
          supported: true,
          pip_source: 'hdmi2',
          main_source: 'hdmi1',
          position: 'top_right',
          size: 0.25,
        },
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(updateDevice).toHaveBeenCalledWith(
      'device-id',
      expect.objectContaining({
        pipConfig: expect.objectContaining({
          configured: true,
          supported: true,
          position: 'top_right',
          size: 0.25,
        }),
      })
    );
    const pipConfig = updateDevice.mock.calls[0][1].pipConfig;
    expect(pipConfig.pipSource).toBeDefined();
    expect(pipConfig.pipSource?.identifier).toBe('hdmi2');
    expect(pipConfig.mainSource).toBeDefined();
    expect(pipConfig.mainSource?.identifier).toBe('hdmi1');
  });

  it('should map pip.enabled to configured for backward compat in status', async () => {
    const updateDevice = vi.fn().mockResolvedValue(undefined);
    mockContext.deviceManager = {
      getDevice: vi.fn().mockResolvedValue({
        id: 'device-id',
        capabilities: { videoSourceObjects: [] },
      }),
      updateDevice,
    };

    const event: EventMessage = {
      type: 'status',
      id: 'status-id',
      timestamp: new Date().toISOString(),
      event: 'status',
      payload: {
        device_id: 'device-id',
        sources: {
          pip: {
            enabled: true,
            supported: true,
            pip_source: { id: 1, identifier: 'hdmi2' },
            main_source: { id: 0, identifier: 'hdmi1' },
            position: 'top_right',
            size: 0.25,
          },
        },
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(updateDevice).toHaveBeenCalledWith(
      'device-id',
      expect.objectContaining({
        pipConfig: expect.objectContaining({
          configured: true,
        }),
      })
    );
  });

  describe('picture-in-picture layout from a status report', () => {
    const MAIN = 'razer_kiyo_pro_usb_000000140_7';
    const INSET = 'usb3_video_usb3_video_usb_000000140_1';
    const cameras = [
      { id: 0, identifier: MAIN, name: 'Razer Kiyo Pro', available: true },
      { id: 1, identifier: INSET, name: 'USB3 Video', available: true },
      { id: 2, identifier: 'pip', name: 'Picture-in-Picture', type: 'virtual' },
    ];
    let updateDevice: ReturnType<typeof vi.fn>;
    const deviceWith = (pipConfig?: unknown) => {
      coreWarnSpy.mockClear();
      updateDevice = vi.fn().mockResolvedValue(undefined);
      mockContext.deviceManager = {
        getDevice: vi.fn().mockResolvedValue({
          id: 'device-id',
          capabilities: { videoSourceObjects: cameras },
          pipConfig,
        }),
        updateDevice,
      };
    };
    const report = (pip: unknown) =>
      registry.handleEvent(
        {
          type: 'status',
          id: 'status-id',
          timestamp: new Date().toISOString(),
          event: 'status',
          payload: { device_id: 'device-id', pip },
        } as EventMessage,
        mockContext
      );
    const stored = () => {
      const call = updateDevice.mock.calls.find((c) => c[1]?.pipConfig);
      return call?.[1].pipConfig;
    };
    // What status_reporter.py sends once a layout is set (the box on the
    // test instance, 2026-12-29).
    const firmwarePip = {
      configured: true,
      pip_source: { id: INSET, identifier: INSET },
      main_source: { id: MAIN, identifier: MAIN },
      position: 'bottom_left',
      size: 0.2,
      supported: true,
    };

    it('stores the layout the firmware reports, sources as objects', async () => {
      deviceWith();
      await report(firmwarePip);
      expect(coreWarnSpy).not.toHaveBeenCalled();
      expect(stored()).toEqual({
        supported: true,
        configured: true,
        pipSource: cameras[1],
        mainSource: cameras[0],
        position: 'bottom_left',
        size: 0.2,
      });
    });

    it('still accepts sources as plain identifiers', async () => {
      deviceWith();
      await report({ ...firmwarePip, pip_source: INSET, main_source: MAIN });
      expect(stored()).toMatchObject({
        pipSource: cameras[1],
        mainSource: cameras[0],
      });
    });

    it('keeps a source it cannot match by its identifier', async () => {
      deviceWith();
      await report({
        ...firmwarePip,
        pip_source: { id: 'gone_cam', identifier: 'gone_cam' },
      });
      expect(stored().pipSource).toMatchObject({ identifier: 'gone_cam' });
      expect(stored().mainSource).toEqual(cameras[0]);
    });

    it('a malformed field becomes null or the default, the rest is kept', async () => {
      deviceWith();
      await report({
        configured: true,
        supported: true,
        pip_source: 42.5,
        main_source: { id: MAIN, identifier: MAIN },
        position: { x: 1 },
        size: 'big',
      });
      expect(stored()).toEqual({
        supported: true,
        configured: true,
        pipSource: null,
        mainSource: cameras[0],
        position: 'top_right',
        size: 0.25,
      });
    });

    it('a status with no layout, or a junk one, never throws', async () => {
      for (const pip of [null, 7, 'pip', []]) {
        deviceWith();
        await report(pip);
        expect(coreWarnSpy).not.toHaveBeenCalled();
        // Nothing to store: no layout is written over the one on file.
        expect(stored()).toBeUndefined();
      }
    });

    it('does not rewrite a layout that has not changed', async () => {
      deviceWith();
      await report(firmwarePip);
      const first = stored();
      deviceWith(JSON.parse(JSON.stringify(first)));
      await report(firmwarePip);
      expect(updateDevice).not.toHaveBeenCalled();
    });

    it('rewrites the layout when it changes', async () => {
      deviceWith();
      await report(firmwarePip);
      const first = JSON.parse(JSON.stringify(stored()));
      deviceWith(first);
      await report({ ...firmwarePip, position: 'top_left' });
      expect(stored()).toMatchObject({ position: 'top_left' });
    });
  });

  it('should update active sources from status and treat pip as active when video is pip', async () => {
    const updateDevice = vi.fn().mockResolvedValue(undefined);
    mockContext.deviceManager = {
      getDevice: vi.fn().mockResolvedValue({
        id: 'device-id',
        capabilities: {
          videoSourceObjects: [
            { id: 0, identifier: 'hdmi1', name: 'HDMI 1' },
            { id: 1, identifier: 'pip', name: 'Picture-in-Picture' },
          ],
          audioSourceObjects: [
            { id: 0, identifier: 'usb_audio', name: 'USB Audio' },
          ],
        },
      }),
      updateDevice,
    };

    const event: EventMessage = {
      type: 'status',
      id: 'status-id',
      timestamp: new Date().toISOString(),
      event: 'status',
      payload: {
        device_id: 'device-id',
        sources: {
          active: {
            video: { id: 1, identifier: 'pip' },
            audio: { id: 0, identifier: 'usb_audio' },
          },
        },
      },
    };

    await registry.handleEvent(event, mockContext);

    expect(updateDevice).toHaveBeenCalledWith(
      'device-id',
      expect.objectContaining({
        activeSources: expect.objectContaining({
          video: expect.objectContaining({ identifier: 'pip' }),
          audio: expect.objectContaining({ identifier: 'usb_audio' }),
        }),
      })
    );
  });
});
