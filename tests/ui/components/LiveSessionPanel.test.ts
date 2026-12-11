import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import LiveSessionPanel from '~/pages/records/[type]/[id]/_components/LiveSessionPanel.vue';

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

let hasPerm: (p: string) => boolean = () => true;
(global as any).useAuthStore = vi.fn(() => ({
  isInitialized: true,
  hasPermission: (p: string) => hasPerm(p),
}));
(global as any).useToast = vi.fn(() => ({ add: vi.fn() }));

const LIST_URL = '/api/v1/broadcast-box/sessions';
const VIS_URL = '/api/v1/broadcast-box/sessions/sess-1/visibility';
const STOP_URL = '/api/v1/broadcast-box/sessions/sess-1/stop';

const recording = {
  id: 'sess-1',
  deviceId: 'dev-1',
  civicpressSessionId: 'rec-1',
  status: 'recording',
  startedAt: '2026-01-01T00:00:00.000Z',
  metadata: {},
  createdAt: '',
  updatedAt: '',
};
const inCamera = {
  ...recording,
  metadata: {
    visibility: {
      current: 'in_camera',
      changedAt: '2026-01-01T00:05:00.000Z',
      transitions: [
        { visibility: 'in_camera', at: '2026-01-01T00:05:00.000Z' },
      ],
    },
  },
};

/** Route the API mock: `list` is what the sessions query returns right now. */
let list: unknown[] | Error = [recording];
let onVisibility: () => unknown = () =>
  Promise.resolve({ success: true, session: inCamera });
let onStop: () => unknown = () =>
  Promise.resolve({
    success: true,
    session: { ...recording, status: 'stopping' },
  });
const calls = (url: string) =>
  civicApiMock.mock.calls.filter(([u]) => u === url);

const stubs = {
  UCard: { template: '<div><slot name="header" /><slot /></div>' },
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}<slot name="footer" /></div>',
  },
  UButton: { template: '<button><slot /></button>' },
  UModal: {
    props: ['open'],
    template: '<div><slot v-if="open" name="body" /></div>',
  },
  UIcon: true,
};
const mountPanel = () =>
  mount(LiveSessionPanel, {
    props: { recordId: 'rec-1' },
    global: { stubs },
  });
const visibilityText = (w: ReturnType<typeof mountPanel>) =>
  w.find('[data-testid="live-visibility"]').text();

