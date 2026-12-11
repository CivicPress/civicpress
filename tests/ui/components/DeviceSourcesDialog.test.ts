import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import DeviceSourcesDialog from '~/pages/settings/broadcast-box/_components/DeviceSourcesDialog.vue';

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
const toastAdd = vi.fn();
(global as any).useToast = vi.fn(() => ({ add: toastAdd }));

const CMD_URL = '/api/v1/broadcast-box/devices/dev-1/command';

const device = {
  id: 'dev-1',
  deviceUuid: 'u1',
  name: 'Council Chamber',
  status: 'active',
  createdAt: '',
  updatedAt: '',
  capabilities: {
    videoSourceObjects: [
      { identifier: 'hdmi', name: 'HDMI capture', available: true },
      { identifier: 'webcam', name: 'Webcam', available: true },
      // The appliance repeats its virtual source; it must show once.
      { identifier: 'pip', name: 'Picture-in-Picture', type: 'virtual' },
      { identifier: 'pip', name: 'Picture-in-Picture', type: 'virtual' },
    ],
    audioSourceObjects: [
      { identifier: 'hdmi_audio', name: 'HDMI audio', available: true },
      { identifier: 'usb_mic', name: 'USB mic', available: true },
      { identifier: 'old_mic', name: 'Old mic', available: false },
    ],
  },
  activeSources: {
    video: { identifier: 'hdmi', name: 'HDMI capture' },
    audio: { identifier: 'hdmi_audio', name: 'HDMI audio' },
  },
};

// A select that exposes its options and lets a test choose one.
const USelectMenu = {
  props: ['modelValue', 'items'],
  emits: ['update:modelValue'],
  template: `<select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
    <option v-for="i in items" :key="i.value" :value="i.value" :disabled="i.disabled">{{ i.label }}</option>
  </select>`,
};
const stubs = {
  UModal: {
    props: ['open', 'title', 'description'],
    template:
      '<div v-if="open"><h2>{{ title }}</h2><p class="desc">{{ description }}</p><slot name="body" /></div>',
  },
  UFormField: { template: '<label><slot /></label>' },
  USelectMenu,
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}</div>',
  },
  UButton: {
    props: ['disabled', 'loading'],
    template: '<button :disabled="disabled || loading"><slot /></button>',
  },
};

const mountDialog = (props: Record<string, unknown> = {}) =>
  mount(DeviceSourcesDialog, {
    props: { device, open: true, ...props } as any,
    global: { stubs },
  });
const options = (w: ReturnType<typeof mountDialog>, testid: string) =>
  w.findAll(`[data-testid="${testid}"] option`).map((o) => o.text());
const choose = (w: ReturnType<typeof mountDialog>, testid: string, v: string) =>
  w.find(`[data-testid="${testid}"]`).setValue(v);
const save = (w: ReturnType<typeof mountDialog>) =>
  w.find('[data-testid="sources-save"]');

beforeEach(() => {
  civicApiMock.mockReset();
  civicApiMock.mockResolvedValue({
    success: true,
    ack: { payload: { video: 'webcam', audio: 'usb_mic' } },
  });
  toastAdd.mockReset();
});

describe('DeviceSourcesDialog', () => {
  it('starts from what the appliance is set to, and lists each source once', () => {
    const w = mountDialog();

    expect(w.find('.desc').text()).toBe('Council Chamber');
    expect(
      (w.find('[data-testid="sources-video"]').element as HTMLSelectElement)
        .value
    ).toBe('hdmi');
    expect(
      (w.find('[data-testid="sources-audio"]').element as HTMLSelectElement)
        .value
    ).toBe('hdmi_audio');
    expect(options(w, 'sources-video')).toEqual([
      'HDMI capture',
      'Webcam',
      'Picture-in-Picture',
    ]);
  });

  it('marks a source that is not connected and does not let it be chosen', () => {
    const w = mountDialog();
    const old = w
      .findAll('[data-testid="sources-audio"] option')
      .find((o) => o.text().startsWith('Old mic'))!;
    expect(old.text()).toContain('settings.broadcastBox.sources.notConnected');
    expect(old.attributes('disabled')).toBeDefined();
  });

  it('has nothing to save until something is changed', async () => {
    const w = mountDialog();
    expect(save(w).attributes('disabled')).toBeDefined();

    await save(w).trigger('click');
    expect(civicApiMock).not.toHaveBeenCalled();
  });

  it('sends the choice to the appliance and reports it saved only once accepted', async () => {
    const w = mountDialog();
    await choose(w, 'sources-video', 'webcam');
    await choose(w, 'sources-audio', 'usb_mic');
    await save(w).trigger('click');
    await flushPromises();

    expect(civicApiMock).toHaveBeenCalledWith(CMD_URL, {
      method: 'POST',
      body: {
        action: 'sources.set',
        payload: { video: 'webcam', audio: 'usb_mic' },
      },
    });
    // …and hands the page what the appliance confirmed.
    expect(w.emitted('saved')).toEqual([
      [{ video: 'webcam', audio: 'usb_mic' }],
    ]);
    expect(w.emitted('update:open')?.at(-1)).toEqual([false]);
    expect(toastAdd).toHaveBeenCalledTimes(1);
  });

  it('stays open and says why when the appliance refuses', async () => {
    civicApiMock.mockRejectedValue({
      status: 502,
      message: 'Audio source not found: usb_mic',
    });
    const w = mountDialog();
    await choose(w, 'sources-audio', 'usb_mic');
    await save(w).trigger('click');
    await flushPromises();

    const err = w.find('[data-testid="sources-error"]').text();
    expect(err).toContain('settings.broadcastBox.sources.notSaved');
    expect(err).toContain('Audio source not found: usb_mic');
    expect(w.emitted('saved')).toBeUndefined();
    expect(w.emitted('update:open')).toBeUndefined();
    expect(toastAdd).not.toHaveBeenCalled();
  });

  it('warns that a change applies to the recording in progress', () => {
    expect(
      mountDialog().find('[data-testid="sources-recording-warning"]').exists()
    ).toBe(false);
    expect(
      mountDialog({ recording: true })
        .find('[data-testid="sources-recording-warning"]')
        .exists()
    ).toBe(true);
  });

  it('explains an appliance that has not reported any source', () => {
    const w = mountDialog({
      device: { ...device, capabilities: {}, activeSources: undefined },
    });
    expect(w.find('[data-testid="sources-none"]').exists()).toBe(true);
    expect(w.find('[data-testid="sources-video"]').exists()).toBe(false);
    expect(save(w).attributes('disabled')).toBeDefined();
  });

  it('forgets an unsaved choice when it is reopened', async () => {
    const w = mountDialog();
    await choose(w, 'sources-video', 'webcam');
    await w.setProps({ open: false });
    await w.setProps({ open: true });
    expect(
      (w.find('[data-testid="sources-video"]').element as HTMLSelectElement)
        .value
    ).toBe('hdmi');
  });
});
