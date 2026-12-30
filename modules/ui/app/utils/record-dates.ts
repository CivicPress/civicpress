/**
 * The dates of a record, for the record list and the record page.
 *
 * The two are given the same record with different dates:
 *
 * - the record page reads the record's file (GET /records/:id): `created_at`
 *   and `updated_at` are the record's own `created` and `updated`;
 * - a list or search row is the database row: `created_at` and `updated_at`
 *   say when that row was written. For a record written in the application
 *   that is when it was published, within a second of the record's own
 *   `updated`. For a file brought in by the index sync it is when the sync
 *   ran, and the record's own dates are a copy kept in the row's metadata.
 *
 * Both go through these functions, so that the list and the page show the
 * same last update wherever the row holds it (`ownDate` says where it does
 * not).
 */

/** What is read of a record: a list row and the page's record both fit. */
export interface DatedRecord {
  created_at?: string | null;
  updated_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface RecordDate {
  /** `created_at`, `updated_at`, or the name of a date field of the record. */
  key: string;
  value: string;
}

type FormatDate = (
  date: string,
  options?: Intl.DateTimeFormatOptions
) => string;

/**
 * The label of the last update, the same in the list and on the page:
 * "Last Updated", as the sort menu of the list names it.
 */
export const LAST_UPDATED_LABEL_KEY = 'records.sort.updatedDesc';

/** `2024-09-15`, alone or at midnight UTC: a date written without a time. */
const DAY = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.0+)?Z)?$/;
/** ISO 8601, or `2024-09-15 14:30:00` as the database writes it. */
const DAY_AND_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

const isDate = (value: unknown): value is string =>
  typeof value === 'string' &&
  (DAY.test(value) || DAY_AND_TIME.test(value)) &&
  !Number.isNaN(Date.parse(value.replace(' ', 'T')));

/**
 * `created` or `updated` of the record itself.
 *
 * A row last written by the index sync is known by the `file_path` the sync
 * adds to its metadata; its `metadata.created` / `metadata.updated` are the
 * record's dates, where its own timestamps are the day of the sync.
 *
 * That copy is written once, when the row is created, and no later sync
 * refreshes it. A record changed after that and then synced again shows an
 * older date here than on its page (or the day of the sync, when an edit in
 * the application dropped the copy). Only the server can close that, by
 * putting the record's own dates in list rows; this branch goes away then.
 */
const ownDate = (record: DatedRecord, which: 'created' | 'updated'): string => {
  const metadata = record.metadata ?? {};
  const kept = metadata[which];
  if (
    typeof metadata.file_path === 'string' &&
    metadata.file_path &&
    isDate(kept)
  ) {
    return kept;
  }
  const written = which === 'created' ? record.created_at : record.updated_at;
  return isDate(written) ? written : '';
};

/** When the record was last updated; empty when it does not say. */
export const recordLastUpdated = (record: DatedRecord): string =>
  ownDate(record, 'updated');

/** Date fields of the record format (core/src/schemas), in the order shown. */
const DATE_FIELDS = [
  'date', // of the meeting, on a session
  'scheduled_start',
  'scheduled_end',
  'approval_date',
  'effective_date',
  'publication_date',
  'review_date',
  'expiry_date',
  'disposition_date',
];

/**
 * Every date the record has: created, last updated, then its own dates. A
 * field of the record's own counts when it is named as a date (one of the
 * format's fields, or any `..._date` a municipality adds) and holds one.
 */
export function recordDates(record: DatedRecord): RecordDate[] {
  const metadata = record.metadata ?? {};
  const fields = [
    ...DATE_FIELDS,
    ...Object.keys(metadata).filter(
      (key) => key.endsWith('_date') && !DATE_FIELDS.includes(key)
    ),
  ];
  return [
    { key: 'created_at', value: ownDate(record, 'created') },
    { key: 'updated_at', value: recordLastUpdated(record) },
    ...fields.map((key) => ({ key, value: metadata[key] })),
  ].filter((date): date is RecordDate => isDate(date.value));
}

/**
 * A date of a record in the site language (`useRecordUtils().formatDate`).
 *
 * A date written without a time of day (`effective_date: 2025-01-01`) arrives
 * as midnight UTC, which is still the day before for a reader west of
 * Greenwich: it is shown as written. A date with a time is shown in the
 * reader's time zone, like the other dates of the application.
 */
export function formatRecordDate(
  value: string,
  formatDate: FormatDate
): string {
  const day = DAY.exec(value)?.[1];
  return day
    ? formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC' })
    : formatDate(value);
}
