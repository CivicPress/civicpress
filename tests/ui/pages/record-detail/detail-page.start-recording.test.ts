import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';

// S1: "Start recording" on a session record's page lands on the live
// controls of that page, as quick-start lands on them.

const { rdMock, panelStub, liveMounts } = vi.hoisted(() => ({
  rdMock: vi.fn(),
  panelStub: (name: string) => ({
    default: { name, template: `<div class="${name}" />` },
  }),
  liveMounts: { count: 0 },
}));
vi.mock('~/composables/useRecordDetail', () => ({ useRecordDetail: rdMock }));
vi.mock('~/composables/useSessionProcessingRefresh', () => ({
  useSessionProcessingRefresh: () => ({ waitingFor: ref(null) }),
}));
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
vi.mock('~/pages/records/[type]/[id]/_components/LiveSessionPanel.vue', () => ({
  default: {
    name: 'LiveSessionPanel',
    props: ['recordId'],
    mounted() {
      liveMounts.count += 1;
    },
    template: '<div class="LiveSessionPanel" />',
  },
}));
vi.mock('~/components/broadcast-box/StartRecordingAction.vue', () => ({
  default: {
    name: 'StartRecordingAction',
    props: ['record'],
    emits: ['started'],
    template: '<div class="StartRecordingAction" />',
  },
}));
vi.mock('~/pages/records/[type]/[id]/_components/ClosedPeriods.vue', () => ({
  default: { name: 'ClosedPeriods', props: ['gaps'], template: '<ul />' },
}));
vi.mock('~/components/SystemFooter.vue', () => panelStub('SystemFooter'));

import DetailPage from '~/pages/records/[type]/[id]/index.vue';

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: {
    template: '<div><slot name="title" /><slot name="right" /></div>',
  },
  UBreadcrumb: true,
  UAlert: true,
  UButton: true,
  UIcon: true,
  HeaderActions: true,
};

const record = {
  id: 'rec-agenda',
  title: 'Agenda',
  type: 'session',
  content: '# Agenda',
  status: 'draft',
  metadata: { capture: { gaps: [{ reason: 'closed' }] } },
};

const makeRd = () => ({
  record: ref(record),
  loading: ref(false),
  error: ref(''),
  canEditRecords: ref(true),
  authStore: { hasPermission: vi.fn(() => true) },
  renderedContent: ref(''),
  statusDisplay: 'Draft',
  statusHistory: [],
  recordName: 'Agenda',
  breadcrumbItems: [],
  detailAccordionItems: [],
  additionalMetadata: [],
  formatDate: vi.fn(),
  getTypeIcon: vi.fn(),
  getTypeLabel: vi.fn(),
  getMetadataFieldLabel: vi.fn(),
  fetchRecord: vi.fn(),
  goBack: vi.fn(),
  handleStatusChanged: vi.fn(),
  handleContentClick: vi.fn(),
  downloadFile: vi.fn(),
});

beforeEach(() => {
  rdMock.mockReset();
  liveMounts.count = 0;
});

const openOn = (type: string) => {
  (global as any).useRoute = vi.fn(() => ({
    params: { type, id: 'rec-agenda' },
  }));
  const rd = makeRd();
  rdMock.mockReturnValue(rd);
  return { rd, wrapper: mount(DetailPage, { global: { stubs } }) };
};

describe('record page — start recording (S1)', () => {
  it('shows the action on a session record, with the record', () => {
    const { wrapper } = openOn('session');
    const action = wrapper.findComponent({ name: 'StartRecordingAction' });
    expect(action.exists()).toBe(true);
    expect(action.props('record')).toMatchObject({ id: 'rec-agenda' });
  });

  it('does not show it on another record type', () => {
    const { wrapper } = openOn('bylaw');
    expect(
      wrapper.findComponent({ name: 'StartRecordingAction' }).exists()
    ).toBe(false);
  });

  it('hands the closed periods of the meeting to the page', () => {
    const { wrapper } = openOn('session');
    expect(
      wrapper.findComponent({ name: 'ClosedPeriods' }).props('gaps')
    ).toEqual(record.metadata.capture.gaps);
  });

  it('brings up the live controls and re-reads the record once it records', async () => {
    const { rd, wrapper } = openOn('session');
    expect(liveMounts.count).toBe(1);

    wrapper.findComponent({ name: 'StartRecordingAction' }).vm.$emit('started');
    await flushPromises();

    // A fresh panel loads the recording that just started.
    expect(liveMounts.count).toBe(2);
    expect(rd.fetchRecord).toHaveBeenCalledWith({ silent: true });
  });
});