beforeEach(() => {
  vi.useFakeTimers();
  hasPerm = () => true;
  list = [recording];
  onVisibility = () => Promise.resolve({ success: true, session: inCamera });
  onStop = () =>
    Promise.resolve({
      success: true,
      session: { ...recording, status: 'stopping' },
    });
  civicApiMock.mockReset();
  civicApiMock.mockImplementation((url: string) => {
    if (url === LIST_URL)
      return list instanceof Error
        ? Promise.reject(list)
        : Promise.resolve({ success: true, sessions: list });
    if (url === VIS_URL) return onVisibility();
    if (url === STOP_URL) return onStop();
    return Promise.resolve({ success: true });
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LiveSessionPanel', () => {
  it('asks only for the sessions of the record being shown', async () => {
    mountPanel();
    await flushPromises();
    expect(calls(LIST_URL)[0]).toEqual([
      LIST_URL,
      { query: { civicpressSessionId: 'rec-1' } },
    ]);
  });

  it('renders nothing when the record has no live recording', async () => {
    list = [{ ...recording, status: 'complete' }];
    const w = mountPanel();
    await flushPromises();
    expect(w.find('[data-testid="live-session"]').exists()).toBe(false);
  });

  it('does not even query without broadcast-box:sessions:view', async () => {
    hasPerm = () => false;
    const w = mountPanel();
    await flushPromises();
    expect(civicApiMock).not.toHaveBeenCalled();
    expect(w.find('[data-testid="live-session"]').exists()).toBe(false);
  });

  it('shows a recording session as public until the device says otherwise', async () => {
    const w = mountPanel();
    await flushPromises();
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.public');
    expect(w.find('[data-testid="go-in-camera"]').exists()).toBe(true);
    expect(w.find('[data-testid="resume-public"]').exists()).toBe(false);
  });

  it('goes in camera in one tap and shows the device-confirmed state', async () => {
    const w = mountPanel();
    await flushPromises();

    await w.find('[data-testid="go-in-camera"]').trigger('click');
    await flushPromises();

    expect(calls(VIS_URL)).toEqual([
      [VIS_URL, { method: 'POST', body: { visibility: 'in_camera' } }],
    ]);
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.inCamera');
    expect(w.find('[data-testid="resume-public"]').exists()).toBe(true);
  });

  it('keeps showing PUBLIC, with a standing warning, when the device does not confirm', async () => {
    onVisibility = () => Promise.reject(new Error('502'));
    const w = mountPanel();
    await flushPromises();

    await w.find('[data-testid="go-in-camera"]').trigger('click');
    await flushPromises();

    expect(visibilityText(w)).toContain('settings.broadcastBox.live.public');
    expect(w.find('[data-testid="live-switch-error"]').text()).toContain(
      'settings.broadcastBox.live.notConfirmedStillPublic'
    );
    expect(w.find('[data-testid="go-in-camera"]').exists()).toBe(true);
  });

  it('asks for confirmation before resuming the public session', async () => {
    list = [inCamera];
    onVisibility = () => Promise.resolve({ success: true, session: recording });
    const w = mountPanel();
    await flushPromises();

    await w.find('[data-testid="resume-public"]').trigger('click');
    await flushPromises();
    // The first tap only opens the confirmation — nothing is sent yet.
    expect(calls(VIS_URL)).toHaveLength(0);

    await w.find('[data-testid="confirm-resume-public"]').trigger('click');
    await flushPromises();
    expect(calls(VIS_URL)).toEqual([
      [VIS_URL, { method: 'POST', body: { visibility: 'public' } }],
    ]);
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.public');
  });

  it('shows the status but no controls to a user who cannot manage sessions', async () => {
    hasPerm = (p) => p !== 'broadcast-box:sessions:manage';
    const w = mountPanel();
    await flushPromises();
    expect(w.find('[data-testid="live-visibility"]').exists()).toBe(true);
    expect(w.find('[data-testid="go-in-camera"]').exists()).toBe(false);
    expect(w.find('[data-testid="stop-recording"]').exists()).toBe(false);
  });

  it("picks up another operator's switch on the next poll", async () => {
    const w = mountPanel();
    await flushPromises();
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.public');

    list = [inCamera];
    await vi.advanceTimersByTimeAsync(5000);
    await flushPromises();
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.inCamera');
  });

  it('says the status may be out of date once polling keeps failing, then stops polling', async () => {
    const w = mountPanel();
    await flushPromises();

    list = new Error('network');
    await vi.advanceTimersByTimeAsync(15000);
    await flushPromises();
    expect(w.find('[data-testid="live-stale"]').exists()).toBe(true);

    const before = calls(LIST_URL).length;
    await vi.advanceTimersByTimeAsync(15000);
    expect(calls(LIST_URL).length).toBe(before);
  });

  it('switches to "finishing" after stop, then reports the end and disappears', async () => {
    const w = mountPanel();
    await flushPromises();

    await w.find('[data-testid="stop-recording"]').trigger('click');
    await flushPromises();
    expect(w.text()).toContain('settings.broadcastBox.live.finalizing');
    expect(w.find('[data-testid="live-visibility"]').exists()).toBe(false);
    expect(w.emitted('ended')).toBeUndefined();

    list = [{ ...recording, status: 'complete' }];
    await vi.advanceTimersByTimeAsync(5000);
    await flushPromises();
    expect(w.emitted('ended')).toHaveLength(1);
    expect(w.find('[data-testid="live-session"]').exists()).toBe(false);
  });
});
