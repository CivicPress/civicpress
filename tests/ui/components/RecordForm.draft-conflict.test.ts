import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import RecordForm from '~/components/RecordForm.vue';

// Bug 1 (2026-12-28, data loss): a tab holding an outdated copy of a draft
// silently overwrote the draft another tab had saved. The server now refuses
// a save based on an outdated version (409 DRAFT_CONFLICT); these tests cover
// the editor side: it sends the version it holds, and on a conflict it keeps
// the person's text, says so, stops autosaving, and offers two explicit
// choices.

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
const toastAdd = vi.fn();

const conflictError = (currentVersion: number | null) => ({
  status: 409,
  statusText: 'Conflict',
  message: 'Draft has a newer saved version',
  errorCode: 'DRAFT_CONFLICT',
  data: {
    success: false,
    error: {
      message: 'Draft has a newer saved version',
      code: 'DRAFT_CONFLICT',
      details: { currentVersion },
    },
  },
});

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A fake server. `record` is what GET ?edit=true answers; `onPut` decides the
 * answer to each PUT /draft (default: accept, store the body, bump the
 * version). Every request is routed from ONE mockImplementation.
 */
function fakeServer(initial: Record<string, unknown>) {
  const server = {
    record: { ...initial } as Record<string, any>,
    puts: [] as any[],
    gets: 0,
    posts: [] as Array<{ url: string; body: any }>,
    getFails: false,
    onPut: null as null | ((body: any) => Promise<unknown> | unknown),
    onPublish: null as null | (() => Promise<unknown> | unknown),
  };
  const accept = (body: any) => {
    server.record = {
      ...server.record,
      markdownBody: body.markdownBody,
      title: body.title,
      metadata: body.metadata,
      isDraft: true,
      draftVersion: (server.record.draftVersion ?? 0) + 1,
    };
    return { success: true, data: { ...server.record } };
  };
  civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
    if (url.endsWith('/transitions')) {
      return { success: true, data: { transitions: [] } };
    }
    if (url.endsWith('?edit=true')) {
      server.gets++;
      if (server.getFails) throw { status: 500, message: 'boom' };
      return { success: true, data: { ...server.record } };
    }
    if (url.endsWith('/draft') && opts.method === 'PUT') {
      const body = JSON.parse(JSON.stringify(opts.body));
      server.puts.push(body);
      if (server.onPut) return server.onPut(body);
      return accept(body);
    }
    if (url.endsWith('/publish') && opts.method === 'POST') {
      server.posts.push({ url, body: opts.body });
      if (server.onPublish) return server.onPublish();
      return { success: true, data: {} };
    }
    return { success: true, data: {} };
  });
  return { server, accept };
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
};

const EditorHeaderStub = {
  name: 'EditorHeader',
  props: ['autosaveStatus'],
  template: '<div data-test="editor-header" :data-status="autosaveStatus" />',
};

// Renders one button per `actions` entry, as Nuxt UI's UAlert does, so the
// tests click the notice's real wiring.
const UAlertStub = {
  name: 'UAlert',
  props: ['title', 'description', 'actions', 'color', 'variant', 'icon'],
  template: `<div>
    <p data-test="alert-title">{{ title }}</p>
    <p data-test="alert-description">{{ description }}</p>
    <button
      v-for="(a, i) in actions || []"
      :key="i"
      :data-test="'alert-action-' + i"
      @click="a.onClick && a.onClick($event)"
    >{{ a.label }}</button>
  </div>`,
};

const MarkdownEditorStub = {
  name: 'MarkdownEditor',
  props: ['modelValue', 'disabled', 'collaborativeMode', 'recordId'],
  emits: ['blur', 'update:modelValue'],
  template: '<div data-test="markdown-editor" />',
};

function mountForm(props: Record<string, unknown> = {}) {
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
      ...props,
    },
    global: {
      stubs: {
        EditorHeader: EditorHeaderStub,
        MarkdownEditor: MarkdownEditorStub,
        EditorToolbar: { template: '<div />' },
        PreviewPanel: { template: '<div />' },
        RecordSidebar: { template: '<div />' },
        UButton: true,
        UAlert: UAlertStub,
        UInput: true,
        UModal: true,
        UIcon: true,
      },
    },
  });
}

const notice = (w: ReturnType<typeof mountForm>) =>
  w.find('[data-testid="draft-conflict-notice"]');
const status = (w: ReturnType<typeof mountForm>) =>
  w.find('[data-test="editor-header"]').attributes('data-status');

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
}

