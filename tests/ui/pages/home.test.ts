import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { reactive, ref } from 'vue';

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

// The page watches the auth store (it reloads when someone signs in), so the
// stand-in has to be reactive, not the plain object the shared setup provides.
const auth = reactive({
  isAuthenticated: false,
  currentUser: null as null | { role: string },
});
(global as any).useAuthStore = vi.fn(() => auth);
(global as any).useRuntimeConfig = vi.fn(() => ({
  public: { appVersion: '0.0.0-test' },
}));
(global as any).useSearchSuggestions = vi.fn(() => ({
  words: ref([]),
  titles: ref([]),
  isLoading: ref(false),
  fetchSuggestions: vi.fn(),
  clearSuggestions: vi.fn(),
}));

type Listed = { id: string; title: string; type: string; status: string };

/**
 * A stand-in for the API, reduced to the one rule this page depends on (the
 * rule itself is pinned by tests/api/records-list-public-only.test.ts): a
 * caller who may see unpublished records is sent every status, unless the
 * request asks for public records only.
 *
 * Which statuses are public is configuration, so this instance is given a set
 * no client could guess: a custom status that IS public, and `archived` —
 * public on a default instance — that is not. A page carrying its own list of
 * "public" status names gets this instance wrong in both directions.
 */
const PUBLIC_ON_THIS_INSTANCE = ['published', 'in_force'];
let corpus: Listed[] = [];

const civicApiMock = vi.fn(async (url: string) => {
  const { pathname, searchParams } = new URL(url, 'http://api.test');
  if (pathname === '/api/v1/info') {
    return { success: true, data: { organization: { name: 'Testville' } } };
  }
  if (pathname === '/api/v1/records') {
    const callerSeesUnpublished = auth.isAuthenticated;
    const publicOnly =
      searchParams.get('public') === 'true' || !callerSeesUnpublished;
    const visible = corpus.filter(
      (r) => !publicOnly || PUBLIC_ON_THIS_INSTANCE.includes(r.status)
    );
    const limit = Number(searchParams.get('limit') ?? 50);
    return { success: true, data: { records: visible.slice(0, limit) } };
  }
  throw new Error(`unexpected request: ${url}`);
});
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));

import Home from '~/pages/index.vue';

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: { template: '<div><slot name="title" /></div>' },
  UCard: { template: '<div><slot /></div>' },
};

const record = (id: string, status: string): Listed => ({
  id,
  title: `${id} (${status})`,
  type: 'bylaw',
  status,
});

// Newest first, as the API lists them: the newest two are not public.
const MIXED = [
  record('noise-rewrite', 'draft'),
  record('old-parking', 'archived'),
  record('zoning-amendment', 'in_force'),
  record('budget-2026', 'published'),
  record('tree-policy', 'pending_review'),
];
const PUBLIC_TITLES = [
  'zoning-amendment (in_force)',
  'budget-2026 (published)',
];

const wrappers: VueWrapper[] = [];
const mountHome = async () => {
  const wrapper = mount(Home, { global: { stubs } });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
};

const signIn = (role: string) => {
  auth.isAuthenticated = true;
  auth.currentUser = { role };
};

/** The records under the "Latest Public Records" heading, in order. */
const listedTitles = (wrapper: VueWrapper) =>
  wrapper.findAll('h4').map((h) => h.text());

/** Query of every request the page made for the records list. */
const recordsRequests = () =>
  civicApiMock.mock.calls
    .map(([url]) => new URL(url, 'http://api.test'))
    .filter((u) => u.pathname === '/api/v1/records')
    .map((u) => Object.fromEntries(u.searchParams));

beforeEach(() => {
  auth.isAuthenticated = false;
  auth.currentUser = null;
  corpus = MIXED;
});

afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount());
});

// Browser pass of 2026-12-28: signed in as a clerk, "Latest Public Records"
// listed drafts. Signed out it did not. The page asked for `/records?limit=5`,
// which the API answers with everything the CALLER may see.
describe('home page — "Latest Public Records"', () => {
  it.each(['clerk', 'admin'])(
    'lists no unpublished record for a signed-in %s',
    async (role) => {
      signIn(role);
      const wrapper = await mountHome();

      expect(wrapper.text()).toContain('home.latestPublicRecords');
      expect(listedTitles(wrapper)).toEqual(PUBLIC_TITLES);
    }
  );

  it('lists the same records signed in as signed out', async () => {
    const guest = listedTitles(await mountHome());

    signIn('clerk');
    const clerk = listedTitles(await mountHome());

    expect(guest).toEqual(PUBLIC_TITLES);
    expect(clerk).toEqual(guest);
  });

  it('asks the API for public records instead of naming statuses itself', async () => {
    signIn('clerk');
    await mountHome();

    expect(recordsRequests()).toHaveLength(1);
    const [query] = recordsRequests();
    expect(query).toMatchObject({ limit: '5', public: 'true' });
    expect(query).not.toHaveProperty('status');
  });

  it('still asks for public records when it reloads after a sign-in', async () => {
    const wrapper = await mountHome();
    expect(listedTitles(wrapper)).toEqual(PUBLIC_TITLES);

    signIn('clerk');
    await flushPromises();

    // The reload happened (otherwise this would prove nothing)...
    expect(recordsRequests()).toHaveLength(2);
    // ...and it did not bring the drafts in.
    expect(recordsRequests()[1]).toMatchObject({ public: 'true' });
    expect(listedTitles(wrapper)).toEqual(PUBLIC_TITLES);
  });

  it('drops the section when the only records are unpublished ones', async () => {
    corpus = [record('noise-rewrite', 'draft'), record('tree-policy', 'draft')];
    signIn('clerk');
    const wrapper = await mountHome();

    expect(listedTitles(wrapper)).toEqual([]);
    expect(wrapper.text()).not.toContain('home.latestPublicRecords');
    // The rest of the page is there: this is not a blank or failed render.
    expect(wrapper.text()).toContain('home.aboutEnvironment');
  });
});
