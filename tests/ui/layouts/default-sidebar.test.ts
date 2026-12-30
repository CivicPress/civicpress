import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';

/**
 * The sidebar of the default layout: a Records group that lists the
 * instance's record types (from GET /api/v1/system/record-types), for every
 * visitor. The group starts open; closing it is remembered in this browser.
 */

// The instance's record types, as the API returns them: in priority order,
// which is deliberately NOT alphabetical, with geography in the middle.
const RECORD_TYPES = [
  'bylaw',
  'ordinance',
  'policy',
  'proclamation',
  'resolution',
  'geography',
  'session',
  'meeting',
].map((key, index) => ({
  key,
  label: key,
  description: `${key} records`,
  source: 'core',
  priority: index + 1,
}));
const LISTED = RECORD_TYPES.map((r) => r.key).filter((k) => k !== 'geography');

// Translations for the record types; every other key comes back as the key.
const TRANSLATED: Record<string, string> = Object.fromEntries(
  RECORD_TYPES.map((r) => [`recordTypes.${r.key}`, `T:${r.key}`])
);

let recordTypesFails = false;
const civicApi = vi.fn(async (url: string) => {
  if (url === '/api/v1/system/record-types') {
    if (recordTypesFails) throw new Error('network down');
    return {
      success: true,
      data: { record_types: RECORD_TYPES, total: RECORD_TYPES.length },
    };
  }
  throw new Error(`unexpected request: ${url}`);
});

const toastAdd = vi.fn();
let auth: { isLoggedIn: boolean; hasPermission: (p: string) => boolean };

// UNavigationMenu stand-in: keeps what it is given, can emit like the real one.
const NavStub = defineComponent({
  name: 'UNavigationMenu',
  props: {
    items: { type: Array, default: () => [] },
    modelValue: { type: null, default: undefined },
    collapsed: Boolean,
    popover: Boolean,
  },
  emits: ['update:modelValue'],
  template: '<nav />',
});

let sidebarCollapsed = false;
let routePath = '/';
let routeQuery: Record<string, string> = {};
const stubs = {
  UDashboardGroup: { template: '<div><slot /></div>' },
  UDashboardSidebar: defineComponent({
    setup: () => ({ c: () => sidebarCollapsed }),
    template:
      '<div><slot name="header" :collapsed="c()" /><slot :collapsed="c()" /><slot name="footer" :collapsed="c()" /></div>',
  }),
  UNavigationMenu: NavStub,
  Logo: true,
  UserMenu: true,
};

let saved: Record<string, string>;
let wrapper: VueWrapper | undefined;

async function mountLayout() {
  // Fresh modules each time: useRecordTypes caches its answer module-wide.
  vi.resetModules();
  const { useRecordTypes } = await import('~/composables/useRecordTypes');
  const { useIcons } = await import('~/composables/useIcons');
  const { useConfigTranslations } =
    await import('~/composables/useConfigTranslations');
  (global as any).useRecordTypes = useRecordTypes;
  (global as any).useIcons = useIcons;
  (global as any).useConfigTranslations = useConfigTranslations;
  const Layout = (await import('~/layouts/default.vue')).default;
  setActivePinia(createPinia());
  wrapper = mount(Layout, { global: { stubs } });
  await flushPromises();
  return wrapper;
}

function primaryMenu(w: VueWrapper) {
  return w.findAllComponents(NavStub)[0]!;
}

function recordsGroup(w: VueWrapper) {
  const items = primaryMenu(w).props('items') as any[];
  const group = items.find((i) => i.label === 'common.records');
  expect(group).toBeTruthy();
  return group;
}

beforeEach(() => {
  recordTypesFails = false;
  sidebarCollapsed = false;
  routePath = '/';
  routeQuery = {};
  (global as any).useRoute = () => ({ path: routePath, query: routeQuery });
  civicApi.mockClear();
  toastAdd.mockClear();
  auth = { isLoggedIn: false, hasPermission: () => false };
  saved = {};
  vi.mocked(localStorage.getItem).mockImplementation(
    (k: string) => saved[k] ?? null
  );
  vi.mocked(localStorage.setItem).mockImplementation((k: string, v: string) => {
    saved[k] = v;
  });
  vi.mocked(localStorage.removeItem).mockImplementation((k: string) => {
    Reflect.deleteProperty(saved, k);
  });
  // The cookie question is already answered: no toast of its own.
  (global as any).useCookieConsent = () => ({ answer: () => 'accepted' });
  (global as any).useOperatorNotifications = () => ({
    unread: ref(0),
    refreshUnread: vi.fn(),
  });
  (global as any).useToast = () => ({ add: toastAdd });
  (global as any).useAuthStore = () => auth;
  (global as any).useNuxtApp = () => ({ $civicApi: civicApi });
  (global as any).useI18n = () => ({
    t: (key: string) => TRANSLATED[key] ?? key,
    locale: { value: 'en' },
  });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
});

