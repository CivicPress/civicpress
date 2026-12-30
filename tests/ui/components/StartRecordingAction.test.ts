import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import StartRecordingAction from '~/components/broadcast-box/StartRecordingAction.vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// S1 (UI test 2026-12-28): a recording could not be started on the agenda
// the clerk had written; "Start session" always made a second record.

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

let hasPerm: (p: string) => boolean = () => true;
(global as any).useAuthStore = vi.fn(() => ({
  isInitialized: true,
  hasPermission: (p: string) => hasPerm(p),
}));
const toastAdd = vi.fn();
(global as any).useToast = vi.fn(() => ({ add: toastAdd }));

const SESSIONS_URL = '/api/v1/broadcast-box/sessions';
const DEVICES_URL = '/api/v1/broadcast-box/devices';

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
let sessionsForRecord: unknown[] = [];
let onStart: () => unknown = () =>
  Promise.resolve({
    success: true,
    session: { id: 's-1', civicpressSessionId: 'rec-1', status: 'recording' },
  });

const route = (url: string, opts?: { method?: string }) => {
  if (url === DEVICES_URL) return Promise.resolve({ success: true, devices });
  if (url === SESSIONS_URL && opts?.method === 'POST') return onStart();
  if (url === SESSIONS_URL)
    return Promise.resolve({ success: true, sessions: sessionsForRecord });
  return Promise.resolve({ success: true });
};
const starts = () =>
  civicApiMock.mock.calls.filter(
    ([u, o]) => u === SESSIONS_URL && o?.method === 'POST'
  );

const stubs = {
  UAlert: {
    props: ['title', 'description'],
    template:
      '<div class="alert">{{ title }} {{ description }}<slot name="actions" /></div>',
  },
  UButton: {
    props: ['disabled', 'loading'],
    emits: ['click'],
    template:
      '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
  UModal: {
    props: ['open', 'title', 'description'],
    template:
      '<div v-if="open" class="modal">{{ description }}<slot name="body" /></div>',
  },
  UFormField: { template: '<div><slot /></div>' },
  USelectMenu: {
    props: ['items', 'modelValue', 'valueKey'],
    template:
      '<select class="device-select"><option v-for="i in items" :key="i.value" :value="i.value">{{ i.label }}</option></select>',
  },
  UIcon: true,
};

const session = (over: Record<string, unknown> = {}) => ({
  id: 'rec-1',
  type: 'session',
  status: 'draft',
  metadata: {},
  ...over,
});

const mountAction = (record = session()) =>
  mount(StartRecordingAction, { props: { record }, global: { stubs } });

const button = (w: ReturnType<typeof mountAction>, key: string) =>
  w.findAll('button').find((b) => b.text() === key);

beforeEach(() => {
  hasPerm = () => true;
  sessionsForRecord = [];
  onStart = () =>
    Promise.resolve({
      success: true,
      session: { id: 's-1', civicpressSessionId: 'rec-1', status: 'recording' },
    });
  civicApiMock.mockReset();
  civicApiMock.mockImplementation(route);
  toastAdd.mockReset();
});

describe('StartRecordingAction', () => {
  it('offers to record a session draft that has no recording', async () => {
    const w = mountAction();
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(true);
    expect(w.text()).toContain('settings.broadcastBox.recordStart.notRecorded');
  });

  it('records into THIS record and tells the page, which shows the live controls', async () => {
    const w = mountAction();
    await flushPromises();

    await button(w, 'settings.broadcastBox.recordStart.button')!.trigger(
      'click'
    );
    await flushPromises();
    // The device picker lists the enrolled devices, the first one chosen.
    expect(w.find('.device-select').text()).toContain('Chamber Cam');
    expect(w.text()).toContain('settings.broadcastBox.recordStart.description');

    await button(w, 'settings.broadcastBox.start')!.trigger('click');
    await flushPromises();

    expect(starts()).toHaveLength(1);
    expect(starts()[0]![1].body).toEqual({
      deviceId: 'dev-1',
      civicpressSessionId: 'rec-1',
    });
    expect(w.emitted('started')).toHaveLength(1);
    // Nothing more to offer once it records.
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
  });

  it('stays open and emits nothing when the server refuses', async () => {
    onStart = () =>
      Promise.reject(
        Object.assign(new Error('already being recorded'), { status: 409 })
      );
    const w = mountAction();
    await flushPromises();
    await button(w, 'settings.broadcastBox.recordStart.button')!.trigger(
      'click'
    );
    await flushPromises();
    await button(w, 'settings.broadcastBox.start')!.trigger('click');
    await flushPromises();

    expect(w.emitted('started')).toBeUndefined();
    expect(w.find('.modal').exists()).toBe(true);
  });

  it('is not offered without broadcast-box:sessions:create', async () => {
    hasPerm = (p) => p !== 'broadcast-box:sessions:create';
    const w = mountAction();
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
  });

  it('is not offered without broadcast-box:devices:view (no device to pick)', async () => {
    hasPerm = (p) => p !== 'broadcast-box:devices:view';
    const w = mountAction();
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
  });

  it('is not offered for a session that already has a recording', async () => {
    const w = mountAction(
      session({ metadata: { capture: { av_file: 'raw-1' } } })
    );
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
  });

  it.each(['archived', 'expired', 'rejected'])(
    'is not offered for a %s session',
    async (status) => {
      const w = mountAction(session({ status }));
      await flushPromises();
      expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
    }
  );

  it('is offered for a published session (an agenda published ahead of the meeting)', async () => {
    const w = mountAction(session({ status: 'published' }));
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(true);
  });

  it('is not offered while the record is being recorded', async () => {
    sessionsForRecord = [
      { id: 's-0', civicpressSessionId: 'rec-1', status: 'recording' },
    ];
    const w = mountAction();
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
  });

  it('is not offered for another record type', async () => {
    const w = mountAction(session({ type: 'bylaw' }));
    await flushPromises();
    expect(w.find('[data-testid="start-recording"]').exists()).toBe(false);
    expect(civicApiMock).not.toHaveBeenCalled();
  });

  it('says so when no device is enrolled, and starts nothing', async () => {
    civicApiMock.mockImplementation((url: string, o?: { method?: string }) =>
      url === DEVICES_URL
        ? Promise.resolve({ success: true, devices: [] })
        : route(url, o)
    );
    const w = mountAction();
    await flushPromises();
    await button(w, 'settings.broadcastBox.recordStart.button')!.trigger(
      'click'
    );
    await flushPromises();

    expect(w.text()).toContain('settings.broadcastBox.recordStart.noDevices');
    expect(
      button(w, 'settings.broadcastBox.start')!.attributes('disabled')
    ).toBeDefined();
  });
});

// The wording itself: the picker lists only ACTIVE devices, so "none" is
// "none available" (an enrolled but inactive device exists), and the French
// UI calls a record a "document", not a "fiche".
describe('StartRecordingAction wording', () => {
  const read = (lang: string) =>
    JSON.parse(
      readFileSync(
        resolve(__dirname, `../../../modules/ui/i18n/locales/${lang}.json`),
        'utf8'
      )
    ).settings.broadcastBox;

  it('says no device is available, not that none is enrolled', () => {
    expect(read('en').recordStart.noDevices).toBe(
      'No recording device is available.'
    );
    expect(read('fr').recordStart.noDevices).toBe(
      "Aucun appareil d'enregistrement n'est disponible."
    );
  });

  it('calls a new session record a document in French', () => {
    expect(read('fr').newSessionRecord).toBe('Un nouveau document de séance');
  });
});
