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
  const fallback = FALLBACK[reason];
  const title = translate(`guards.${reason}.title`, fallback.title);
  const description = translate(
    `guards.${reason}.description`,
    fallback.description
  );
  useToast().add({ title, description, color: 'error' });
  return navigateTo(redirectTo);
}
