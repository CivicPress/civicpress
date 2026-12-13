/**
 * What every route guard does when it turns someone away: one translated
 * message, then a redirect.
 *
 * The guards used to carry their own English text, so a French reader got
 * "Access denied", and some described the wrong thing (the notifications
 * page said "manage users"). The message now says only what is true for all
 * of them: this account cannot open the page.
 */
type DenyReason = 'signInRequired' | 'noAccess';

const FALLBACK: Record<DenyReason, { title: string; description: string }> = {
  signInRequired: {
    title: 'Sign-in required',
    description: 'Please log in to open this page.',
  },
  noAccess: {
    title: 'Access denied',
    description: 'Your account does not have access to this page.',
  },
};

export function denyAccess(reason: DenyReason, redirectTo: string) {
  let { title, description } = FALLBACK[reason];
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const i18n = (useNuxtApp() as any).$i18n;
    if (i18n?.t) {
      const tr = (key: string, fallback: string) => {
        const out = i18n.t(key);
        return typeof out === 'string' && out && out !== key ? out : fallback;
      };
      title = tr(`guards.${reason}.title`, title);
      description = tr(`guards.${reason}.description`, description);
    }
  } catch {
    // No app context (tests, very early navigation): English is better
    // than no message.
  }
  useToast().add({ title, description, color: 'error' });
  return navigateTo(redirectTo);
}
