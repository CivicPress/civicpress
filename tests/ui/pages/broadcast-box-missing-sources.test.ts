import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import BroadcastBoxPage from '~/pages/settings/broadcast-box/index.vue';
import StartRecordingAction from '~/components/broadcast-box/StartRecordingAction.vue';

// A chosen camera or microphone that is not connected: said before the
// meeting, and answered with the connected ones when a start is refused.

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

const civicApiMock = vi.fn();
const navigateTo = vi.fn();
let hasPerm: (p: string) => boolean;

const BASE = '/api/v1/broadcast-box';
const cams = [
  { identifier: 'cam_a', name: 'Razer Kiyo Pro (usb-1):' },
  { identifier: 'cam_b', name: 'Webcam' },
];
const missingCamera = { kind: 'video', role: null, configured: 'cam_a' };
let readiness: unknown;
let refusals: unknown[];

const device = () => ({
  id: 'dev-1',
  deviceUuid: 'u1',
  name: 'Chamber',
  status: 'active',
  createdAt: '',
  updatedAt: '',
  capabilities: { videoSourceObjects: cams },
  ...(readiness ? { sourceReadiness: readiness } : {}),
});
// What $civicApi throws (plugins/01-civicApi.ts): a plain object, with the
// response body in `data`.
const refusal = (
  missing: unknown[],
  video: unknown[],
  audio: unknown[] = []
) => {
  const error = {
    code: 'ERR_SOURCE_MISSING',
    message: 'Source missing',
    details: { missing, available: { video, audio } },
  };
  return { status: 409, message: error.message, data: { error } };
};
const isStart = (url: string, opts?: { method?: string }) =>
  url === `${BASE}/sessions/quick-start` ||
  (url === `${BASE}/sessions` && opts?.method === 'POST');
const starts = () => civicApiMock.mock.calls.filter((c) => isStart(c[0], c[1]));

const stubs = {
  UDashboardPanel: { template: '<div><slot name="body" /></div>' },
  UBreadcrumb: true,
  UCard: { template: '<div><slot name="header" /><slot /></div>' },
  UAlert: {
    props: ['title'],
    template:
      '<div>{{ title }}<slot name="description" /><slot name="actions" /></div>',
  },
  UBadge: { template: '<span><slot /></span>' },
  UButton: {
    props: ['to', 'disabled', 'loading'],
    template: '<button :disabled="disabled"><slot /></button>',
  },
  UModal: {
    props: ['open'],
    template: '<div v-if="open" class="modal"><slot name="body" /></div>',
  },
  UFormField: { template: '<div><slot /></div>' },
  USelectMenu: {
    props: ['modelValue', 'items'],
    emits: ['update:modelValue'],
    template: `<select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
      <option v-for="i in items" :key="i.value" :value="i.value">{{ i.label }}</option></select>`,
  },
  UInput: { template: '<input />' },
  DeviceSourcesDialog: {
    name: 'DeviceSourcesDialog',
    props: ['open', 'device'],
    template: '<div v-if="open" data-testid="sources-dialog" />',
  },
  PictureSettingsDialog: true,
  RoomScreenDialog: true,
};

