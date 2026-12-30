import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

/**
 * S5 (UI test, 2026-12-28): the session recording the BroadcastBox attaches
 * carries `category: 'Recording'`, which is not one of the instance's
 * configured attachment types. The Category select looked the stored value up
 * among the configured options only, found nothing, and showed a blank field,
 * although the value was still on the record.
 *
 * The real useAttachmentTypes runs here (only the API answer is faked), so the
 * select gets what the configuration actually yields.
 */
vi.mock('~/composables/useTypedI18n', () => ({
  useTypedI18n: () => ({
    t: (k: string) => k,
    tPlural: (k: string, n: number) => `${k}:${n}`,
  }),
}));
vi.mock('~/components/storage/FileUpload.vue', () => ({
  default: { name: 'FileUpload', template: '<div />' },
}));
vi.mock('~/components/storage/FileBrowserPopover.vue', () => ({
  default: { name: 'FileBrowserPopover', template: '<div />' },
}));

import EditorAttachments from '~/components/editor/EditorAttachments.vue';

// What GET /api/v1/config/attachment-types serves for the shipped defaults
// (core/src/defaults/attachment-types.yml), trimmed to three.
const CONFIGURED = {
  success: true,
  data: {
    types: {
      reference: { value: 'reference', description: 'Reference documents' },
      media: { value: 'media', description: 'Photos, videos, and media' },
      other: { value: 'other', description: 'Other attachments' },
    },
  },
};

const USelectMenu = {
  name: 'USelectMenu',
  props: ['modelValue', 'items', 'disabled'],
  emits: ['update:modelValue'],
  template: '<div class="select-stub" />',
};

const recording = {
  id: 'uuid-rec',
  path: '/api/v1/storage/files/uuid-rec',
  original_name: 'recording-record-1-public.mp4',
  description: 'Session recording (redacted public variant)',
  category: 'Recording',
};

const mountWith = async (attachedFiles: Array<Record<string, unknown>>) => {
  const wrapper = mount(EditorAttachments, {
    props: { attachedFiles },
    global: {
      stubs: {
        UPopover: { template: '<div><slot /><slot name="content" /></div>' },
        UButton: true,
        UFormField: { template: '<div><slot /></div>' },
        USelectMenu,
        UInput: true,
        UIcon: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
};

const selectOf = (wrapper: Awaited<ReturnType<typeof mountWith>>) =>
  wrapper.findComponent({ name: 'USelectMenu' });

describe('EditorAttachments — the Category field shows what is stored', () => {
  beforeEach(() => {
    const api = vi.fn().mockResolvedValue(CONFIGURED);
    (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: api }));
  });

  it('shows a configured category', async () => {
    const wrapper = await mountWith([{ ...recording, category: 'media' }]);

    expect(selectOf(wrapper).props('modelValue')).toMatchObject({
      label: 'Media',
      value: 'media',
    });
  });

  it('shows a category the configuration does not list, as itself', async () => {
    const wrapper = await mountWith([recording]);
    const select = selectOf(wrapper);

    expect(select.props('modelValue')).toMatchObject({
      label: 'Recording',
      value: 'Recording',
    });
    // Offered among the choices too, so the select can show it as selected.
    const values = (select.props('items') as Array<{ value: string }>).map(
      (i) => i.value
    );
    expect(values).toEqual(['reference', 'media', 'other', 'Recording']);
  });

  it('does not change the stored value by showing it', async () => {
    const wrapper = await mountWith([recording]);

    expect(wrapper.emitted('update:attachedFiles')).toBeUndefined();
  });

  it('adds the stored category to that attachment only', async () => {
    const wrapper = await mountWith([
      recording,
      { ...recording, id: 'uuid-2', category: 'reference' },
    ]);
    const [first, second] = wrapper.findAllComponents({ name: 'USelectMenu' });

    expect(
      (second.props('items') as Array<{ value: string }>).map((i) => i.value)
    ).toEqual(['reference', 'media', 'other']);
    expect(second.props('modelValue')).toMatchObject({ value: 'reference' });
    expect(first.props('modelValue')).toMatchObject({ value: 'Recording' });
  });

  it('stores what is picked, as before', async () => {
    const wrapper = await mountWith([recording]);

    selectOf(wrapper).vm.$emit('update:modelValue', {
      label: 'Media',
      value: 'media',
    });

    const emitted = wrapper.emitted('update:attachedFiles')!;
    expect(emitted[0][0]).toEqual([{ ...recording, category: 'media' }]);
  });

  it('leaves the field empty when there is no category', async () => {
    const { category: _omit, ...noCategory } = recording;
    const wrapper = await mountWith([noCategory]);

    expect(selectOf(wrapper).props('modelValue')).toBeUndefined();
    expect(
      (selectOf(wrapper).props('items') as Array<{ value: string }>).length
    ).toBe(3);
  });
});
