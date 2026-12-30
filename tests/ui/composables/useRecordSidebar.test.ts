import { describe, it, expect, vi, beforeEach } from 'vitest';
import { nextTick, reactive } from 'vue';
import { flushPromises } from '@vue/test-utils';

// useRecordSidebar imports these four by path (they are not auto-import
// globals), so they are replaced at the module. Only the Raw YAML request is
// under test here.
const { authStore, runtime } = vi.hoisted(() => ({
  authStore: { token: null as string | null },
  runtime: { civicApiUrl: '' },
}));
vi.mock('~/stores/auth', () => ({ useAuthStore: () => authStore }));
vi.mock('~/composables/useRecordTypes', () => ({
  useRecordTypes: () => ({
    getRecordTypeOptions: () => [],
    fetchRecordTypes: vi.fn(),
  }),
}));
vi.mock('~/composables/useRecordStatuses', () => ({
  useRecordStatuses: () => ({
    recordStatusOptions: () => [],
    fetchRecordStatuses: vi.fn(),
  }),
}));
vi.mock('~/composables/useTemplates', () => ({
  useTemplates: () => ({
    getTemplateOptions: async () => [],
    fetchTemplate: vi.fn(),
    previewTemplate: vi.fn(),
    loading: { value: false },
  }),
}));

import {
  useRecordSidebar,
  type RecordSidebarEmit,
} from '~/composables/useRecordSidebar';

vi.stubGlobal('useRuntimeConfig', () => ({
  public: { civicApiUrl: runtime.civicApiUrl },
}));

/**
 * The visitor's browser, on a machine that is not the server. The site is
 * served through its proxy, so the only API that browser can reach is the one
 * behind the origin the page came from. `localhost` there is the visitor's own
 * computer, where nothing answers: Chrome reports that as exactly
 * `TypeError: Failed to fetch`.
 */
const PAGE_URL = 'https://civic.example.test/records/bylaw/my-draft/edit';
const YAML = 'title: My draft\ntype: bylaw\nstatus: draft';

const yamlResponse = () => ({
  ok: true,
  statusText: 'OK',
  text: async () => `${YAML}\n`,
});

const fetchFromAnotherMachine = async (url: string) => {
  if (new URL(url, PAGE_URL).origin !== new URL(PAGE_URL).origin) {
    throw new TypeError('Failed to fetch');
  }
  return yamlResponse();
};

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function makeSidebar() {
  return useRecordSidebar({
    props: reactive({
      recordId: 'my-draft',
      recordType: 'bylaw',
      status: 'draft',
      isEditing: true,
    }),
    emit: vi.fn() as unknown as RecordSidebarEmit,
    t: (key: string) => key,
  });
}

beforeEach(() => {
  runtime.civicApiUrl = '';
  authStore.token = 'tok-1';
  fetchMock.mockReset();
  fetchMock.mockImplementation(fetchFromAnotherMachine);
});

// civicApiUrl is '' when the UI is served same-origin through its proxy
// (CIVIC_API_CLIENT_BASE=''). The composable used to turn that into
// http://localhost:3000, which is the visitor's own machine everywhere except
// on the server itself, so the panel read "Error: Failed to fetch".
describe('useRecordSidebar — Raw YAML request', () => {
  it('asks the origin that served the page when civicApiUrl is empty, with the bearer token', async () => {
    const sidebar = makeSidebar();

    await sidebar.fetchFrontmatterYaml();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/records/my-draft/frontmatter',
      { headers: { Accept: 'text/yaml', Authorization: 'Bearer tok-1' } }
    );
  });

  it('shows the YAML, not "Error: Failed to fetch", when Raw YAML is opened from another machine', async () => {
    const sidebar = makeSidebar();
    expect(fetchMock).not.toHaveBeenCalled();

    // What the accordion's v-model does when the section is opened.
    sidebar.openSections.value = [...sidebar.openSections.value, 'raw-yaml'];
    await nextTick();
    await flushPromises();

    expect(sidebar.rawYaml.value).toBe(YAML);
    expect(sidebar.yamlError.value).toBeNull();
    expect(sidebar.yamlLoading.value).toBe(false);
  });

  it('still uses an API address that is configured', async () => {
    runtime.civicApiUrl = 'http://api.test';
    fetchMock.mockImplementation(async () => yamlResponse());
    const sidebar = makeSidebar();

    await sidebar.fetchFrontmatterYaml();

    expect(fetchMock).toHaveBeenCalledWith(
      'http://api.test/api/v1/records/my-draft/frontmatter',
      { headers: { Accept: 'text/yaml', Authorization: 'Bearer tok-1' } }
    );
    expect(sidebar.rawYaml.value).toBe(YAML);
  });
});
