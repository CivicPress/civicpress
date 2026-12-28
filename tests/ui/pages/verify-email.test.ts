import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const verifyEmailChange = vi.fn();
let loggedIn = false;
(global as any).definePageMeta = vi.fn();
(global as any).useRoute = vi.fn(() => ({ query: { token: 'bad' } }));
(global as any).useToast = vi.fn(() => ({ add: vi.fn() }));
(global as any).useSecurity = vi.fn(() => ({ verifyEmailChange }));
(global as any).useAuth = vi.fn(() => ({ refreshUser: vi.fn() }));
(global as any).useAuthStore = vi.fn(() => ({
  get isLoggedIn() {
    return loggedIn;
  },
}));
(global as any).navigateTo = vi.fn();

import VerifyEmail from '~/pages/auth/verify-email.vue';

const stubs = {
  UIcon: true,
  UButton: {
    props: ['to'],
    template: '<a :href="to"><slot /></a>',
  },
};
const mountPage = async () => {
  const w = mount(VerifyEmail, { global: { stubs } });
  await flushPromises();
  return w;
};

beforeEach(() => {
  verifyEmailChange.mockReset();
  loggedIn = false;
});

describe('verify-email page — a link that does not work', () => {
  // The page showed "Verification failed" as the heading and again as the
  // detail line.
  it('does not repeat the heading as the detail', async () => {
    verifyEmailChange.mockResolvedValue({
      success: false,
      message: 'auth.verificationFailed',
    });
    const w = await mountPage();
    expect(w.text()).toContain('auth.verificationFailed');
    expect(w.find('[data-testid="verify-failure-detail"]').exists()).toBe(
      false
    );
  });

  it('keeps a detail that says something more', async () => {
    verifyEmailChange.mockResolvedValue({
      success: false,
      message: 'This link has expired',
    });
    const w = await mountPage();
    expect(w.find('[data-testid="verify-failure-detail"]').text()).toBe(
      'This link has expired'
    );
  });

  // The API's refusal is thrown as a plain object; the page used to fall
  // back to a second "verification failed".
  it('explains a refused link instead of repeating that it failed', async () => {
    verifyEmailChange.mockRejectedValue({ status: 400, message: 'nope' });
    const w = await mountPage();
    expect(w.find('[data-testid="verify-failure-detail"]').text()).toBe(
      'messages.verifyEmailLinkBad'
    );
  });

  // "Back to profile" led a signed-out visitor to a page they cannot open.
  it('sends a signed-out visitor to sign in, not to a profile', async () => {
    verifyEmailChange.mockResolvedValue({ success: false, message: 'x' });
    const w = await mountPage();
    const back = w.find('[data-testid="verify-back"]');
    expect(back.attributes('href')).toBe('/auth/login');
    expect(back.text()).toBe('auth.backToLogin');
  });

  it('keeps "back to profile" for someone signed in', async () => {
    loggedIn = true;
    verifyEmailChange.mockResolvedValue({ success: false, message: 'x' });
    const w = await mountPage();
    expect(w.find('[data-testid="verify-back"]').attributes('href')).toBe(
      '/settings/profile'
    );
  });
});
