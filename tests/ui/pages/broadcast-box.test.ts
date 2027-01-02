import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { useBroadcastBox } from '~/composables/useBroadcastBox';
import BroadcastBoxPage from '~/pages/settings/broadcast-box/index.vue';

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

let hasPerm: (p: string) => boolean = () => true;
(global as any).useAuthStore = vi.fn(() => ({
  isInitialized: true,
  hasPermission: (p: string) => hasPerm(p),
}));

const toastAdd = vi.fn();
(global as any).useToast = vi.fn(() => ({ add: toastAdd }));
(global as any).definePageMeta = vi.fn();

const devices = [
  {
    id: 'dev-1',
    deviceUuid: 'u1',
    name: 'Chamber Cam',
    status: 'active',
    createdAt: '',
    updatedAt: '',
  },
];
const sessions = [
  {
    id: 'sess-1',
    deviceId: 'dev-1',
    civicpressSessionId: 'rec-1',
    status: 'recording',
    metadata: { title: 'Council Meeting' },
    createdAt: '',
    updatedAt: '',
  },
];

const routeApi = (url: string) => {
  if (url === '/api/v1/broadcast-box/devices')
    return Promise.resolve({ success: true, devices });
  if (url === '/api/v1/broadcast-box/sessions')
    return Promise.resolve({ success: true, sessions });
  if (url.startsWith('/api/v1/records/'))
    return Promise.resolve({
      success: true,
      data: { metadata: { capture: { redaction_status: 'complete' } } },
    });
  return Promise.resolve({ success: true });
};

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: {
    template:
      '<div><slot name="title" /><slot name="description" /><slot name="right" /></div>',
  },
  UBreadcrumb: { template: '<nav />' },
  UCard: { template: '<div><slot name="header" /><slot /></div>' },
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}</div>',
  },
  UBadge: { template: '<span class="badge"><slot /></span>' },
  UButton: { props: ['to', 'disabled'], template: '<button><slot /></button>' },
  UModal: { template: '<div />' }, // closed by default; keep its content out
  UFormField: { template: '<div><slot /></div>' },
  USelectMenu: { template: '<select />' },
  UInput: { template: '<input />' },
  USwitch: { template: '<input type="checkbox" />' },
  UIcon: true,
};

const mountPage = () => mount(BroadcastBoxPage, { global: { stubs } });

beforeEach(() => {
  hasPerm = () => true;
  civicApiMock.mockReset();
  civicApiMock.mockImplementation((url: string) => routeApi(url));
  toastAdd.mockReset();
});

describe('useBroadcastBox composable', () => {
  it('reads devices/sessions/enrollment/redaction from the right fields', async () => {
    const bb = useBroadcastBox();
    expect(await bb.listDevices()).toHaveLength(1);
    expect((await bb.listSessions())[0].civicpressSessionId).toBe('rec-1');
    expect(await bb.getRedactionStatus('rec-1')).toBe('complete');

    civicApiMock.mockResolvedValueOnce({
      success: true,
      enrollment: { deviceUuid: 'x', enrollmentCode: 'CODE', expiresAt: '' },
    });
    expect((await bb.enrollDevice({ name: 'n' })).enrollmentCode).toBe('CODE');
  });

  it('swallows a missing-record error when reading redaction status', async () => {
    civicApiMock.mockRejectedValueOnce(new Error('404'));
    expect(
      await useBroadcastBox().getRedactionStatus('missing')
    ).toBeUndefined();
  });
});

