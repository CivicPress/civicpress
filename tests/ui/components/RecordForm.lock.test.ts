import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import RecordForm from '~/components/RecordForm.vue';

// Record edit locking (UI test 2026-12-29): the lock was never taken (the
// composable was built after an await, so its lifecycle hooks never ran), the
// form read a Ref inside a ref (so "locked" was always false), and — had either
// worked — the person's OWN lock would have disabled their editor, since the
// server keys locks by user id and the form compared usernames.
//
// The fake composable uses real refs: the old `{ value: ... }` mocks are what
// hid the Ref bug. Case (d) runs the real composable over the mocked api.

type LockState = {
  locked: boolean;
  lockedBy: string | null;
  lockedByName: string | null;
  lockedAt: string | null;
  expiresAt: string | null;
  heldByMe: boolean;
};

const lockMode = vi.hoisted(() => ({
  real: false,
  /** What the fake lock's start() finds on the server. */
  onStart: null as LockState | null,
  last: null as any,
}));

vi.mock('~/composables/useRecordLock', async () => {
  const actual = await vi.importActual<
    typeof import('~/composables/useRecordLock')
  >('~/composables/useRecordLock');
  const { ref, computed } = await import('vue');
  return {
    useRecordLock: (opts: any) => {
      if (lockMode.real) return actual.useRecordLock(opts);
      const lockInfo = ref<LockState>({
        locked: false,
        lockedBy: null,
        lockedByName: null,
        lockedAt: null,
        expiresAt: null,
        heldByMe: false,
      });
      const fake = {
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
        start: vi.fn(async () => {
          if (lockMode.onStart) lockInfo.value = { ...lockMode.onStart };
          return lockInfo.value.heldByMe;
        }),
        stop: vi.fn(),
      };
      lockMode.last = fake;
      return fake;
    },
  };
});

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

const MINE: LockState = {
  locked: true,
  lockedBy: '1', // setup.ts: the user is { id: 1, username: 'test-user' }
  lockedByName: 'test-user',
  lockedAt: 't',
  expiresAt: 'e',
  heldByMe: true,
};
const THEIRS: LockState = {
  ...MINE,
  lockedBy: '2',
  lockedByName: 'clerk',
  heldByMe: false,
};

function fakeServer() {
  const server = { puts: [] as any[], lockCalls: [] as string[] };
  civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
    if (url.endsWith('/transitions')) {
      return { success: true, data: { transitions: [] } };
    }
    if (url.endsWith('?edit=true')) {
      return { success: true, data: { ...draftRecord } };
    }
    if (url.endsWith('/lock')) {
      const m = opts.method ?? 'GET';
      server.lockCalls.push(m);
      if (m === 'POST') {
        return {
          success: true,
          data: { locked: true, heldByMe: true, lockedBy: '1' },
        };
      }
      if (m === 'DELETE') return { success: true, data: { locked: false } };
      return { success: true, data: { locked: true, lockedBy: '1' } };
    }
    if (url.endsWith('/draft') && opts.method === 'PUT') {
      server.puts.push(JSON.parse(JSON.stringify(opts.body)));
      return { success: true, data: { ...draftRecord, draftVersion: 6 } };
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

const stub = (name: string) => ({
  name,
  props: ['disabled', 'modelValue'],
  emits: ['blur'],
  template: '<div />',
});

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
        EditorHeader: stub('EditorHeader'),
        MarkdownEditor: stub('MarkdownEditor'),
        EditorToolbar: stub('EditorToolbar'),
        RecordSidebar: stub('RecordSidebar'),
        PreviewPanel: { template: '<div />' },
        UButton: true,
        UAlert: true,
        UInput: true,
        UModal: true,
        UIcon: true,
      },
    },
  });
}

async function mountLoaded(props: Record<string, unknown> = {}) {
  const w = mountForm(props);
  await flushPromises();
  await flushPromises();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return w;
}

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
}

const disabledOf = (w: ReturnType<typeof mountForm>, name: string) =>
  w.findComponent({ name }).props('disabled');
const notice = (w: ReturnType<typeof mountForm>) =>
  w.find('[data-testid="record-lock-notice"]');