const originalI18n = (global as any).useI18n;
beforeEach(() => {
  readiness = undefined;
  refusals = [];
  hasPerm = () => true;
  (global as any).useI18n = vi.fn(() => ({
    t: (key: string, params?: { name?: string }) =>
      params?.name ? `${key}[${params.name}]` : key,
    te: () => false,
    locale: { value: 'en' },
  }));
  (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
  (global as any).navigateTo = navigateTo;
  (global as any).definePageMeta = vi.fn();
  (global as any).useToast = vi.fn(() => ({ add: vi.fn() }));
  (global as any).useAuthStore = vi.fn(() => ({
    isInitialized: true,
    hasPermission: (p: string) => hasPerm(p),
  }));
  navigateTo.mockReset();
  civicApiMock.mockReset();
  civicApiMock.mockImplementation(async (url: string, opts?: any) => {
    if (isStart(url, opts)) {
      if (refusals.length) throw refusals.shift();
      return { session: { id: 's' }, civicpressSessionId: 'rec-1' };
    }
    if (url === `${BASE}/devices`) return { devices: [device()] };
    if (url === `${BASE}/sessions`) return { sessions: [] };
    return {};
  });
});
afterEach(() => {
  (global as any).useI18n = originalI18n;
  vi.useRealTimers();
});

const id = (testid: string) => `[data-testid="${testid}"]`;
const mountPage = async () => {
  const w = mount(BroadcastBoxPage, { global: { stubs } });
  await flushPromises();
  return w;
};
type Page = Awaited<ReturnType<typeof mountPage>>;
const openStart = async (w: Page) => {
  await w
    .findAll('button')
    .find((b) => b.text() === 'settings.broadcastBox.startSession')!
    .trigger('click');
  await flushPromises();
};
const submit = async (w: { find: Page['find'] }, testid = 'start-submit') => {
  await w.find(id(testid)).trigger('click');
  await flushPromises();
};

describe('a missing camera or microphone, before the meeting', () => {
  const notReady = (missing: unknown[]) => ({
    ready: false,
    checkedAt: '',
    missing,
  });

  it('is named on the device card, with the way to the sources dialog', async () => {
    readiness = notReady([
      missingCamera,
      { kind: 'audio', role: null, configured: 'mic_x' },
    ]);
    const w = await mountPage();
    const warning = w.find(id('missing-sources'));
    expect(warning.text()).toContain(
      'missingSources.camera[Razer Kiyo Pro (usb-1)]'
    );
    expect(warning.text()).toContain('missingSources.microphone[mic_x]');

    await submit(w, 'missing-sources-change');
    expect(w.find(id('sources-dialog')).exists()).toBe(true);
  });

  it('tells the inset camera of a layout from the main one', async () => {
    readiness = notReady([{ kind: 'video', role: 'pip', configured: 'cam_b' }]);
    const w = await mountPage();
    expect(w.find(id('missing-sources')).text()).toContain(
      'missingSources.inset[Webcam]'
    );
  });

  it.each([
    ['everything is connected', { ready: true, checkedAt: '', missing: [] }],
    ['the device does not say', undefined],
  ])('says nothing when %s', async (_name, value) => {
    readiness = value;
    const w = await mountPage();
    expect(w.find(id('missing-sources')).exists()).toBe(false);
  });

  it('offers no change to someone who may not make it', async () => {
    readiness = notReady([missingCamera]);
    hasPerm = (p) => p !== 'broadcast-box:devices:manage';
    const w = await mountPage();
    expect(w.find(id('missing-sources')).exists()).toBe(true);
    expect(w.find(id('missing-sources-change')).exists()).toBe(false);
  });

  it('is in the Start dialog, as of the moment it opens', async () => {
    const w = await mountPage();
    readiness = notReady([missingCamera]);
    await openStart(w);
    expect(w.find(`.modal ${id('missing-sources')}`).exists()).toBe(true);

    await w.find(`.modal ${id('missing-sources-change')}`).trigger('click');
    expect(w.find(id('start-submit')).exists()).toBe(false);
    expect(w.find(id('sources-dialog')).exists()).toBe(true);
  });

  it('goes away by itself once the device is plugged in', async () => {
    vi.useFakeTimers();
    readiness = notReady([missingCamera]);
    const w = await mountPage();
    readiness = { ready: true, checkedAt: '', missing: [] };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.find(id('missing-sources')).exists()).toBe(false);

    // Lost again, with an answer in between that knows nothing (the box was
    // reconnecting): said again.
    readiness = undefined;
    await vi.advanceTimersByTimeAsync(10_000);
    readiness = notReady([missingCamera]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.find(id('missing-sources')).exists()).toBe(true);

    w.unmount();
  });
});