describe('default layout sidebar: the Records group', () => {
  it('shows a guest All records, then every type but geography, in priority order', async () => {
    const w = await mountLayout();
    const children = recordsGroup(w).children as any[];

    expect(children.map((c) => c.to)).toEqual([
      '/records',
      ...LISTED.map((k) => `/records/${k}`),
    ]);
    expect(children[0].label).toBe('records.allRecords');
    // All records is only active on /records itself, not on /records/bylaw.
    expect(children[0].exact).toBe(true);
    expect(children.some((c) => c.to === '/records/drafts')).toBe(false);
    expect(children.some((c) => c.to === '/records/geography')).toBe(false);
    // Geography is still its own top-level link.
    const top = primaryMenu(w).props('items') as any[];
    expect(top.some((i) => i.to === '/geography')).toBe(true);
    expect(civicApi).toHaveBeenCalledWith('/api/v1/system/record-types');
  });

  it('uses the translated record-type labels and the type icons', async () => {
    const w = await mountLayout();
    const types = (recordsGroup(w).children as any[]).slice(1);
    expect(types.map((c) => c.label)).toEqual(LISTED.map((k) => `T:${k}`));
    // bylaw has its own icon; every entry has one.
    expect(types[0].icon).toBe('i-lucide-gavel');
    for (const c of types) expect(typeof c.icon).toBe('string');
  });

  it('gives an editor Drafts, last', async () => {
    auth = {
      isLoggedIn: true,
      hasPermission: (p: string) => p === 'records:edit',
    };
    const w = await mountLayout();
    const children = recordsGroup(w).children as any[];
    expect(children.length).toBe(LISTED.length + 2);
    expect(children.at(-1).to).toBe('/records/drafts');
    expect(children.at(-1).label).toBe('navigation.records.drafts');
  });

  it('still offers All records (and Drafts) when the record types cannot be fetched, without a toast', async () => {
    recordTypesFails = true;
    auth = { isLoggedIn: true, hasPermission: () => true };
    const w = await mountLayout();
    const children = recordsGroup(w).children as any[];
    expect(children.map((c) => c.to)).toEqual(['/records', '/records/drafts']);
    expect(toastAdd).not.toHaveBeenCalled();
  });

  it('starts open, and a closed group stays closed after a reload', async () => {
    let w = await mountLayout();
    const value = recordsGroup(w).value;
    expect(value).toBeTruthy();
    expect(primaryMenu(w).props('modelValue')).toContain(value);

    // The user closes the group.
    primaryMenu(w).vm.$emit('update:modelValue', []);
    await flushPromises();
    expect(primaryMenu(w).props('modelValue')).not.toContain(value);

    // Reload: a new app reading the same browser storage.
    w.unmount();
    wrapper = undefined;
    w = await mountLayout();
    expect(primaryMenu(w).props('modelValue')).not.toContain(value);

    // And opening it again is remembered too.
    primaryMenu(w).vm.$emit('update:modelValue', [value]);
    await flushPromises();
    w.unmount();
    wrapper = undefined;
    w = await mountLayout();
    expect(primaryMenu(w).props('modelValue')).toContain(value);
  });

  it('keeps the types reachable in the icon-only sidebar (popover menu)', async () => {
    sidebarCollapsed = true;
    const w = await mountLayout();
    const menu = primaryMenu(w);
    expect(menu.props('collapsed')).toBe(true);
    expect(menu.props('popover')).toBe(true);
    expect((recordsGroup(w).children as any[]).length).toBe(LISTED.length + 1);
  });

  it('highlights the Records row on a records page only while its entries are hidden', async () => {
    routePath = '/records/bylaw';
    let w = await mountLayout();
    // Group open in the full sidebar: the Bylaw entry shows where we are.
    expect(recordsGroup(w).active).toBe(false);

    // Group closed: the row itself is highlighted.
    primaryMenu(w).vm.$emit('update:modelValue', []);
    await flushPromises();
    expect(recordsGroup(w).active).toBe(true);
    w.unmount();
    wrapper = undefined;

    // Icon-only sidebar, group open: highlighted too.
    saved = {};
    w = await mountLayout();
    const { useAppStore } = await import('~/stores/app');
    useAppStore().sidebarCollapsed = true;
    await flushPromises();
    expect(recordsGroup(w).active).toBe(true);

    // Not on a records page: never.
    routePath = '/geography';
    w.unmount();
    wrapper = undefined;
    w = await mountLayout();
    primaryMenu(w).vm.$emit('update:modelValue', []);
    await flushPromises();
    expect(recordsGroup(w).active).toBe(false);
  });
});

