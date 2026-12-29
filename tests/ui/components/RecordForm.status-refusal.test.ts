import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import RecordForm from '~/components/RecordForm.vue';

// S2 (2026-12-29): the Status field offered every record status while the
// server (now) refuses a status the role may not move the record to. The
// field gets the saved status plus GET /transitions, and a refusal from a save
// says why and puts the field back.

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

const REASON =
  "Transition from 'draft' to 'published' is not allowed. Allowed transitions: proposed, archived. workflows.yml has no transition into 'published'; run 'civic doctor'.";

function refusal() {
  // The shape $civicApi's onResponseError throws.
  return {
    status: 403,
    message: REASON,
    errorCode: 'INVALID_STATUS_TRANSITION',
    data: {
      success: false,
      error: { message: REASON, code: 'INVALID_STATUS_TRANSITION' },
    },
  };
}

function fakeServer(options: { refuse?: string[] } = {}) {
  const server = {
    record: { ...draftRecord } as Record<string, any>,
    puts: [] as any[],
    transitionCalls: 0,
  };
  civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
    if (url.endsWith('/transitions')) {
      server.transitionCalls++;
      return {
        success: true,
        data: {
          transitions:
            server.record.status === 'draft' ? ['proposed', 'archived'] : [],
        },
      };
    }
    if (url.endsWith('?edit=true')) {
      return { success: true, data: { ...server.record } };
    }
    if (url.endsWith('/draft') && opts.method === 'PUT') {
      const body = JSON.parse(JSON.stringify(opts.body));
      server.puts.push(body);
      if (options.refuse?.includes(body.status)) throw refusal();
      server.record = {
        ...server.record,
        status: body.status,
        markdownBody: body.markdownBody,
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
  updated_at: '2026-12-29T10:00:00.000Z',
};

const RecordSidebarStub = {
  name: 'RecordSidebar',
  props: ['status', 'savedStatus', 'allowedTransitions'],
  template: '<div />',
};

function mountForm(isEditing = true) {
  return mount(RecordForm, {
    props: isEditing
      ? {
          record: {
            id: 'rec-1',
            title: 'Policy',
            type: 'policy',
            status: 'draft',
            content: '# Policy',
          } as any,
          isEditing: true,
        }
      : { isEditing: false, recordType: 'policy' },
    global: {
      stubs: {
        EditorHeader: { name: 'EditorHeader', template: '<div />' },
        MarkdownEditor: {
          name: 'MarkdownEditor',
          props: ['modelValue'],
          template: '<div />',
        },
        EditorToolbar: { template: '<div />' },
        PreviewPanel: { template: '<div />' },
        RecordSidebar: RecordSidebarStub,
        UButton: true,
        UAlert: true,
        UInput: true,
        UModal: true,
        UIcon: true,
      },
    },
  });
}

const sidebar = (w: ReturnType<typeof mountForm>) =>
  w.findComponent({ name: 'RecordSidebar' });

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
}

let toastAdd: ReturnType<typeof vi.fn>;

beforeEach(() => {
  civicApiMock.mockReset();
  toastAdd = vi.fn();
  (global as any).useToast = vi.fn(() => ({ add: toastAdd }));
  (global as any).useI18n = vi.fn(() => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
    locale: { value: 'en' },
    locales: [{ code: 'en' }],
  }));
  // A wide window: the sidebar is rendered (not the mobile slide-over).
  (window as any).innerWidth = 1920;
});

afterEach(() => {
  vi.useRealTimers();
});

async function mountLoaded() {
  const w = mountForm();
  await flushPromises();
  await flushPromises();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return w;
}

describe('RecordForm: Status field and refused status (S2)', () => {
  it('hands the sidebar the saved status and the allowed transitions', async () => {
    fakeServer();
    const w = await mountLoaded();
    expect(sidebar(w).props('savedStatus')).toBe('draft');
    expect(sidebar(w).props('allowedTransitions')).toEqual([
      'proposed',
      'archived',
    ]);
  });

  it('a new record offers its initial status only', async () => {
    civicApiMock.mockResolvedValue({ success: true, data: {} });
    const w = mountForm(false);
    await flushPromises();
    expect(sidebar(w).props('savedStatus')).toBe('draft');
    expect(sidebar(w).props('allowedTransitions')).toEqual([]);
  });

  it('a refused autosave says why and puts the field back', async () => {
    const server = fakeServer({ refuse: ['published'] });
    const w = await mountLoaded();
    const vm = w.vm as any;

    vm.form.status = 'published';
    vm.form.markdownBody = 'Line one, edited.';
    await settle(2000);

    expect(server.puts[0].status).toBe('published');
    expect(vm.form.status).toBe('draft');
    const toast = toastAdd.mock.calls.find(
      ([arg]) => arg.title === 'records.editor.statusRefusedTitle'
    );
    expect(toast).toBeDefined();
    expect(toast![0].description).toContain(
      "workflows.yml has no transition into 'published'"
    );

    // The rest of the change is saved with the status put back, and the
    // refused status is not retried.
    await settle(2000);
    await settle(10000);
    expect(server.puts.map((p) => p.status)).toEqual(['published', 'draft']);
    expect(server.puts[1].markdownBody).toContain('Line one, edited.');
  });

  it('a saved status change asks for the transitions again', async () => {
    const server = fakeServer();
    const w = await mountLoaded();
    const vm = w.vm as any;
    const before = server.transitionCalls;

    vm.form.status = 'proposed';
    await settle(2000);

    expect(server.puts.at(-1).status).toBe('proposed');
    expect(server.transitionCalls).toBe(before + 1);
    expect(sidebar(w).props('savedStatus')).toBe('proposed');
    expect(sidebar(w).props('allowedTransitions')).toEqual([]);
  });

  it('a refused explicit save says why and puts the field back', async () => {
    fakeServer({ refuse: ['published'] });
    const w = await mountLoaded();
    const vm = w.vm as any;
    vm.form.status = 'published';
    // The explicit save, as the header's Save button calls it.
    await w.findComponent({ name: 'EditorHeader' }).vm.$emit('save-draft');
    await flushPromises();
    expect(vm.form.status).toBe('draft');
    expect(
      toastAdd.mock.calls.some(
        ([arg]) => arg.title === 'records.editor.statusRefusedTitle'
      )
    ).toBe(true);
    expect(
      toastAdd.mock.calls.some(([arg]) => arg.title === 'Save failed')
    ).toBe(false);
  });
});
