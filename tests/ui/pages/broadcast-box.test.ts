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

  it('hides the Enroll action without broadcast-box:devices:enroll', async () => {
    hasPerm = (p) => p !== 'broadcast-box:devices:enroll';
    const w = mountPage();
    await flushPromises();
    expect(w.text()).not.toContain('settings.broadcastBox.enrollDevice');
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
