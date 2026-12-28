/**
 * Where the dev server's `/api` proxy must send requests.
 *
 * Nitro's devProxy strips the matched prefix: a browser request for
 * `/api/v1/auth/password` reaches the target as `/v1/auth/password`. The API
 * serves everything under `/api`, so the target has to end in `/api` or every
 * proxied request 404s — which is exactly what happened to anyone using the
 * documented same-origin setup (`CIVIC_API_CLIENT_BASE=''`), e.g. from a phone.
 *
 * `API_BASE_URL` is documented as the API's origin (`http://host:3000`), so
 * the suffix is added here; a value that already ends in `/api` is accepted
 * as-is rather than doubled.
 */
export function devProxyApiTarget(apiBaseUrl?: string): string {
  const base = (apiBaseUrl || 'http://localhost:3000')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');
  return `${base}/api`;
}