/** Mount, finish the load, then switch to fake timers for the debounce. */
async function mountLoaded(props: Record<string, unknown> = {}) {
  const w = mountForm(props);
  await flushPromises();
  await flushPromises();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return w;
}

beforeEach(() => {
  civicApiMock.mockReset();
  toastAdd.mockReset();
  (global as any).useToast = vi.fn(() => ({ add: toastAdd }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RecordForm: stale draft saves (bug 1)', () => {
  it('autosave sends the loaded version; a conflict shows the notice, keeps the text and stops autosaving', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Line one.\n\nLine from A.';
    await settle(2000);

    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].baseVersion).toBe(5);
    expect(server.puts[0].editSession).toMatch(/^[0-9a-f]{32}$/);

    expect(notice(w).exists()).toBe(true);
    expect(w.find('[data-test="alert-title"]').text()).toBe(
      'records.editor.conflictTitle'
    );
    expect(vm.form.markdownBody).toBe('Line one.\n\nLine from A.');
    expect(status(w)).toBe('error');

    // No retries (2 s / 4 s / 8 s) and no autosave of further typing.
    await settle(15000);
    vm.form.markdownBody = 'Line one.\n\nLine from A, more.';
    await settle(3000);
    expect(server.puts).toHaveLength(1);
    expect(status(w)).toBe('error');
    expect(vm.form.markdownBody).toBe('Line one.\n\nLine from A, more.');
  });

  it('successive autosaves send the version each previous answer returned', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    vm.form.markdownBody = 'one';
    await settle(2000);
    vm.form.markdownBody = 'two';
    await settle(2000);

    expect(server.puts.map((p) => p.baseVersion)).toEqual([5, 6]);
    expect(server.puts[0].editSession).toBe(server.puts[1].editSession);
    expect(notice(w).exists()).toBe(false);
    expect(status(w)).toBe('saved');
  });

  it('"Save mine anyway" saves the person\'s text based on the reported version', async () => {
    const { server, accept } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Mine.';
    await settle(2000);
    expect(notice(w).exists()).toBe(true);

    // Refused again: someone saved once more in between.
    server.onPut = () => Promise.reject(conflictError(12));
    await w.find('[data-test="alert-action-1"]').trigger('click');
    await settle();
    expect(server.puts[1].baseVersion).toBe(9);
    expect(server.puts[1].editSession).toBe(server.puts[0].editSession);
    expect(server.puts[1].markdownBody).toBe('# Policy\n\nMine.');
    expect(notice(w).exists()).toBe(true);

    server.record.draftVersion = 12;
    server.onPut = (body) => accept(body);
    await w.find('[data-test="alert-action-1"]').trigger('click');
    await settle();
    expect(server.puts[2].baseVersion).toBe(12);
    expect(notice(w).exists()).toBe(false);
    expect(vm.form.markdownBody).toBe('Mine.');

    // The next autosave is based on the version that save produced (13).
    vm.form.markdownBody = 'Mine, edited.';
    await settle(2000);
    expect(server.puts[3].baseVersion).toBe(13);
    expect(notice(w).exists()).toBe(false);
  });

  it('a draft that no longer exists: "save mine as a new draft" sends baseVersion 0', async () => {
    const { server, accept } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(null));
    vm.form.markdownBody = 'Mine.';
    await settle(2000);
    expect(w.find('[data-test="alert-title"]').text()).toBe(
      'records.editor.conflictGoneTitle'
    );
    expect(w.find('[data-test="alert-action-1"]').text()).toBe(
      'records.editor.conflictSaveMineAsNew'
    );

    server.onPut = (body) => accept(body);
    await w.find('[data-test="alert-action-1"]').trigger('click');
    await settle();
    expect(server.puts[1].baseVersion).toBe(0);
    expect(notice(w).exists()).toBe(false);
  });

  it('"Load the newer version" replaces the form, clears the notice, sends no save, and later edits use the loaded version', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Mine.';
    await settle(2000);
    expect(notice(w).exists()).toBe(true);

    server.record = {
      ...draftRecord,
      markdownBody: '# Policy B\n\nLine one.\n\nLine from B.',
      metadata: { tags: ['from-b'], description: '' },
      attachedFiles: [{ id: 'f1', path: 'p', original_name: 'b.pdf' }],
      draftVersion: 9,
    };
    server.onPut = null;
    const getsBefore = server.gets;
    await w.find('[data-test="alert-action-0"]').trigger('click');
    await settle();

    expect(server.gets).toBe(getsBefore + 1);
    expect(vm.form.title).toBe('Policy B');
    expect(vm.form.markdownBody).toBe('Line one.\n\nLine from B.');
    expect(vm.form.tags).toEqual(['from-b']);
    expect(vm.form.attachedFiles).toHaveLength(1);
    expect(notice(w).exists()).toBe(false);

    // Loading must not save by itself, and must not leave 'saving': the
    // loaded draft is what the server holds, so it shows saved.
    await settle(10000);
    expect(server.puts).toHaveLength(1);
    expect(status(w)).toBe('saved');

    vm.form.markdownBody = 'Line one.\n\nLine from B.\n\nThen mine.';
    await settle(2000);
    expect(server.puts).toHaveLength(2);
    expect(server.puts[1].baseVersion).toBe(9);
  });

  it('"Load the newer version" failing leaves the form and the notice as they were', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Mine.';
    await settle(2000);

    server.getFails = true;
    await w.find('[data-test="alert-action-0"]').trigger('click');
    await settle();

    expect(vm.form.markdownBody).toBe('Mine.');
    expect(notice(w).exists()).toBe(true);
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'common.error',
        description: 'records.editor.conflictLoadFailed',
      })
    );
  });

  it('explicit Save refused: notice, a warning toast, no "Draft saved", no refresh, text kept', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Mine.';
    const getsBefore = server.gets;
    await vm.handleSaveDraft();
    await settle();

    expect(server.puts[0].baseVersion).toBe(5);
    expect(notice(w).exists()).toBe(true);
    expect(server.gets).toBe(getsBefore);
    expect(vm.form.markdownBody).toBe('Mine.');
    expect(status(w)).toBe('error');
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'records.editor.notSaved',
        description: 'records.editor.conflictUseNotice',
        color: 'warning',
      })
    );
    expect(toastAdd).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Draft saved' })
    );
  });

  it('an autosave that fires while an explicit Save is in flight: same base, same session, no notice', async () => {
    const { server, accept } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    const explicitPut = deferred();
    server.onPut = () => explicitPut.promise;
    vm.form.markdownBody = 'one';
    const saving = vm.handleSaveDraft();
    await settle();
    // Typing continues while the explicit Save is on its way.
    server.onPut = (body) => accept(body);
    vm.form.markdownBody = 'two';
    await settle(2000);

    expect(server.puts).toHaveLength(2);
    expect(server.puts[0].baseVersion).toBe(5);
    expect(server.puts[1].baseVersion).toBe(5);
    expect(server.puts[1].editSession).toBe(server.puts[0].editSession);

    explicitPut.resolve({ success: true, data: { draftVersion: 6 } });
    await saving;
    await settle();
    expect(notice(w).exists()).toBe(false);
  });

  it('a change made while the post-Save refresh is pending is still autosaved', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    const refresh = deferred();
    vm.form.markdownBody = 'Line one.';
    const realImpl = civicApiMock.getMockImplementation()!;
    let held = false;
    civicApiMock.mockImplementation(async (url: string, opts: any) => {
      if (url.endsWith('?edit=true') && !held) {
        held = true;
        await refresh.promise;
      }
      return realImpl(url, opts);
    });

    const saving = vm.handleSaveDraft();
    await settle();
    expect(server.puts).toHaveLength(1);
    vm.form.tags = ['added-during-refresh'];
    refresh.resolve(undefined);
    await saving;
    await settle(2000);

    expect(server.puts.length).toBeGreaterThanOrEqual(2);
    const last = server.puts[server.puts.length - 1];
    expect(last.metadata.tags).toEqual(['added-during-refresh']);
  });

  it('a published record without a draft sends baseVersion 0 on the first Save', async () => {
    const { server } = fakeServer({
      ...draftRecord,
      status: 'published',
      isDraft: false,
      draftVersion: undefined,
    });
    const w = await mountLoaded();
    const vm = w.vm as any;
    vm.form.markdownBody = 'Edit of a published record.';
    await vm.handleSaveDraft();
    await settle();
    expect(server.puts[0].baseVersion).toBe(0);
    expect(server.puts[0].editSession).toMatch(/^[0-9a-f]{32}$/);
  });

  it('after the fallback load (own GET failed) saves carry no version', async () => {
    const { server } = fakeServer(draftRecord);
    server.getFails = true;
    const w = await mountLoaded();
    const vm = w.vm as any;
    server.getFails = false;
    vm.form.markdownBody = 'Edited.';
    await vm.handleSaveDraft();
    await settle();
    expect(server.puts[0]).not.toHaveProperty('baseVersion');
    expect(server.puts[0]).not.toHaveProperty('editSession');
  });

  it('collaborative mode: the blur backstop and explicit Save send no version', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded({ collaborativeMode: true });
    const vm = w.vm as any;

    w.findComponent(MarkdownEditorStub).vm.$emit('blur');
    await settle();
    vm.form.markdownBody = 'Collab edit.';
    await vm.handleSaveDraft();
    await settle();

    expect(server.puts.length).toBeGreaterThanOrEqual(2);
    for (const body of server.puts) {
      expect(body).not.toHaveProperty('baseVersion');
      expect(body).not.toHaveProperty('editSession');
    }
  });

  it('Publish is not sent while a conflict is unresolved', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Mine.';
    await settle(2000);

    await vm.handlePublish('published');
    await settle();
    expect(server.posts).toHaveLength(0);
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'records.editor.conflictPublishBlockedTitle',
        description: 'records.editor.conflictPublishBlocked',
      })
    );
  });

  it('a conflict answer arriving while this tab publishes raises no notice; after a failed publish autosave works again', async () => {
    const { server, accept } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;

    const lateSave = deferred();
    server.onPut = () => lateSave.promise;
    vm.form.markdownBody = 'one';
    await settle(2000);
    expect(server.puts).toHaveLength(1);

    const publish = deferred();
    server.onPublish = () => publish.promise;
    const publishing = vm.handlePublish('published');
    await settle();
    lateSave.reject(conflictError(null));
    await settle();
    expect(notice(w).exists()).toBe(false);
    expect(status(w)).not.toBe('saving');

    publish.reject({ status: 500, message: 'publish failed' });
    await publishing;
    await settle();

    server.onPut = (body) => accept(body);
    vm.form.markdownBody = 'two';
    await settle(2000);
    expect(server.puts).toHaveLength(2);
  });
});

