import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';

// The record list and the record page showed different dates for the same
// record: "Noise Ordinance" was Sep 1, 2026 in the list (the day its file was
// indexed) and Aug 10, 2024 on its page (the day it was created). The list
// now shows the record's last update, and the page shows that same date among
// the others.
//
// Each case below is one record as the two API responses describe it: the row
// of GET /api/v1/records and the record of GET /api/v1/records/:id. The shapes
// are the ones the API returns; the dates are spread apart so that a wrong
// choice shows as a different day. Both components run with the application's
// own date formatter.

const recordsStoreState: any = {
  records: [],
  isLoading: false,
  recordsError: null,
  totalPages: 1,
  totalCount: 1,
  currentPage: 1,
};
const authStoreState: any = {
  currentUser: { id: 1, username: 'clerk', role: 'clerk' },
  hasPermission: vi.fn(() => true),
};
vi.mock('~/stores/records', () => ({
  useRecordsStore: () => recordsStoreState,
}));
vi.mock('~/stores/auth', () => ({ useAuthStore: () => authStoreState }));

import RecordList from '~/components/RecordList.vue';
import RecordHeaderInfo from '~/pages/records/[type]/[id]/_components/RecordHeaderInfo.vue';
import { useRecordUtils } from '~/composables/useRecordUtils';

const base = {
  title: 'Noise Ordinance',
  type: 'bylaw',
  status: 'published',
  content: '# Noise Ordinance',
  author: 'pmartinez',
  hasUnpublishedChanges: false,
};

const cases: Array<{
  name: string;
  row: Record<string, unknown>;
  page: Record<string, unknown>;
}> = [
  {
    name: 'a file brought in by the index sync',
    row: {
      ...base,
      id: 'noise-ordinance',
      path: 'records/bylaw-noise-ordinance.md',
      created_at: '2026-09-01T15:20:11Z',
      updated_at: '2026-09-01T15:20:11Z',
      metadata: {
        tags: ['noise'],
        slug: 'noise-ordinance',
        source: 'file-sync',
        file_path: 'bylaw-noise-ordinance.md',
        author: 'pmartinez',
        authorName: 'Patricia Martinez',
        created: '2024-08-10T10:00:00.000Z',
        updated: '2024-09-15T14:30:00.000Z',
      },
    },
    page: {
      ...base,
      id: 'record-1723248000000',
      path: 'records/bylaw-noise-ordinance.md',
      created_at: '2024-08-10T10:00:00Z',
      updated_at: '2024-09-15T14:30:00Z',
      metadata: { tags: ['noise'], slug: 'noise-ordinance' },
    },
  },
  {
    name: 'the same file after the index sync ran again',
    row: {
      ...base,
      id: 'noise-ordinance',
      path: 'records/bylaw-noise-ordinance.md',
      created_at: '2026-09-01T15:20:11Z',
      updated_at: '2026-12-28T09:00:00Z',
      metadata: {
        tags: ['noise'],
        slug: 'noise-ordinance',
        file_path: 'bylaw-noise-ordinance.md',
        author: 'pmartinez',
        authorName: 'Patricia Martinez',
        created: '2024-08-10T10:00:00.000Z',
        updated: '2024-09-15T14:30:00.000Z',
        authors: [{ name: 'Patricia Martinez', username: 'pmartinez' }],
        source: { reference: 'file-sync' },
      },
    },
    page: {
      ...base,
      id: 'record-1723248000000',
      path: 'records/bylaw-noise-ordinance.md',
      created_at: '2024-08-10T10:00:00Z',
      updated_at: '2024-09-15T14:30:00Z',
      metadata: { tags: ['noise'], slug: 'noise-ordinance' },
    },
  },
  {
    name: 'a record written in the application and published',
    row: {
      ...base,
      id: 'snow-removal',
      path: 'records/policy/2026/snow-removal.md',
      created_at: '2026-12-01T15:00:05Z',
      updated_at: '2026-12-01T15:00:05Z',
      metadata: {
        tags: [],
        document_number: 'POL-2026-001',
        created: '2026-11-28T14:00:00.000Z',
        updated: '2026-12-01T15:00:05.247Z',
      },
    },
    page: {
      ...base,
      id: 'snow-removal',
      path: 'records/policy/2026/snow-removal.md',
      created_at: '2026-11-28T14:00:00.000Z',
      updated_at: '2026-12-01T15:00:05.247Z',
      metadata: {
        tags: [],
        document_number: 'POL-2026-001',
        created: '2026-11-28T14:00:00.000Z',
        updated: '2026-12-01T15:00:05.247Z',
      },
    },
  },
  {
    name: 'that record edited and published again',
    row: {
      ...base,
      id: 'snow-removal',
      path: 'records/policy/2026/snow-removal.md',
      created_at: '2026-12-01T15:00:05Z',
      updated_at: '2026-12-20T16:42:11Z',
      metadata: {
        tags: [],
        document_number: 'POL-2026-001',
        created: '2026-11-28T14:00:00.000Z',
        updated: '2026-12-01T15:00:05.247Z', // not refreshed by the edit
      },
    },
    page: {
      ...base,
      id: 'snow-removal',
      path: 'records/policy/2026/snow-removal.md',
      created_at: '2026-12-01T15:00:05.000Z',
      updated_at: '2026-12-20T16:42:10.655Z',
      metadata: {
        tags: [],
        document_number: 'POL-2026-001',
        created: '2026-11-28T14:00:00.000Z',
        updated: '2026-12-01T15:00:05.247Z',
      },
    },
  },
  {
    name: 'an imported file edited in the application and published',
    row: {
      ...base,
      id: 'noise-ordinance',
      path: 'records/bylaw-noise-ordinance.md',
      created_at: '2026-09-01T15:20:11Z',
      updated_at: '2026-12-20T16:42:11Z',
      metadata: { tags: ['noise'], slug: 'noise-ordinance', description: '' },
    },
    page: {
      ...base,
      id: 'noise-ordinance',
      path: 'records/bylaw-noise-ordinance.md',
      created_at: '2026-09-01T15:20:11.000Z',
      updated_at: '2026-12-20T16:42:10.655Z',
      metadata: { tags: ['noise'], slug: 'noise-ordinance', description: '' },
    },
  },
];

