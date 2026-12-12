import { describe, it, expect, beforeEach } from 'vitest';
import { useCookieConsent } from '~/composables/useCookieConsent';

// Opting out was never remembered: the notice returned on every page load.
describe('useCookieConsent', () => {
  let cookie: { value: string | null };
  let store: Record<string, string>;

  beforeEach(() => {
    cookie = { value: null };
    store = {};
    (globalThis as any).useCookie = () => cookie;
    (globalThis as any).localStorage = {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => {
        store[k] = v;
      },
      removeItem: (k: string) => {
        delete store[k];
      },
    };
  });

  it('has no answer on a first visit', () => {
    expect(useCookieConsent().answer()).toBeNull();
  });

  it('remembers an opt-out across page loads, without setting a cookie', () => {
    useCookieConsent().decline();
    expect(cookie.value).toBeNull();
    // A new page load: a fresh composable reads what was stored.
    expect(useCookieConsent().answer()).toBe('declined');
  });

  it('remembers acceptance, and lets a later choice replace the earlier one', () => {
    const consent = useCookieConsent();
    consent.decline();
    consent.accept();
    expect(cookie.value).toBe('accepted');
    expect(useCookieConsent().answer()).toBe('accepted');

    consent.decline();
    expect(useCookieConsent().answer()).toBe('declined');
  });

  it('asks again rather than failing when storage is blocked', () => {
    (globalThis as any).localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const consent = useCookieConsent();
    expect(() => consent.decline()).not.toThrow();
    expect(consent.answer()).toBeNull();
  });
});
