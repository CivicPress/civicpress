import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import RecordForm from '~/components/RecordForm.vue';

// Browser retest 2026-12-29: a body that starts with its own "# Title" was
// saved and previewed with the title twice.

vi.mock('~/composables/useRecordLock', async () => {
  // Real refs, as the composable returns: a plain `{ value }` hid a Ref bug.
  const { ref, computed } = await import('vue');
  return {
    useRecordLock: () => {
      const lockInfo = ref({
        locked: false,
        lockedBy: null,
        lockedByName: null,
        lockedAt: null,
        expiresAt: null,
        heldByMe: false,
      });
      return {
        lockInfo,
        lockedByOther: computed(
          () => lockInfo.value.locked && !lockInfo.value.heldByMe
        ),
        isAcquiring: ref(false),
        error: ref(null),
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
        checkLock: vi.fn().mockResolvedValue(undefined),
        refreshLock: vi.fn().mockResolvedValue(undefined),
        start: vi.fn().mockResolvedValue(true),
        stop: vi.fn(),
      };
    },
  };
});

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

const SAVED_AT = '2026-12-29T10:00:00.000Z';

function fakeServer(initial: Record<string, unknown>) {
  const server = {
    record: { ...initial } as Record<string, any>,
    puts: [] as any[],
  };
  civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
    if (url.endsWith('/transitions')) {
      return { success: true, data: { transitions: [] } };
    }
    if (url.endsWith('?edit=true')) {
      return { success: true, data: { ...server.record } };
    }
    if (url.endsWith('/draft') && opts.method === 'PUT') {
      const body = JSON.parse(JSON.stringify(opts.body));
      server.puts.push(body);
      server.record = {
        ...server.record,
        markdownBody: body.markdownBody,
        title: body.title,
        draftVersion: (server.record.draftVersion ?? 0) + 1,
      };
      return { success: true, data: { ...server.record } };
    }
    return { success: true, data: {} };
  });
  return server;
}

const draftRecord = {
  id: 'rec-1',
  title: 'Policy',
  type: 'policy',
  status: 'draft',
  workflowState: 'draft',
  markdownBody: '# Policy\n\nLine one.',
  metadata: { tags: [], description: '' },
  attachedFiles: [],
  linkedRecords: [],
  linkedGeographyFiles: [],
  isDraft: true,
  hasUnpublishedChanges: false,
  draftVersion: 5,
  last_draft_saved_at: SAVED_AT,
  updated_at: SAVED_AT,
};

const EditorHeaderStub = {
  name: 'EditorHeader',
  props: ['autosaveStatus', 'lastSaved'],
  template: '<div data-test="editor-header" :data-status="autosaveStatus" />',
};

function mountForm() {
  return mount(RecordForm, {
    props: {
      record: {
        id: 'rec-1',
        title: 'Policy',
        type: 'policy',
        status: 'draft',
        content: '# Policy\n\nFallback.',
      } as any,
      isEditing: true,
    },
    global: {
      stubs: {
        EditorHeader: EditorHeaderStub,
        MarkdownEditor: {
          name: 'MarkdownEditor',
          props: ['modelValue'],
          template: '<div />',
        },
        EditorToolbar: { template: '<div />' },
        PreviewPanel: { template: '<div />' },
        RecordSidebar: { template: '<div />' },
        UButton: true,
        UAlert: true,
        UInput: true,
        UModal: true,
        UIcon: true,
      },
    },
  });
}

const header = (w: ReturnType<typeof mountForm>) =>
  w.findComponent({ name: 'EditorHeader' });

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
}

async function mountLoaded() {
  const w = mountForm();
  await flushPromises();
  await flushPromises();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return w;
}

beforeEach(() => {
  civicApiMock.mockReset();
  (global as any).useToast = vi.fn(() => ({ add: vi.fn() }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RecordForm: title not doubled', () => {
  it('a body starting with its own "# Title" is saved and previewed with the title once', async () => {
    const server = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    vm.form.markdownBody = '# Policy\n\nLine one.\n\nLine two.';
    await settle(2000);

    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].markdownBody).toBe(
      '# Policy\n\nLine one.\n\nLine two.'
    );
    expect(vm.previewContent).toBe('# Policy\n\nLine one.\n\nLine two.');
  });

  it('a stored draft that already has the title twice is saved once on the next save', async () => {
    const server = fakeServer({
      ...draftRecord,
      markdownBody: '# Policy\n\n# Policy\n\nLine one.',
    });
    const w = await mountLoaded();
    const vm = w.vm as any;

    expect(vm.previewContent).toBe('# Policy\n\nLine one.');

    vm.form.markdownBody = vm.form.markdownBody + '\n\nMore.';
    await settle(2000);
    expect(server.puts[0].markdownBody).toBe('# Policy\n\nLine one.\n\nMore.');
  });

  it('a first heading that differs only in case keeps the title, so a reload gives it back', async () => {
    const server = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    vm.form.markdownBody = '# POLICY\n\nLine one.';
    await settle(2000);
    expect(server.puts[0].markdownBody).toBe(
      '# Policy\n\n# POLICY\n\nLine one.'
    );

    // Reload: the title is still "Policy".
    const w2 = mountForm();
    await flushPromises();
    await flushPromises();
    expect((w2.vm as any).form.title).toBe('Policy');
  });
});
