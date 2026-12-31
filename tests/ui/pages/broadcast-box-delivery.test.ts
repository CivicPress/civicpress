/**
 * P0-E: the settings/broadcast-box "recordings on their way" panel (device
 * outbox state, attempts, last error, capture alerts, Retry upload, Abandon)
 * and the redaction hold reason with Retry / Publish.
 */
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

const outboxDevice = {
  id: 'dev-1',
  deviceUuid: 'u1',
  name: 'Chamber Cam',
  status: 'active',
  createdAt: '',
  updatedAt: '',
  capabilities: { protocol: { outbox: 1, cmd_dedupe: 1 } },
};
const legacyDevice = {
  ...outboxDevice,
  id: 'dev-2',
  name: 'Old Cam',
  capabilities: {},
};

const session = (over: Record<string, any> = {}) => ({
  id: 'sess-1',
  deviceId: 'dev-1',
  civicpressSessionId: 'rec-1',
  status: 'stopping',
  stoppedAt: '2026-12-30T10:00:00Z',
  metadata: {
    title: 'Council Meeting',
    deviceRecording: {
      deviceSessionId: 'dsess-1',
      state: 'needs_attention',
      attempts: 7,
      lastError: 'HTTP 507: insufficient storage',
      nextAttemptAt: '',
      fileSize: 3 * 1024 * 1024 * 1024,
      updatedAt: '',
    },
    captureAlerts: [
      {
        kind: 'device_lost',
        detail: 'usb',
        part: 1,
        at: '',
        receivedAt: '',
      },
    ],
    stopResend: { count: 2, lastSentAt: '' },
  },
  createdAt: '',
  updatedAt: '',
  ...over,
});

let devices: any[] = [];
let sessions: any[] = [];
let capture: Record<string, any> = { redaction_status: 'complete' };

const routeApi = (url: string, opts?: any) => {
  if (url === '/api/v1/broadcast-box/devices')
    return Promise.resolve({ success: true, devices });
  if (url === '/api/v1/broadcast-box/sessions')
    return Promise.resolve({ success: true, sessions });
  if (url.startsWith('/api/v1/records/'))
    return Promise.resolve({ success: true, data: { metadata: { capture } } });
  if (opts?.method === 'POST' && url.endsWith('/abandon'))
    return Promise.resolve({ success: true, session: sessions[0] });
  if (url.includes('/uploads/retry'))
    return Promise.resolve({ success: true, data: { rearmed: 1 } });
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
  UCard: {
    template: '<div v-bind="$attrs"><slot name="header" /><slot /></div>',
  },
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}</div>',
  },
  UBadge: { template: '<span class="badge" v-bind="$attrs"><slot /></span>' },
  UButton: {
    props: ['to', 'disabled', 'loading'],
    emits: ['click'],
    template:
      '<button v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>',
  },
  // Renders its body only when open, like the real modal.
  UModal: {
    props: ['open', 'title', 'description'],
    template: '<div v-if="open" class="modal"><slot name="body" /></div>',
  },
  UFormField: { template: '<div><slot /></div>' },
  USelectMenu: { template: '<select />' },
  UInput: { template: '<input />' },
  UIcon: true,
};

const mountPage = () => mount(BroadcastBoxPage, { global: { stubs } });
const calls = (fragment: string) =>
  civicApiMock.mock.calls.filter(([url]) => String(url).includes(fragment));

beforeEach(() => {
  hasPerm = () => true;
  devices = [outboxDevice];
  sessions = [session()];
  capture = { redaction_status: 'complete' };
  civicApiMock.mockReset();
  civicApiMock.mockImplementation((url: string, opts?: any) =>
    routeApi(url, opts)
  );
  toastAdd.mockReset();
});

