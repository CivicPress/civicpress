/**
 * Translate outside a component: in stores, route guards, plugins and
 * composables, where `useI18n()` is not available.
 *
 * Returns the fallback (English) when there is no app context or the key is
 * missing, so a message is never lost and never shown as a raw key.
 */
export function translate(key: string, fallback: string): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const i18n = (useNuxtApp() as any).$i18n;
    const out = i18n?.t ? i18n.t(key) : undefined;
    return typeof out === 'string' && out && out !== key ? out : fallback;
  } catch {
    return fallback;
  }
}