describe('broadcast-box operator page', () => {
  it('lists devices, sessions, and each session redaction status', async () => {
    const w = mountPage();
    await flushPromises();
    const text = w.text();
    expect(text).toContain('Chamber Cam');
    expect(text).toContain('Council Meeting');
    expect(text).toContain('complete'); // the redaction badge
  });

  it('translates status words when the language has them, and keeps unknown ones', async () => {
    const original = (global as any).useI18n;
    const known: Record<string, string> = {
      'settings.broadcastBox.statuses.redaction.complete': 'terminé',
      'settings.broadcastBox.statuses.device.active': 'actif',
    };
    (global as any).useI18n = vi.fn(() => ({
      t: (key: string) => known[key] ?? key,
      te: (key: string) => key in known,
      locale: { value: 'fr' },
    }));
    try {
      const w = mountPage();
      await flushPromises();
      const text = w.text();
      expect(text).toContain('terminé');
      expect(text).not.toContain('settings.broadcastBox.statuses');
      // Session rows stack on a phone instead of pushing past the edge.
      const row = w.find('[data-testid="session-row"]');
      expect(row.classes()).toContain('flex-col');
      expect(row.classes()).toContain('sm:flex-row');
    } finally {
      (global as any).useI18n = original;
    }
  });

  it('hides the Enroll action without broadcast-box:devices:enroll', async () => {
    hasPerm = (p) => p !== 'broadcast-box:devices:enroll';
    const w = mountPage();
    await flushPromises();
    expect(w.text()).not.toContain('settings.broadcastBox.enrollDevice');
  });

  // An observer may see sessions but not devices. The device request was
  // refused and the whole page showed a load failure.
  it('shows sessions to a role that may not see devices, without asking for them', async () => {
    hasPerm = (p) => p === 'broadcast-box:sessions:view';
    civicApiMock.mockImplementation((url: string) =>
      url === '/api/v1/broadcast-box/devices'
        ? Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
        : routeApi(url)
    );
    const w = mountPage();
    await flushPromises();
    expect(w.text()).toContain('Council Meeting');
    expect(w.find('[data-testid="devices-card"]').exists()).toBe(false);
    expect(w.find('.alert').exists()).toBe(false);
    expect(
      civicApiMock.mock.calls.some(
        (c) => c[0] === '/api/v1/broadcast-box/devices'
      )
    ).toBe(false);
  });

  it('shows the Enroll action with the permission', async () => {
    const w = mountPage();
    await flushPromises();
    expect(w.text()).toContain('settings.broadcastBox.enrollDevice');
  });
});

