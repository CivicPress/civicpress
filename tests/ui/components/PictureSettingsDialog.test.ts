import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import PictureSettingsDialog from '~/pages/settings/broadcast-box/_components/PictureSettingsDialog.vue';

const civicApiMock = vi.fn();
const toastAdd = vi.fn();

const device = {
  id: 'dev-1',
  deviceUuid: 'u1',
  name: 'Chamber',
  status: 'active',
  createdAt: '',
  updatedAt: '',
  capabilities: {
    videoSourceObjects: [
      { identifier: 'cam_a', name: 'Webcam' },
      { identifier: 'cam_b', name: 'Razer:' },
      { identifier: 'gone', name: 'Gone', available: false },
      { identifier: 'pip', name: 'PiP', type: 'virtual' },
    ],
  },
  activeSources: { video: { identifier: 'cam_b' } },
};

// A camera: applies what it is sent, automatic exposure decides the time.
let values: Record<string, number>;
let saved: Record<string, number> | null;
const answer = (camera: string) => ({
  camera,
  name: camera,
  connected: true,
  saved,
  controls: [
    { name: 'brightness', type: 'int', min: 0, max: 255, step: 1 },
    {
      name: 'auto_exposure',
      type: 'menu',
      min: 0,
      max: 3,
      step: 1,
      options: [
        { value: 1, label: 'Manual Mode' },
        { value: 3, label: 'Aperture Priority Mode' },
      ],
    },
    { name: 'exposure_time_absolute', type: 'int', min: 3, max: 2047, step: 1 },
    { name: 'focus_automatic_continuous', type: 'bool', min: 0, max: 1 },
  ].map((c) => ({
    step: 1,
    default: 0,
    ...c,
    value: values[c.name],
    inactive: c.name === 'exposure_time_absolute' && values.auto_exposure === 3,
  })),
});
const refused = (code: string, message = '') => ({
  status: 500,
  message,
  data: { error: { code, message } },
});

type Sent = { verb: string; payload: any };
let sent: Sent[];
/** When set, the next answers wait for `release`. */
let hold: boolean;
let waiting: Array<() => void>;
let failNext: unknown;
const release = async () => {
  waiting.splice(0).forEach((r) => r());
  await vi.advanceTimersByTimeAsync(0);
};

