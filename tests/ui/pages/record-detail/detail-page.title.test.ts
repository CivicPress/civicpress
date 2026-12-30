import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

// The record page named a record by its ID. Opened from the list, where it is
// "Noise Ordinance", the page was headed "record-1723248000000" and its
// breadcrumb ended with the same. The title was in the record the page had
// loaded all along: the heading and the breadcrumb were written to show
// `record.id`.
//
// The page runs here with its own composable (useRecordDetail) and the API
// stubbed at $civicApi, so the heading and the breadcrumb are the ones a
// reader gets. The record's panels are stubbed: none of them is the heading.

const { authStore, panelStub } = vi.hoisted(() => ({
  authStore: {
    currentUser: { username: 'clerk', role: 'clerk' },
    hasPermission: () => true,
  },
  panelStub: (name: string) => ({
    default: { name, template: `<div class="${name}" />` },
  }),
}));
vi.mock('~/stores/auth', () => ({ useAuthStore: () => authStore }));
vi.mock('~/pages/records/[type]/[id]/_components/RecordHeaderInfo.vue', () =>
  panelStub('RecordHeaderInfo')
);
vi.mock('~/pages/records/[type]/[id]/_components/RecordContentBody.vue', () =>
  panelStub('RecordContentBody')
);
vi.mock(
  '~/pages/records/[type]/[id]/_components/RecordDetailAccordion.vue',
  () => panelStub('RecordDetailAccordion')
);
vi.mock('~/pages/records/[type]/[id]/_components/TranscriptViewer.vue', () =>
  panelStub('TranscriptViewer')
);
vi.mock('~/pages/records/[type]/[id]/_components/LiveSessionPanel.vue', () =>
  panelStub('LiveSessionPanel')
);
vi.mock('~/components/SystemFooter.vue', () => panelStub('SystemFooter'));

import DetailPage from '~/pages/records/[type]/[id]/index.vue';

const civicApi = vi.fn();

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  // The slots the real navbar has (@nuxt/ui 4): `title` and `right`. It has
  // no `description` slot, so what the page puts there is never displayed
  // and must not be what makes these tests pass.
  UDashboardNavbar: {
    template:
      '<header><div data-slot="title"><slot name="title" /></div><slot name="right" /></header>',
  },
  UBreadcrumb: {
    props: ['items'],
    template:
      '<nav><ol><li v-for="(item, i) in items" :key="i">{{ item.label }}</li></ol></nav>',
  },
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}</div>',
  },
  UButton: true,
  UIcon: true,
  HeaderActions: true,
};

/** The record as GET /api/v1/records/:id returns it. */
const apiRecord = (over: Record<string, unknown> = {}) => ({
  id: 'record-1723248000000',
  title: 'Noise Ordinance',
  type: 'bylaw',
  status: 'published',
  content: '# Noise Ordinance\n\n## Section 1: Purpose',
  path: 'records/bylaw-noise-ordinance.md',
  author: 'pmartinez',
  created_at: '2024-08-10T10:00:00Z',
  updated_at: '2024-09-15T14:30:00Z',
  metadata: { tags: ['noise'], slug: 'noise-ordinance' },
  attachedFiles: [],
  linkedRecords: [],
  linkedGeographyFiles: [],
  ...over,
});

/** Open /records/<type>/<id>; the API has not answered yet. */
const openPage = (type = 'bylaw', id = 'noise-ordinance') => {
  (globalThis as any).useRoute = vi.fn(() => ({ params: { type, id } }));
  const wrapper = mount(DetailPage, { global: { stubs } });
  return {
    wrapper,
    heading: () => wrapper.find('h1').text(),
    breadcrumb: () => wrapper.findAll('nav li').map((li) => li.text()),
  };
};

/** Open the page of a record and wait for it. */
const openRecord = async (
  record: Record<string, unknown>,
  type = String(record.type),
  id = 'noise-ordinance'
) => {
  civicApi.mockResolvedValue({ success: true, data: record });
  const page = openPage(type, id);
  await flushPromises();
  return page;
};

