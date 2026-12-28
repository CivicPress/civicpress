import { describe, it, expect, vi, afterEach } from 'vitest';
import { translate } from '../../modules/ui/app/utils/translate';
import en from '../../modules/ui/i18n/locales/en.json';
import fr from '../../modules/ui/i18n/locales/fr.json';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

afterEach(() => vi.unstubAllGlobals());

// Stores, guards and plugins cannot call useI18n(); their messages were
// hard-coded English.
describe('translate (outside components)', () => {
  it('uses the app translator when there is one', () => {
    vi.stubGlobal('useNuxtApp', () => ({
      $i18n: { t: (k: string) => (k === 'a.b' ? 'Bonjour' : k) },
    }));
    expect(translate('a.b', 'Hello')).toBe('Bonjour');
  });

  it('falls back to English for a missing key, never the raw key', () => {
    vi.stubGlobal('useNuxtApp', () => ({ $i18n: { t: (k: string) => k } }));
    expect(translate('no.such.key', 'Hello')).toBe('Hello');
  });

  it('falls back when there is no app context', () => {
    vi.stubGlobal('useNuxtApp', () => {
      throw new Error('no nuxt');
    });
    expect(translate('a.b', 'Hello')).toBe('Hello');
  });
});

describe('messages moved out of the code', () => {
  const get = (o: any, path: string) =>
    path.split('.').reduce((a, k) => a?.[k], o);

  it('every translate() key in stores, guards and plugins exists in both languages', () => {
    const files = [
      'stores/auth.ts',
      'stores/records.ts',
      'plugins/01-civicApi.ts',
      'composables/useGeographyForm.ts',
      'utils/denyAccess.ts',
    ];
    const keys = new Set<string>();
    for (const f of files) {
      const src = readFileSync(
        resolve(__dirname, '../../modules/ui/app', f),
        'utf8'
      );
      for (const m of src.matchAll(/translate\(\s*'([\w.]+)'/g))
        keys.add(m[1]!);
    }
    expect(keys.size).toBeGreaterThan(5);
    for (const k of keys) {
      expect(typeof get(en, k), `en ${k}`).toBe('string');
      expect(typeof get(fr, k), `fr ${k}`).toBe('string');
    }
  });

  it('the pages the audit named no longer carry these English literals', () => {
    const banned: Record<string, string[]> = {
      'pages/records/[type]/[id]/index.vue': [
        'Loading record...',
        'Record Not Found',
      ],
      'pages/records/[type]/[id]/_components/RecordHeaderInfo.vue': ['Tags:'],
      'pages/records/drafts.vue': ['Create New Record', "'Delete failed'"],
      'pages/geography/index.vue': [
        'No geography files match',
        'Filter by category',
        'Try adjusting',
        'Clear all filters',
        'Create new geography file',
      ],
      'components/RecordForm.vue': ['                Editor\n'],
      'pages/auth/verify-email.vue': ['Having trouble?', "'Request Failed'"],
      'components/storage/MediaPlayer.vue': [
        'Loading video...',
        'Failed to load media<',
      ],
      'components/RecordList.vue': ['Loading more records...'],
      'components/StatusTransitionControls.vue': [
        'Confirm Status Change',
        'Change status',
        "You don't have permission",
        'Workflow Validation',
        'Confirm Change',
        'Failed to change status',
      ],
      'pages/settings/configuration/index.vue': [
        'Available Configurations</h3>',
        'Validate Configuration',
        "'Export failed'",
        "'Import failed'",
        "label: 'Home'",
      ],
      'pages/settings/configuration/[configFile]/edit.vue': [
        'Save Changes',
        'Configuration Fields',
        "label: 'Home'",
        "title: 'Success'",
      ],
      'components/ConfigurationField.vue': [
        'Unsupported or missing',
        "'Enter email address'",
      ],
      'pages/settings/configuration/[configFile]/raw.vue': [
        'Edit Raw YAML',
        'Reset to Defaults',
        "label: 'Home'",
        "'Validation failed'",
      ],
      'pages/settings/users/[username]/edit.vue': [
        '>Edit User<',
        'Update user information',
      ],
      'pages/settings/setup.vue': [
        'Setup Wizard',
        'Create from defaults',
        "label: 'Home'",
        "'Validation failed'",
      ],
      'stores/auth.ts': ["'Login Failed'"],
      'stores/records.ts': ["'Search Failed'", "'Failed to Load Records'"],
    };
    for (const [f, words] of Object.entries(banned)) {
      const src = readFileSync(
        resolve(__dirname, '../../modules/ui/app', f),
        'utf8'
      );
      for (const w of words) expect(src.includes(w), `${f}: ${w}`).toBe(false);
    }
  });

  it('every key the status-change control and user page use exists in both languages', () => {
    for (const f of [
      'components/StatusTransitionControls.vue',
      'pages/settings/users/[username]/index.vue',
      'pages/auth/verify-email.vue',
      'pages/settings/storage/index.vue',
      'pages/settings/configuration/index.vue',
      'pages/settings/setup.vue',
      'pages/settings/configuration/[configFile]/edit.vue',
      'components/ConfigurationField.vue',
      'pages/settings/configuration/[configFile]/raw.vue',
      'pages/settings/users/[username]/edit.vue',
    ]) {
      const src = readFileSync(
        resolve(__dirname, '../../modules/ui/app', f),
        'utf8'
      );
      const keys = [...src.matchAll(/\bt\(\s*'([\w.]+)'/g)].map((m) => m[1]!);
      expect(keys.length, f).toBeGreaterThan(3);
      for (const k of keys) {
        expect(typeof get(en, k), `${f}: en ${k}`).toBe('string');
        expect(typeof get(fr, k), `${f}: fr ${k}`).toBe('string');
      }
    }
  });
});