/** A file whose dates are written without a time of day (`updated: 2024-09-15`). */
const dayOnly = {
  row: {
    ...base,
    id: 'noise-ordinance',
    path: 'records/bylaw-noise-ordinance.md',
    created_at: '2026-09-01T15:20:11Z',
    updated_at: '2026-09-01T15:20:11Z',
    metadata: {
      tags: ['noise'],
      source: 'file-sync',
      file_path: 'bylaw-noise-ordinance.md',
      created: '2024-08-10T00:00:00.000Z',
      updated: '2024-09-15T00:00:00.000Z',
    },
  },
  page: {
    ...base,
    id: 'record-1723248000000',
    path: 'records/bylaw-noise-ordinance.md',
    created_at: '2024-08-10T00:00:00.000Z',
    updated_at: '2024-09-15T00:00:00.000Z',
    metadata: { tags: ['noise'] },
  },
};

const stubs = {
  UCard: {
    inheritAttrs: false,
    template: '<div v-bind="$attrs"><slot /></div>',
  },
  UBadge: { template: '<span><slot /></span>' },
  UButton: true,
  UIcon: true,
  UAlert: true,
  USelectMenu: true,
  UPagination: true,
  RecordCardSkeleton: true,
};

const mountList = (row: Record<string, unknown>) => {
  recordsStoreState.records = [row];
  return mount(RecordList, { props: {}, global: { stubs } });
};

const mountPage = (record: Record<string, unknown>) =>
  mount(RecordHeaderInfo, {
    props: {
      record: record as any,
      statusDisplay: 'Published',
      formatDate: useRecordUtils().formatDate,
      getTypeIcon: () => 'i-lucide-file',
    },
    global: { stubs },
  });

/** Dates as the application writes them in English: "Sep 15, 2024". */
const datesIn = (text: string) =>
  text.match(/[A-Z][a-z]{2} \d{1,2}, \d{4}/g) ?? [];

describe('the record list and the record page show the same last update', () => {
  const nuxtApp = (globalThis as any).useNuxtApp;

  beforeEach(() => {
    // Auto-imports in the application; only their presence matters here.
    for (const name of ['useIcons', 'useConfigTranslations']) {
      (globalThis as any)[name] ??= () =>
        new Proxy({}, { get: () => () => '' });
    }
    (globalThis as any).useRecordUtils = useRecordUtils;
    (globalThis as any).navigateTo = vi.fn();
  });

  afterEach(() => {
    (globalThis as any).useNuxtApp = nuxtApp;
  });

  it.each(cases)('$name', ({ row, page }) => {
    const list = mountList(row);
    const header = mountPage(page);

    // one date in the row, and the page shows it too
    const inList = datesIn(list.find('[data-test="record-row"]').text());
    expect(inList).toHaveLength(1);
    expect(datesIn(header.text())).toContain(inList[0]);

    // as its last update, under the same label
    const updated = header.find('[data-testid="record-date-updated_at"]');
    expect(updated.find('dd').text()).toBe(inList[0]);
    expect(updated.find('dt').text()).toBe(
      'records.sort.updatedDesccommon.colon'
    );
    expect(list.find('[data-test="record-updated"]').text()).toContain(
      'records.sort.updatedDesccommon.colon'
    );
  });

  it('a date written without a time of day is that day in both, in any time zone', () => {
    const list = mountList(dayOnly.row);
    const header = mountPage(dayOnly.page);

    expect(datesIn(list.find('[data-test="record-row"]').text())).toEqual([
      'Sep 15, 2024',
    ]);
    expect(
      header.find('[data-testid="record-date-updated_at"] dd').text()
    ).toBe('Sep 15, 2024');
    expect(
      header.find('[data-testid="record-date-created_at"] dd').text()
    ).toBe('Aug 10, 2024');
  });

  it('both are written in the site language', () => {
    (globalThis as any).useNuxtApp = () => ({
      $i18n: { locale: { value: 'fr' } },
    });
    const list = mountList(dayOnly.row);
    const header = mountPage(dayOnly.page);

    const inList = list.find('[data-test="record-updated"]').text();
    expect(inList).toMatch(/15 sept\.? 2024$/);
    const onPage = header
      .find('[data-testid="record-date-updated_at"] dd')
      .text();
    expect(onPage).toMatch(/^15 sept\.? 2024$/);
    expect(inList.endsWith(onPage)).toBe(true);
  });
});
