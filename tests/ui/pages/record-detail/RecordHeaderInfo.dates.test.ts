import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';

// The record page showed one date with no label: the record's creation date.
// It now shows every date the record has, each under its own name.

const { store } = vi.hoisted(() => ({
  store: { hasPermission: vi.fn(() => true) },
}));
vi.mock('~/stores/auth', () => ({ useAuthStore: () => store }));

import RecordHeaderInfo from '~/pages/records/[type]/[id]/_components/RecordHeaderInfo.vue';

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

/** The record of the page, as useRecordDetail builds it from GET /records/:id. */
const pageRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 'noise-ordinance',
  title: 'Noise Ordinance',
  type: 'bylaw',
  status: 'published',
  content: '# Noise Ordinance',
  path: 'records/bylaw-noise-ordinance.md',
  author: 'pmartinez',
  // read from the file: its own `created` and `updated`
  created_at: '2024-08-10T10:00:00Z',
  updated_at: '2024-09-15T14:30:00Z',
  metadata: { tags: ['noise'], module: 'legal-register', version: '1.0.0' },
  hasUnpublishedChanges: false,
  ...overrides,
});

const mountHeader = (
  record: Record<string, unknown>,
  props: Record<string, unknown> = {}
) =>
  mount(RecordHeaderInfo, {
    props: {
      record: record as any,
      statusDisplay: 'Published',
      formatDate,
      getTypeIcon: () => 'i-lucide-file',
      // the page's own: a field's translated name, or its key made readable
      getMetadataFieldLabel: (key: string) => `name-of:${key}`,
      ...props,
    },
    global: {
      stubs: {
        UIcon: true,
        UBadge: { template: '<span><slot /></span>' },
      },
    },
  });

/** `{ created_at: 'Aug 10, 2024', ... }` from the dates the header shows. */
const shownDates = (wrapper: ReturnType<typeof mountHeader>) =>
  Object.fromEntries(
    wrapper
      .findAll('[data-testid^="record-date-"]')
      .map((el) => [
        el.attributes('data-testid')!.replace('record-date-', ''),
        el.find('dd').text(),
      ])
  );

/** The label each date is shown under, in the order shown. */
const shownLabels = (wrapper: ReturnType<typeof mountHeader>) =>
  wrapper.findAll('[data-testid^="record-date-"] dt').map((el) => el.text());

describe('RecordHeaderInfo: every date of the record, each with a label', () => {
  it('shows when the record was created and when it was last updated', () => {
    const wrapper = mountHeader(pageRecord());

    expect(shownDates(wrapper)).toEqual({
      created_at: 'Aug 10, 2024',
      updated_at: 'Sep 15, 2024',
    });
    expect(shownLabels(wrapper)).toEqual([
      'name-of:created_atcommon.colon',
      // "Last Updated": the label the record list gives the same date
      'records.sort.updatedDesccommon.colon',
    ]);
  });

  it("shows the record's own dates after them, each under its name", () => {
    const wrapper = mountHeader(
      pageRecord({
        metadata: {
          tags: [],
          // not in the order they are shown in
          review_date: '2026-10-01T12:00:00Z',
          effective_date: '2024-10-01T12:00:00Z',
          approval_date: '2024-09-10T18:30:00Z',
          expiry_date: null, // "none", by the record format
          document_number: 'BYL-2024-007',
        },
      })
    );

    expect(shownDates(wrapper)).toEqual({
      created_at: 'Aug 10, 2024',
      updated_at: 'Sep 15, 2024',
      approval_date: 'Sep 10, 2024',
      effective_date: 'Oct 1, 2024',
      review_date: 'Oct 1, 2026',
    });
    expect(shownLabels(wrapper)).toEqual([
      'name-of:created_atcommon.colon',
      'records.sort.updatedDesccommon.colon',
      'name-of:approval_datecommon.colon',
      'name-of:effective_datecommon.colon',
      'name-of:review_datecommon.colon',
    ]);
  });

  it('shows the date of the meeting on a session', () => {
    const wrapper = mountHeader(
      pageRecord({
        type: 'session',
        metadata: {
          session_type: 'regular',
          date: '2026-12-11T19:00:00-05:00',
        },
      })
    );

    expect(shownDates(wrapper).date).toBe('Dec 11, 2026');
    expect(wrapper.find('[data-testid="record-date-date"] dt').text()).toBe(
      'name-of:datecommon.colon'
    );
  });

  it('shows a date written without a time of day as written, in any time zone', () => {
    // `effective_date: 2025-01-01` in a file reaches the page as midnight UTC.
    // That is still 31 December in Montréal; the bylaw is in force on
    // 1 January.
    const wrapper = mountHeader(
      pageRecord({
        created_at: '2024-08-10T00:00:00.000Z',
        updated_at: '2024-09-15T00:00:00Z',
        metadata: {
          effective_date: '2025-01-01T00:00:00.000Z',
          adoption_date: '2024-09-01',
        },
      })
    );

    expect(shownDates(wrapper)).toEqual({
      created_at: 'Aug 10, 2024',
      updated_at: 'Sep 15, 2024',
      effective_date: 'Jan 1, 2025',
      adoption_date: 'Sep 1, 2024',
    });
  });

  it("shows a municipality's own date fields too, and only fields that hold a date", () => {
    const wrapper = mountHeader(
      pageRecord({
        metadata: {
          sunset_date: '2027-06-30T12:00:00Z',
          review_date: 'to be decided', // a date field without a date
          fiscal_year: '2027', // not a date field
          status_note: '2027-06-30', // a date in a field that is not one
          statusChangedAt: '2026-12-20T16:42:10.655Z', // housekeeping
        },
      })
    );

    expect(shownDates(wrapper)).toEqual({
      created_at: 'Aug 10, 2024',
      updated_at: 'Sep 15, 2024',
      sunset_date: 'Jun 30, 2027',
    });
  });

  it('names a date field by its key, made readable, when the page gives no names', () => {
    const wrapper = mountHeader(
      pageRecord({ metadata: { sunset_date: '2027-06-30T12:00:00Z' } }),
      { getMetadataFieldLabel: undefined }
    );

    expect(shownLabels(wrapper)).toEqual([
      'Created atcommon.colon',
      'records.sort.updatedDesccommon.colon',
      'Sunset datecommon.colon',
    ]);
  });

  it('shows the last update once: not the copy kept in the metadata, which goes stale', () => {
    // A record written in the application keeps a copy of `created` and
    // `updated` in its metadata; `updated` there is not refreshed by an edit.
    const wrapper = mountHeader(
      pageRecord({
        created_at: '2026-11-28T14:00:00.000Z',
        updated_at: '2026-12-20T16:42:10.655Z',
        metadata: {
          tags: [],
          created: '2026-11-28T14:00:00.000Z',
          updated: '2026-12-01T15:00:05.247Z',
        },
      })
    );

    expect(shownDates(wrapper)).toEqual({
      created_at: 'Nov 28, 2026',
      updated_at: 'Dec 20, 2026',
    });
    expect(wrapper.text()).not.toContain('Dec 1, 2026');
  });

  it('shows no dates row for a record without any date', () => {
    const wrapper = mountHeader(
      pageRecord({ created_at: '', updated_at: '', metadata: {} })
    );
    expect(wrapper.find('[data-testid="record-dates"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('noise-ordinance');
  });
});