describe('broadcast-box operator page — handing off to the session page', () => {
  const buttonByText = (w: ReturnType<typeof mountPage>, key: string) =>
    w.findAll('button').find((b) => b.text() === key)!;

  // The start dialog's content is only rendered while it is open.
  const mountWithStartDialog = () =>
    mount(BroadcastBoxPage, {
      global: {
        stubs: {
          ...stubs,
          UModal: {
            props: ['open'],
            template: '<div><slot v-if="open" name="body" /></div>',
          },
          UAlert: {
            props: ['title'],
            template:
              '<div class="alert">{{ title }}<slot name="description" /></div>',
          },
          NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
        },
      },
    });

  it('links a recording session to its live controls', async () => {
    const w = mountPage();
    await flushPromises();
    const link = w.find('[data-testid="open-live"]');
    expect(link.exists()).toBe(true);
    expect(link.text()).toContain('settings.broadcastBox.live.openLive');
  });

  it('offers no live link for a session that is not recording', async () => {
    civicApiMock.mockImplementation((url: string) =>
      url === '/api/v1/broadcast-box/sessions'
        ? Promise.resolve({
            success: true,
            sessions: [{ ...sessions[0], status: 'complete' }],
          })
        : routeApi(url)
    );
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="open-live"]').exists()).toBe(false);
  });

  it('opens the session record page as soon as a recording starts', async () => {
    const navigateTo = (global as any).navigateTo as ReturnType<typeof vi.fn>;
    navigateTo.mockClear();
    civicApiMock.mockImplementation((url: string) =>
      url === '/api/v1/broadcast-box/sessions/quick-start'
        ? Promise.resolve({
            success: true,
            session: { ...sessions[0], id: 'sess-2' },
            civicpressSessionId: 'rec-2',
          })
        : url === '/api/v1/broadcast-box/sessions'
          ? // The device is free: its last session is over.
            Promise.resolve({
              success: true,
              sessions: [{ ...sessions[0], status: 'complete' }],
            })
          : routeApi(url)
    );
    const w = mountWithStartDialog();
    await flushPromises();

    await buttonByText(w, 'settings.broadcastBox.startSession').trigger(
      'click'
    );
    await buttonByText(w, 'settings.broadcastBox.start').trigger('click');
    await flushPromises();

    expect(navigateTo).toHaveBeenCalledWith('/records/session/rec-2');
  });
  // S1: the clerk wrote the agenda first, as a session draft. Recording into
  // it keeps one record per meeting instead of a second, empty one.
  it('records into a chosen session draft and opens that record', async () => {
    const navigateTo = (global as any).navigateTo as ReturnType<typeof vi.fn>;
    navigateTo.mockClear();
    civicApiMock.mockImplementation((url: string, opts?: any) =>
      url === '/api/v1/records/drafts'
        ? Promise.resolve({
            success: true,
            data: {
              drafts: [
                {
                  id: 'rec-agenda',
                  title: 'Agenda',
                  type: 'session',
                  status: 'draft',
                  metadata: {},
                },
                // Already recorded, or over: not offered.
                {
                  id: 'rec-done',
                  title: 'Done',
                  type: 'session',
                  status: 'draft',
                  metadata: { capture: { av_file: 'f' } },
                },
                {
                  id: 'rec-old',
                  title: 'Old',
                  type: 'session',
                  status: 'archived',
                  metadata: {},
                },
              ],
            },
          })
        : url === '/api/v1/broadcast-box/sessions' && opts?.method === 'POST'
          ? Promise.resolve({
              success: true,
              session: {
                ...sessions[0],
                id: 'sess-3',
                civicpressSessionId: 'rec-agenda',
              },
            })
          : url === '/api/v1/broadcast-box/sessions'
            ? Promise.resolve({
                success: true,
                sessions: [{ ...sessions[0], status: 'complete' }],
              })
            : routeApi(url)
    );
    const w = mountWithStartDialog();
    await flushPromises();

    await buttonByText(w, 'settings.broadcastBox.startSession').trigger(
      'click'
    );
    await flushPromises();
    const vm = w.vm as any;
    expect(vm.startTargetOptions.map((o: any) => o.value)).toEqual([
      'new',
      'rec-agenda',
    ]);
    vm.startTarget = 'rec-agenda';
    await flushPromises();
    await buttonByText(w, 'settings.broadcastBox.start').trigger('click');
    await flushPromises();

    const posted = civicApiMock.mock.calls.filter(
      (c) =>
        c[0] === '/api/v1/broadcast-box/sessions' && c[1]?.method === 'POST'
    );
    expect(posted).toHaveLength(1);
    expect(posted[0]![1].body).toEqual({
      deviceId: 'dev-1',
      civicpressSessionId: 'rec-agenda',
    });
    expect(
      civicApiMock.mock.calls.some(
        (c) => c[0] === '/api/v1/broadcast-box/sessions/quick-start'
      )
    ).toBe(false);
    expect(navigateTo).toHaveBeenCalledWith('/records/session/rec-agenda');
  });

  it('will not start a second recording on a device that is already recording', async () => {
    const quickStarts = () =>
      civicApiMock.mock.calls.filter(
        (c) => c[0] === '/api/v1/broadcast-box/sessions/quick-start'
      ).length;
    const w = mountWithStartDialog(); // fixture: dev-1 is recording
    await flushPromises();

    await buttonByText(w, 'settings.broadcastBox.startSession').trigger(
      'click'
    );

    // Says why, and points at the recording that is running.
    expect(w.find('[data-testid="device-busy"]').text()).toContain(
      'settings.broadcastBox.deviceBusy'
    );
    expect(
      w.find('[data-testid="device-busy-open-live"]').attributes('href')
    ).toBe(`/records/session/${sessions[0].civicpressSessionId}`);

    await buttonByText(w, 'settings.broadcastBox.start').trigger('click');
    await flushPromises();
    expect(quickStarts()).toBe(0);
  });
});

