import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick, readonly } from 'vue';
import { useSearchSuggestions } from '../../../modules/ui/app/composables/useSearchSuggestions';

/**
 * Home page, browser retest of 2026-12-29:
 *
 * - its search has its own copy of the suggestions dropdown, which pressing
 *   Enter has to close for good, as on the records page;
 * - in dark mode that dropdown stayed white with near-invisible titles (the
 *   records page copy was fixed in RecordSearch.vue);
 * - its record cards showed another date than the records list (Noise
 *   Ordinance: Sep 1, 2026 here, Sep 15, 2024 in the list).
 */

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

(global as any).readonly = readonly;
// Nuxt auto-imports the composable on this page: the real one, API faked.
(global as any).useSearchSuggestions = useSearchSuggestions;
(global as any).useRuntimeConfig = vi.fn(() => ({
  public: { appVersion: '0.0.0-test' },
}));

/**
 * Noise Ordinance as the records list receives it: a row the index sync
 * wrote on Sep 1, 2026, whose metadata keeps the record's own dates.
 */
const NOISE_ORDINANCE = {
  id: 'noise-ordinance',
  title: 'Noise Ordinance',
  type: 'bylaw',
  status: 'published',
  created_at: '2026-09-01 12:00:00',
  updated_at: '2026-09-01 12:00:00',
  metadata: {
    file_path: 'records/bylaw/noise-ordinance.md',
    created: '2024-01-10',
    updated: '2024-09-15',
  },
};

const SUGGESTIONS = {
  success: true,
  data: {
    suggestions: ['noise', 'Noise Ordinance'],
    words: ['noise'],
    titles: ['Noise Ordinance'],
  },
};

let pendingSuggestions: Array<(value: unknown) => void> = [];
const civicApi = vi.fn((url: string) => {
  const { pathname } = new URL(url, 'http://api.test');
  if (pathname === '/api/v1/info') {
    return Promise.resolve({ success: true, data: { organization: {} } });
  }
  if (pathname === '/api/v1/records') {
    return Promise.resolve({
      success: true,
      data: { records: [NOISE_ORDINANCE] },
    });
  }
  if (pathname === '/api/v1/search/suggestions') {
    return new Promise((resolve) => pendingSuggestions.push(resolve));
  }
  throw new Error(`unexpected request: ${url}`);
});
const answerSuggestions = async () => {
  pendingSuggestions.splice(0).forEach((resolve) => resolve(SUGGESTIONS));
  await flushPromises();
};

import Home from '~/pages/index.vue';

const UInputStub = {
  inheritAttrs: false,
  props: ['modelValue', 'placeholder', 'icon', 'size'],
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

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: { template: '<div><slot name="title" /></div>' },
  UCard: { template: '<div class="ucard-stub"><slot /></div>' },
  UInput: UInputStub,
};

let wrapper: VueWrapper | null = null;
const mountHome = async () => {
  wrapper = mount(Home, { global: { stubs } });
  await flushPromises();
  return wrapper;
};

const type = async (w: VueWrapper, text: string) => {
  const input = w.find('.home-search-container input[type="search"]');
  await input.trigger('focus');
  await input.setValue(text);
  await nextTick();
};

const pressEnter = async (w: VueWrapper) => {
  await w
    .find('.home-search-container input[type="search"]')
    .trigger('keydown', { key: 'Enter' });
  await nextTick();
};

/** The suggestions box (words + titles) under the home search, if open. */
const suggestionsBox = (w: VueWrapper) =>
  w
    .findAll('.home-search-container > div')
    .find(
      (box) =>
        !box.classes().includes('uinput-stub') &&
        box.text().includes('records.filters.suggestions')
    );

/** The "loading suggestions" box under the home search, if shown. */
const loadingBox = (w: VueWrapper) =>
  w
    .findAll('.home-search-container > div')
    .find((box) => box.text().includes('records.filters.loadingSuggestions'));

/** Same rule as tests/ui/components/RecordSearch.dark-mode.test.ts. */
const LIGHT_ONLY =
  /^(hover:)?(bg|border|text)-(?:white|(?:gray|blue)-(?:50|100|200|500|600|700))$/;
function lightOnlyWithoutDarkTwin(root: Element): string[] {
  const missing: string[] = [];
  for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
    const classes = Array.from(el.classList);
    for (const cls of classes) {
      const match = LIGHT_ONLY.exec(cls);
      if (!match) continue;
      const twin = `dark:${match[1] ?? ''}${match[2]}-`;
      if (!classes.some((c) => c.startsWith(twin))) missing.push(cls);
    }
  }
  return missing;
}

beforeEach(() => {
  pendingSuggestions = [];
  (global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApi }));
  (global as any).useAuthStore = vi.fn(() => ({
    isAuthenticated: false,
    currentUser: null,
  }));
  // A formatter that shows exactly which date it was given.
  (global as any).useRecordUtils = vi.fn(() => ({
    formatDate: (date: string) => `[${String(date).slice(0, 10)}]`,
  }));
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.useRealTimers();
});

describe('home page — search suggestions and Enter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('opens the suggestions while typing (precondition)', async () => {
    const w = await mountHome();
    await type(w, 'noise');
    await vi.advanceTimersByTimeAsync(300);
    await answerSuggestions();

    expect(suggestionsBox(w)).toBeDefined();
  });

  it('does not reopen them for a request that was still waiting when Enter was pressed', async () => {
    const w = await mountHome();
    await type(w, 'noise');
    await pressEnter(w);

    await vi.advanceTimersByTimeAsync(300);
    await answerSuggestions();

    expect(suggestionsBox(w)).toBeUndefined();
    expect(loadingBox(w)).toBeUndefined();
  });

  it('does not reopen them for a request that answers after Enter', async () => {
    const w = await mountHome();
    await type(w, 'noise');
    await vi.advanceTimersByTimeAsync(300);
    await pressEnter(w);
    await answerSuggestions();

    expect(suggestionsBox(w)).toBeUndefined();
  });
});

describe('home page — suggestions dropdown in dark mode', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('leaves no light-only colour without a dark twin in the suggestions box', async () => {
    const w = await mountHome();
    await type(w, 'noise');
    await vi.advanceTimersByTimeAsync(300);
    await answerSuggestions();

    const box = suggestionsBox(w);
    expect(box).toBeDefined();
    expect(box!.classes()).toContain('bg-white');
    expect(lightOnlyWithoutDarkTwin(box!.element)).toEqual([]);
  });

  it('leaves no light-only colour without a dark twin in the loading box', async () => {
    const w = await mountHome();
    await type(w, 'noise');
    await vi.advanceTimersByTimeAsync(300);

    const box = loadingBox(w);
    expect(box).toBeDefined();
    expect(lightOnlyWithoutDarkTwin(box!.element)).toEqual([]);
  });
});

describe('home page — record card dates', () => {
  it('shows the last update the records list shows, with its label', async () => {
    const w = await mountHome();
    const card = w
      .findAll('.ucard-stub')
      .find((c) => c.text().includes('Noise Ordinance'));
    expect(card).toBeDefined();

    // The list's date: the record's own last update, written without a time.
    expect(card!.text()).toContain('[2024-09-15]');
    expect(card!.text()).not.toContain('[2026-09-01]');
    // The list's label: "Last Updated" (records.sort.updatedDesc).
    expect(card!.text()).toContain('records.sort.updatedDesc');
  });
});
