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
    props: ['title', 'description'],
    template:
      '<div class="alert">{{ title }} {{ description }}<slot name="footer" /></div>',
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

  it('a switch kept for a resume after a device restart says so (no "confirmed" toast) and keeps the confirmed state', async () => {
    const toastAdd = vi.fn();
    (global as any).useToast = vi.fn(() => ({ add: toastAdd }));
    onVisibility = () =>
      Promise.resolve({
        success: true,
        pendingResume: true,
        session: {
          ...recording,
          metadata: {
            visibilityPendingResume: { visibility: 'in_camera', at: 'x' },
          },
        },
      });
    const w = mountPanel();
    await flushPromises();
    await w.find('[data-testid="go-in-camera"]').trigger('click');
    await flushPromises();
    expect(
      w.find('[data-testid="live-visibility-pending-resume"]').text()
    ).toContain('settings.broadcastBox.live.pendingResumeInCamera');
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.public');
    expect(toastAdd).not.toHaveBeenCalled();
    (global as any).useToast = vi.fn(() => ({ add: vi.fn() }));
  });

  it('a switch kept for a resume that was NOT applied afterwards shows a standing error, not the "will apply" notice', async () => {
    list = [
      {
        ...recording,
        metadata: {
          visibilityPendingResume: { visibility: 'in_camera', at: 'x' },
          visibilityMismatch: { deviceReports: 'public', since: 'x' },
        },
      },
    ];
    const w = mountPanel();
    await flushPromises();
    expect(
      w.find('[data-testid="live-visibility-not-applied"]').text()
    ).toContain('settings.broadcastBox.live.pendingNotAppliedInCamera');
    expect(
      w.find('[data-testid="live-visibility-pending-resume"]').exists()
    ).toBe(false);
  });

  it('keeps showing PUBLIC, with a standing warning, when the device does not confirm', async () => {
    onVisibility = () => Promise.reject(new Error('502'));
    const w = mountPanel();
    await flushPromises();

    await w.find('[data-testid="go-in-camera"]').trigger('click');
    await flushPromises();

    expect(visibilityText(w)).toContain('settings.broadcastBox.live.public');
    expect(w.find('[data-testid="live-switch-error"]').text()).toContain(
      'settings.broadcastBox.live.closeNotConfirmed'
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
  it('says the recording was interrupted when the device answers that it has no such session', async () => {
    const w = mountPanel();
    await flushPromises();

    // The server fails the session and answers 409; a re-read then shows it.
    onVisibility = () => {
      list = [{ ...recording, status: 'failed', createdAt: '2026-01-01' }];
      return Promise.reject({ status: 409 });
    };
    await w.find('[data-testid="go-in-camera"]').trigger('click');
    await flushPromises();

    expect(w.find('[data-testid="live-interrupted"]').exists()).toBe(true);
    // No controls, and no "try again" for something that cannot succeed.
    expect(w.find('[data-testid="live-session"]').exists()).toBe(false);
    expect(w.find('[data-testid="live-switch-error"]').exists()).toBe(false);
    expect(w.emitted('ended')).toHaveLength(1);
  });

  it('shows the interruption when a poll finds the session failed', async () => {
    const w = mountPanel();
    await flushPromises();

    list = [{ ...recording, status: 'failed', createdAt: '2026-01-01' }];
    await vi.advanceTimersByTimeAsync(5000);
    await flushPromises();
    expect(w.find('[data-testid="live-interrupted"]').exists()).toBe(true);
    expect(w.find('[data-testid="go-in-camera"]').exists()).toBe(false);
  });

  it('still shows the interruption after a reload, until a new recording starts', async () => {
    list = [{ ...recording, status: 'failed', createdAt: '2026-01-01' }];
    const w = mountPanel();
    await flushPromises();
    expect(w.find('[data-testid="live-interrupted"]').exists()).toBe(true);
    w.unmount();

    list = [
      { ...recording, status: 'failed', createdAt: '2026-01-01' },
      { ...recording, id: 'sess-2', createdAt: '2026-01-02' },
    ];
    const again = mountPanel();
    await flushPromises();
    expect(again.find('[data-testid="live-interrupted"]').exists()).toBe(false);
    expect(again.find('[data-testid="live-session"]').exists()).toBe(true);
  });

  it('does not show an old interruption on a record whose latest recording completed', async () => {
    list = [
      { ...recording, status: 'failed', createdAt: '2026-01-01' },
      {
        ...recording,
        id: 'sess-2',
        status: 'complete',
        createdAt: '2026-01-02',
      },
    ];
    const w = mountPanel();
    await flushPromises();
    expect(w.find('[data-testid="live-interrupted"]').exists()).toBe(false);
  });

  it('never lets a slow poll overwrite the answer to a switch', async () => {
    const w = mountPanel();
    await flushPromises();

    // A poll goes out and its (pre-switch) answer is held back…
    let releasePoll: (v: unknown) => void = () => {};
    civicApiMock.mockImplementationOnce(
      () => new Promise((resolve) => (releasePoll = resolve))
    );
    await vi.advanceTimersByTimeAsync(5000);

    // …the operator goes in camera and the device confirms…
    await w.find('[data-testid="go-in-camera"]').trigger('click');
    await flushPromises();
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.inCamera');

    // …then the stale poll finally lands, still saying "public".
    releasePoll({ success: true, sessions: [recording] });
    await flushPromises();
    expect(visibilityText(w)).toContain('settings.broadcastBox.live.inCamera');
  });

  describe('the device reports a different state', () => {
    const flagged = (deviceReports: string, base: any = inCamera) => ({
      ...base,
      metadata: {
        ...base.metadata,
        visibilityMismatch: { deviceReports, since: '2026-01-01T00:06:00Z' },
      },
    });
    const warning = (w: any) =>
      w.find('[data-testid="live-visibility-mismatch"]');

    it('is silent in the normal case', async () => {
      list = [inCamera];
      const wrapper = mountPanel();
      await flushPromises();
      expect(warning(wrapper).exists()).toBe(false);
    });

    it('warns loudly when the device says public while the page shows in camera', async () => {
      list = [flagged('public')];
      const wrapper = mountPanel();
      await flushPromises();
      expect(warning(wrapper).text()).toContain(
        'settings.broadcastBox.live.mismatchDevicePublic'
      );
      // The page's own state is still shown; the warning sits beside it.
      expect(wrapper.find('[data-testid="live-visibility"]').text()).toContain(
        'settings.broadcastBox.live.inCamera'
      );
    });

    it('warns the other way round too', async () => {
      list = [flagged('in_camera', recording)];
      const wrapper = mountPanel();
      await flushPromises();
      expect(warning(wrapper).text()).toContain(
        'settings.broadcastBox.live.mismatchDeviceInCamera'
      );
    });

    it('ignores a leftover flag that agrees with the shown state', async () => {
      list = [flagged('in_camera')];
      const wrapper = mountPanel();
      await flushPromises();
      expect(warning(wrapper).exists()).toBe(false);
    });
  });

  describe('stopped, but the recording is not on its way', () => {
    const stopping = { ...recording, status: 'stopping' };
    const notice = (w: any) => w.find('[data-testid="live-upload-missing"]');

    it('a normal stop just says it is finishing', async () => {
      list = [stopping];
      const wrapper = mountPanel();
      await flushPromises();
      expect(wrapper.text()).toContain('settings.broadcastBox.live.finalizing');
      expect(
        wrapper.find('[data-testid="live-finalizing-help"]').exists()
      ).toBe(true);
      expect(notice(wrapper).exists()).toBe(false);
    });

    it('says so when the server has flagged that nothing is coming', async () => {
      list = [
        {
          ...stopping,
          metadata: { uploadMissing: { since: '2026-01-01T00:10:00Z' } },
        },
      ];
      const wrapper = mountPanel();
      await flushPromises();
      expect(notice(wrapper).text()).toContain(
        'settings.broadcastBox.live.uploadMissing'
      );
      // "The device is uploading the recording" would contradict the notice.
      expect(
        wrapper.find('[data-testid="live-finalizing-help"]').exists()
      ).toBe(false);
    });

    // A lost upload sat on screen asking the server every 5 seconds, for
    // as long as the page stayed open.
    it('checks only once a minute while the upload is flagged missing', async () => {
      list = [
        {
          ...stopping,
          metadata: { uploadMissing: { since: '2026-01-01T00:10:00Z' } },
        },
      ];
      mountPanel();
      await flushPromises();
      const asked = () =>
        civicApiMock.mock.calls.filter((c) => c[0] === LIST_URL).length;
      const atMount = asked();
      await vi.advanceTimersByTimeAsync(55_000);
      expect(asked() - atMount).toBeLessThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(70_000);
      const afterTwoMinutes = asked() - atMount;
      expect(afterTwoMinutes).toBeGreaterThanOrEqual(2); // still checks
      expect(afterTwoMinutes).toBeLessThanOrEqual(3); // not 25 times
    });

    it('keeps the 5-second pace for a normal stop', async () => {
      list = [stopping];
      mountPanel();
      await flushPromises();
      const before = civicApiMock.mock.calls.filter(
        (c) => c[0] === LIST_URL
      ).length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(
        civicApiMock.mock.calls.filter((c) => c[0] === LIST_URL).length - before
      ).toBe(4);
    });

    it('does not show a leftover flag on a session that is recording', async () => {
      list = [
        {
          ...recording,
          metadata: { uploadMissing: { since: '2026-01-01T00:10:00Z' } },
        },
      ];
      const wrapper = mountPanel();
      await flushPromises();
      expect(notice(wrapper).exists()).toBe(false);
    });
  });

  describe('a recording that drops out', () => {
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 1, s));
    const withAlerts = (...kinds: string[]) => ({
      ...recording,
      metadata: {
        captureAlerts: kinds.map((kind, i) => ({
          kind,
          detail: '',
          part: 1,
          at: at(i).toISOString(),
        })),
      },
    });
    const lost = '[data-testid="live-capture-lost"]';
    const back = '[data-testid="live-capture-back"]';
    const dot = '[data-testid="live-rec-dot"]';

    it('shows it on the open page, and that it continues, without a reload', async () => {
      const w = mountPanel();
      await flushPromises();
      expect(w.find(lost).exists() || w.find(back).exists()).toBe(false);
      expect(w.find(dot).exists()).toBe(true);

      list = [withAlerts('device_lost')];
      await vi.advanceTimersByTimeAsync(5000);
      expect(w.find(lost).text()).toContain('live.captureLostSource');
      expect(w.find(dot).exists()).toBe(false);

      list = [withAlerts('device_lost', 'recovered')];
      await vi.advanceTimersByTimeAsync(5000);
      expect(w.find(lost).exists()).toBe(false);
      expect(w.find(back).text()).toContain('live.captureBack');
      expect(w.find(dot).exists()).toBe(true);
    });

    it('a second drop-out is a new one; other reports are not drop-outs', async () => {
      list = [
        withAlerts('disk_low', 'device_lost', 'recovered', 'process_exited'),
      ];
      const w = mountPanel();
      await flushPromises();
      expect(w.find(lost).text()).toContain('live.captureLost');
      list = [withAlerts('disk_low', 'recovered')];
      await vi.advanceTimersByTimeAsync(5000);
      expect(w.find(lost).exists() || w.find(back).exists()).toBe(false);
    });
  });

  describe('recording from another input than the configured one', () => {
    const withFallbacks = (sourceFallbacks: unknown[]) => ({
      ...recording,
      metadata: { sourceFallbacks },
    });

    it('says nothing for a normal recording', async () => {
      list = [recording];
      const wrapper = mountPanel();
      await flushPromises();
      expect(
        wrapper.find('[data-testid^="live-source-fallback"]').exists()
      ).toBe(false);
    });

    it('warns about the microphone', async () => {
      list = [
        withFallbacks([
          { kind: 'audio', configured: 'usb_mic', using: 'hdmi_audio' },
        ]),
      ];
      const wrapper = mountPanel();
      await flushPromises();
      const alert = wrapper.find('[data-testid="live-source-fallback-audio"]');
      expect(alert.text()).toContain(
        'settings.broadcastBox.live.wrongMicrophone'
      );
      expect(
        wrapper.find('[data-testid="live-source-fallback-video"]').exists()
      ).toBe(false);
    });

    it('warns about each input that was replaced', async () => {
      list = [
        withFallbacks([
          { kind: 'audio', configured: 'usb_mic', using: 'hdmi_audio' },
          { kind: 'video', configured: 'cam1', using: null },
        ]),
      ];
      const wrapper = mountPanel();
      await flushPromises();
      expect(
        wrapper.find('[data-testid="live-source-fallback-video"]').text()
      ).toContain('settings.broadcastBox.live.wrongCamera');
      expect(
        wrapper.find('[data-testid="live-source-fallback-audio"]').exists()
      ).toBe(true);
    });
  });

  describe('a closed session that may still be on air', () => {
    const ending = {
      ...inCamera,
      metadata: { ...inCamera.metadata, broadcastEnding: { since: 'x' } },
    };
    const unconfirmed = {
      ...recording,
      metadata: { unconfirmedCloses: [{ at: '2026-01-01T00:05:00.000Z' }] },
    };
    const has = (w: ReturnType<typeof mountPanel>, id: string) =>
      w.find(`[data-testid="${id}"]`).exists();

    it('warns until the broadcast has ended, and reports no success', async () => {
      const add = vi.fn();
      const original = (global as any).useToast;
      (global as any).useToast = vi.fn(() => ({ add }));
      try {
        onVisibility = () => {
          list = [ending];
          return Promise.resolve({ success: true, session: ending });
        };
        const w = mountPanel();
        await flushPromises();
        await w.find('[data-testid="go-in-camera"]').trigger('click');
        await flushPromises();
        expect(w.find('[data-testid="live-broadcast-ending"]').text()).toContain(
          'settings.broadcastBox.live.broadcastEnding'
        );
        expect(add).not.toHaveBeenCalled();

        list = [inCamera];
        await vi.advanceTimersByTimeAsync(5000);
        await flushPromises();
        expect(has(w, 'live-broadcast-ending')).toBe(false);
      } finally {
        (global as any).useToast = original;
      }
    });

    it('still warns after the recording was stopped', async () => {
      list = [{ ...ending, status: 'stopping' }];
      const w = mountPanel();
      await flushPromises();
      expect(has(w, 'live-broadcast-ending')).toBe(true);
    });

    it('a press that is not confirmed stays on screen until it is', async () => {
      onVisibility = () => {
        list = [unconfirmed];
        return Promise.reject({ status: 502 });
      };
      const w = mountPanel();
      await flushPromises();
      await w.find('[data-testid="go-in-camera"]').trigger('click');
      await flushPromises();
      expect(
        w.find('[data-testid="live-close-unconfirmed"]').text()
      ).toContain('settings.broadcastBox.live.closeNotConfirmed');
      expect(has(w, 'live-switch-error')).toBe(false); // said once
      // Both ways out: ask again, or confirm the session is public.
      expect(has(w, 'go-in-camera')).toBe(true);
      expect(has(w, 'resume-public')).toBe(true);

      list = [
        {
          ...inCamera,
          metadata: {
            ...inCamera.metadata,
            unconfirmedCloses: [{ at: 'x', confirmedAt: 'y' }],
          },
        },
      ];
      await vi.advanceTimersByTimeAsync(5000);
      await flushPromises();
      expect(has(w, 'live-close-unconfirmed')).toBe(false);
      expect(has(w, 'live-switch-error')).toBe(false);
    });
  });
});
