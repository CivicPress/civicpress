import { describe, it, expect } from 'vitest';
import {
  validateDefinition,
  validateMessage,
  PROTOCOL_VERSION,
} from '../index.js';

const TS = '2026-06-20T19:00:00.000Z';

// One valid fixture per message type in the catalog.
const VALID: Record<string, unknown> = {
  command: { type: 'command', id: '1', timestamp: TS, action: 'start_session', payload: {} },
  ack: { type: 'ack', id: '1', timestamp: TS, commandId: 'c1', success: true },
  'ack(error)': { type: 'ack', id: '1', timestamp: TS, commandId: 'c1', success: false, error: 'boom', errorCode: 'E1' },
  event: { type: 'event', id: '1', timestamp: TS, event: 'device.connected', payload: {} },
  status: { type: 'status', id: '1', timestamp: TS, payload: { connected: true } },
  heartbeat: { type: 'heartbeat', id: '1', timestamp: TS },
  'schedule.push': {
    type: 'schedule.push',
    id: '1',
    timestamp: TS,
    payload: { sessions: [{ id: 'pv-2026-06-09', scheduled_start: TS, scheduled_end: TS, visibility: 'public', assigned_device: 'bb-001', agenda: ['Call to order'] }] },
  },
  'session.manifest': {
    type: 'session.manifest',
    id: '1',
    timestamp: TS,
    payload: { session_id: 'pv-2026-06-09', capture: { device: 'bb-001', av_file: 'uuid-1', duration_s: 7440, segments: [{ start: 0, end: 7000, visibility: 'public' }, { start: 7000, end: 7440, visibility: 'in_camera' }] } },
  },
  'command(stream.configure)': { type: 'command', id: '1', timestamp: TS, action: 'stream.configure', payload: { platform: 'youtube', rtmp_url: 'rtmp://a/live2', stream_key: 'secret' } },
  'command(record.start)': { type: 'command', id: '1', timestamp: TS, action: 'record.start', payload: {} },
  'preview.offer': { type: 'preview.offer', id: '1', timestamp: TS, payload: { sdp: '...' } },
  'preview.answer': { type: 'preview.answer', id: '1', timestamp: TS, payload: { sdp: '...' } },
  'preview.ice_candidate': { type: 'preview.ice_candidate', id: '1', timestamp: TS, payload: { candidate: '...' } },
  'preview.stopped': { type: 'preview.stopped', id: '1', timestamp: TS },
  'connection.ack': { type: 'connection.ack', id: '1', timestamp: TS },
  re_enrolled: { type: 're_enrolled', id: '1', timestamp: TS },
  auth_failed: { type: 'auth_failed', id: '1', timestamp: TS },
  error: { type: 'error', id: '1', timestamp: TS, error: 'boom', errorCode: 'E1' },
};

describe('broadcast-protocol', () => {
  it('exposes the protocol version', () => {
    expect(PROTOCOL_VERSION).toBe('1.0.0-draft');
  });

  for (const [name, msg] of Object.entries(VALID)) {
    it(`accepts a valid ${name}`, () => {
      const r = validateMessage(msg);
      expect(r.valid, r.errors.join('; ')).toBe(true);
    });
  }

  it('rejects an unknown message type', () => {
    expect(validateMessage({ type: 'nope', id: '1', timestamp: TS }).valid).toBe(false);
  });
  it('rejects a command missing action', () => {
    expect(validateMessage({ type: 'command', id: '1', timestamp: TS }).valid).toBe(false);
  });
  it('rejects an ack missing commandId/success', () => {
    expect(validateMessage({ type: 'ack', id: '1', timestamp: TS }).valid).toBe(false);
  });
  it('rejects unknown top-level fields (strict envelope)', () => {
    expect(validateMessage({ type: 'heartbeat', id: '1', timestamp: TS, rogue: 1 }).valid).toBe(false);
  });
  it('rejects a schedule item without an id', () => {
    expect(validateMessage({ type: 'schedule.push', id: '1', timestamp: TS, payload: { sessions: [{ scheduled_start: TS }] } }).valid).toBe(false);
  });
  it('rejects a segment with a bad visibility', () => {
    expect(
      validateMessage({ type: 'session.manifest', id: '1', timestamp: TS, payload: { session_id: 's', capture: { device: 'bb-001', segments: [{ start: 0, end: 1, visibility: 'secret' }] } } }).valid
    ).toBe(false);
  });
  it('rejects a malformed timestamp', () => {
    expect(validateMessage({ type: 'heartbeat', id: '1', timestamp: 'not-a-date' }).valid).toBe(false);
  });
});

