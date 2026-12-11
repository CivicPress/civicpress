import { describe, it, expect } from 'vitest';
import { devProxyApiTarget } from '../../modules/ui/dev-proxy';

describe('devProxyApiTarget', () => {
  // The proxy strips the matched `/api` prefix, so what the API receives is
  // target + the rest of the path.
  const received = (target: string, browserPath: string) =>
    target + browserPath.replace(/^\/api/, '');

  it('makes a proxied request land on the path the browser asked for', () => {
    const target = devProxyApiTarget('http://localhost:3000');
    expect(received(target, '/api/v1/auth/password')).toBe(
      'http://localhost:3000/api/v1/auth/password'
    );
  });

  it('defaults to the local API', () => {
    expect(devProxyApiTarget()).toBe('http://localhost:3000/api');
    expect(devProxyApiTarget('')).toBe('http://localhost:3000/api');
  });

  it('does not double the suffix when the origin already ends in /api', () => {
    expect(devProxyApiTarget('http://localhost:3000/api')).toBe(
      'http://localhost:3000/api'
    );
    expect(devProxyApiTarget('http://localhost:3000/api/')).toBe(
      'http://localhost:3000/api'
    );
  });

  it('tolerates a trailing slash on the origin', () => {
    expect(devProxyApiTarget('http://api.internal:3000/')).toBe(
      'http://api.internal:3000/api'
    );
  });
});