// Retest at ae223f5a (2026-12-28): the notice ran past the right edge and
// added a horizontal scrollbar. UAlert is `w-full`, so a horizontal margin
// on it makes it 100% + 2rem wide; the spacing belongs on a wrapper.
describe('RecordForm: the conflict notice fits the editor width', () => {
  it('has no horizontal margin of its own; a padded wrapper spaces it', async () => {
    const { server } = fakeServer(draftRecord);
    const w = await mountLoaded();
    const vm = w.vm as any;
    server.onPut = () => Promise.reject(conflictError(9));
    vm.form.markdownBody = 'Line one.\n\nLine from A.';
    await settle(2000);

    const el = notice(w).element as HTMLElement;
    const own = Array.from(el.classList);
    expect(own.filter((c) => /^-?(m|mx|ms|me|ml|mr)-/.test(c))).toEqual([]);
    expect(own).not.toContain('w-screen');
    const wrapper = el.parentElement as HTMLElement;
    expect(wrapper.getAttribute('data-testid')).toBe(
      'draft-conflict-notice-wrapper'
    );
    expect(Array.from(wrapper.classList)).toContain('px-4');
  });
});

// Same overflow, same cause: the "Record locked by ..." notice above it also
// had mx-4 on a w-full UAlert.
describe('RecordForm: the lock notice fits the editor width', () => {
  it('has no horizontal margin of its own; a padded wrapper spaces it', async () => {
    fakeServer(draftRecord);
    const w = await mountLoaded();
    // The form's own lock state, as another user's lock sets it.
    (w.vm as any).recordLock.lockInfo.value = {
      locked: true,
      lockedBy: '2',
      lockedByName: 'someone-else',
      lockedAt: null,
      expiresAt: null,
      heldByMe: false,
    };
    await flushPromises();

    const el = w.find('[data-testid="record-lock-notice"]');
    expect(el.exists()).toBe(true);
    const own = Array.from((el.element as HTMLElement).classList);
    expect(own.filter((c) => /^-?(m|mx|ms|me|ml|mr)-/.test(c))).toEqual([]);
    const wrapper = (el.element as HTMLElement).parentElement as HTMLElement;
    expect(wrapper.getAttribute('data-testid')).toBe(
      'record-lock-notice-wrapper'
    );
    expect(Array.from(wrapper.classList)).toContain('px-4');
  });
});
