import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
(global as any).useAuthStore = vi.fn(() => ({
  hasPermission: () => true,
  isInitialized: true,
}));
(global as any).definePageMeta = vi.fn();
(global as any).navigateTo = vi.fn();

import Activity from '~/pages/settings/activity.vue';

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: { template: '<div><slot name="title" /></div>' },
  UBreadcrumb: true,
  UCard: { template: '<div><slot name="header" /><slot /></div>' },
  USelect: true,
  UInput: true,
  UButton: { template: '<button><slot /></button>' },
  UBadge: { template: '<span class="badge"><slot /></span>' },
  UAlert: true,
  UIcon: true,
};

const entry = (outcome: string) => ({
  id: outcome,
  timestamp: '2026-12-12T15:28:22.000Z',
  source: 'api',
  actor: { username: 'jo' },
  action: 'api_access',
  target: null,
  outcome,
  message: '',
});

const mountPage = async (outcomes: string[]) => {
  civicApiMock.mockResolvedValue({
    success: true,
    data: { entries: outcomes.map(entry), total: outcomes.length },
  });
  const w = mount(Activity, { global: { stubs } });
  await flushPromises();
  return w;
};

beforeEach(() => civicApiMock.mockReset());

describe('activity log page', () => {
  // The badge showed the raw server word ("success") in every language.
  it('labels the outcome through the translations, and keeps an unknown one', async () => {
    const w = await mountPage(['success', 'failure', 'odd']);
    expect(w.findAll('.badge').map((b) => b.text())).toEqual([
      'settings.activity.success',
      'settings.activity.failure',
      'odd',
    ]);
  });

  // Times were `toLocaleString()` with no language: US format in French.
  it('formats the time for the site language, not the browser default', async () => {
    const spy = vi.spyOn(Date.prototype, 'toLocaleString');
    await mountPage(['success']);
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ dateStyle: 'medium', timeStyle: 'medium' })
    );
    spy.mockRestore();
  });

  it('lets the filters wrap instead of overflowing a narrow card', async () => {
    const w = await mountPage([]);
    expect(w.find('[data-testid="activity-filters"]').classes()).toContain(
      'flex-wrap'
    );
  });
});
