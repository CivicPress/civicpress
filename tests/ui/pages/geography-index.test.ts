import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';

// The page imports useRouter from 'vue-router' and useAuthStore from
// '~/stores/auth' (not the Nuxt globals), so mock those modules. SystemFooter
// is imported too.
const { router, store } = vi.hoisted(() => ({
  router: { push: vi.fn() },
  store: {
    isLoggedIn: false,
    hasPermission: vi.fn((_permission: string) => false),
  },
}));
vi.mock('vue-router', () => ({ useRouter: () => router }));
vi.mock('~/stores/auth', () => ({ useAuthStore: () => store }));
vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

import GeographyIndex from '~/pages/geography/index.vue';

const geographyFile = (overrides: Record<string, unknown> = {}) => ({
  id: 'geo-1',
  name: 'Residential Zones',
  type: 'geojson',
  category: 'zone',
  description: 'Zoning map of the residential sector',
  srid: 4326,
  bounds: { minLon: -73.6, minLat: 45.4, maxLon: -73.5, maxLat: 45.5 },
  metadata: {},
  file_path: 'geography/geojson/zone/residential-zones.md',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

// Stands in for GET /api/v1/geography: like the real endpoint it filters by
// `category` / `type`, then pages, and `total` counts what matched the filters.
let serverFiles: ReturnType<typeof geographyFile>[] = [];
const listFromServer = async (url: string) => {
  const params = new URLSearchParams(url.split('?')[1] ?? '');
  const category = params.get('category');
  const type = params.get('type');
  const page = Number(params.get('page') ?? 1);
  const limit = Number(params.get('limit') ?? 10);
  const matching = serverFiles.filter(
    (file) =>
      (!category || file.category === category) && (!type || file.type === type)
  );
  return {
    success: true,
    data: {
      files: matching.slice((page - 1) * limit, page * limit),
      total: matching.length,
    },
  };
};

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: {
    template:
      '<div><slot name="title" /><slot name="description" /><slot name="right" /></div>',
  },
  UBreadcrumb: { props: ['items'], template: '<nav />' },
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}<slot name="actions" /></div>',
  },
  UBadge: { template: '<span class="badge"><slot /></span>' },
  // `emits` is declared so a click reaches the page's handler exactly once.
  UButton: {
    emits: ['click'],
    template: '<button @click="$emit(\'click\')"><slot /></button>',
  },
  UIcon: true,
  UInput: true,
  USelectMenu: { props: ['modelValue', 'items'], template: '<div />' },
  UPagination: { template: '<div class="pagination" />' },
};

const mountPage = async () => {
  const wrapper = mount(GeographyIndex, { global: { stubs } });
  await flushPromises();
  return wrapper;
};

type Page = Awaited<ReturnType<typeof mountPage>>;
const button = (wrapper: Page, label: string) =>
  wrapper.findAll('button').find((b) => b.text() === label);

const signIn = (permissions: string[]) => {
  store.isLoggedIn = true;
  store.hasPermission.mockImplementation((permission: string) =>
    permissions.includes(permission)
  );
};

beforeEach(() => {
  serverFiles = [];
  router.push.mockReset();
  store.isLoggedIn = false;
  store.hasPermission.mockReset();
  store.hasPermission.mockReturnValue(false);
  civicApiMock.mockReset();
  civicApiMock.mockImplementation(listFromServer);
});