beforeEach(() => {
  civicApi.mockReset();
  (globalThis as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApi }));
  (globalThis as any).useRouter = vi.fn(() => ({
    push: vi.fn(),
    back: vi.fn(),
  }));
  (globalThis as any).useMarkdown = vi.fn(() => ({
    renderMarkdown: (markdown: string) => markdown,
  }));
  (globalThis as any).useRecordUtils = vi.fn(() => ({
    formatDate: (date: unknown) => String(date),
    getStatusColor: () => 'primary',
    getTypeIcon: () => 'i-lucide-file',
    getTypeLabel: (type: string) => `type:${type}`,
    getStatusLabel: (status: string) => status,
    getStatusIcon: () => 'i-lucide-file',
  }));
});

describe('record page: the record is named by its title', () => {
  it('heads the page with the title, not the ID', async () => {
    const page = await openRecord(apiRecord());

    expect(civicApi).toHaveBeenCalledWith('/api/v1/records/noise-ordinance');
    expect(page.heading()).toBe('Noise Ordinance');
  });

  it('ends the breadcrumb with the title, not the ID', async () => {
    const page = await openRecord(apiRecord());

    expect(page.breadcrumb()).toEqual([
      'common.home',
      'records.allRecords',
      'type:bylaw',
      'Noise Ordinance',
    ]);
  });

  it.each([
    'bylaw',
    'ordinance',
    'policy',
    'proclamation',
    'resolution',
    'geography',
    'session',
  ])('does so for a record of type %s', async (type) => {
    const page = await openRecord(apiRecord({ type, title: 'Budget 2027' }));

    expect(page.heading()).toBe('Budget 2027');
    expect(page.breadcrumb().at(-1)).toBe('Budget 2027');
  });

  // A clerk also opens records that are not published yet on this page.
  it.each([
    { status: 'draft', hasUnpublishedChanges: false },
    { status: 'pending_review', hasUnpublishedChanges: false },
    { status: 'published', hasUnpublishedChanges: true },
    { status: 'archived', hasUnpublishedChanges: false },
  ])('does so for a record that is $status', async (state) => {
    const page = await openRecord(apiRecord(state));

    expect(page.heading()).toBe('Noise Ordinance');
    expect(page.breadcrumb().at(-1)).toBe('Noise Ordinance');
  });

  it('shows no ID while the record is loading, then the title', async () => {
    let answer: (response: unknown) => void = () => {};
    civicApi.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    const page = openPage('bylaw', 'noise-ordinance');
    await flushPromises();

    expect(page.wrapper.text()).toContain('records.raw.loading');
    expect(page.heading()).toBe('records.record');
    expect(page.breadcrumb().at(-1)).toBe('records.record');

    answer({ success: true, data: apiRecord() });
    await flushPromises();

    expect(page.heading()).toBe('Noise Ordinance');
    expect(page.breadcrumb().at(-1)).toBe('Noise Ordinance');
  });

  it.each([
    { name: 'an empty title', title: '' },
    { name: 'a title of spaces', title: '   ' },
    { name: 'a null title', title: null },
    { name: 'no title field', title: undefined },
  ])('falls back to the ID for a record with $name', async ({ title }) => {
    const page = await openRecord(apiRecord({ title }));

    expect(page.heading()).toBe('record-1723248000000');
    expect(page.breadcrumb().at(-1)).toBe('record-1723248000000');
  });

  it('names no record when none could be loaded', async () => {
    civicApi.mockRejectedValue({ status: 404, message: 'Record not found' });
    const page = openPage('bylaw', 'no-such-record');
    await flushPromises();

    expect(page.wrapper.find('.alert').text()).toBe(
      'records.notFoundOrNoAccess'
    );
    expect(page.heading()).toBe('records.record');
    expect(page.breadcrumb().at(-1)).toBe('records.record');
  });
});