describe('useBroadcastBox P0-E calls', () => {
  it('abandon, override, retry and the redaction hold reason hit the contract routes', async () => {
    const bb = useBroadcastBox();
    await bb.abandonSession('sess-1');
    expect(civicApiMock).toHaveBeenLastCalledWith(
      '/api/v1/broadcast-box/sessions/sess-1/abandon',
      { method: 'POST' }
    );
    await bb.overrideRedaction('rec-1', 'publish_public');
    expect(civicApiMock).toHaveBeenLastCalledWith(
      '/api/v1/broadcast-box/sessions/records/rec-1/redaction',
      {
        method: 'POST',
        body: { action: 'publish_public' },
        suppressErrorToast: true,
      }
    );
    expect(await bb.retryUploads('dev-1', 'sess-1')).toBe(1);
    expect(civicApiMock).toHaveBeenLastCalledWith(
      '/api/v1/broadcast-box/devices/dev-1/uploads/retry',
      { method: 'POST', body: { session_id: 'sess-1' } }
    );
    capture = {
      redaction_status: 'needs_attention',
      redaction_hold_reason: 'attempts_exhausted',
      redaction_last_error: 'verification failed',
      redaction_attempts: 5,
    };
    expect(await bb.getRedactionState('rec-1')).toEqual({
      status: 'needs_attention',
      holdReason: 'attempts_exhausted',
      lastError: 'verification failed',
      attempts: 5,
    });
    expect(await bb.getRedactionStatus('rec-1')).toBe('needs_attention');
  });
});

describe('recordings on their way', () => {
  it('shows the device state, attempts, last error, capture alert and stop re-sends', async () => {
    const w = mountPage();
    await flushPromises();
    const row = w.find('[data-testid="delivery-row"]');
    expect(row.exists()).toBe(true);
    expect(row.text()).toContain('Council Meeting');
    expect(row.text()).toContain('Chamber Cam');
    expect(row.text()).toContain('3.0 GB');
    expect(row.find('[data-testid="delivery-state"]').text()).toBe(
      'needs_attention'
    );
    expect(row.find('[data-testid="delivery-error"]').text()).toBe(
      'HTTP 507: insufficient storage'
    );
    expect(row.find('[data-testid="delivery-attempts"]').exists()).toBe(true);
    expect(row.find('[data-testid="delivery-capture-alert"]').text()).toContain(
      'device_lost'
    );
    expect(row.find('[data-testid="delivery-stop-resent"]').exists()).toBe(
      true
    );
  });

  it('hides the panel when nothing is on its way', async () => {
    sessions = [
      session({ status: 'complete' }),
      session({ id: 's2', status: 'recording', metadata: {} }),
    ];
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="delivery-card"]').exists()).toBe(false);
  });

  it('keeps a failed session whose file the device still holds; drops abandoned ones', async () => {
    sessions = [
      session({ id: 'f1', status: 'failed' }),
      session({
        id: 'f2',
        status: 'stopping',
        metadata: {
          abandoned: { at: '', by: 'x', previousStatus: 'stopping' },
        },
      }),
      session({ id: 'f3', status: 'failed', metadata: {} }),
    ];
    const w = mountPage();
    await flushPromises();
    const rows = w.findAll('[data-testid="delivery-row"]');
    expect(rows).toHaveLength(1);
    // A failed session cannot be abandoned again.
    expect(rows[0].find('[data-testid="delivery-abandon"]').exists()).toBe(
      false
    );
  });

  it('Retry upload asks the device to retry this session and refreshes', async () => {
    const w = mountPage();
    await flushPromises();
    await w.find('[data-testid="delivery-retry"]').trigger('click');
    await flushPromises();
    expect(calls('/uploads/retry')).toEqual([
      [
        '/api/v1/broadcast-box/devices/dev-1/uploads/retry',
        { method: 'POST', body: { session_id: 'sess-1' } },
      ],
    ]);
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'settings.broadcastBox.delivery.retrySent',
      })
    );
  });

  it('no Retry upload for a legacy device, nor without devices:manage, nor when not needs_attention', async () => {
    devices = [legacyDevice];
    sessions = [session({ deviceId: 'dev-2' })];
    let w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="delivery-retry"]').exists()).toBe(false);

    devices = [outboxDevice];
    sessions = [session()];
    hasPerm = (p) => p !== 'broadcast-box:devices:manage';
    w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="delivery-retry"]').exists()).toBe(false);

    hasPerm = () => true;
    const s = session();
    s.metadata.deviceRecording.state = 'uploading';
    sessions = [s];
    w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="delivery-retry"]').exists()).toBe(false);
  });

  it('Abandon confirms first, then posts and refreshes', async () => {
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="abandon-confirm"]').exists()).toBe(false);
    await w.find('[data-testid="delivery-abandon"]').trigger('click');
    expect(calls('/abandon')).toHaveLength(0);
    expect(w.find('[data-testid="abandon-confirm"]').exists()).toBe(true);
    await w.find('[data-testid="abandon-submit"]').trigger('click');
    await flushPromises();
    expect(calls('/abandon')).toEqual([
      ['/api/v1/broadcast-box/sessions/sess-1/abandon', { method: 'POST' }],
    ]);
    expect(w.find('[data-testid="abandon-confirm"]').exists()).toBe(false);
  });

  it('no Abandon without sessions:manage', async () => {
    hasPerm = (p) => p !== 'broadcast-box:sessions:manage';
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="delivery-abandon"]').exists()).toBe(false);
  });

  it('a stuck session says so; an older device that gave up shows its error', async () => {
    sessions = [
      session({ metadata: { title: 'A', stuckStoppingAlert: { at: '' } } }),
      session({
        id: 's2',
        status: 'failed',
        metadata: {
          title: 'B',
          deviceUploadFailed: { error: 'gave up', retryCount: 5, at: '' },
        },
      }),
    ];
    const w = mountPage();
    await flushPromises();
    const rows = w.findAll('[data-testid="delivery-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].find('[data-testid="delivery-stuck"]').exists()).toBe(true);
    expect(rows[0].find('[data-testid="delivery-state"]').text()).toBe(
      'missing'
    );
    expect(rows[1].find('[data-testid="delivery-state"]').text()).toBe(
      'gave_up'
    );
    expect(rows[1].find('[data-testid="delivery-error"]').text()).toBe(
      'gave up'
    );
  });
});

