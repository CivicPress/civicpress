import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import RecordForm from '~/components/RecordForm.vue';

// Browser retest 2026-12-29: reloading an autosaved, unchanged draft showed
// "Not saved".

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

describe('RecordForm: save indicator after a load (a)', () => {
  it('a freshly loaded, unchanged draft shows saved, with the draft save time', async () => {
    const server = fakeServer(draftRecord);
    const w = await mountLoaded();

    expect(header(w).props('autosaveStatus')).toBe('saved');
    expect(header(w).props('lastSaved')).toEqual(new Date(SAVED_AT));

    // Nothing changed: still saved, and nothing is sent.
    await settle(5000);
    expect(header(w).props('autosaveStatus')).toBe('saved');
    expect(server.puts).toHaveLength(0);
  });

  it('a real change after the load shows "Not saved" until the autosave lands', async () => {
    const server = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    vm.form.markdownBody = 'Line one, edited.';
    await settle();
    expect(header(w).props('autosaveStatus')).toBe('idle');

    await settle(2000);
    expect(server.puts).toHaveLength(1);
    expect(header(w).props('autosaveStatus')).toBe('saved');
  });

  it('a draft without a save time still shows saved', async () => {
    fakeServer({ ...draftRecord, last_draft_saved_at: null, updated_at: null });
    const w = await mountLoaded();
    expect(header(w).props('autosaveStatus')).toBe('saved');
    expect(header(w).props('lastSaved')).toBeNull();
  });

  it('a published record without a draft keeps the neutral idle state', async () => {
    fakeServer({ ...draftRecord, isDraft: false, status: 'published' });
    const w = await mountLoaded();
    expect(header(w).props('autosaveStatus')).toBe('idle');
  });

  it('a change undone before the autosave goes back to saved', async () => {
    const server = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    vm.form.markdownBody = 'Line one.!';
    await settle();
    expect(header(w).props('autosaveStatus')).toBe('idle');

    vm.form.markdownBody = 'Line one.';
    await settle();
    expect(header(w).props('autosaveStatus')).toBe('saved');
    expect(header(w).props('lastSaved')).toEqual(new Date(SAVED_AT));

    await settle(5000);
    expect(server.puts).toHaveLength(0);
    expect(header(w).props('autosaveStatus')).toBe('saved');
  });

  it('a change typed while an autosave is in flight shows "Not saved" when it lands', async () => {
    const server = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    // Hold the first PUT until released.
    let release: (() => void) | undefined;
    const inner = civicApiMock.getMockImplementation()!;
    civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
      if (url.endsWith('/draft') && opts.method === 'PUT' && !release) {
        await new Promise<void>((r) => (release = r));
      }
      return inner(url, opts);
    });

    vm.form.markdownBody = 'First edit.';
    await settle(2000);
    expect(header(w).props('autosaveStatus')).toBe('saving');

    vm.form.markdownBody = 'Second edit.';
    await settle();
    release!();
    await settle();
    expect(server.puts).toHaveLength(1);
    expect(header(w).props('autosaveStatus')).toBe('idle');

    // The follow-up autosave sends the second edit and lands as saved.
    await settle(2000);
    expect(server.puts).toHaveLength(2);
    expect(server.puts[1].markdownBody).toContain('Second edit.');
    expect(header(w).props('autosaveStatus')).toBe('saved');
  });

  it('after an in-flight change, undoing it goes back to saved', async () => {
    fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    let release: (() => void) | undefined;
    const inner = civicApiMock.getMockImplementation()!;
    civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
      if (url.endsWith('/draft') && opts.method === 'PUT' && !release) {
        await new Promise<void>((r) => (release = r));
      }
      return inner(url, opts);
    });

    vm.form.markdownBody = 'First edit.';
    await settle(2000);
    vm.form.markdownBody = 'Second edit.';
    await settle();
    release!();
    await settle();
    expect(header(w).props('autosaveStatus')).toBe('idle');

    vm.form.markdownBody = 'First edit.';
    await settle();
    expect(header(w).props('autosaveStatus')).toBe('saved');
  });
});
