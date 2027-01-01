import { describe, it, expect } from 'vitest';
import { toDbTimestamp } from '../stores/record-store.js';

describe('toDbTimestamp: the one text form of the records date columns', () => {
  it('turns an ISO string or a Date into SQLite form, UTC, whole seconds', () => {
    expect(toDbTimestamp('2026-12-31T23:18:08.779Z')).toBe(
      '2026-12-31 23:18:08'
    );
    expect(toDbTimestamp('2026-12-31T18:18:08-05:00')).toBe(
      '2026-12-31 23:18:08'
    );
    expect(toDbTimestamp(new Date('2027-01-01T00:00:00Z'))).toBe(
      '2027-01-01 00:00:00'
    );
  });

  it('keeps the SQLite form as it is (read as UTC)', () => {
    expect(toDbTimestamp('2026-12-28 23:36:59')).toBe('2026-12-28 23:36:59');
  });

  it('is null for anything that is not a date', () => {
    for (const v of [undefined, null, '', 'yesterday', 42]) {
      expect(toDbTimestamp(v)).toBeNull();
    }
  });
});