describe('redaction hold: reason, Retry, Publish', () => {
  beforeEach(() => {
    sessions = [
      session({ status: 'complete', metadata: { title: 'Council Meeting' } }),
    ];
  });

  it('held for review: shows the reason; Retry posts retry', async () => {
    capture = {
      redaction_status: 'awaiting_visibility',
      redaction_hold_reason: 'visibility_unknown',
    };
    const w = mountPage();
    await flushPromises();
    const hold = w.find('[data-testid="redaction-hold"]');
    expect(hold.text()).toContain(
      'settings.broadcastBox.redactionHold.visibilityUnknown'
    );
    await hold.find('[data-testid="redaction-retry"]').trigger('click');
    await flushPromises();
    expect(calls('/redaction')).toEqual([
      [
        '/api/v1/broadcast-box/sessions/records/rec-1/redaction',
        {
          method: 'POST',
          body: { action: 'retry' },
          suppressErrorToast: true,
        },
      ],
    ]);
  });

  it('needs attention: shows the attempts reason and the last error; Publish confirms first', async () => {
    capture = {
      redaction_status: 'needs_attention',
      redaction_hold_reason: 'attempts_exhausted',
      redaction_last_error: 'public variant failed verification',
      redaction_attempts: 5,
    };
    const w = mountPage();
    await flushPromises();
    const hold = w.find('[data-testid="redaction-hold"]');
    expect(hold.text()).toContain(
      'settings.broadcastBox.redactionHold.attemptsExhausted'
    );
    expect(hold.find('[data-testid="redaction-hold-error"]').text()).toBe(
      'public variant failed verification'
    );
    await hold.find('[data-testid="redaction-publish"]').trigger('click');
    expect(calls('/redaction')).toHaveLength(0);
    await w.find('[data-testid="publish-submit"]').trigger('click');
    await flushPromises();
    expect(calls('/redaction')).toEqual([
      [
        '/api/v1/broadcast-box/sessions/records/rec-1/redaction',
        {
          method: 'POST',
          body: { action: 'publish_public' },
          suppressErrorToast: true,
        },
      ],
    ]);
  });

  it('without storage:manage the reason shows but not the buttons', async () => {
    hasPerm = (p) => p !== 'storage:manage';
    capture = { redaction_status: 'awaiting_visibility' };
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="redaction-hold"]').exists()).toBe(true);
    expect(w.find('[data-testid="redaction-retry"]').exists()).toBe(false);
    expect(w.find('[data-testid="redaction-publish"]').exists()).toBe(false);
  });

  it('nothing shown for a pending or complete redaction', async () => {
    for (const status of ['pending', 'complete']) {
      capture = { redaction_status: status };
      const w = mountPage();
      await flushPromises();
      expect(w.find('[data-testid="redaction-hold"]').exists()).toBe(false);
    }
  });
});
