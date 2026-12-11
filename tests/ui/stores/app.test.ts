import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAppStore } from '~/stores/app';

// `sidebarOpen` drives the phone-width navigation drawer, which is modal. An
// open drawer the user cannot see (desktop width hides it) still makes the
// page inert and swallows the first click — the "Sign in does nothing" bug.
describe('App store — the navigation drawer never starts open', () => {
  // tests/ui/setup.ts replaces localStorage with bare mocks; back them with a
  // real map so what the store saves is what it later reads.
  let saved: Record<string, string>;
  beforeEach(() => {
    saved = {};
    vi.mocked(localStorage.getItem).mockImplementation(
      (k: string) => saved[k] ?? null
    );
    vi.mocked(localStorage.setItem).mockImplementation(
      (k: string, v: string) => {
        saved[k] = v;
      }
    );
    vi.mocked(localStorage.removeItem).mockImplementation((k: string) => {
      Reflect.deleteProperty(saved, k);
    });
    setActivePinia(createPinia());
  });

  it('is closed on a first visit', () => {
    expect(useAppStore().sidebarOpen).toBe(false);
  });

  it('is closed even when an older build saved it open', () => {
    localStorage.setItem(
      'civic_app_state',
      JSON.stringify({
        sidebarOpen: true,
        sidebarCollapsed: true,
        theme: 'dark',
      })
    );
    const store = useAppStore();
    expect(store.sidebarOpen).toBe(false);
    // The preferences that ARE meant to persist still do.
    expect(store.sidebarCollapsed).toBe(true);
    expect(store.theme).toBe('dark');
  });

  it('does not save the drawer state', () => {
    const store = useAppStore();
    store.setSidebarOpen(true);
    store.setSidebarCollapsed(true);
    const state = JSON.parse(localStorage.getItem('civic_app_state') ?? '{}');
    expect(state).not.toHaveProperty('sidebarOpen');
    expect(state.sidebarCollapsed).toBe(true);
  });

  it('is closed after sign-out clears the app state', () => {
    const store = useAppStore();
    store.setSidebarOpen(true);
    store.clearAppState();
    expect(store.sidebarOpen).toBe(false);
  });
});
