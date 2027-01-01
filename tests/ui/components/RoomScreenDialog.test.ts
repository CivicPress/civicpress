import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import RoomScreenDialog from '~/pages/settings/broadcast-box/_components/RoomScreenDialog.vue';

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
const toastAdd = vi.fn();
(global as any).useToast = vi.fn(() => ({ add: toastAdd }));

const TOWN = '/api/v1/broadcast-box/display-defaults';
const BOX = '/api/v1/broadcast-box/devices/dev-1/display';
const K = 'settings.broadcastBox.roomScreen';

const device = {
  id: 'dev-1',
  deviceUuid: 'u1',
  name: 'Council Chamber',
  status: 'active',
  createdAt: '',
  updatedAt: '',
};
const appearance = {
  image_fit: 'fill',
  widgets: {
    clock: true,
    status: true,
    next_meeting: true,
    title: true,
    elapsed: true,
  },
  ended_text: '',
  ended_seconds: 60,
};
const image = { sha256: 'a'.repeat(64), size: 9, content_type: 'image/png' };

let town: any;
let box: any;
let delivery: string;
/** Url -> error, for the call that should fail (method and path). */
let fail: Record<string, any>;

const toggle = {
  props: ['modelValue', 'label'],
  emits: ['update:modelValue'],
  template: `<input type="checkbox" :checked="modelValue" :title="label"
    @change="$emit('update:modelValue', $event.target.checked)" />`,
};
const input = {
  props: ['modelValue', 'modelModifiers'],
  emits: ['update:modelValue'],
  template: `<input :value="modelValue" @input="$emit('update:modelValue',
    modelModifiers?.number ? Number($event.target.value) : $event.target.value)" />`,
};
const stubs = {
  UModal: {
    props: ['open', 'title', 'description'],
    template:
      '<div v-if="open"><h2>{{ title }}</h2><p class="desc">{{ description }}</p><slot name="body" /></div>',
  },
  UFormField: {
    props: ['label', 'error'],
    template: '<label>{{ label }}<slot />{{ error }}</label>',
  },
  USwitch: toggle,
  UInput: input,
  USelectMenu: {
    props: ['modelValue', 'items'],
    emits: ['update:modelValue'],
    template: `<select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
      <option v-for="i in items" :key="i.value" :value="i.value">{{ i.label }}</option></select>`,
  },
  UAlert: { props: ['title'], template: '<div>{{ title }}</div>' },
  UButton: {
    props: ['disabled', 'loading'],
    template: '<button :disabled="disabled || loading"><slot /></button>',
  },
  UIcon: true,
};

const open = async (props: Record<string, unknown> = {}) => {
  const w = mount(RoomScreenDialog, {
    props: { device, open: true, ...props } as any,
    global: { stubs },
  });
  await flushPromises();
  return w;
};
type W = Awaited<ReturnType<typeof open>>;
const at = (w: W, id: string) => w.find(`[data-testid="screen-${id}"]`);
const has = (w: W, id: string) =>
  w.find(`[data-testid="preview-${id}"]`).exists();
const save = async (w: W) => {
  await at(w, 'save').trigger('click');
  await flushPromises();
};
const choose = async (w: W, file: File) => {
  const el = at(w, 'file').element as HTMLInputElement;
  Object.defineProperty(el, 'files', { value: [file], configurable: true });
  await at(w, 'file').trigger('change');
};
/** The changes sent, as [method, url, body]. */
const writes = () =>
  civicApiMock.mock.calls
    .filter(([, o]) => o?.method)
    .map(([url, o]) => [o.method, url, o.body]);

