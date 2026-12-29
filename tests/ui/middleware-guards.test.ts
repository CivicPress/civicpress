import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
// Defer importing middleware until after globals are stubbed
import { useAuthStore } from '../../modules/ui/app/stores/auth';

// Minimal shims for Nuxt composables used in middleware
const toastAdd = vi.fn();
vi.stubGlobal('useToast', () => ({ add: toastAdd }));
// The guards share one helper (auto-imported by Nuxt from utils/).
import { denyAccess } from '../../modules/ui/app/utils/denyAccess';
vi.stubGlobal('denyAccess', denyAccess);
// The app's translator, switchable per test.
let translations: Record<string, string> = {};
const withTranslator = () => ({
  $i18n: { t: (key: string) => translations[key] ?? key },
});
vi.stubGlobal('useNuxtApp', withTranslator);
vi.stubGlobal('navigateTo', (path: string) => path);
// Ensure shim is present before dynamic imports use it
// @ts-ignore
globalThis.defineNuxtRouteMiddleware = (fn: any) => fn;
// Expose useAuthStore globally to satisfy middleware auto-import in tests
// @ts-ignore
globalThis.useAuthStore = useAuthStore;

describe('Route middleware guards', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // One test takes the translator away; the next one, in whatever order
    // `--sequence.shuffle` picks, gets it back.
    translations = {};
    vi.stubGlobal('useNuxtApp', withTranslator);
  });

  it('require-users-manage redirects when missing permission', async () => {
    const auth = useAuthStore();
    (auth as any).user = {
      id: 1,
      username: 'viewer',
      email: 'v@example.com',
      name: 'Viewer',
      role: 'public',
      permissions: ['records:view'],
    };
    const usersMod =
      await import('../../modules/ui/app/middleware/requireUsersManage');
    const requireUsersManage = usersMod.default as any;
    const res = requireUsersManage({} as any, {} as any);
    expect(res).toBe('/settings');
  });

  it('require-users-manage allows when permission present', async () => {
    const auth = useAuthStore();
    (auth as any).user = {
      id: 1,
      username: 'admin',
      email: 'a@example.com',
      name: 'Admin',
      role: 'admin',
      permissions: ['users:manage'],
    };
    const usersMod =
      await import('../../modules/ui/app/middleware/requireUsersManage');
    const requireUsersManage = usersMod.default as any;
    const res = requireUsersManage({} as any, {} as any);
    expect(res).toBeUndefined();
  });

  it('require-config-manage redirects when missing permission', async () => {
    const auth = useAuthStore();
    (auth as any).user = {
      id: 1,
      username: 'viewer',
      email: 'v@example.com',
      name: 'Viewer',
      role: 'public',
      permissions: ['records:view'],
    };
    const cfgMod =
      await import('../../modules/ui/app/middleware/requireConfigManage');
    const requireConfigManage = cfgMod.default as any;
    const res = requireConfigManage({} as any, {} as any);
    expect(res).toBe('/settings');
  });

  it('require-config-manage allows when permission present', async () => {
    const auth = useAuthStore();
    (auth as any).user = {
      id: 1,
      username: 'admin',
      email: 'a@example.com',
      name: 'Admin',
      role: 'admin',
      permissions: ['config:manage'],
    };
    const cfgMod =
      await import('../../modules/ui/app/middleware/requireConfigManage');
    const requireConfigManage = cfgMod.default as any;
    const res = requireConfigManage({} as any, {} as any);
    expect(res).toBeUndefined();
  });

  const asUser = (permissions: string[]) => {
    const auth = useAuthStore();
    (auth as any).user = {
      id: 1,
      username: 'someone',
      email: 's@example.com',
      name: 'Someone',
      role: 'clerk',
      permissions,
    };
  };

  // A guest could open the geography create form and fill it in, to be
  // refused only on submit.
  it('require-geography-manage sends people without the permission back to the list', async () => {
    asUser(['records:view']);
    const mod =
      await import('../../modules/ui/app/middleware/requireGeographyManage');
    expect((mod.default as any)({}, {})).toBe('/geography');

    asUser(['geography:manage']);
    expect((mod.default as any)({}, {})).toBeUndefined();
  });

  it('says why in the site language, not hard-coded English', async () => {
    translations = {
      'guards.noAccess.title': 'Accès refusé',
      'guards.noAccess.description': 'Votre compte n’a pas accès à cette page.',
    };
    toastAdd.mockClear();
    asUser([]);
    const mod = await import('../../modules/ui/app/middleware/requireAdmin');
    (mod.default as any)({}, {});
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Accès refusé',
        description: 'Votre compte n’a pas accès à cette page.',
      })
    );
    translations = {};
  });

  // Notifications said "manage users", activity said "manage configuration":
  // no guard names a task any more, so none can name the wrong one.
  it('uses one message for every permission guard', async () => {
    asUser([]);
    const seen = new Set<string>();
    for (const name of [
      'requireAdmin',
      'requireBroadcastBox',
      'requireConfigManage',
      'requireUsersManage',
      'requireGeographyManage',
    ]) {
      toastAdd.mockClear();
      const mod = await import(`../../modules/ui/app/middleware/${name}.ts`);
      (mod.default as any)({}, {});
      expect(toastAdd).toHaveBeenCalledTimes(1);
      seen.add(toastAdd.mock.calls[0][0].description);
    }
    expect([...seen]).toEqual([
      'Your account does not have access to this page.',
    ]);
  });

  it('still shows an English message when the translator is unavailable', async () => {
    vi.stubGlobal('useNuxtApp', () => {
      throw new Error('no app');
    });
    toastAdd.mockClear();
    const mod = await import('../../modules/ui/app/middleware/requireAuth');
    expect((mod.default as any)({}, {})).toBe('/auth/login');
    expect(toastAdd.mock.calls[0][0].title).toBe('Sign-in required');
  });
});