describe('broadcast-box operator page — device sources', () => {
  it('offers the camera/microphone picker only with broadcast-box:devices:manage', async () => {
    hasPerm = (p) => p !== 'broadcast-box:devices:manage';
    const without = mountPage();
    await flushPromises();
    expect(without.find('[data-testid="open-sources"]').exists()).toBe(false);

    hasPerm = () => true;
    const withPerm = mountPage();
    await flushPromises();
    expect(withPerm.find('[data-testid="open-sources"]').exists()).toBe(true);
  });
  it('shows the sources the appliance confirmed without waiting for its next report', async () => {
    const withSources = {
      ...devices[0],
      capabilities: {
        audioSourceObjects: [
          { identifier: 'hdmi_audio', name: 'HDMI audio' },
          { identifier: 'usb_mic', name: 'USB mic' },
        ],
      },
      activeSources: { audio: { identifier: 'hdmi_audio' } },
    };
    civicApiMock.mockImplementation((url: string) =>
      url === '/api/v1/broadcast-box/devices'
        ? Promise.resolve({ success: true, devices: [withSources] })
        : routeApi(url)
    );
    const w = mount(BroadcastBoxPage, {
      global: {
        stubs: {
          ...stubs,
          DeviceSourcesDialog: {
            name: 'DeviceSourcesDialog',
            props: ['device', 'open', 'recording'],
            emits: ['saved'],
            template:
              '<div data-testid="dlg">{{ device?.activeSources?.audio?.name }}</div>',
          },
        },
      },
    });
    await flushPromises();
    await w.find('[data-testid="open-sources"]').trigger('click');
    const reads = civicApiMock.mock.calls.length;

    w.findComponent({ name: 'DeviceSourcesDialog' }).vm.$emit('saved', {
      audio: 'usb_mic',
    });
    await flushPromises();

    expect(w.find('[data-testid="dlg"]').text()).toBe('USB mic');
    // Not by re-reading the list, which would still hold the old source.
    expect(civicApiMock.mock.calls.length).toBe(reads);
  });
});

describe('broadcast-box operator page — is the device there, and is it well', () => {
  const HEALTH = '/api/v1/broadcast-box/devices/dev-1/health';
  const withHealth = (answer: unknown) =>
    civicApiMock.mockImplementation((url: string) =>
      url === HEALTH
        ? answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer)
        : routeApi(url)
    );

  it('shows a connected, healthy device as online with its load', async () => {
    withHealth({
      success: true,
      health: {
        status: 'healthy',
        metrics: { cpuPercent: 12.4, memoryPercent: 40, diskPercent: 71.6 },
      },
      connection: { connected: true },
    });
    const w = mountPage();
    await flushPromises();

    expect(w.find('[data-testid="device-connection"]').text()).toBe(
      'settings.broadcastBox.deviceState.online'
    );
    expect(w.find('[data-testid="device-metrics"]').exists()).toBe(true);
    expect(w.find('[data-testid="device-unhealthy"]').exists()).toBe(false);
  });

  it('flags a connected device that reports itself unhealthy', async () => {
    withHealth({
      success: true,
      health: { status: 'unhealthy', metrics: null },
      connection: { connected: true },
    });
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="device-unhealthy"]').exists()).toBe(true);
  });

  it('shows a disconnected device as offline, without stale load figures', async () => {
    withHealth({
      success: true,
      health: {
        status: 'healthy',
        metrics: { cpuPercent: 1, memoryPercent: 1, diskPercent: 1 },
      },
      connection: { connected: false },
    });
    const w = mountPage();
    await flushPromises();

    expect(w.find('[data-testid="device-connection"]').text()).toBe(
      'settings.broadcastBox.deviceState.offline'
    );
    expect(w.find('[data-testid="device-metrics"]').exists()).toBe(false);
  });

  it('still lists the device when its state cannot be read', async () => {
    withHealth(new Error('boom'));
    const w = mountPage();
    await flushPromises();

    expect(w.text()).toContain(devices[0].name);
    expect(w.find('[data-testid="device-connection"]').text()).toBe(
      'settings.broadcastBox.deviceState.offline'
    );
  });
});