const field = (name: string) => `[data-testid="picture-${name}"]`;
const stubs = {
  UModal: {
    props: ['open'],
    template: '<div v-if="open"><slot name="body" /></div>',
  },
  UFormField: {
    props: ['label'],
    template: '<label>{{ label }}<slot /></label>',
  },
  UAlert: { props: ['title'], template: '<div>{{ title }}</div>' },
  UButton: {
    props: ['disabled', 'loading'],
    template: '<button :disabled="disabled || loading"><slot /></button>',
  },
  USelectMenu: {
    props: ['modelValue', 'items', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<div :data-value="modelValue" :data-disabled="!!disabled">{{ items.map((i) => i.label).join("|") }}</div>',
  },
  USlider: {
    props: ['modelValue', 'min', 'max', 'step', 'disabled'],
    emits: ['update:modelValue'],
    template: '<div :data-value="modelValue" :data-disabled="!!disabled" />',
  },
  USwitch: {
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue'],
    template: '<div :data-value="modelValue" :data-disabled="!!disabled" />',
  },
};
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const open = async (props: Record<string, unknown> = {}) => {
  const w = mount(PictureSettingsDialog, {
    props: { device, open: true, ...props } as any,
    global: { stubs },
  });
  await tick();
  return w;
};
type Dialog = Awaited<ReturnType<typeof open>>;
const move = (w: Dialog, name: string, value: unknown) =>
  (w.findComponent(field(name)) as any).vm.$emit('update:modelValue', value);
const click = async (w: Dialog, name: string) => {
  await w.find(field(name)).trigger('click');
  await tick();
};
const close = async (w: Dialog) => {
  await w.setProps({ open: false } as any);
  await tick();
};
const sets = () => sent.filter((s) => s.verb === 'set').map((s) => s.payload);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  values = {
    brightness: 100,
    auto_exposure: 1,
    exposure_time_absolute: 300,
    focus_automatic_continuous: 1,
  };
  saved = null;
  sent = [];
  hold = false;
  waiting = [];
  failNext = undefined;
  toastAdd.mockReset();
  (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
  (global as any).useToast = vi.fn(() => ({ add: toastAdd }));
  civicApiMock.mockReset();
  civicApiMock.mockImplementation(async (url: string, opts: any) => {
    expect(url).toBe('/api/v1/broadcast-box/devices/dev-1/command');
    const verb = opts.body.action.replace('camera.controls.', '');
    const { payload } = opts.body;
    sent.push({ verb, payload });
    if (hold) await new Promise<void>((r) => waiting.push(r));
    if (failNext) {
      const err = failNext;
      failNext = undefined;
      throw err;
    }
    if (verb === 'set') {
      values = { ...values, ...payload.controls };
      if (payload.save) saved = { ...values };
    }
    if (verb === 'reset') {
      values = { ...values, brightness: 128 };
      saved = null;
    }
    return { success: true, ack: { payload: answer(payload.camera) } };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PictureSettingsDialog', () => {
  it('shows what the camera in use reports, with inactive settings disabled', async () => {
    values.auto_exposure = 3;
    const w = await open();
    expect(sent).toEqual([{ verb: 'get', payload: { camera: 'cam_b' } }]);
    // Connected cameras only, without the composed one.
    expect(w.find(field('camera')).text()).toBe('Webcam|Razer');
    expect(w.find(field('brightness')).attributes('data-value')).toBe('100');
    expect(w.find(field('brightness')).attributes('data-disabled')).toBe(
      'false'
    );
    expect(
      w.find(field('exposure_time_absolute')).attributes('data-disabled')
    ).toBe('true');
    expect(
      w.find(field('focus_automatic_continuous')).attributes('data-value')
    ).toBe('true');
    expect(w.find(field('auto_exposure')).text()).toBe(
      'Manual Mode|Aperture Priority Mode'
    );
  });

  it('starts on the full-frame camera of a picture-in-picture layout', async () => {
    await open({
      device: {
        ...device,
        activeSources: { video: { identifier: 'pip' } },
        pipConfig: { mainSource: 'cam_a', pipSource: 'cam_b' },
      },
    });
    expect(sent[0]!.payload.camera).toBe('cam_a');
  });

  it('tries out only the last value of a quick move, without saving', async () => {
    const w = await open();
    for (const v of [101, 120, 150, 170]) {
      move(w, 'brightness', v);
      await tick(50);
    }
    expect(sets()).toEqual([]);
    expect(w.find(field('brightness')).attributes('data-value')).toBe('170');
    await tick(250);
    expect(sets()).toEqual([
      { camera: 'cam_b', controls: { brightness: 170 }, save: false },
    ]);
  });

  it('never has two commands on their way; what moved meanwhile goes next', async () => {
    const w = await open();
    hold = true;
    move(w, 'brightness', 110);
    await tick(250);
    move(w, 'brightness', 120);
    await tick(300);
    move(w, 'brightness', 130);
    move(w, 'focus_automatic_continuous', false);
    await tick(300);
    expect(sets()).toHaveLength(1);

    await release();
    // The answer to the first does not move the slider back.
    expect(w.find(field('brightness')).attributes('data-value')).toBe('130');
    expect(sets()).toHaveLength(2);
    expect(sets()[1].controls).toEqual({
      brightness: 130,
      focus_automatic_continuous: 0,
    });
    await release();
    expect(sets()).toHaveLength(2);
  });

  it('puts the previous values back when closed without saving', async () => {
    const w = await open();
    move(w, 'auto_exposure', 3);
    await tick(250);
    // The exposure time is the camera's own business now…
    expect(
      w.find(field('exposure_time_absolute')).attributes('data-disabled')
    ).toBe('true');
    await close(w);
    // …but goes back to what it was, with the switch.
    expect(sets().at(-1)).toEqual({
      camera: 'cam_b',
      controls: {
        brightness: 100,
        auto_exposure: 1,
        exposure_time_absolute: 300,
        focus_automatic_continuous: 1,
      },
      save: false,
    });
  });

  it('puts them back after a try-out still on its way, and when the page is left', async () => {
    const w = await open();
    hold = true;
    move(w, 'brightness', 200);
    await tick(250);
    move(w, 'brightness', 210);
    w.unmount();
    await tick(1000);
    expect(sets()).toHaveLength(1);
    await release();
    expect(sets().map((s) => s.controls.brightness)).toEqual([200, 100]);
    await release();
    expect(values.brightness).toBe(100);
  });

  it('sends nothing on closing when nothing was tried out', async () => {
    const w = await open();
    move(w, 'brightness', 200); // not sent yet
    await close(w);
    await tick(1000);
    expect(sets()).toEqual([]);
  });

  it('puts the first camera back before showing another', async () => {
    const w = await open();
    move(w, 'brightness', 200);
    await tick(250);
    move(w, 'camera', 'cam_a');
    await tick();
    expect(sent.slice(-2)).toMatchObject([
      { verb: 'set', payload: { camera: 'cam_b', save: false } },
      { verb: 'get', payload: { camera: 'cam_a' } },
    ]);
  });

  it('saves, the last move included, and does not undo it on closing', async () => {
    const w = await open();
    move(w, 'brightness', 180);
    await click(w, 'save');
    expect(sets()).toEqual([
      { camera: 'cam_b', controls: { brightness: 180 }, save: true },
    ]);
    expect(w.emitted('update:open')?.at(-1)).toEqual([false]);
    expect(toastAdd).toHaveBeenCalledTimes(1);
    await close(w);
    await tick(1000);
    expect(sets()).toHaveLength(1);
  });

  it('does not undo a save that is on its way when the dialog closes', async () => {
    const w = await open();
    move(w, 'brightness', 180);
    await tick(250);
    hold = true;
    await click(w, 'save');
    await close(w);
    await release();
    expect(sets()).toHaveLength(2);
    expect(saved?.brightness).toBe(180);
  });

  it('puts the values back when that save then fails', async () => {
    const w = await open();
    move(w, 'brightness', 180);
    await tick(250);
    hold = true;
    await click(w, 'save');
    await close(w);
    failNext = refused('TIMEOUT');
    await release();
    expect(sets().at(-1)).toMatchObject({
      controls: { brightness: 100 },
      save: false,
    });
  });

  it('saves nothing when the try-out before it was refused', async () => {
    const w = await open();
    hold = true;
    move(w, 'brightness', 180);
    await tick(250);
    failNext = refused('ERR_INVALID_CONTROL');
    await click(w, 'save');
    await release();
    expect(sets()).toHaveLength(1);
    expect(w.find(field('error')).text()).toBe(
      'settings.broadcastBox.picture.refused'
    );
    expect(w.find(field('brightness')).attributes('data-value')).toBe('100');
    expect(w.find(field('save')).attributes('disabled')).toBeUndefined();
  });

  it('resets to the defaults of the camera, and keeps them on closing', async () => {
    const w = await open();
    move(w, 'brightness', 200);
    await tick(250);
    await click(w, 'reset');
    expect(sent.at(-1)).toEqual({
      verb: 'reset',
      payload: { camera: 'cam_b' },
    });
    expect(w.find(field('brightness')).attributes('data-value')).toBe('128');
    const before = sent.length;
    await close(w);
    expect(sent).toHaveLength(before);
  });

  it.each([
    ['ERR_INVALID_COMMAND', 'tooOld'],
    ['ERR_CAMERA_NOT_CONNECTED', 'cameraNotConnected'],
    ['DEVICE_NOT_CONNECTED', 'deviceNotConnected'],
    ['TIMEOUT', 'noAnswer'],
  ])('explains %s', async (code, key) => {
    failNext = refused(code, 'Unknown command type: camera.controls.get');
    const w = await open();
    expect(w.find(field('error')).text()).toBe(
      `settings.broadcastBox.picture.${key}`
    );
    expect(w.find(field('save')).attributes('disabled')).toBeDefined();
    // Explained here: no generic toast on top.
    expect(civicApiMock.mock.calls[0]![1].suppressErrorToast).toBe(true);
  });

  it('shows a refused value as not taken', async () => {
    const w = await open();
    failNext = refused('ERR_INVALID_CONTROL');
    move(w, 'brightness', 180);
    await tick(250);
    expect(w.find(field('brightness')).attributes('data-value')).toBe('100');
    expect(w.find(field('error')).exists()).toBe(true);
  });

  it('says so when the previous values could not be put back', async () => {
    const w = await open();
    move(w, 'brightness', 180);
    await tick(250);
    failNext = refused('DEVICE_NOT_CONNECTED');
    await close(w);
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.broadcastBox.picture.notPutBack',
      })
    );
  });

  it('warns that a change shows in the recording', async () => {
    const w = await open({ recording: true });
    expect(w.find(field('recording-warning')).exists()).toBe(true);
  });
});
