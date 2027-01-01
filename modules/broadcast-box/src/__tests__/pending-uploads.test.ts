import { describe, it, expect } from 'vitest';
import {
  pendingRecordings,
  pendingUploads,
} from '../realtime/device-room-handler.js';

describe('pendingUploads — what the device still has to deliver', () => {
  it('adds what is queued and what is uploading', () => {
    expect(pendingUploads({ queue_size: 2, active_uploads: 1 })).toBe(3);
    expect(pendingUploads({ queue_size: 0, active_uploads: 0 })).toBe(0);
  });

  it('counts a report that carries only one of the two', () => {
    expect(pendingUploads({ active_uploads: 1 })).toBe(1);
    expect(pendingUploads({ queue_size: 0 })).toBe(0);
  });

  it('is null — unknown, not zero — when the device reports no upload block', () => {
    expect(pendingUploads(undefined)).toBeNull();
    expect(pendingUploads(null)).toBeNull();
    expect(pendingUploads({})).toBeNull();
    expect(pendingUploads({ queue_size: 'many' })).toBeNull();
    expect(pendingUploads('busy')).toBeNull();
  });
});

describe('pendingRecordings — which recordings the outbox list says are pending', () => {
  it('is null when the report has no outbox list (older firmware)', () => {
    expect(pendingRecordings(undefined)).toBeNull();
    expect(pendingRecordings({})).toBeNull();
  });

  it('keeps every row not yet confirmed, with its record id', () => {
    expect(
      pendingRecordings([
        { session_id: 'a', civicpress_session_id: 'rec-a', state: 'uploading' },
        { session_id: 'b', state: 'recorded' },
        { session_id: 'c', state: 'needs_attention' },
        { session_id: 'd', state: 'finalized' },
        { session_id: 'e', state: 'confirmed' },
      ])
    ).toEqual([
      { sessionId: 'a', civicpressSessionId: 'rec-a' },
      { sessionId: 'b' },
      { sessionId: 'c' },
      { sessionId: 'd' },
    ]);
  });

  it('skips rows it cannot read', () => {
    expect(
      pendingRecordings([null, { state: 'uploading' }, { session_id: 'x' }])
    ).toEqual([]);
  });
});