// Check of 79114870 (2026-12-28): on a record's own page the router does not
// count /records/session as active (the record page is a sibling route, not a
// child), so nothing in the open group was highlighted.
describe('default layout sidebar: the entry of the current type', () => {
  const activeEntries = async () => {
    const w = await mountLayout();
    return (recordsGroup(w).children as any[])
      .filter((c) => c.active)
      .map((c) => c.to);
  };

  it.each([
    ['/records/session', {}],
    ['/records/session/', {}],
    ['/records/session/rec-1', {}],
    ['/records/session/rec-1/edit', {}],
    ['/records/session/rec-1/raw', {}],
    ['/records/session/new', {}],
    ['/records/new', { type: 'session' }],
  ])('%s %o highlights Session only', async (path, query) => {
    routePath = path;
    routeQuery = query as Record<string, string>;
    expect(await activeEntries()).toEqual(['/records/session']);
  });

  it.each([
    ['/records', {}],
    ['/records/new', {}],
    ['/records/sessions', {}],
    ['/records/drafts', {}],
    ['/geography', {}],
  ])('%s highlights no type entry', async (path, query) => {
    routePath = path;
    routeQuery = query as Record<string, string>;
    expect(await activeEntries()).toEqual([]);
  });

  it('a type called "drafts" or "new" never lights up on those pages', async () => {
    const extra = ['drafts', 'new'].map((key, i) => ({
      key,
      label: key,
      description: '',
      source: 'core',
      priority: 100 + i,
    }));
    RECORD_TYPES.push(...extra);
    auth = { isLoggedIn: true, hasPermission: () => true };
    try {
      for (const path of ['/records/drafts', '/records/new']) {
        routePath = path;
        const w = await mountLayout();
        const types = (recordsGroup(w).children as any[]).filter(
          (c) => c.label !== 'navigation.records.drafts'
        );
        expect(types.filter((c) => c.active)).toEqual([]);
        w.unmount();
        wrapper = undefined;
      }
    } finally {
      RECORD_TYPES.splice(RECORD_TYPES.length - extra.length);
    }
  });
});

// Check of 79114870: "Proclamation" was cut to "Proclamati…" at the default
// sidebar width. The entries under Records get less padding and a narrower
// indent, and carry their full name as a tooltip for whatever still does not
// fit (French "Tous les registres", a narrowed sidebar).
describe('default layout sidebar: long names under Records', () => {
  it('every entry carries its full name as a tooltip and the tighter padding', async () => {
    auth = { isLoggedIn: true, hasPermission: () => true };
    const w = await mountLayout();
    const children = recordsGroup(w).children as any[];
    expect(children.length).toBe(LISTED.length + 2);
    for (const c of children) {
      expect(c.title).toBe(c.label);
      expect(c.ui?.link).toBe('px-1.5');
    }
  });

  it('narrows the indent of the open group, but not of the icon-only popover', async () => {
    let w = await mountLayout();
    expect(recordsGroup(w).ui?.childList).toBe('ms-3');
    w.unmount();
    wrapper = undefined;

    sidebarCollapsed = true;
    w = await mountLayout();
    const { useAppStore } = await import('~/stores/app');
    useAppStore().sidebarCollapsed = true;
    await flushPromises();
    expect(recordsGroup(w).ui?.childList).toBeUndefined();
  });
});
