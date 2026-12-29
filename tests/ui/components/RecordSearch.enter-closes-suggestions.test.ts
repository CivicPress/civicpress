import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick, readonly } from 'vue';

/**
 * Browser retest of 2026-12-29, /records/bylaw: pressing Enter quickly after
 * typing left the suggestions dropdown open over the results.
 *
 * Enter cleared the suggestions, but the suggestions request is debounced
 * (300 ms): a request typed just before Enter was still waiting to go out,
 * went out after Enter, and its answer filled the dropdown again while the
 * input still had focus.
 *
 * These tests use the real useSearchSuggestions (and its real debounce), with
 * only the API faked.
 */

vi.mock('~/composables/useRecordTypes', () => ({
  useRecordTypes: () => ({
    recordTypes: { value: [] },
    loading: { value: false },
    error: { value: null },
    fetchRecordTypes: vi.fn().mockResolvedValue(undefined),
    getRecordTypeIcon: () => 'i-lucide-file',
    getRecordTypeLabel: (type: string) => type,
    getRecordTypeOptions: () => [],
  }),
}));

vi.mock('~/composables/useRecordStatuses', () => ({
  useRecordStatuses: () => ({
    recordStatuses: { value: [] },
    loading: { value: false },
    error: { value: null },
    fetchRecordStatuses: vi.fn().mockResolvedValue(undefined),
    getRecordStatusLabel: (status: string) => status,
    recordStatusOptions: () => [],
  }),
}));

// The composable uses Nuxt's auto-imported `readonly`.
(global as any).readonly = readonly;

import RecordSearch from '~/components/RecordSearch.vue';

const UInputStub = {
  inheritAttrs: false,
  props: ['modelValue', 'placeholder', 'icon', 'ui'],
  emits: ['update:modelValue', 'focus', 'blur', 'keydown'],
  template: `
    <div class="uinput-stub" v-bind="$attrs">
      <input
        type="search"
        :value="modelValue"
        @input="$emit('update:modelValue', $event.target.value)"
        @focus="$emit('focus', $event)"
        @blur="$emit('blur', $event)"
        @keydown="$emit('keydown', $event)"
      />
      <slot name="trailing" />
    </div>
  `,
};

const SUGGESTIONS = {
  success: true,
  data: {
    suggestions: ['noise', 'Noise Ordinance'],
    words: ['noise'],
    titles: ['Noise Ordinance'],
  },
};

/** Each suggestions request, answered when the test says so. */
let pending: Array<(value: unknown) => void> = [];
const civicApi = vi.fn(
  () =>
    new Promise((resolve) => {
      pending.push(resolve);
    })
);
const answerAll = async () => {
  pending.splice(0).forEach((resolve) => resolve(SUGGESTIONS));
  await flushPromises();
};

let wrapper: VueWrapper | null = null;

const mountSearch = async () => {
  wrapper = mount(RecordSearch, {
    global: {
      stubs: {
        UInput: UInputStub,
        UButton: true,
        USelectMenu: true,
        UIcon: true,
        UAlert: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
};

const type = async (w: VueWrapper, text: string) => {
  const input = w.find('input[type="search"]');
  await input.trigger('focus');
  await input.setValue(text);
  await nextTick();
};

const pressEnter = async (w: VueWrapper) => {
  await w.find('input[type="search"]').trigger('keydown', { key: 'Enter' });
  await nextTick();
};

const dropdownOpen = (w: VueWrapper) =>
  w.find('.search-suggestions-dropdown').exists();

describe('RecordSearch — Enter closes the suggestions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pending = [];
    civicApi.mockClear();
    (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApi }));
    (global as any).useRecordUtils = vi.fn(() => ({
      getTypeLabel: (t: string) => t,
      getStatusLabel: (s: string) => s,
    }));
    (global as any).useRecordsStore = vi.fn(() => ({
      records: [],
      facetCounts: { types: {}, statuses: {} },
      fetchRecords: vi.fn(),
    }));
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.useRealTimers();
  });

  it('opens the suggestions while typing (precondition)', async () => {
    const w = await mountSearch();
    await type(w, 'noise');

    await vi.advanceTimersByTimeAsync(300);
    await answerAll();

    expect(dropdownOpen(w)).toBe(true);
    expect(w.text()).toContain('Noise Ordinance');
  });

  it('does not reopen them for a request that was still waiting when Enter was pressed', async () => {
    const w = await mountSearch();
    await type(w, 'noise');
    await pressEnter(w);
    expect(w.emitted('searchSubmit')?.at(-1)).toEqual(['noise']);

    await vi.advanceTimersByTimeAsync(300);
    await answerAll();

    expect(dropdownOpen(w)).toBe(false);
    expect(w.text()).not.toContain('records.filters.loadingSuggestions');
  });

  it('does not reopen them for a request that answers after Enter', async () => {
    const w = await mountSearch();
    await type(w, 'noise');
    await vi.advanceTimersByTimeAsync(300);
    expect(civicApi).toHaveBeenCalledTimes(1);

    await pressEnter(w);
    await answerAll();

    expect(dropdownOpen(w)).toBe(false);
  });

  it('shows suggestions again when typing resumes after Enter', async () => {
    const w = await mountSearch();
    await type(w, 'noise');
    await pressEnter(w);
    await vi.advanceTimersByTimeAsync(300);
    await answerAll();
    expect(dropdownOpen(w)).toBe(false);

    await type(w, 'noise ord');
    await vi.advanceTimersByTimeAsync(300);
    await answerAll();

    expect(dropdownOpen(w)).toBe(true);
  });
});
