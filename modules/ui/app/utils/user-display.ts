/**
 * The name to show for the signed-in user.
 *
 * A display name is optional on an account (the first admin created by
 * `civic init` often has none), so it cannot be the only thing looked at: an
 * account without one was labelled "Guest" while signed in as an
 * administrator. Falls back to the username, and to the guest label only when
 * nobody is signed in.
 */
export function userDisplayName(
  user: { name?: string | null; username?: string | null } | null | undefined,
  guestLabel: string
): string {
  return user?.name?.trim() || user?.username?.trim() || guestLabel;
}
