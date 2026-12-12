import { describe, it, expect } from 'vitest';
import { pendingUploads } from '../realtime/device-room-handler.js';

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
