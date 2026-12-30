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
      'settings.broadcastBox.sources.pip.option',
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

  describe('picture-in-picture', () => {
    const pipCalls = () =>
      civicApiMock.mock.calls.filter(([, o]) => o?.body?.action === 'set_pip');
    const sourceCalls = () =>
      civicApiMock.mock.calls.filter(
        ([, o]) => o?.body?.action === 'sources.set'
      );
    const respond = () =>
      civicApiMock.mockImplementation((_url: string, o: any) =>
        Promise.resolve(
          o.body.action === 'set_pip'
            ? {
                success: true,
                ack: {
                  payload: {
                    main_source: o.body.payload.mainSource,
                    pip_source: o.body.payload.pipSource,
                    pip_position: o.body.payload.pipPosition,
                    pip_size: o.body.payload.pipSize,
                  },
                },
              }
            : { success: true, ack: { payload: o.body.payload } }
        )
      );

    it('is not offered when the appliance has a single camera', () => {
      const w = mountDialog({
        device: {
          ...device,
          capabilities: {
            ...device.capabilities,
            videoSourceObjects: [
              { identifier: 'hdmi', name: 'HDMI capture', available: true },
              { identifier: 'pip', name: 'Picture-in-Picture' },
            ],
          },
        },
      });
      expect(options(w, 'sources-video')).toEqual(['HDMI capture']);
    });

    it('is not offered when the second camera is not connected', () => {
      const w = mountDialog({
        device: {
          ...device,
          capabilities: {
            ...device.capabilities,
            videoSourceObjects: [
              { identifier: 'hdmi', name: 'HDMI capture', available: true },
              { identifier: 'webcam', name: 'Webcam', available: false },
              { identifier: 'pip', name: 'Picture-in-Picture' },
            ],
          },
        },
      });
      expect(options(w, 'sources-video')).not.toContain(
        'settings.broadcastBox.sources.pip.option'
      );
    });

    it('shows the layout fields only once it is chosen, and needs two cameras', async () => {
      const w = mountDialog();
      expect(w.find('[data-testid="sources-pip"]').exists()).toBe(false);

      await choose(w, 'sources-video', 'pip');

      expect(w.find('[data-testid="sources-pip"]').exists()).toBe(true);
      expect(w.find('[data-testid="sources-pip-incomplete"]').exists()).toBe(
        true
      );
      expect(save(w).attributes('disabled')).toBeDefined();
      // The layout cameras are real ones: the virtual source is not a choice.
      expect(options(w, 'sources-pip-main')).toEqual([
        'HDMI capture',
        'Webcam',
      ]);
    });

    it('does not let the same camera be both full frame and inset', async () => {
      const w = mountDialog();
      await choose(w, 'sources-video', 'pip');
      await choose(w, 'sources-pip-main', 'hdmi');

      expect(options(w, 'sources-pip-inset')).toEqual(['Webcam']);

      await choose(w, 'sources-pip-inset', 'webcam');
      expect(save(w).attributes('disabled')).toBeUndefined();
      // Making the inset camera the main one clears the inset.
      await choose(w, 'sources-pip-main', 'webcam');
      expect(save(w).attributes('disabled')).toBeDefined();
    });

    it('sends the layout first, then switches the camera to it', async () => {
      respond();
      const w = mountDialog();
      await choose(w, 'sources-video', 'pip');
      await choose(w, 'sources-pip-main', 'hdmi');
      await choose(w, 'sources-pip-inset', 'webcam');
      await choose(w, 'sources-pip-position', 'top_left');
      await save(w).trigger('click');
      await flushPromises();

      const actions = civicApiMock.mock.calls.map(([, o]) => o.body.action);
      expect(actions).toEqual(['set_pip', 'sources.set']);
      expect(pipCalls()[0][1].body.payload).toEqual({
        mainSource: 'hdmi',
        pipSource: 'webcam',
        pipPosition: 'top_left',
        pipSize: 0.25,
      });
      expect(sourceCalls()[0][1].body.payload).toEqual({
        video: 'pip',
        audio: 'hdmi_audio',
      });
      expect(w.emitted('saved')?.[0]?.[0]).toEqual({
        video: 'pip',
        audio: 'hdmi_audio',
        pip: {
          mainSource: 'hdmi',
          pipSource: 'webcam',
          position: 'top_left',
          size: 0.25,
        },
      });
    });

    it('does not switch the camera when the appliance refuses the layout', async () => {
      civicApiMock.mockRejectedValue(new Error('pipSize must be between'));
      const w = mountDialog();
      await choose(w, 'sources-video', 'pip');
      await choose(w, 'sources-pip-main', 'hdmi');
      await choose(w, 'sources-pip-inset', 'webcam');
      await save(w).trigger('click');
      await flushPromises();

      expect(sourceCalls()).toHaveLength(0);
      expect(w.find('[data-testid="sources-error"]').text()).toContain(
        'pipSize must be between'
      );
      expect(w.emitted('saved')).toBeUndefined();
    });

    it('starts from the layout the appliance reported, and re-sends it only if changed', async () => {
      respond();
      const w = mountDialog({
        device: {
          ...device,
          pipConfig: {
            configured: true,
            mainSource: 'webcam',
            pipSource: 'hdmi',
            position: 'top_right',
            size: 0.25,
          },
        },
      });
      await choose(w, 'sources-video', 'pip');
      expect(
        (
          w.find('[data-testid="sources-pip-main"]')
            .element as HTMLSelectElement
        ).value
      ).toBe('webcam');

      await save(w).trigger('click');
      await flushPromises();

      // The layout is already what the appliance has: only the camera switch.
      expect(pipCalls()).toHaveLength(0);
      expect(sourceCalls()).toHaveLength(1);
    });

    // What the server stores from the box's status report: each camera as an
    // object, the size as a fraction.
    const storedPip = {
      supported: true,
      configured: true,
      mainSource: { id: 1, identifier: 'webcam', name: 'Webcam' },
      pipSource: { id: -1, identifier: 'hdmi', name: 'hdmi', available: true },
      position: 'bottom_left',
      size: 0.2,
    };
    const onPip = {
      ...device,
      activeSources: {
        ...device.activeSources,
        video: { identifier: 'pip', name: 'Picture-in-Picture' },
      },
      pipConfig: storedPip,
    };

    it('shows the layout the server stored (cameras as objects)', () => {
      const w = mountDialog({ device: onPip });
      const value = (id: string) =>
        (w.find(`[data-testid="${id}"]`).element as HTMLSelectElement).value;
      expect(value('sources-pip-main')).toBe('webcam');
      expect(value('sources-pip-inset')).toBe('hdmi');
      expect(value('sources-pip-position')).toBe('bottom_left');
      expect(value('sources-pip-size')).toBe('0.2');
      // Nothing changed yet: nothing to save.
      expect(save(w).attributes('disabled')).toBeDefined();
    });

    it('changing only the microphone does not re-send the stored layout', async () => {
      respond();
      const w = mountDialog({ device: onPip });
      await choose(w, 'sources-audio', 'usb_mic');
      await save(w).trigger('click');
      await flushPromises();
      expect(pipCalls()).toHaveLength(0);
      expect(sourceCalls()[0][1].body.payload).toEqual({
        video: 'pip',
        audio: 'usb_mic',
      });
    });

    it('a changed stored layout is sent with identifiers and a fraction', async () => {
      respond();
      const w = mountDialog({ device: onPip });
      await choose(w, 'sources-pip-position', 'top_left');
      await save(w).trigger('click');
      await flushPromises();
      expect(pipCalls()[0][1].body.payload).toEqual({
        mainSource: 'webcam',
        pipSource: 'hdmi',
        pipPosition: 'top_left',
        pipSize: 0.2,
      });
    });

    it('lets the layout be changed while it is already the camera', async () => {
      respond();
      const w = mountDialog({
        device: {
          ...device,
          activeSources: {
            ...device.activeSources,
            video: { identifier: 'pip', name: 'Picture-in-Picture' },
          },
          pipConfig: {
            configured: true,
            mainSource: 'webcam',
            pipSource: 'hdmi',
            position: 'top_right',
            size: 0.25,
          },
        },
      });
      expect(save(w).attributes('disabled')).toBeDefined();

      await choose(w, 'sources-pip-position', 'bottom_left');
      expect(save(w).attributes('disabled')).toBeUndefined();
      await save(w).trigger('click');
      await flushPromises();

      expect(pipCalls()[0][1].body.payload.pipPosition).toBe('bottom_left');
    });
  });
});