let urls = 0;
beforeEach(() => {
  town = {
    settings: { ...structuredClone(appearance), language: 'en' },
    image: null,
  };
  box = {
    supported: true,
    connected: true,
    enabled: false,
    overrides: {},
    image: null,
    effective: {
      settings: { enabled: false, ...structuredClone(appearance) },
      image: null,
    },
    applied: true,
    status: null,
  };
  delivery = 'applied';
  fail = {};
  toastAdd.mockReset();
  civicApiMock.mockReset();
  civicApiMock.mockImplementation(async (url: string, o: any = {}) => {
    const error = fail[`${o.method ?? 'GET'} ${url}`];
    if (error) throw error;
    if (url.endsWith('/image') && !o.method) return new Blob(['x']);
    return url === BOX ? { display: box, delivery } : { defaults: town };
  });
  urls = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++urls}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('RoomScreenDialog, one device', () => {
  it('says next to the switch that the picture stays on in closed sessions', async () => {
    const w = await open();
    expect(w.find('.desc').text()).toBe('Council Chamber');
    expect(at(w, 'enabled').exists()).toBe(true);
    expect(at(w, 'closed-note').text()).toBe(`${K}.closedSessionNote`);
  });

  it('a box that can stop recording shows no picture in closed sessions', async () => {
    const w = await open({
      device: {
        ...device,
        capabilities: { protocol: { closed_recording: 1 } },
      },
    });
    expect(at(w, 'closed-note').text()).toBe(`${K}.closedSessionNoPicture`);
  });

  it('turning it on, following the town: sends just that', async () => {
    const w = await open();
    expect(at(w, 'appearance').exists()).toBe(false);
    await at(w, 'enabled').setValue(true);
    await save(w);
    expect(writes()).toEqual([['PUT', BOX, { enabled: true, overrides: {} }]]);
    expect(toastAdd.mock.calls[0][0]).toMatchObject({
      description: `${K}.delivery.applied`,
      color: 'primary',
    });
    expect(w.emitted('saved')).toHaveLength(1);
    expect(w.emitted('update:open')).toEqual([[false]]);
  });

  it.each(['not_connected', 'not_confirmed'])(
    'does not claim the device has it: %s',
    async (what) => {
      delivery = what;
      const w = await open();
      await save(w);
      expect(toastAdd.mock.calls[0][0].description).toBe(
        `${K}.delivery.${what}`
      );
    }
  );

  it('own settings: starts from the current ones, previews and sends them', async () => {
    const w = await open();
    await at(w, 'follows').setValue(false);
    expect(has(w, 'clock')).toBe(true);
    await at(w, 'widget-clock').setValue(false);
    await at(w, 'widget-title').setValue(false);
    expect([has(w, 'clock'), has(w, 'title'), has(w, 'status')]).toEqual([
      false,
      false,
      true,
    ]);
    await at(w, 'fit').setValue('fit');
    await at(w, 'ended-text').setValue('Thank you');
    await at(w, 'ended-seconds').setValue('30');
    await save(w);
    expect(writes()).toEqual([
      [
        'PUT',
        BOX,
        {
          enabled: false,
          overrides: {
            image_fit: 'fit',
            widgets: { ...appearance.widgets, clock: false, title: false },
            ended_text: 'Thank you',
            ended_seconds: 30,
          },
        },
      ],
    ]);
  });

  it('a time outside 0 to 600 cannot be saved', async () => {
    const w = await open();
    await at(w, 'follows').setValue(false);
    for (const [value, disabled] of [
      ['601', true],
      ['-1', true],
      ['0', false],
    ] as const) {
      await at(w, 'ended-seconds').setValue(value);
      expect(at(w, 'save').attributes('disabled') !== undefined).toBe(disabled);
    }
  });

  it('a chosen image is previewed at once but sent only on Save, before the rest', async () => {
    const w = await open();
    await at(w, 'follows').setValue(false);
    await choose(w, new File(['x'], 'a.png', { type: 'image/png' }));
    expect(has(w, 'image')).toBe(true);
    expect(writes()).toEqual([]);
    await save(w);
    const [first, second] = writes();
    expect(first.slice(0, 2)).toEqual(['POST', `${BOX}/image`]);
    expect((first[2] as FormData).get('image')).toBeInstanceOf(File);
    expect(second.slice(0, 2)).toEqual(['PUT', BOX]);
  });

  it('refuses SVG and files over 10 MB without sending them', async () => {
    const w = await open();
    await at(w, 'follows').setValue(false);
    await choose(w, new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }));
    expect(at(w, 'error').text()).toBe(`${K}.image.wrongType`);
    const large = new File(['x'], 'a.png', { type: 'image/png' });
    Object.defineProperty(large, 'size', { value: 10 * 1024 * 1024 + 1 });
    await choose(w, large);
    expect(at(w, 'error').text()).toBe(`${K}.image.tooLarge`);
    expect(has(w, 'image')).toBe(false);
  });

  it('an image the server refuses: the reason is shown, nothing else is sent', async () => {
    fail[`POST ${BOX}/image`] = { message: 'Not a usable image' };
    const w = await open();
    await at(w, 'follows').setValue(false);
    await choose(w, new File(['x'], 'a.png', { type: 'image/png' }));
    await save(w);
    expect(at(w, 'error').text()).toBe(`${K}.notSaved Not a usable image`);
    expect(writes().map((x) => x[0])).toEqual(['POST']);
    expect(w.emitted('update:open')).toBeUndefined();
  });

  it('back to the town default removes its own image and settings', async () => {
    box.image = image;
    box.overrides = { image_fit: 'fit' };
    const w = await open();
    expect((at(w, 'follows').element as HTMLInputElement).checked).toBe(false);
    await at(w, 'follows').setValue(true);
    await save(w);
    expect(writes()).toEqual([
      ['DELETE', `${BOX}/image`, undefined],
      ['PUT', BOX, { enabled: false, overrides: {} }],
    ]);
  });

  it('turned on during a recording: says when the picture appears', async () => {
    const w = await open({ recording: true });
    expect(at(w, 'mid-recording').exists()).toBe(false);
    await at(w, 'enabled').setValue(true);
    expect(at(w, 'mid-recording').exists()).toBe(true);
  });

  it('settings that cannot be read cannot be overwritten', async () => {
    fail[`GET ${BOX}`] = { message: 'Down' };
    const w = await open();
    expect(at(w, 'error').text()).toBe(`${K}.loadFailed Down`);
    expect(at(w, 'save').attributes('disabled')).toBeDefined();
    expect(at(w, 'enabled').exists()).toBe(false);
  });
});

describe('RoomScreenDialog, the town default', () => {
  it('has a language, no on/off switch, and saves to the default', async () => {
    town.image = image;
    const w = await open({ device: null });
    expect(w.find('h2').text()).toBe(`${K}.defaults.title`);
    expect(at(w, 'enabled').exists()).toBe(false);
    expect(at(w, 'follows').exists()).toBe(false);
    expect(has(w, 'image')).toBe(true);
    await at(w, 'language').setValue('fr');
    await at(w, 'remove-image').trigger('click');
    expect(has(w, 'image')).toBe(false);
    await save(w);
    expect(writes()).toEqual([
      ['DELETE', `${TOWN}/image`, undefined],
      ['PUT', TOWN, { ...appearance, language: 'fr' }],
    ]);
    expect(civicApiMock.mock.calls.some(([url]) => url === BOX)).toBe(false);
  });
});