describe('broadcast-box operator page — renaming a device', () => {
  const PATCH_URL = '/api/v1/broadcast-box/devices/dev-1';
  const mountWithDialogs = () =>
    mount(BroadcastBoxPage, {
      global: {
        stubs: {
          ...stubs,
          UModal: {
            props: ['open'],
            template: '<div><slot v-if="open" name="body" /></div>',
          },
          UInput: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
        },
      },
    });
  const patches = () =>
    civicApiMock.mock.calls.filter(
      (c) => c[0] === PATCH_URL && c[1]?.method === 'PATCH'
    );

  it('saves the new name and location and shows them at once', async () => {
    civicApiMock.mockImplementation((url: string, opts?: any) =>
      url === PATCH_URL && opts?.method === 'PATCH'
        ? Promise.resolve({
            success: true,
            device: { ...devices[0], ...opts.body },
          })
        : url === '/api/v1/broadcast-box/devices'
          ? // A copy: the page updates the device it holds in place.
            Promise.resolve({ success: true, devices: [{ ...devices[0] }] })
          : routeApi(url)
    );
    const w = mountWithDialogs();
    await flushPromises();

    await w.find('[data-testid="open-edit-device"]').trigger('click');
    const name = w.find('[data-testid="edit-device-name"]');
    expect((name.element as HTMLInputElement).value).toBe('Chamber Cam');
    await name.setValue('  Council Chamber  ');
    await w.find('[data-testid="edit-device-room"]').setValue('Room 2');
    await w.find('[data-testid="edit-device-save"]').trigger('click');
    await flushPromises();

    expect(patches()).toHaveLength(1);
    expect(patches()[0][1].body).toEqual({
      name: 'Council Chamber',
      roomLocation: 'Room 2',
    });
    expect(w.find('[data-testid="edit-device"]').exists()).toBe(false);
    expect(w.text()).toContain('Council Chamber');
    expect(w.text()).not.toContain('Chamber Cam');
  });

  // "Save" was enabled as soon as the dialog opened.
  it('has nothing to save until the name or the room changes', async () => {
    const w = mountWithDialogs();
    await flushPromises();
    await w.find('[data-testid="open-edit-device"]').trigger('click');
    await w.find('[data-testid="edit-device-save"]').trigger('click');
    await flushPromises();
    expect(patches()).toHaveLength(0);

    await w.find('[data-testid="edit-device-room"]').setValue('Room 2');
    await w.find('[data-testid="edit-device-save"]').trigger('click');
    await flushPromises();
    expect(patches()).toHaveLength(1);
  });

  it('does not save an empty name', async () => {
    const w = mountWithDialogs();
    await flushPromises();
    await w.find('[data-testid="open-edit-device"]').trigger('click');
    await w.find('[data-testid="edit-device-name"]').setValue('   ');
    await w.find('[data-testid="edit-device-save"]').trigger('click');
    await flushPromises();
    expect(patches()).toHaveLength(0);
  });

  it('keeps the dialog open and the old name when saving fails', async () => {
    civicApiMock.mockImplementation((url: string, opts?: any) =>
      url === PATCH_URL && opts?.method === 'PATCH'
        ? Promise.reject({ status: 500, message: 'nope' })
        : routeApi(url)
    );
    const w = mountWithDialogs();
    await flushPromises();
    await w.find('[data-testid="open-edit-device"]').trigger('click');
    await w.find('[data-testid="edit-device-name"]').setValue('New name');
    await w.find('[data-testid="edit-device-save"]').trigger('click');
    await flushPromises();

    expect(w.find('[data-testid="edit-device-error"]').text()).toContain(
      'nope'
    );
    expect(w.text()).toContain('Chamber Cam');
  });

  it('is offered only with broadcast-box:devices:manage', async () => {
    hasPerm = (p) => p !== 'broadcast-box:devices:manage';
    const w = mountWithDialogs();
    await flushPromises();
    expect(w.find('[data-testid="open-edit-device"]').exists()).toBe(false);
    hasPerm = () => true;
  });
});

