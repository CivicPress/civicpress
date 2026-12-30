/**
 * Device Token Denylist (FA-BB-006)
 *
 * Token-level revocation for device bearer tokens. Device-STATUS checks
 * (revoked/suspended) cut off a whole device; this list can name ONE token
 * (its `jti`), for `DeviceAuthService.revokeToken()`. Revoked `jti`s are
 * persisted here and checked on every validation; rows expire with the token
 * itself so the table stays small.
 *
 * What writes to it: only an explicit `revokeToken()`, and nothing in
 * production calls that today, so the list is read on every validation but
 * empty. Token renewal (device-token-renewal.ts) never writes to it: a
 * renewed box's previous token stays valid to its own expiry by design (a
 * lost reply or a restored backup must never strand a box). The kill switch
 * for a device is revoking its row, which is final.
 */

import type { DatabaseService, Logger } from '@civicpress/core';

export class DeviceTokenDenylist {
  constructor(
    private db: DatabaseService,
    private logger: Logger
  ) {}

  /**
   * Check whether a token id has been revoked.
   *
   * Fails CLOSED: if the check itself errors, the token is treated as
   * revoked — an unreadable denylist must not silently re-admit tokens.
   */
  async isRevoked(jti: string): Promise<boolean> {
    try {
      return await this.checkRevoked(jti);
    } catch (error) {
      this.logger.error('Device-token denylist check failed — failing closed', {
        operation: 'broadcast-box:device-auth:denylist-error',
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }

  /**
   * Whether a token id has been revoked, THROWING when the list cannot be
   * read (P1 contract section 7). Token validation uses this so a database
   * error is answered "could not check" (503 AUTH_UNAVAILABLE), never "this
   * token is revoked": a device told its token is bad goes dormant, one told
   * the server is unavailable backs off and retries.
   */
  async checkRevoked(jti: string): Promise<boolean> {
    const rows = await this.db
      .getAdapter()
      .query('SELECT jti FROM broadcast_revoked_device_tokens WHERE jti = ?', [
        jti,
      ]);
    return rows.length > 0;
  }

  /**
   * Revoke a token id. `expiresAt` is the token's own expiry — after that
   * the row is garbage and eligible for cleanup.
   */
  async revoke(
    jti: string,
    deviceId: string,
    expiresAt: Date,
    reason: string
  ): Promise<void> {
    await this.db.getAdapter().execute(
      `INSERT OR IGNORE INTO broadcast_revoked_device_tokens
         (jti, device_id, revoked_at, expires_at, reason)
       VALUES (?, ?, ?, ?, ?)`,
      [jti, deviceId, new Date().toISOString(), expiresAt.toISOString(), reason]
    );
  }

  /**
   * Drop rows whose token has expired anyway. Returns the count removed.
   */
  async cleanupExpired(): Promise<number> {
    const result = await this.db
      .getAdapter()
      .execute('DELETE FROM broadcast_revoked_device_tokens WHERE expires_at < ?', [
        new Date().toISOString(),
      ]);
    return (result as { changes?: number } | undefined)?.changes ?? 0;
  }
}
