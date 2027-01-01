/**
 * P2 section 5 (review L6): the real DeviceCommandService passes `resume`
 * and `visibility` through on a resume start only, and a device ack error
 * code reaches the caller (SessionController reads `errorCode`).
 */
import { describe, it, expect, vi } from 'vitest';
import { DeviceCommandService } from '../services/device-command-service.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

function make() {
  const sent: any[] = [];
  const room = { sendToDevice: vi.fn((m: any) => (sent.push(m), true)) };
  const roomManager = {
    getRoom: vi.fn(() => room),
    getOrCreateRoom: vi.fn(() => room),
  };
  const device = { id: 'dev-1', deviceUuid: 'uuid-1', status: 'active' };
  const events = { create: vi.fn(async (_e: any) => undefined) };
  const svc = new DeviceCommandService(
    {
      createCommand: (action: string, payload: any, id: string) => ({
        type: 'command',
        id,
        action,
        payload,
        timestamp: new Date().toISOString(),
      }),
    } as any,
    {
      isConnected: () => true,
      getConnectedDevices: () => ['dev-1'],
      getConnectionState: () => null,
      getCurrentClientId: () => 'c-1',
    } as any,
    events as any,
    {
      getDeviceByUuid: vi.fn(async () => device),
      getDevice: vi.fn(async () => device),
    } as any,
    logger,
    { resolve: () => roomManager } as any
  );
  return { svc, sent, events };
}

async function untilSent(sent: any[], n = 1) {
  for (let i = 0; i < 100 && sent.length < n; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('DeviceCommandService: resume start_session (P2 section 5)', () => {
  it('a resume start carries resume:true and the visibility; an ordinary start does not', () => {
    const { svc } = make();
    const sanitize = (svc as any).sanitizeCommandPayload.bind(svc);
    expect(
      sanitize('start_session', {
        sessionId: 's',
        civicpressSessionId: 'r',
        config: { quality: 'high', video: '/dev/x' },
        resume: true,
        visibility: 'in_camera',
      })
    ).toEqual({
      sessionId: 's',
      civicpressSessionId: 'r',
      config: { quality: 'high' },
      resume: true,
      visibility: 'in_camera',
    });
    // The choice to record privately only when it is strictly true.
    const resume = { sessionId: 's', resume: true, visibility: 'in_camera' };
    expect(
      sanitize('start_session', {
        ...resume,
        record_private: true,
        after_seq: 0,
      })
    ).toMatchObject({ record_private: true, after_seq: 0 });
    for (const record_private of [false, 'true', 1, undefined]) {
      expect(
        sanitize('start_session', { ...resume, record_private, after_seq: 'x' })
      ).toEqual({
        sessionId: 's',
        civicpressSessionId: undefined,
        config: { quality: undefined },
        resume: true,
        visibility: 'in_camera',
      });
    }
    expect(
      sanitize('start_session', {
        sessionId: 's',
        record_private: true,
        after_seq: 2,
      })
    ).not.toHaveProperty('record_private');
    // fail closed: a resume naming no (or an unknown) visibility is in camera
    expect(
      sanitize('start_session', { sessionId: 's', resume: true }).visibility
    ).toBe('in_camera');
    expect(
      sanitize('start_session', {
        sessionId: 's',
        resume: true,
        visibility: 'PUBLIC',
      }).visibility
    ).toBe('in_camera');
    expect(
      sanitize('start_session', {
        sessionId: 's',
        resume: true,
        visibility: 'public',
      }).visibility
    ).toBe('public');
    expect(
      sanitize('start_session', {
        sessionId: 's',
        resume: 'yes',
        visibility: 'in_camera',
      })
    ).toEqual({
      sessionId: 's',
      civicpressSessionId: undefined,
      config: { quality: undefined },
    });
  });

  it('passes the session title on as one short line of text, or leaves it out', () => {
    const { svc } = make();
    const title = (value: unknown) =>
      (svc as any).sanitizeCommandPayload('start_session', {
        sessionId: 's',
        title: value,
      });
    expect(title('  Conseil\nmunicipal ').title).toBe('Conseil municipal');
    // Text, not HTML: nothing is escaped or removed, the box shows it as is.
    expect(title('<b>A & B</b>').title).toBe('<b>A & B</b>');
    expect(title('é'.repeat(300)).title).toBe('é'.repeat(200));
    for (const none of [undefined, '', '  ', 42, { a: 1 }]) {
      expect(title(none)).not.toHaveProperty('title');
    }
  });

  it.each([false, true])(
    'the wire command carries the source_override of the session (resume: %s)',
    async (resume) => {
      const { svc, sent } = make();
      const pending = svc.executeCommand({
        deviceId: 'dev-1',
        action: 'start_session',
        payload: {
          sessionId: 's',
          civicpressSessionId: 'r',
          config: {},
          source_override: { video: 'cam_b', audio: 'mic_b', other: 'x' },
          ...(resume ? { resume: true, visibility: 'public' } : {}),
        },
        source: { type: 'api' },
      });
      await untilSent(sent);
      expect(sent[0].payload.source_override).toEqual({
        video: 'cam_b',
        audio: 'mic_b',
      });
      svc.handleAckResponse({
        type: 'ack',
        commandId: sent[0].id,
        success: true,
      } as any);
      await pending;
    }
  );

  it('a start without a usable source_override sends none', () => {
    const { svc } = make();
    for (const source_override of [undefined, {}, { video: 7 }, 'cam_b']) {
      expect(
        (svc as any).sanitizeCommandPayload('start_session', {
          sessionId: 's',
          source_override,
        })
      ).not.toHaveProperty('source_override');
    }
  });

  it('the wire command and an ack errorCode ERR_NOTHING_TO_RESUME round-trip', async () => {
    const { svc, sent } = make();
    const pending = svc.executeCommand({
      deviceId: 'dev-1',
      action: 'start_session',
      payload: {
        sessionId: 's',
        civicpressSessionId: 'r',
        config: {},
        resume: true,
        visibility: 'in_camera',
      },
      source: { type: 'api' },
    });
    await untilSent(sent);
    expect(sent[0].payload).toMatchObject({
      resume: true,
      visibility: 'in_camera',
    });
    svc.handleAckResponse({
      type: 'ack',
      commandId: sent[0].id,
      success: false,
      error: 'nothing held',
      errorCode: 'ERR_NOTHING_TO_RESUME',
    } as any);
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ERR_NOTHING_TO_RESUME');
  });
});

describe('DeviceCommandService: the command audit names the device row', () => {
  it('a command addressed by the device UUID is logged under its row id', async () => {
    // device_events.device_id references broadcast_devices.id: the UUID the
    // devices route passes made every "pending" entry fail its foreign key.
    const { svc, sent, events } = make();
    const pending = svc.executeCommand({
      deviceId: 'uuid-1',
      action: 'get_status',
      payload: {},
      source: { type: 'api' },
    });
    await untilSent(sent);
    svc.handleAckResponse({
      type: 'ack',
      commandId: sent[0].id,
      success: true,
    } as any);
    await pending;
    const logged = events.create.mock.calls.map((c) => c[0]);
    expect(logged.map((e) => e.eventType)).toEqual([
      'command.get_status.pending',
      'command.get_status.success',
    ]);
    expect(logged.map((e) => e.deviceId)).toEqual(['dev-1', 'dev-1']);
  });
});