describe('broadcast-box operator page — device rows', () => {
  const withDevices = (list: unknown[]) =>
    civicApiMock.mockImplementation((url: string) =>
      url === '/api/v1/broadcast-box/devices'
        ? Promise.resolve({ success: true, devices: list })
        : routeApi(url)
    );
  const cams = [
    { identifier: 'cam_a', name: 'Razer Kiyo Pro (usb-0000:00:14.0-7):' },
    { identifier: 'cam_b', name: 'USB3 Video' },
  ];

  it('offers the control page only for a box that has one, to who manages devices', async () => {
    const offered = async (device: object) => {
      withDevices([{ ...devices[0], ...device }]);
      const w = mountPage();
      await flushPromises();
      return w.find('[data-testid="open-control-page"]').exists();
    };
    const has = { capabilities: { protocol: { control_page: 1 } } };
    hasPerm = () => true;
    expect(await offered(has)).toBe(true);
    expect(await offered({})).toBe(false);
    expect(await offered({ ...has, status: 'revoked' })).toBe(false);
    hasPerm = (p) => p !== 'broadcast-box:devices:manage';
    expect(await offered(has)).toBe(false);
    hasPerm = () => true;
  });

  it('the open control page dialog gets the address once a PIN exists', async () => {
    const box = {
      ...devices[0],
      capabilities: { protocol: { control_page: 1 } },
    };
    withDevices([box]);
    const w = mount(BroadcastBoxPage, {
      global: {
        stubs: {
          ...stubs,
          ControlPageDialog: {
            name: 'ControlPageDialog',
            props: ['device', 'open', 'connected'],
            emits: ['changed'],
            template: '<div />',
          },
        },
      },
    });
    await flushPromises();
    await w.find('[data-testid="open-control-page"]').trigger('click');
    const dialog = w.findComponent({ name: 'ControlPageDialog' });
    expect(dialog.props('open')).toBe(true);
    expect(dialog.props('device').control).toBeUndefined();
    const control = { enabled: true, port: 8792, addresses: ['192.0.2.7'] };
    withDevices([{ ...box, control }]);
    dialog.vm.$emit('changed');
    await flushPromises();
    expect(dialog.props('device').control).toEqual(control);
  });

  // A revoked device still offered "Sources" and the rename pencil.
  it('offers neither sources nor rename on a revoked device', async () => {
    hasPerm = () => true;
    withDevices([{ ...devices[0], status: 'revoked' }]);
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="open-sources"]').exists()).toBe(false);
    expect(w.find('[data-testid="open-edit-device"]').exists()).toBe(false);
    expect(w.find('[data-testid="device-sources"]').exists()).toBe(false);
  });

  // Rows began with "— ·" when the device had no room.
  it('does not print a placeholder for a missing room', async () => {
    withDevices([{ ...devices[0] }]);
    const w = mountPage();
    await flushPromises();
    expect(w.text()).not.toContain('— ·');

    withDevices([{ ...devices[0], roomLocation: 'Room 2' }]);
    const w2 = mountPage();
    await flushPromises();
    expect(w2.text()).toContain('Room 2 ·');
  });

  // The row said nothing about what the device records from.
  it("shows the camera and microphone, without the appliance's trailing colon", async () => {
    withDevices([
      {
        ...devices[0],
        capabilities: { videoSourceObjects: cams },
        activeSources: {
          video: cams[0],
          audio: { identifier: 'mic', name: 'Pro [Razer Kiyo Pro]' },
        },
      },
    ]);
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="device-sources"]').text()).toBe(
      'Razer Kiyo Pro (usb-0000:00:14.0-7) · Pro [Razer Kiyo Pro]'
    );
  });

  it('shows a picture-in-picture layout as its two cameras', async () => {
    withDevices([
      {
        ...devices[0],
        capabilities: { videoSourceObjects: cams },
        activeSources: {
          video: { identifier: 'pip', name: 'Picture-in-Picture' },
        },
        pipConfig: {
          configured: true,
          mainSource: 'cam_a',
          pipSource: 'cam_b',
          position: 'bottom_left',
          size: 0.25,
        },
      },
    ]);
    const w = mountPage();
    await flushPromises();
    // The test `t` returns the key; the names travel as its parameters.
    expect(w.find('[data-testid="device-sources"]').text()).toBe(
      'settings.broadcastBox.sources.rowPip'
    );
  });

  it('names the one camera in use while the device keeps a layout for later', async () => {
    withDevices([
      {
        ...devices[0],
        capabilities: { videoSourceObjects: cams },
        activeSources: { video: { identifier: 'cam_b', name: 'Webcam' } },
        pipConfig: {
          configured: true,
          mainSource: 'cam_a',
          pipSource: 'cam_b',
          position: 'bottom_left',
          size: 0.25,
        },
      },
    ]);
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="device-sources"]').text()).toBe('Webcam');
  });

  it('keeps showing the layout after a microphone-only save on picture-in-picture', async () => {
    withDevices([
      {
        ...devices[0],
        capabilities: {
          videoSourceObjects: cams,
          audioSourceObjects: [{ identifier: 'usb_mic', name: 'USB mic' }],
        },
        activeSources: {
          video: { identifier: 'pip', name: 'Picture-in-Picture' },
        },
        pipConfig: {
          configured: true,
          mainSource: 'cam_a',
          pipSource: 'cam_b',
          position: 'bottom_left',
          size: 0.25,
        },
      },
    ]);
    const w = mount(BroadcastBoxPage, {
      global: {
        stubs: {
          ...stubs,
          DeviceSourcesDialog: {
            name: 'DeviceSourcesDialog',
            props: ['device', 'open', 'recording'],
            emits: ['saved'],
            template: '<div />',
          },
        },
      },
    });
    await flushPromises();
    await w.find('[data-testid="open-sources"]').trigger('click');
    w.findComponent({ name: 'DeviceSourcesDialog' }).vm.$emit('saved', {
      audio: 'usb_mic',
    });
    await flushPromises();
    expect(w.find('[data-testid="device-sources"]').text()).toBe(
      'settings.broadcastBox.sources.rowPip · USB mic'
    );
  });

  it('names the two cameras of the layout the server stores (objects)', async () => {
    const tWithParams = (key: string, p?: Record<string, unknown>) =>
      p ? `${key}(${p.main} / ${p.inset})` : key;
    const saved = (global as any).useI18n;
    (global as any).useI18n = vi.fn(() => ({
      ...saved(),
      t: tWithParams,
    }));
    try {
      withDevices([
        {
          ...devices[0],
          capabilities: { videoSourceObjects: cams },
          activeSources: {
            video: { identifier: 'pip', name: 'Picture-in-Picture' },
          },
          // As status_reporter.py's report is stored by the server.
          pipConfig: {
            supported: true,
            configured: true,
            mainSource: { id: 0, ...cams[0] },
            pipSource: { id: -1, identifier: 'gone_cam', name: 'gone_cam' },
            position: 'bottom_left',
            size: 0.2,
          },
        },
      ]);
      const w = mountPage();
      await flushPromises();
      expect(w.find('[data-testid="device-sources"]').text()).toBe(
        'settings.broadcastBox.sources.rowPip(Razer Kiyo Pro (usb-0000:00:14.0-7) / gone_cam)'
      );
    } finally {
      (global as any).useI18n = saved;
    }
  });
});

