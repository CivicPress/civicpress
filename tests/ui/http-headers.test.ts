import { describe, it, expect } from 'vitest';
import { setHeader } from '~/utils/http-headers';

/** What `fetch` would actually send for a plain header map. */
const sent = (headers: Record<string, string>, name: string) =>
  new Headers(headers).get(name);

describe('setHeader', () => {
  it('replaces a same-named header written in another case', () => {
    // The shape that broke reloads: the caller's own Authorization comes back
    // from ofetch lower-cased, then the API client adds its own.
    const headers = { authorization: 'Bearer abc' };
    setHeader(headers, 'Authorization', 'Bearer abc');

    expect(Object.keys(headers)).toEqual(['Authorization']);
    // One credential on the wire — not "Bearer abc, Bearer abc" (a 401).
    expect(sent(headers, 'Authorization')).toBe('Bearer abc');
  });

  it('lets the new value win over the old one', () => {
    const headers = { AUTHORIZATION: 'Bearer stale' };
    setHeader(headers, 'Authorization', 'Bearer fresh');
    expect(sent(headers, 'Authorization')).toBe('Bearer fresh');
  });

  it('leaves other headers alone', () => {
    const headers = { 'content-type': 'application/json' };
    setHeader(headers, 'X-CSRF-Token', 't');
    expect(headers).toEqual({
      'content-type': 'application/json',
      'X-CSRF-Token': 't',
    });
  });
});
