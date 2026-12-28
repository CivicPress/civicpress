import { describe, it, expect, afterEach } from 'vitest';
import { useRecordUtils } from '~/composables/useRecordUtils';

// Dates were always formatted as US English, whatever the site language.
describe('useRecordUtils.formatDate — follows the site language', () => {
  const original = (globalThis as any).useNuxtApp;
  // Auto-imports in the app; only their presence matters here.
  for (const name of [
    'useIcons',
    'useConfigTranslations',
    'useRecordStatuses',
    'useRecordTypes',
  ]) {
    (globalThis as any)[name] ??= () => new Proxy({}, { get: () => () => '' });
  }
  afterEach(() => {
    (globalThis as any).useNuxtApp = original;
  });
  const withLocale = (locale: unknown) => {
    (globalThis as any).useNuxtApp = () => ({ $i18n: { locale } });
  };
  const date = '2026-12-11T15:00:00Z';

  it('formats in French when the site is in French', () => {
    withLocale({ value: 'fr' });
    const out = useRecordUtils().formatDate(date);
    expect(out).toMatch(/^11 déc\.? 2026$/);
  });

  it('follows a language change without a new instance', () => {
    const locale = { value: 'en' };
    withLocale(locale);
    const { formatDate } = useRecordUtils();
    expect(formatDate(date)).toBe('Dec 11, 2026');
    locale.value = 'fr';
    expect(formatDate(date)).toMatch(/déc/);
  });

  it('stays English when the language cannot be read', () => {
    (globalThis as any).useNuxtApp = () => {
      throw new Error('no app');
    };
    expect(useRecordUtils().formatDate(date)).toBe('Dec 11, 2026');
    (globalThis as any).useNuxtApp = () => ({});
    expect(useRecordUtils().formatDate(date)).toBe('Dec 11, 2026');
  });
});
