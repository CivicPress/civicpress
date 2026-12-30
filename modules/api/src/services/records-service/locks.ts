/**
 * Lock-management methods for RecordsService.
 *
 * Phase 2d W2-T8: extracted verbatim from records-service.ts. Method
 * bodies unchanged.
 */

import { DatabaseService } from '@civicpress/core';
import type { AuthUser, RecordLockRow } from '@civicpress/core';

/**
 * The key a lock row stores in `locked_by` for this user: the user id as a
 * string, the username only when there is no id. Every comparison against
 * `locked_by` (acquire, release, "is this lock mine?") must use this one
 * expression, or a user's own lock reads as somebody else's.
 */
export function lockHolderKey(user: Pick<AuthUser, 'id' | 'username'>): string {
  return user.id?.toString() || user.username;
}

export interface RecordsLocksDeps {
  db: DatabaseService;
}

export class RecordsLocks {
  constructor(private readonly deps: RecordsLocksDeps) {}

  async acquireLock(
    recordId: string,
    user: AuthUser,
    lockDurationMinutes = 30
  ): Promise<boolean> {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + lockDurationMinutes);
    const lockedBy = lockHolderKey(user);

    return await this.deps.db.acquireLock(recordId, lockedBy, expiresAt);
  }

  async releaseLock(recordId: string, user: AuthUser): Promise<boolean> {
    const lockedBy = lockHolderKey(user);
    return await this.deps.db.releaseLock(recordId, lockedBy);
  }

  async getLock(recordId: string): Promise<RecordLockRow | null> {
    return await this.deps.db.getLock(recordId);
  }

  /**
   * A name to show for a lock holder: the display name, else the username.
   * `locked_by` is normally a user id (see lockHolderKey); older rows may hold
   * a username. Never returns an email address, and never throws — a failed
   * lookup gives null and the caller falls back to the raw key.
   */
  async lockHolderName(
    lockedBy: string | null | undefined
  ): Promise<string | null> {
    if (!lockedBy) return null;
    try {
      let row = /^\d+$/.test(lockedBy)
        ? await this.deps.db.getUserById(Number(lockedBy))
        : null;
      if (!row) row = await this.deps.db.getUserByUsername(lockedBy);
      if (!row) return null;
      for (const candidate of [row.name, row.username]) {
        if (typeof candidate === 'string') {
          const value = candidate.trim();
          if (value && !value.includes('@')) return value;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async refreshLock(
    recordId: string,
    user: AuthUser,
    lockDurationMinutes = 30
  ): Promise<boolean> {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + lockDurationMinutes);
    const lockedBy = lockHolderKey(user);

    return await this.deps.db.refreshLock(recordId, lockedBy, expiresAt);
  }
}
