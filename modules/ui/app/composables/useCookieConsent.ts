/**
 * The cookie notice's answer, remembered either way.
 *
 * Accepting was remembered (a `cookie-consent` cookie); opting out was not,
 * so the notice came back on every page load for exactly the people who had
 * said no. A refusal is kept in localStorage rather than in a cookie, so
 * opting out of cookies does not itself set one.
 */
const COOKIE_NAME = 'cookie-consent';
const DECLINED_KEY = 'cookie-consent-declined';

export type CookieConsentAnswer = 'accepted' | 'declined' | null;

const readDeclined = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(DECLINED_KEY) === '1';
  } catch {
    return false; // storage blocked: ask again rather than fail
  }
};

export function useCookieConsent() {
  const cookie = useCookie<string | null>(COOKIE_NAME);

  const answer = (): CookieConsentAnswer =>
    cookie.value === 'accepted'
      ? 'accepted'
      : readDeclined()
        ? 'declined'
        : null;

  const accept = () => {
    cookie.value = 'accepted';
    try {
      globalThis.localStorage?.removeItem(DECLINED_KEY);
    } catch {
      /* nothing to clear */
    }
  };

  const decline = () => {
    cookie.value = null;
    try {
      globalThis.localStorage?.setItem(DECLINED_KEY, '1');
    } catch {
      /* cannot remember; the notice will be shown again */
    }
  };

  return { answer, accept, decline };
}