describe('a start refused for a missing source', () => {
  it('keeps the dialog open and starts again with a connected camera', async () => {
    refusals = [
      refusal(
        [missingCamera],
        [
          { identifier: 'pip', name: 'Picture-in-Picture' },
          { identifier: 'cam_b', name: 'Webcam' },
          { identifier: 'cam_c', name: 'Other' },
        ]
      ),
    ];
    const w = await mountPage();
    await openStart(w);
    await submit(w);

    expect(navigateTo).not.toHaveBeenCalled();
    const refused = w.find(id('start-refused'));
    expect(refused.text()).toContain('videoMissing[Razer Kiyo Pro (usb-1)]');
    expect(refused.text()).toContain('startRefused.once');
    const select = w.find(id('start-refused-video'));
    expect(select.findAll('option').map((o) => o.text())).toEqual([
      'Webcam',
      'Other',
    ]);
    // Explained here: no generic toast on top.
    expect(starts()[0]![1].suppressErrorToast).toBe(true);

    await select.setValue('cam_c');
    await submit(w, 'start-refused-start');
    expect(starts()).toHaveLength(2);
    expect(starts()[0]![1].body.sourceOverride).toBeUndefined();
    expect(starts()[1]![1].body.sourceOverride).toEqual({ video: 'cam_c' });
    expect(navigateTo).toHaveBeenCalledWith('/records/session/rec-1');
  });

  it('keeps the camera already chosen when the microphone is refused next', async () => {
    const mic = { kind: 'audio', role: null, configured: 'mic_a' };
    refusals = [
      refusal([missingCamera], [cams[1]]),
      refusal([mic], [cams[1]], [{ identifier: 'mic_2', name: 'Mic' }]),
    ];
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    await submit(w, 'start-refused-start');
    await submit(w, 'start-refused-start');
    expect(starts().map((c) => c[1].body.sourceOverride)).toEqual([
      undefined,
      { video: 'cam_b' },
      { video: 'cam_b', audio: 'mic_2' },
    ]);
  });

  it('tries again into the draft the refused start made, never a second one', async () => {
    const refused = refusal([missingCamera], [cams[1]]);
    (refused.data.error as any).civicpressSessionId = 'rec-9';
    // The second refusal is of a start on that record and does not name it.
    refusals = [refused, refusal([missingCamera], [cams[1]])];
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    await submit(w);
    await submit(w, 'start-refused-start');

    expect(starts().map((c) => c[0])).toEqual([
      `${BASE}/sessions/quick-start`,
      `${BASE}/sessions`,
      `${BASE}/sessions`,
    ]);
    expect(starts()[2]![1].body).toEqual({
      deviceId: 'dev-1',
      civicpressSessionId: 'rec-9',
      sourceOverride: { video: 'cam_b' },
    });

    // The next meeting gets its own.
    await openStart(w);
    await submit(w);
    expect(starts()[3]![0]).toBe(`${BASE}/sessions/quick-start`);
  });

  it('closed after a refusal and opened again, offers the draft the refusal made', async () => {
    const refused = refusal([missingCamera], [cams[1]]);
    (refused.data.error as any).civicpressSessionId = 'rec-9';
    refusals = [refused];
    const drafts = [
      {
        id: 'rec-9',
        type: 'session',
        title: 'Council 12 Jan',
        status: 'draft',
      },
    ];
    const base = civicApiMock.getMockImplementation()!;
    civicApiMock.mockImplementation(async (url: string, opts?: any) =>
      url === '/api/v1/records/drafts' ? { data: { drafts } } : base(url, opts)
    );
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    // The clerk closes the dialog, plugs the camera back in, opens it again.
    await openStart(w);
    expect(
      (w.find(id('start-target')).element as HTMLSelectElement).value
    ).toBe('rec-9');
    await submit(w);
    expect(starts().map((c) => c[0])).toEqual([
      `${BASE}/sessions/quick-start`,
      `${BASE}/sessions`,
    ]);
    expect(starts()[1]![1].body.civicpressSessionId).toBe('rec-9');
  });

  it('asks once for a camera when both cameras of a layout are missing, and for a microphone', async () => {
    refusals = [
      refusal(
        [
          { kind: 'video', role: 'main', configured: 'cam_a' },
          { kind: 'video', role: 'pip', configured: 'cam_b' },
          { kind: 'audio', role: null, configured: 'mic' },
        ],
        [{ identifier: 'cam_c', name: 'Other' }],
        [{ identifier: 'mic_2', name: 'Desk mic' }]
      ),
    ];
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    expect(w.find(id('start-refused')).text()).toContain(
      'videoMissing[Razer Kiyo Pro (usb-1), Webcam]'
    );
    await submit(w, 'start-refused-start');
    expect(starts()[1]![1].body.sourceOverride).toEqual({
      video: 'cam_c',
      audio: 'mic_2',
    });
  });

  it('says so when nothing else is connected, and offers to try again', async () => {
    refusals = [
      refusal([{ kind: 'audio', role: null, configured: 'mic' }], cams),
    ];
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    expect(w.find(id('start-refused-no-audio')).exists()).toBe(true);
    expect(w.find(id('start-refused-start')).exists()).toBe(false);
    expect(w.find(id('start-submit')).text()).toBe(
      'settings.broadcastBox.startRefused.retry'
    );
    await submit(w);
    expect(starts()[1]![1].body.sourceOverride).toBeUndefined();
    expect(navigateTo).toHaveBeenCalled();
  });

  it('shows any other refusal in the dialog too', async () => {
    refusals = [{ status: 409, message: 'Disk full', data: { error: {} } }];
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    expect(w.find(id('start-error')).text()).toBe('Disk full');
    expect(w.find(id('start-refused')).exists()).toBe(false);
  });

  it('forgets the refusal when the dialog is opened again', async () => {
    refusals = [refusal([missingCamera], cams)];
    const w = await mountPage();
    await openStart(w);
    await submit(w);
    await openStart(w);
    expect(w.find(id('start-refused')).exists()).toBe(false);
  });

  it("clears the warning on a record's own page once it is plugged in", async () => {
    vi.useFakeTimers();
    readiness = { ready: false, checkedAt: '', missing: [missingCamera] };
    const w = mount(StartRecordingAction, {
      props: { record: { id: 'rec-9', type: 'session', status: 'draft' } },
      global: { stubs },
    });
    await flushPromises();
    await submit(w, 'start-recording-open');
    expect(w.find(id('missing-sources')).exists()).toBe(true);
    readiness = { ready: true, checkedAt: '', missing: [] };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.find(id('missing-sources')).exists()).toBe(false);
    w.unmount();
  });

  it("works the same on a session record's own page", async () => {
    refusals = [refusal([missingCamera], [cams[1]])];
    const w = mount(StartRecordingAction, {
      props: { record: { id: 'rec-9', type: 'session', status: 'draft' } },
      global: { stubs },
    });
    await flushPromises();
    await submit(w, 'start-recording-open');
    await submit(w, 'start-recording-submit');
    expect(w.emitted('started')).toBeUndefined();
    await submit(w, 'start-refused-start');
    expect(starts()[1]![1].body).toEqual({
      deviceId: 'dev-1',
      civicpressSessionId: 'rec-9',
      sourceOverride: { video: 'cam_b' },
    });
    expect(w.emitted('started')).toHaveLength(1);
  });
});
