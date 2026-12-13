import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));
vi.mock('~/components/storage/FileBrowser.vue', () => ({
  default: { name: 'FileBrowser', template: '<div />' },
}));
vi.mock('~/components/storage/FileUpload.vue', () => ({
  default: { name: 'FileUpload', template: '<div />' },
}));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ user: { username: 'u' }, hasPermission: () => true }),
}));

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
(global as any).useToast = vi.fn(() => ({ add: vi.fn() }));
(global as any).definePageMeta = vi.fn();

import StoragePage from '~/pages/settings/storage/index.vue';

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: { template: '<div><slot name="title" /></div>' },
  UBreadcrumb: { template: '<nav />' },
  UCard: { template: '<div class="card"><slot /></div>' },
  UAlert: {
    props: ['title', 'description'],
    template: '<div class="alert">{{ title }} {{ description }}</div>',
  },
  UButton: { template: '<button><slot /></button>' },
  UModal: { template: '<div />' },
  UIcon: true,
};
const mountPage = () => mount(StoragePage, { global: { stubs } });

beforeEach(() => {
  civicApiMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A refused request used to render as "0 files / 0 B / 0 folders": an
// account without access was told storage was empty.
describe('storage settings page — when the folder list cannot be read', () => {
  it('says the account has no access after a 403, and shows no totals', async () => {
    civicApiMock.mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 })
    );
    const w = mountPage();
    await flushPromises();
    const problem = w.find('[data-testid="storage-load-problem"]');
    expect(problem.exists()).toBe(true);
    expect(problem.text()).toContain('settings.storage.noAccessTitle');
    expect(w.text()).not.toContain('settings.storage.totalFiles');
  });

  it('says loading failed for any other error, not "no access"', async () => {
    civicApiMock.mockRejectedValue(
      Object.assign(new Error('boom'), { status: 500 })
    );
    const w = mountPage();
    await flushPromises();
    const problem = w.find('[data-testid="storage-load-problem"]');
    expect(problem.text()).toContain('settings.storage.loadFailedTitle');
    expect(problem.text()).not.toContain('noAccess');
  });

  it('shows the folders and totals, and no warning, when it loads', async () => {
    civicApiMock.mockImplementation((url: string) =>
      url === '/api/v1/storage/config'
        ? Promise.resolve({
            success: true,
            data: { config: { folders: { public: { access: 'public' } } } },
          })
        : Promise.resolve({ success: true, data: { files: [{ size: 2048 }] } })
    );
    const w = mountPage();
    await flushPromises();
    expect(w.find('[data-testid="storage-load-problem"]').exists()).toBe(false);
    expect(w.text()).toContain('settings.storage.totalFiles');
    expect(w.text()).toContain('2 KB');
  });
});
