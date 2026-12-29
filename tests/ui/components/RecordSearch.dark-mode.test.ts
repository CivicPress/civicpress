import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

/**
 * Dark mode: the search suggestions dropdown stayed white, and its titles —
 * which take the page's (light) text colour — were almost invisible on it.
 *
 * The UI tests render no Tailwind CSS, so a colour cannot be read here. What a
 * unit test can see is the cause: the dropdown's markup carried light-mode
 * colour utilities (`bg-white`, `border-gray-200`, `hover:bg-gray-100`, …) with
 * no `dark:` twin, so nothing changed when the app switched to dark mode.
 */

vi.mock('~/composables/useRecordTypes', () => ({
  useRecordTypes: () => ({
    recordTypes: { value: [] },
    loading: { value: false },
    error: { value: null },
    fetchRecordTypes: vi.fn().mockResolvedValue(undefined),
    getRecordTypeIcon: () => 'i-lucide-file',
    getRecordTypeLabel: (type: string) => type,
    getRecordTypeOptions: () => [
      { label: 'Bylaw', value: 'bylaw', icon: 'i-lucide-file' },
    ],
  }),
}));

vi.mock('~/composables/useRecordStatuses', () => ({
  useRecordStatuses: () => ({
    recordStatuses: { value: [] },
    loading: { value: false },
    error: { value: null },
    fetchRecordStatuses: vi.fn().mockResolvedValue(undefined),
    getRecordStatusLabel: (status: string) => status,
    recordStatusOptions: () => [{ label: 'Draft', value: 'draft' }],
  }),
}));

// Suggestions are already there, and still loading, so both boxes of the
// dropdown render as soon as the input has focus. Real refs: the template
// reads them unwrapped (`suggestionWords.length`).
vi.mock('~/composables/useSearchSuggestions', async () => {
  const { ref } = await import('vue');
  return {
    useSearchSuggestions: () => ({
      suggestions: ref(['zoning', 'Zoning Bylaw 2024']),
      words: ref(['zoning', 'zone']),
      titles: ref(['Zoning Bylaw 2024', 'Zoning Map Amendment']),
      isLoading: ref(true),
      error: ref(null),
      fetchSuggestions: vi.fn(),
      clearSuggestions: vi.fn(),
    }),
  };
});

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

/**
 * Tailwind colour utilities tuned for a light page: a white or pale surface, a
 * pale border, a dark or mid-grey text. (`text-gray-400`, used for the small
 * icons, reads on both and is deliberately not listed.)
 */
const LIGHT_ONLY =
  /^(hover:)?(bg|border|text)-(?:white|(?:gray|blue)-(?:50|100|200|500|600|700))$/;

/**
 * Every light-only colour class under `root` that has no `dark:` twin for the
 * same property (and the same hover state) on the same element.
 */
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

let wrapper: VueWrapper | null = null;

async function mountWithOpenDropdown() {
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
  await nextTick();

  const input = wrapper.find('input[type="search"]');
  await input.trigger('focus');
  await input.setValue('zo');
  await nextTick();

  const suggestions = wrapper.find('.search-suggestions-dropdown');
  const loading = wrapper
    .findAll('.search-suggestions-container > div')
    .find(
      (box) =>
        !box.classes().includes('uinput-stub') &&
        !box.classes().includes('search-suggestions-dropdown') &&
        box.text().includes('records.filters.loadingSuggestions')
    );
  return { suggestions, loading };
}

describe('RecordSearch — suggestions dropdown in dark mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
  });

  it('renders both boxes of the dropdown (precondition)', async () => {
    const { suggestions, loading } = await mountWithOpenDropdown();

    expect(suggestions.exists()).toBe(true);
    expect(suggestions.text()).toContain('zoning');
    expect(suggestions.text()).toContain('Zoning Bylaw 2024');
    expect(loading?.exists()).toBe(true);
  });

  it('gives the suggestions box a dark surface instead of staying white', async () => {
    const { suggestions } = await mountWithOpenDropdown();
    const classes = suggestions.classes();

    // Light mode is unchanged…
    expect(classes).toContain('bg-white');
    expect(classes).toContain('border-gray-200');
    // …and dark mode now has its own surface and border.
    expect(classes.filter((c) => c.startsWith('dark:bg-'))).toHaveLength(1);
    expect(classes.filter((c) => c.startsWith('dark:border-'))).toHaveLength(1);
  });

  it('leaves no light-only colour without a dark twin in the suggestions box', async () => {
    const { suggestions } = await mountWithOpenDropdown();

    // Word badges, the separator and the title rows (whose hover used to turn
    // the row pale under the page's light text) included.
    expect(lightOnlyWithoutDarkTwin(suggestions.element)).toEqual([]);
  });

  it('leaves no light-only colour without a dark twin in the loading box', async () => {
    const { loading } = await mountWithOpenDropdown();

    expect(lightOnlyWithoutDarkTwin(loading!.element)).toEqual([]);
  });
});