describe('room screen payloads', () => {
  const apply = {
    revision: 12,
    language: 'fr',
    settings: {
      enabled: true,
      image_fit: 'fill',
      widgets: {
        clock: true,
        status: true,
        next_meeting: true,
        title: true,
        elapsed: true,
      },
      ended_text: '',
      ended_seconds: 60,
    },
    image: {
      sha256: 'a'.repeat(64),
      size: 123456,
      content_type: 'image/jpeg',
    },
  };
  const status = {
    connected: true,
    resolution: '1920x1080',
    state: 'waiting',
    applied_revision: 12,
    image_sha256: null,
    error: null,
  };

  it('accepts display.apply, with and without an image', () => {
    expect(validateDefinition('displayApplyPayload', apply).errors).toEqual([]);
    expect(
      validateDefinition('displayApplyPayload', { ...apply, image: null }).valid
    ).toBe(true);
  });

  it.each([
    ['revision 0', { ...apply, revision: 0 }],
    ['an unknown language', { ...apply, language: 'de' }],
    [
      'an SVG image',
      { ...apply, image: { ...apply.image, content_type: 'image/svg+xml' } },
    ],
    [
      'a text over 120 characters',
      { ...apply, settings: { ...apply.settings, ended_text: 'x'.repeat(121) } },
    ],
  ])('refuses display.apply with %s', (_what, payload) => {
    expect(validateDefinition('displayApplyPayload', payload).valid).toBe(
      false
    );
  });

  it('checks the ack, the status and the session title', () => {
    expect(
      validateDefinition('displayApplyAckPayload', {
        applied_revision: 12,
        image: 'pending',
      }).valid
    ).toBe(true);
    expect(validateDefinition('displayStatus', status).errors).toEqual([]);
    expect(
      validateDefinition('displayStatus', { ...status, state: 'closed' }).valid
    ).toBe(true);
    expect(
      validateDefinition('displayStatus', { ...status, state: 'shut' }).valid
    ).toBe(false);
    expect(
      validateDefinition('startSessionPayload', { sessionId: 's', title: 'T' })
        .valid
    ).toBe(true);
    expect(
      validateDefinition('startSessionPayload', {
        sessionId: 's',
        title: 'x'.repeat(201),
      }).valid
    ).toBe(false);
  });

  it('leaves the envelope open: a bad display section is still a status', () => {
    expect(
      validateMessage({
        type: 'status',
        id: '1',
        timestamp: TS,
        payload: { display: { state: 'new-state' } },
      }).valid
    ).toBe(true);
  });
});

describe('closed sessions', () => {
  const gap = {
    at: 840,
    wall_start: '2026-06-22T20:14:00.000Z',
    wall_end: '2026-06-22T20:52:00.000Z',
    reason: 'closed',
    recorded: false,
    clock_sure: true,
  };
  const manifest = (capture: Record<string, unknown>) =>
    validateMessage({
      type: 'session.manifest',
      id: '1',
      timestamp: TS,
      payload: { session_id: 's', capture: { device: 'bb-001', ...capture } },
    });
  const { at: _at, ...unplaced } = gap;

  it('a manifest lists the closed periods, and may have no recording', () => {
    expect(manifest({ gaps: [gap, unplaced] }).errors).toEqual([]);
    expect(
      manifest({
        gaps: [unplaced],
        device_session_id: 'b-1',
        nothing_recorded: true,
      }).errors
    ).toEqual([]);
    expect(manifest({ gaps: [{ ...gap, recorded: 'no' }] }).valid).toBe(false);
    expect(manifest({ gaps: [{ ...gap, wall_end: '20:52' }] }).valid).toBe(
      false
    );
    expect(manifest({ nothing_recorded: false }).valid).toBe(false);
  });

  const sw = { seq: 3, visibility: 'in_camera', by: 'box', age_s: 1.5 };
  const salt = 'c2FsdHNhbHQ=';
  it.each([
    [
      'setVisibilityPayload',
      { sessionId: 's', visibility: 'in_camera', record_private: false },
      { visibility: 'closed' },
    ],
    [
      'setVisibilityPayload',
      { visibility: 'public', after_seq: 3, source_override: { video: 'v' } },
      { visibility: 'public', after_seq: -1 },
    ],
    [
      'visibilityAckPayload',
      { recording: 'stopping', record_private: false, switch_seq: 3 },
      { recording: 'maybe' },
    ],
    [
      'startSessionPayload',
      { sessionId: 's', resume: true, record_private: true, after_seq: 2 },
      { sessionId: 's', resume: true, after_seq: 'x' },
    ],
    [
      'sessionStatus',
      { session_id: 's', recording: 'off', record_private: false, switch: sw },
      { switch: { ...sw, by: 'clerk' } },
    ],
    [
      'heldSessionStatus',
      { session_id: 's', recording: 'off', switch: { ...sw, by: null } },
      { session_id: 's', recording: 'on' },
    ],
    [
      'controlStatus',
      {
        enabled: true,
        running: true,
        port: 8792,
        addresses: ['192.0.2.10'],
        fingerprint: null,
        wrong_pins: false,
        error: null,
      },
      { enabled: true },
    ],
    [
      'controlSetPinPayload',
      { pin_hash: `scrypt$16384$8$1$${salt}$${salt}` },
      { pin_hash: '12345678' },
    ],
    ['controlSetPinPayload', { pin_hash: null }, {}],
    ['controlSetPinAckPayload', { enabled: false, port: 8792 }, { port: 1 }],
  ])('%s', (name, good, bad) => {
    expect(validateDefinition(name, good).errors).toEqual([]);
    expect(validateDefinition(name, bad).valid).toBe(false);
  });
});
