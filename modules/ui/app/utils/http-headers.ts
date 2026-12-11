/**
 * Set a header on a plain header map, replacing any existing entry for the
 * same header whatever its capitalisation.
 *
 * HTTP header names are case-insensitive, but a plain object is not: `fetch`
 * treats `{ authorization: 'a', Authorization: 'b' }` as two values for one
 * header and sends them joined (`a, b`). For `Authorization` that is a
 * malformed credential, so the server answers 401 to a perfectly good token.
 */
export function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) Reflect.deleteProperty(headers, key);
  }
  headers[name] = value;
}
