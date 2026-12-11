import { describe, it, expect } from 'vitest';
import { userDisplayName } from '../../modules/ui/app/utils/user-display';

describe('userDisplayName', () => {
  it('uses the display name when there is one', () => {
    expect(userDisplayName({ name: 'Ada L.', username: 'ada' }, 'Guest')).toBe(
      'Ada L.'
    );
  });

  it('falls back to the username for an account without a display name', () => {
    // The shape /auth/me returns for an admin created without a name.
    expect(userDisplayName({ name: null, username: 'admin' }, 'Guest')).toBe(
      'admin'
    );
    expect(userDisplayName({ name: '  ', username: 'admin' }, 'Guest')).toBe(
      'admin'
    );
  });

  it('says guest only when nobody is signed in', () => {
    expect(userDisplayName(null, 'Guest')).toBe('Guest');
    expect(userDisplayName(undefined, 'Invité')).toBe('Invité');
  });
});