describe('geography list page: nothing to show', () => {
  describe('no geography files exist and nothing is filtered', () => {
    it.each([
      ['a guest', () => {}],
      ['a signed-in user who may not manage geography', () => signIn([])],
    ])('tells %s there are no files yet', async (_who, arrange) => {
      arrange();
      const wrapper = await mountPage();
      const text = wrapper.text();

      // The bug: this said "No geography files match your filters" and
      // offered "Clear all filters", with no filter set.
      expect(text).not.toContain('messages.noGeographyMatch');
      expect(button(wrapper, 'messages.clearAllFilters')).toBeUndefined();

      expect(text).toContain('geography.empty.title');
      expect(text).toContain('geography.empty.description');

      // Nothing about adding one for someone who cannot.
      expect(text).not.toContain('geography.empty.howToAdd');
      expect(button(wrapper, 'messages.createGeographyFile')).toBeUndefined();
      expect(button(wrapper, 'geography.createGeography')).toBeUndefined();
    });

    it('tells someone who may add a file how to add the first one', async () => {
      signIn(['geography:manage']);
      const wrapper = await mountPage();
      const text = wrapper.text();

      expect(text).not.toContain('messages.noGeographyMatch');
      expect(button(wrapper, 'messages.clearAllFilters')).toBeUndefined();

      expect(text).toContain('geography.empty.title');
      expect(text).toContain('geography.empty.howToAdd');

      const create = button(wrapper, 'messages.createGeographyFile');
      expect(create).toBeDefined();
      await create!.trigger('click');
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(router.push).toHaveBeenCalledWith('/geography/create');
    });
  });

  describe('a search or filter is active', () => {
    const expectNoMatch = (wrapper: Page) => {
      const text = wrapper.text();
      expect(text).toContain('messages.noGeographyMatch');
      expect(text).toContain('messages.noGeographyMatchHelp');
      expect(button(wrapper, 'messages.clearAllFilters')).toBeDefined();
      expect(text).not.toContain('geography.empty.title');
      expect(text).not.toContain('geography.empty.howToAdd');
    };

    it('keeps the "no match" message when a search matches nothing', async () => {
      serverFiles = [geographyFile()];
      const wrapper = await mountPage();
      expect(wrapper.text()).toContain('Residential Zones');

      (wrapper.vm as any).searchQuery = 'harbour';
      await nextTick();

      expectNoMatch(wrapper);
    });

    it('keeps the "no match" message when a category has no files', async () => {
      serverFiles = [geographyFile({ category: 'zone' })];
      const wrapper = await mountPage();

      (wrapper.vm as any).selectedCategory = 'boundary';
      (wrapper.vm as any).applyFilters();
      await flushPromises();

      // The server counted zero for this category, yet files do exist.
      expect(civicApiMock).toHaveBeenLastCalledWith(
        '/api/v1/geography?page=1&limit=12&category=boundary'
      );
      expect((wrapper.vm as any).totalFiles).toBe(0);
      expectNoMatch(wrapper);
    });

    it('keeps the "no match" message for a type filter, even with no files at all', async () => {
      signIn(['geography:manage']);
      const wrapper = await mountPage();

      (wrapper.vm as any).selectedType = 'geojson';
      (wrapper.vm as any).applyFilters();
      await flushPromises();

      expect(civicApiMock).toHaveBeenLastCalledWith(
        '/api/v1/geography?page=1&limit=12&type=geojson'
      );
      expectNoMatch(wrapper);
    });

    it('goes back to "no files yet" once the filters are cleared', async () => {
      const wrapper = await mountPage();
      (wrapper.vm as any).searchQuery = 'harbour';
      await nextTick();
      expectNoMatch(wrapper);

      await button(wrapper, 'messages.clearAllFilters')!.trigger('click');
      await flushPromises();

      expect((wrapper.vm as any).searchQuery).toBe('');
      expect(wrapper.text()).toContain('geography.empty.title');
      expect(wrapper.text()).not.toContain('messages.noGeographyMatch');
      expect(button(wrapper, 'messages.clearAllFilters')).toBeUndefined();
    });
  });

  it('does not claim there are no files when the server counts some', async () => {
    // An unfiltered page past the end of the list: empty, but files exist.
    // "Clear all filters" is the way back to page 1, so it has to stay.
    civicApiMock.mockReset();
    civicApiMock.mockResolvedValue({
      success: true,
      data: { files: [], total: 13 },
    });
    const wrapper = await mountPage();

    expect(wrapper.text()).not.toContain('geography.empty.title');
    expect(button(wrapper, 'messages.clearAllFilters')).toBeDefined();
  });

  it('shows the files, and no empty state, when there are some', async () => {
    serverFiles = [geographyFile()];
    const wrapper = await mountPage();
    const text = wrapper.text();

    expect(civicApiMock).toHaveBeenCalledWith(
      '/api/v1/geography?page=1&limit=12'
    );
    expect(text).toContain('Residential Zones');
    expect(text).not.toContain('geography.empty.title');
    expect(text).not.toContain('messages.noGeographyMatch');
  });
});