describe('room screen on the operator page', () => {
  const PREFIX = 'settings.broadcastBox.roomScreen';
  const withScreen = (
    view: Record<string, unknown> = {},
    connected = true,
    capabilities: object = { display: 1 }
  ) =>
    civicApiMock.mockImplementation((url: string) => {
      if (url === '/api/v1/broadcast-box/devices')
        return Promise.resolve({
          success: true,
          devices: [{ ...devices[0], capabilities }],
        });
      if (url.endsWith('/health'))
        return Promise.resolve({ connection: { connected } });
      if (url.endsWith('/display'))
        return Promise.resolve({
          success: true,
          display: { supported: true, applied: true, status: null, ...view },
        });
      return routeApi(url);
    });
  const shown = async () => {
    const w = mountPage();
    await flushPromises();
    return {
      button: w.find('[data-testid="open-room-screen"]').exists(),
      card: w.find('[data-testid="room-screen-card"]').exists(),
      badges: w
        .findAll('[data-testid="device-screen"] .badge')
        .map((b) => b.text().replace(`${PREFIX}.`, '')),
    };
  };

  it('without the capability nothing is shown or asked for', async () => {
    withScreen({}, true, {});
    expect(await shown()).toEqual({ button: false, card: false, badges: [] });
    expect(
      civicApiMock.mock.calls.some(([url]) => String(url).includes('display'))
    ).toBe(false);
  });

  it('shows the state, a problem, and settings not applied yet', async () => {
    withScreen({
      applied: false,
      status: { state: 'waiting', error: 'image_download_failed' },
    });
    expect(await shown()).toEqual({
      button: true,
      card: true,
      badges: ['states.waiting', 'errors.image_download_failed', 'notApplied'],
    });
  });

  it('shows no state for a device that is offline', async () => {
    withScreen({ status: { state: 'live', error: null } }, false);
    expect((await shown()).badges).toEqual([]);
  });

  it('a clerk sees the state and cannot change anything', async () => {
    withScreen({ status: { state: 'no_tv', error: null } });
    hasPerm = (p) =>
      !['broadcast-box:devices:manage', 'config:manage'].includes(p);
    expect(await shown()).toEqual({
      button: false,
      card: false,
      badges: ['states.no_tv'],
    });
  });

  it('the default needs config:manage, a device devices:manage', async () => {
    withScreen();
    hasPerm = (p) => p !== 'config:manage';
    expect(await shown()).toMatchObject({ button: true, card: false });
  });
});
