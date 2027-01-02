import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import ControlPageDialog from '~/pages/settings/broadcast-box/_components/ControlPageDialog.vue';

const api = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: api }));
const PIN = '/api/v1/broadcast-box/devices/dev-1/control-pin';
const CERT = '/api/v1/broadcast-box/devices/dev-1/control-certificate';
const K = 'settings.broadcastBox.controlPage';

const on = {
  enabled: true,
  running: true,
  wrong_pins: false,
  port: 8792,
  addresses: ['192.0.2.7'],
  fingerprint: 'ab'.repeat(32),
  error: null,
};
const stubs = {
  UModal: {
    props: ['open'],
    template: '<div v-if="open"><slot name="body" /></div>',
  },
  UAlert: {
    props: ['title', 'description'],
    template: '<div>{{ title }} {{ description }}</div>',
  },
  UButton: {
    props: ['disabled', 'loading'],
    template: '<button :disabled="disabled || loading"><slot /></button>',
  },
};
const show = async (control?: object, connected = true) => {
  const w = mount(ControlPageDialog, {
    props: {
      device: { id: 'dev-1', name: 'Chamber', control } as any,
      connected,
      open: true,
    },
    global: { stubs },
  });
  await flushPromises();
  return w;
};
const at = (w: Awaited<ReturnType<typeof show>>, id: string) =>
  w.find(`[data-testid="control-${id}"]`);
const press = async (w: Awaited<ReturnType<typeof show>>, id: string) => {
  await at(w, id).trigger('click');
  await flushPromises();
};

beforeEach(() => {
  api.mockReset();
  api.mockResolvedValue({ success: true, pin: '01234567', enabled: true });
});
afterEach(() => vi.restoreAllMocks());

describe('ControlPageDialog', () => {
  it('creates a PIN and shows it once: closing the dialog forgets it', async () => {
    const w = await show({ ...on, enabled: false, running: false });
    expect(at(w, 'off').exists()).toBe(true);
    expect(at(w, 'address').exists()).toBe(false);
    await press(w, 'create');
    expect(api).toHaveBeenCalledWith(PIN, {
      method: 'POST',
      suppressErrorToast: true,
    });
    expect(at(w, 'pin').text()).toContain('01234567');
    expect(at(w, 'pin').text()).toContain(`${K}.onlyOnce`);
    expect(w.emitted('changed')).toHaveLength(1);
    await w.setProps({ open: false });
    await w.setProps({ open: true });
    expect(w.text()).not.toContain('01234567');
  });

  it('a PIN that arrives after the dialog was closed is not shown', async () => {
    let arrive: (v: unknown) => void = () => {};
    api.mockReturnValue(new Promise((r) => (arrive = r)));
    const w = await show({ ...on, enabled: false, running: false });
    await press(w, 'create');
    await w.setProps({ open: false });
    arrive({ success: true, pin: '01234567', enabled: true });
    await flushPromises();
    await w.setProps({ open: true });
    expect(w.text()).not.toContain('01234567');
  });

  it('shows the address, the fingerprint and the advice', async () => {
    const w = await show(on);
    expect(at(w, 'address').attributes('href')).toBe('https://192.0.2.7:8792/');
    expect(at(w, 'fingerprint').text()).toBe(Array(32).fill('AB').join(':'));
    expect(at(w, 'advice').text()).toBe(`${K}.advice`);
  });

  it('a PIN without an open page: says so, and gives no address', async () => {
    const w = await show({ ...on, running: false });
    expect(at(w, 'not-running').text()).toBe(`${K}.notRunning`);
    for (const id of ['address', 'certificate', 'off', 'create']) {
      expect(at(w, id).exists()).toBe(false);
    }
    expect(at(w, 'replace').exists()).toBe(true);
    await w.setProps({ device: { id: 'dev-1', control: on } as any });
    expect(at(w, 'not-running').exists()).toBe(false);
  });

  it('replacing and removing ask first', async () => {
    const w = await show(on);
    await press(w, 'replace');
    expect(api).not.toHaveBeenCalled();
    await press(w, 'confirm-yes');
    expect(api.mock.calls[0]![1].method).toBe('POST');
    expect(at(w, 'pin').exists()).toBe(true);
    await press(w, 'remove');
    await press(w, 'confirm-yes');
    expect(api.mock.calls[1]).toEqual([
      PIN,
      { method: 'DELETE', suppressErrorToast: true },
    ]);
    expect(at(w, 'pin').exists()).toBe(false);
  });

  it.each([
    ['PIN_NOT_CONFIRMED', 'notConfirmed'],
    ['DEVICE_NOT_CONNECTED', 'offline'],
    ['SOMETHING', 'failed'],
  ])('%s is explained', async (code, key) => {
    api.mockRejectedValue({ data: { error: { code } } });
    const w = await show({ ...on, enabled: false, running: false });
    await press(w, 'create');
    expect(at(w, 'failed').text()).toContain(`${K}.${key}`);
    expect(at(w, 'pin').exists()).toBe(false);
  });

  it('downloads the certificate, or says why not', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    api.mockResolvedValue(new Blob(['pem']));
    const w = await show(on);
    await press(w, 'certificate');
    expect(api.mock.calls[0]![0]).toBe(CERT);
    expect(click).toHaveBeenCalledTimes(1);
    for (const [code, key] of [
      ['CERTIFICATE_MISMATCH', 'certificateMismatch'],
      ['CERTIFICATE_NOT_LIMITED', 'certificateNotLimited'],
      ['CERTIFICATE_UNREACHABLE', 'certificateUnreachable'],
    ]) {
      api.mockRejectedValue({ data: { error: { code } } });
      await press(w, 'certificate');
      expect(at(w, 'failed').text()).toContain(`${K}.${key}`);
    }
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('offers nothing while the box is offline', async () => {
    const w = await show(undefined, false);
    expect(at(w, 'offline').exists()).toBe(true);
    expect(w.findAll('button')).toHaveLength(0);
  });
});
