import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('~/components/SystemFooter.vue', () => ({
  default: { name: 'SystemFooter', template: '<footer />' },
}));

const civicApiMock = vi.fn();
(global as any).useNuxtApp = vi.fn(() => ({ $civicApi: civicApiMock }));
(global as any).useRoute = vi.fn(() => ({ params: { username: 'jo' } }));

let currentUser = { username: 'jo', id: 1 };
let canManage = false;
(global as any).useAuthStore = vi.fn(() => ({
  currentUser,
  hasPermission: (p: string) => (p === 'users:manage' ? canManage : false),
}));
const toastAdd = vi.fn();
(global as any).useToast = vi.fn(() => ({ add: toastAdd }));
const navigateTo = vi.fn();
(global as any).navigateTo = navigateTo;
(global as any).definePageMeta = vi.fn();
(global as any).useRecordUtils = vi.fn(() => ({
  formatDate: (d: string) => `date(${d})`,
}));

import UserView from '~/pages/settings/users/[username]/index.vue';

const stubs = {
  UDashboardPanel: {
    template: '<div><slot name="header" /><slot name="body" /></div>',
  },
  UDashboardNavbar: {
    props: ['title'],
    template: '<div>{{ title }}<slot name="right" /></div>',
  },
  UBreadcrumb: {
    props: ['items'],
    template:
      '<nav><a v-for="i in items" :key="i.label" class="crumb" :href="i.to">{{ i.label }}</a></nav>',
  },
  UCard: { template: '<div><slot name="header" /><slot /></div>' },
  UAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}</div>',
  },
  UBadge: { template: '<span><slot /></span>' },
  UIcon: true,
  UserAvatar: true,
  HeaderActions: { props: ['actions'], template: '<div />' },
};
const mountView = async () => {
  const w = mount(UserView, { global: { stubs } });
  await flushPromises();
  return w;
};

beforeEach(() => {
  currentUser = { username: 'jo', id: 1 };
  canManage = false;
  toastAdd.mockReset();
  navigateTo.mockReset();
  civicApiMock.mockReset();
  civicApiMock.mockResolvedValue({
    success: true,
    data: {
      user: {
        id: 1,
        username: 'jo',
        name: 'Jo Bloggs',
        role: 'clerk',
        created_at: '2026-01-02T00:00:00Z',
      },
    },
  });
});

describe('user detail page', () => {
  // Someone else's page used to bounce to Settings without a word, while
  // the sibling configuration page showed a message.
  it('tells a user without access why they were sent back', async () => {
    currentUser = { username: 'someone-else', id: 9 };
    await mountView();
    expect(navigateTo).toHaveBeenCalledWith('/settings');
    expect(toastAdd).toHaveBeenCalledTimes(1);
    expect(civicApiMock).not.toHaveBeenCalled();
  });

  it('shows your own page without the users permission', async () => {
    const w = await mountView();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(w.text()).toContain('Jo Bloggs');
  });

  // On your own page the breadcrumb linked to the user list, which only
  // user managers can open.
  it('does not link to the user list for someone who cannot open it', async () => {
    const w = await mountView();
    const crumb = w
      .findAll('.crumb')
      .find((c) => c.text() === 'settings.users.title')!;
    expect(crumb.attributes('href')).toBeUndefined();
  });

  it('links to the user list for a user manager', async () => {
    canManage = true;
    const w = await mountView();
    const crumb = w
      .findAll('.crumb')
      .find((c) => c.text() === 'settings.users.title')!;
    expect(crumb.attributes('href')).toBe('/settings/users');
  });

  it('formats dates in the site language and labels a missing one', async () => {
    const w = await mountView();
    expect(w.text()).toContain('date(2026-01-02T00:00:00Z)');
    expect(w.text()).toContain('settings.users.unknown'); // no updated_at
  });

  it('carries no hard-coded English labels', () => {
    const src = readFileSync(
      resolve(
        __dirname,
        '../../../modules/ui/app/pages/settings/users/[username]/index.vue'
      ),
      'utf8'
    );
    for (const word of [
      'View user information and details',
      '>Full Name<',
      '>Last Updated<',
      "'Back to Users'",
      'No email provided',
      'toLocaleDateString',
    ]) {
      expect(src.includes(word), word).toBe(false);
    }
  });
});
