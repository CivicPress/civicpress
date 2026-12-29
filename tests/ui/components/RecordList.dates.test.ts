import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';

// The record list showed the `created_at` of the list response with no label.
// That value is when the database ROW was written: for a file brought in by
// the index sync it is the day of the import (the "Noise Ordinance" bylaw of
// the demo data showed Sep 1, 2026 in the list, and Aug 10, 2024, its real
// creation date, on its own page). The list now shows ONE date, the record's
// last update, and says so.

const recordsStoreState: any = {
  records: [],
  isLoading: false,
  recordsError: null,
  totalPages: 1,
  totalCount: 0,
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

/**
 * What `useRecordUtils().formatDate` does ("Sep 15, 2024"), for a reader in
 * Montréal whatever the time zone of the machine running the test.
 */
const formatDate = (
  date: string | Date,
  options: Intl.DateTimeFormatOptions = {}
) =>
  date
    ? new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: 'America/Toronto',
        ...options,
      }).format(new Date(date))
    : '';

// Rows as GET /api/v1/records returns them (shapes captured from the API).

/** A file placed in data/records and indexed (`civic index --sync-db`). */
const importedRow = () => ({
  id: 'noise-ordinance',
  title: 'Noise Ordinance',
  type: 'bylaw',
  status: 'published',
  content: '# Noise Ordinance',
  path: 'records/bylaw-noise-ordinance.md',
  author: 'pmartinez',
  // the database row: written the day the file was indexed
  created_at: '2026-09-01T15:20:11Z',
  updated_at: '2026-09-01T15:20:11Z',
  metadata: {
    tags: ['noise'],
    module: 'legal-register',
    slug: 'noise-ordinance',
    version: '1.0.0',
    source: 'file-sync' as unknown,
    file_path: 'bylaw-noise-ordinance.md',
    author: 'pmartinez',
    authorName: 'Patricia Martinez',
    // the file's own `created` / `updated`, as the sync keeps them
    created: '2024-08-10T10:00:00.000Z',
    updated: '2024-09-15T14:30:00.000Z',
  },
  hasUnpublishedChanges: false,
});

/** A record written in the application, then edited and published again. */
const editedRow = () => ({
  id: 'record-1796140800000',
  title: 'Snow Removal Policy',
  type: 'policy',
  status: 'published',
  content: '# Snow Removal Policy',
  path: 'records/policy/2026/record-1796140800000.md',
  author: 'clerk',
  created_at: '2026-12-01T15:00:05Z', // first publication
  updated_at: '2026-12-20T16:42:11Z', // last publication
  metadata: {
    tags: [],
    description: '',
    document_number: 'POL-2026-001',
    author: 'clerk',
    // written once, at the first publication, and not refreshed since
    created: '2026-11-28T14:00:00.000Z',
    updated: '2026-12-01T15:00:05.247Z',
  },
  hasUnpublishedChanges: false,
});

const mountList = (records: any[]) => {
  recordsStoreState.records = records;
  recordsStoreState.totalCount = records.length;
  return mount(RecordList, {
    props: {},
    global: {
      stubs: {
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
      },
    },
  });
};

const rowText = (wrapper: ReturnType<typeof mountList>) =>
  wrapper.find('[data-test="record-row"]').text();

describe('RecordList: the date of a row is the last update of the record', () => {
  beforeEach(() => {
    (global as any).navigateTo = vi.fn();
    (global as any).useRecordUtils = vi.fn(() => ({
      formatDate,
      getStatusColor: () => 'primary',
      getStatusLabel: (s: string) => s,
      getTypeIcon: () => 'i-lucide-file',
      getTypeLabel: (t: string) => t,
    }));
  });

  it('says that the date is the last update', () => {
    const wrapper = mountList([importedRow()]);
    // "Last Updated", the words of the sort menu above the list
    expect(wrapper.find('[data-test="record-updated"]').text()).toMatch(
      /^records\.sort\.updatedDesccommon\.colon\s+\S/
    );
  });

  it('shows when an imported record was last updated, not the day it was indexed', () => {
    const text = rowText(mountList([importedRow()]));
    expect(text).toContain('Sep 15, 2024');
    expect(text).not.toContain('Sep 1, 2026');
  });

  it('keeps that date when the files are indexed again', () => {
    const row = importedRow();
    // what a second `civic index --sync-db` leaves in the row
    row.updated_at = '2026-12-28T09:00:00Z';
    row.metadata.source = { reference: 'file-sync' };

    const text = rowText(mountList([row]));
    expect(text).toContain('Sep 15, 2024');
    expect(text).not.toContain('Dec 28, 2026');
  });

  it('shows the last publication of a record edited in the application', () => {
    const text = rowText(mountList([editedRow()]));
    expect(text).toContain('Dec 20, 2026');
    // neither its first publication nor the copy of `updated` kept from then
    expect(text).not.toContain('Dec 1, 2026');
  });

  it('shows one date only: no creation date beside it', () => {
    const wrapper = mountList([importedRow()]);
    expect(rowText(wrapper)).not.toContain('Aug 10, 2024');
    expect(wrapper.findAll('[data-test="record-updated"]')).toHaveLength(1);
    // label, the language's colon, then the date
    expect(wrapper.find('[data-test="record-updated"]').text()).toMatch(
      /^records\.sort\.updatedDesccommon\.colon\s+Sep 15, 2024$/
    );
  });

  it('shows a date written without a time of day as written, in any time zone', () => {
    // `updated: 2024-09-15` in a file is midnight UTC: still the 14th in Montréal
    const row = importedRow();
    row.metadata.updated = '2024-09-15T00:00:00.000Z';

    expect(rowText(mountList([row]))).toContain('Sep 15, 2024');
  });

  it('leaves the date out, label included, when the row has none', () => {
    const row = {
      ...editedRow(),
      created_at: '',
      updated_at: '',
      metadata: {},
    };
    const wrapper = mountList([row]);
    expect(wrapper.find('[data-test="record-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="record-updated"]').exists()).toBe(false);
    expect(rowText(wrapper)).not.toContain('records.sort.updatedDesc');
  });
});