beforeEach(() => {
  civicApiMock.mockReset();
  lockMode.real = false;
  lockMode.onStart = null;
  lockMode.last = null;
  (global as any).useToast = vi.fn(() => ({ add: vi.fn() }));
  (global as any).useI18n = vi.fn(() => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.name ? `${key}:${params.name}` : key,
    locale: { value: 'en' },
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RecordForm: edit lock', () => {
  it('(a) my own lock never blocks: no notice, nothing disabled, saves go out', async () => {
    lockMode.onStart = MINE;
    const server = fakeServer();
    const w = await mountLoaded();
    expect(lockMode.last.start).toHaveBeenCalledTimes(1);
    expect(lockMode.last.lockInfo.value.heldByMe).toBe(true);

    expect(notice(w).exists()).toBe(false);
    for (const name of [
      'EditorHeader',
      'MarkdownEditor',
      'EditorToolbar',
      'RecordSidebar',
    ]) {
      expect(disabledOf(w, name), name).toBe(false);
    }
    expect(
      w.find('.pointer-events-none').exists(),
      'editor area must stay clickable'
    ).toBe(false);

    // Autosave goes out...
    (w.vm as any).form.markdownBody = 'Line one, edited.';
    await settle(2000);
    expect(server.puts).toHaveLength(1);

    // ...and so does an explicit Save.
    (w.vm as any).form.markdownBody = 'Line one, edited again.';
    await (w.vm as any).handleSaveDraft();
    await settle();
    expect(server.puts).toHaveLength(2);
  });

  it("(b) someone else's lock: notice with their name, editor disabled, nothing saved", async () => {
    lockMode.onStart = THEIRS;
    const server = fakeServer();
    const w = await mountLoaded();

    expect(notice(w).exists()).toBe(true);
    expect(notice(w).attributes('title')).toBe('messages.recordLockedBy:clerk');
    for (const name of [
      'EditorHeader',
      'MarkdownEditor',
      'EditorToolbar',
      'RecordSidebar',
    ]) {
      expect(disabledOf(w, name), name).toBe(true);
    }

    (w.vm as any).form.markdownBody = 'Typed anyway.';
    await settle(2000);
    w.findComponent({ name: 'MarkdownEditor' }).vm.$emit('blur');
    await settle(2000);
    await (w.vm as any).handleSaveDraft();
    await settle();
    expect(server.puts).toHaveLength(0);
  });

  it('(S8) when their lock goes away, the page reloads the record before it can be edited', async () => {
    lockMode.onStart = THEIRS;
    const server = fakeServer();
    const w = await mountLoaded();
    expect(disabledOf(w, 'MarkdownEditor')).toBe(true);
    const loadsBefore = civicApiMock.mock.calls.filter(([u]) =>
      String(u).endsWith('?edit=true')
    ).length;

    // Meanwhile the holder saved and published: the server has newer text.
    const newer = { ...draftRecord, markdownBody: '# Policy\n\nTheir change.' };
    civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
      if (url.endsWith('?edit=true'))
        return { success: true, data: { ...newer } };
      if (url.endsWith('/draft') && opts.method === 'PUT') {
        server.puts.push(JSON.parse(JSON.stringify(opts.body)));
        return { success: true, data: { ...newer, draftVersion: 6 } };
      }
      return { success: true, data: {} };
    });
    lockMode.last.lockInfo.value = {
      locked: false,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      expiresAt: null,
      heldByMe: false,
    };
    await settle();

    const loadsAfter = civicApiMock.mock.calls.filter(([u]) =>
      String(u).endsWith('?edit=true')
    ).length;
    expect(loadsAfter).toBe(loadsBefore + 1);
    expect((w.vm as any).form.markdownBody).toContain('Their change.');
    expect(disabledOf(w, 'MarkdownEditor')).toBe(false);
    expect(server.puts).toHaveLength(0); // the reload itself saves nothing
  });

  // S9 (Mac session, 2026-12-30): text typed BEFORE this page lost the lock
  // (laptop asleep until it expired) must survive the reload of S8.
  const unlock = () => {
    lockMode.last.lockInfo.value = {
      locked: false,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      expiresAt: null,
      heldByMe: false,
    };
  };
  const conflictNotice = (w: ReturnType<typeof mountForm>) =>
    w.find('[data-testid="draft-conflict-notice-wrapper"]');

  it('(S9) unsaved text and nothing changed elsewhere: the text stays, no reload of the form, no notice', async () => {
    const server = fakeServer();
    const w = await mountLoaded();
    (w.vm as any).form.markdownBody = '# Policy\n\nMy unsaved words.';
    await flushPromises();
    lockMode.last.lockInfo.value = { ...THEIRS };
    await settle();
    expect(disabledOf(w, 'MarkdownEditor')).toBe(true);

    unlock();
    await settle();

    expect((w.vm as any).form.markdownBody).toContain('My unsaved words.');
    expect(conflictNotice(w).exists()).toBe(false);
    expect(disabledOf(w, 'MarkdownEditor')).toBe(false);
    // Their check found draft version 5, the one this copy is based on: a
    // save is still allowed and based on it.
    await (w.vm as any).handleSaveDraft();
    await settle();
    expect(server.puts.at(-1)).toMatchObject({
      markdownBody: '# Policy\n\nMy unsaved words.',
      baseVersion: 5,
    });
  });

  it('(S9) unsaved text and the record changed elsewhere: the text stays and the conflict notice asks', async () => {
    const server = fakeServer();
    const w = await mountLoaded();
    (w.vm as any).form.markdownBody = '# Policy\n\nMy unsaved words.';
    await flushPromises();
    lockMode.last.lockInfo.value = { ...THEIRS };
    await settle();

    // Meanwhile the holder saved a newer draft (version 7).
    const newer = {
      ...draftRecord,
      markdownBody: '# Policy\n\nTheir change.',
      draftVersion: 7,
    };
    civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
      if (url.endsWith('?edit=true'))
        return { success: true, data: { ...newer } };
      if (url.endsWith('/draft') && opts.method === 'PUT') {
        server.puts.push(JSON.parse(JSON.stringify(opts.body)));
        return { success: true, data: { ...newer, draftVersion: 8 } };
      }
      return { success: true, data: {} };
    });
    unlock();
    await settle();

    expect((w.vm as any).form.markdownBody).toContain('My unsaved words.');
    expect(conflictNotice(w).exists()).toBe(true);
    expect(server.puts).toHaveLength(0); // no autosave over their version
  });

  it('(S9) after "save mine as new" on a published copy, the save is no longer based on the old published time', async () => {
    const { useDraftSync } = await import('~/composables/useDraftSync');
    const form: any = {
      title: 'P',
      type: 'policy',
      status: 'published',
      markdownBody: 'x',
      metadata: {},
      attachedFiles: [],
      linkedRecords: [],
      linkedGeographyFiles: [],
    };
    const ds = useDraftSync(form, { versioned: () => true });
    ds.noteLoaded({ isDraft: false, updated_at: '2026-12-29T10:00:00.000Z' });
    form.markdownBody = 'mine';
    expect(ds.beginSave({ explicit: true })!.body.basePublishedAt).toBe(
      '2026-12-29T10:00:00.000Z'
    );
    // The server refused: the published copy changed (currentVersion null).
    ds.raiseConflict({ isDraft: false });
    ds.rebaseOnCurrent();
    const body = ds.beginSave({ explicit: true })!.body;
    expect(body.baseVersion).toBe(0);
    expect(body.basePublishedAt).toBeUndefined();
  });

  it('(c) collaborative mode: no lock taken, never shown as locked', async () => {
    lockMode.onStart = THEIRS;
    fakeServer();
    const w = await mountLoaded({ collaborativeMode: true });

    expect(lockMode.last.start).not.toHaveBeenCalled();
    expect(lockMode.last.acquireLock).not.toHaveBeenCalled();
    // Even if the lock state said someone else held it.
    lockMode.last.lockInfo.value = { ...THEIRS };
    await flushPromises();
    expect(notice(w).exists()).toBe(false);
    expect(disabledOf(w, 'MarkdownEditor')).toBe(false);
    expect(disabledOf(w, 'EditorHeader')).toBe(false);
  });

  it('(d) the real composable takes the lock after the load and releases it on unmount', async () => {
    lockMode.real = true;
    const server = fakeServer();
    const w = await mountLoaded();

    expect(server.lockCalls).toEqual(['POST']);
    expect(civicApiMock).toHaveBeenCalledWith('/api/v1/records/rec-1/lock', {
      method: 'POST',
      suppressErrorToast: true,
    });
    expect(notice(w).exists()).toBe(false);
    expect(disabledOf(w, 'MarkdownEditor')).toBe(false);

    w.unmount();
    await flushPromises();
    expect(server.lockCalls).toEqual(['POST', 'DELETE']);
  });

  it('a new record takes no lock', async () => {
    fakeServer();
    mountForm({ isEditing: false, record: null });
    await flushPromises();
    expect(lockMode.last.start).not.toHaveBeenCalled();
  });
});

describe('RecordForm lock: leaving while the record still loads', () => {
  it('takes no lock once the editor is gone', async () => {
    let resolveLoad!: (v: unknown) => void;
    const server = fakeServer();
    const base = civicApiMock.getMockImplementation()!;
    civicApiMock.mockImplementation(async (url: string, opts: any = {}) => {
      if (url.endsWith('?edit=true')) {
        return new Promise((r) => (resolveLoad = r));
      }
      return base(url, opts);
    });
    const w = mountForm();
    await flushPromises();
    expect(resolveLoad).toBeTypeOf('function');
    w.unmount();
    resolveLoad({ success: true, data: { ...draftRecord } });
    await flushPromises();
    await flushPromises();
    expect(lockMode.last.start).not.toHaveBeenCalled();
    expect(server.lockCalls).not.toContain('POST');
  });
});
