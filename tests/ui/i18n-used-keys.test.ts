import { describe, it, expect } from 'vitest';
import en from '../../modules/ui/i18n/locales/en.json';
import fr from '../../modules/ui/i18n/locales/fr.json';

/**
 * Keys the UI uses that were once missing from the catalogs, so the page
 * showed the raw key (the profile page read "common.role") or the dev server
 * logged a missing key (`recordTypes.meeting`, a core record type).
 */
const USED_KEYS = [
  // settings/profile.vue
  'common.role',
  // UserForm.vue delete warning
  'common.warning',
  // settings/activity.vue filter button
  'common.apply',
  // records/drafts.vue
  'records.drafts.badge.internal',
  // core record type `meeting` (useConfigTranslations -> recordTypes.<key>)
  'recordTypes.meeting',
  // core diagnostics checker `cache` (diagnostics.vue components.<name>)
  'settings.diagnostics.components.cache',
  // record date fields (useRecordDetail -> records.metadataFields.<key>)
  'records.metadataFields.approval_date',
  'records.metadataFields.effective_date',
  'records.metadataFields.publication_date',
  'records.metadataFields.review_date',
  'records.metadataFields.expiry_date',
  'records.metadataFields.disposition_date',
  'records.metadataFields.scheduled_start',
  'records.metadataFields.scheduled_end',
  // geography/index.vue empty state
  'geography.empty.title',
  'geography.empty.description',
  'geography.empty.howToAdd',
];

const lookup = (catalog: unknown, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node && typeof node === 'object'
          ? (node as Record<string, unknown>)[part]
          : undefined,
      catalog
    );

describe('i18n keys used by the UI', () => {
  for (const [name, catalog] of [
    ['en', en],
    ['fr', fr],
  ] as const) {
    it(`${name}.json has a non-empty string for every used key`, () => {
      const missing = USED_KEYS.filter((key) => {
        const value = lookup(catalog, key);
        return typeof value !== 'string' || value.trim() === '';
      });
      expect(missing).toEqual([]);
    });
  }
});
