/**
 * Device Authentication Service
 *
 * Handles JWT token generation and validation for Broadcast Box devices, and
 * the stateless challenge that token renewal asks a device to sign
 * (device-token-renewal.ts).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Logger, SecretsManager } from '@civicpress/core';
import { coreInfo, coreWarn, coreError } from '@civicpress/core';
import { v4 as uuidv4 } from 'uuid';
import type { DeviceTokenDenylist } from './device-token-denylist.js';

/**
 * How long a renewal challenge is accepted after the server issued it, on the
 * server's own clock. A challenge whose issue time lies in the future is never
 * accepted.
 */
export const RENEWAL_CHALLENGE_TTL_SECONDS = 120;

/**
 * '<issuedAtSeconds>.<MAC>': the issue time in canonical decimal (no sign, no
 * leading zero, at most 11 digits) and the HMAC-SHA256 as unpadded base64url
 * (32 bytes = 43 characters). The pattern is anchored and has no nested
 * quantifier, so it runs in linear time on any input.
 */
const RENEWAL_CHALLENGE_PATTERN = /^([1-9][0-9]{0,10})\.([A-Za-z0-9_-]{43})$/;

export interface DeviceTokenPayload {
  deviceId: string;
  deviceUuid: string;
  organizationId: string;
  type: 'device';
  /**
   * Unique token id (JWT `jti` claim). Makes every minted token distinct even
   * when `iat`/`exp` collide at one-second granularity (two renewals in the
   * same second are never byte-identical), and lets the denylist name one
   * token.
   */
  jti: string;
  iat: number;
  exp: number;
}

/** Why a device token is refused (P1 contract section 7). */
export type DeviceTokenRefusal =
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED';

export type DeviceTokenCheck =
  | { ok: true; payload: DeviceTokenPayload }
  | {
      ok: false;
      code: DeviceTokenRefusal;
      /**
       * Set for TOKEN_EXPIRED only: the signature verified, so the payload
       * is genuine. The caller uses it to look the device row up (P2
       * contract section 4: a revoked row wins over expiry). Never a grant.
       */
      expiredPayload?: DeviceTokenPayload;
    };

/**
 * The server could not check a device credential (database error, timeout,
 * missing signing key). Answered 503 AUTH_UNAVAILABLE with Retry-After, never
 * as a bad token (P1 contract section 7).
 */
export class DeviceAuthUnavailableError extends Error {
  public readonly code = 'AUTH_UNAVAILABLE';
  /** Seconds the device should wait before trying again. */
  public readonly retryAfterSeconds: number;

  constructor(message: string, cause?: unknown, retryAfterSeconds = 30) {
    super(message);
    this.name = 'DeviceAuthUnavailableError';
    this.retryAfterSeconds = retryAfterSeconds;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export interface DeviceTokenResult {
  token: string;
  expiresAt: Date;
}

export class DeviceAuthService {
  // 91 days = 90 days + 20 h + 4 h. The promise: a box that makes contact
  // once in any 90-day period always arrives with a token the server still
  // accepts. Renewal (device-token-renewal.ts) only reissues a token that is
  // at least 20 h old (RENEW_MIN_AGE_SECONDS), so a check answered 'not due'
  // leaves at least 91 d - 20 h = 90 d 4 h to run: 90 days of the promise,
  // the 20 h minimum renewal age, and 4 h of margin. With 90 days the promise
  // would only be about 89. At 7 days a box that missed one week needed an
  // admin and a shell to come back.
  private readonly TOKEN_EXPIRY_HOURS = 24 * 91;

  constructor(
    private logger: Logger,
    private secretsManager?: SecretsManager,
    // Optional token-level revocation (FA-BB-006); when absent, validation
    // falls back to signature+expiry+device-status checks only. Only
    // revokeToken() writes to it; issuing and renewal never do.
    private denylist?: DeviceTokenDenylist
  ) {}

  /**
   * Generate JWT token for device
   *
   * Note: This is a simplified implementation. In production, use a proper JWT library
   * like 'jsonwebtoken' or 'jose'. For now, we'll use a simple token format.
   */
  async generateToken(data: {
    deviceId: string;
    deviceUuid: string;
    organizationId: string;
  }): Promise<DeviceTokenResult> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = new Date(
      (now + this.TOKEN_EXPIRY_HOURS * 60 * 60) * 1000
    );

    // Create token payload
    const payload: DeviceTokenPayload = {
      deviceId: data.deviceId,
      deviceUuid: data.deviceUuid,
      organizationId: data.organizationId,
      type: 'device',
      jti: uuidv4(),
      iat: now,
      exp: now + this.TOKEN_EXPIRY_HOURS * 60 * 60,
    };

    // Get secret from secrets manager or use default
    const secret = await this.getSecret();

    // For now, create a simple token (base64 encoded payload + signature)
    // In production, use proper JWT signing
    const tokenPayload = Buffer.from(JSON.stringify(payload)).toString(
      'base64url'
    );
    const signature = await this.signToken(tokenPayload, secret);
    const token = `${tokenPayload}.${signature}`;

    coreInfo('Device token generated', {
      operation: 'broadcast-box:device-auth:token-generated',
      deviceId: data.deviceId,
      expiresAt: expiresAt.toISOString(),
    });

    return {
      token,
      expiresAt,
    };
  }

  /**
   * Check a device token and say WHY it is refused (P1 contract section 7):
   * `TOKEN_INVALID` (malformed, bad signature, wrong type), `TOKEN_EXPIRED`,
   * `TOKEN_REVOKED` (its jti is on the denylist). The denylist is checked
   * before expiry: revoked + expired is TOKEN_REVOKED (P2 section 4).
   *
   * Throws DeviceAuthUnavailableError when the check itself cannot be made
   * (the denylist cannot be read, no signing secret): "could not check" is
   * never reported as a bad token, because a device told its token is bad
   * goes dormant while one told the server is unavailable retries.
   */
  async checkToken(token: string): Promise<DeviceTokenCheck> {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 2) {
      return { ok: false, code: 'TOKEN_INVALID' };
    }
    const [tokenPayload, signature] = parts;

    let secret: string;
    try {
      secret = await this.getSecret();
    } catch (error) {
      throw new DeviceAuthUnavailableError(
        'Device token signing key is not available',
        error
      );
    }

    if (!(await this.verifyToken(tokenPayload, signature, secret))) {
      coreWarn('Invalid device token signature', {
        operation: 'broadcast-box:device-auth:invalid-signature',
      });
      return { ok: false, code: 'TOKEN_INVALID' };
    }

    let payload: DeviceTokenPayload;
    try {
      payload = JSON.parse(
        Buffer.from(tokenPayload, 'base64url').toString('utf-8')
      );
    } catch {
      return { ok: false, code: 'TOKEN_INVALID' };
    }
    if (!payload || typeof payload !== 'object') {
      return { ok: false, code: 'TOKEN_INVALID' };
    }

    // Validate token type
    if (payload.type !== 'device') {
      coreWarn('Invalid device token type', {
        operation: 'broadcast-box:device-auth:invalid-type',
      });
      return { ok: false, code: 'TOKEN_INVALID' };
    }

    // FA-BB-006: reject tokens put on the denylist. Renewal never writes to
    // it (a renewed token leaves its predecessor valid to its own expiry);
    // it exists for an explicit revokeToken() only.
    if (this.denylist && payload.jti) {
      let revoked: boolean;
      try {
        // checkRevoked throws when the list cannot be read; a denylist
        // without it (an older implementation) answers fail-closed.
        revoked =
          typeof this.denylist.checkRevoked === 'function'
            ? await this.denylist.checkRevoked(payload.jti)
            : await this.denylist.isRevoked(payload.jti);
      } catch (error) {
        coreWarn('Device-token denylist could not be read', {
          operation: 'broadcast-box:device-auth:denylist-unavailable',
          deviceId: payload.deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new DeviceAuthUnavailableError(
          'Device token revocation list could not be read',
          error
        );
      }
      if (revoked) {
        coreWarn('Device token revoked', {
          operation: 'broadcast-box:device-auth:token-revoked',
          deviceId: payload.deviceId,
        });
        return { ok: false, code: 'TOKEN_REVOKED' };
      }
    }

    // Expiry after revocation (P2 contract section 4): a revoked token is
    // TOKEN_REVOKED even when it has expired too, so the device stops
    // instead of trying to renew.
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp < now) {
      coreWarn('Device token expired', {
        operation: 'broadcast-box:device-auth:token-expired',
        deviceId: payload.deviceId,
      });
      return { ok: false, code: 'TOKEN_EXPIRED', expiredPayload: payload };
    }

    return { ok: true, payload };
  }

  /**
   * Validate device token: the payload, or null for any refusal. Fails
   * closed: a check that cannot be made (DeviceAuthUnavailableError) is null
   * too. Callers that must tell those apart use checkToken().
   */
  async validateToken(token: string): Promise<DeviceTokenPayload | null> {
    try {
      const result = await this.checkToken(token);
      return result.ok ? result.payload : null;
    } catch (error) {
      coreError(
        'Error validating device token',
        'broadcast-box:device-auth:validation-error',
        error instanceof Error ? error.message : String(error),
        {
          operation: 'broadcast-box:device-auth:validation-error',
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return null;
    }
  }

  /**
   * Revoke a specific token (FA-BB-006). Verifies the signature so only
   * genuinely-issued tokens land on the denylist, but deliberately ignores
   * expiry/denylist state — revoking twice or revoking an expired token is
   * harmless, and an admin must be able to kill a leaked token regardless.
   *
   * No route or command calls this yet: today a leaked token is cut off by
   * revoking (or suspending) its device, which refuses every token of it.
   */
  async revokeToken(
    token: string,
    reason: string = 'revoked'
  ): Promise<boolean> {
    if (!this.denylist) {
      return false;
    }

    const parts = token.split('.');
    if (parts.length !== 2) {
      return false;
    }
    const [tokenPayload, signature] = parts;
    const secret = await this.getSecret();
    if (!(await this.verifyToken(tokenPayload, signature, secret))) {
      return false;
    }

    try {
      const payload: DeviceTokenPayload = JSON.parse(
        Buffer.from(tokenPayload, 'base64url').toString('utf-8')
      );
      if (!payload.jti) {
        return false;
      }
      await this.denylist.revoke(
        payload.jti,
        payload.deviceId,
        new Date(payload.exp * 1000),
        reason
      );
      coreInfo('Device token revoked', {
        operation: 'broadcast-box:device-auth:token-revoked-explicit',
        deviceId: payload.deviceId,
        reason,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Make a token-renewal challenge for a device:
   * `'<issuedAtSeconds>.<base64url HMAC-SHA256 over deviceId LF issuedAtSeconds>'`.
   *
   * Stateless: nothing is stored, so a challenge survives a server restart
   * and costs nothing when it is never answered. The MAC binds the device id
   * and the issue time under a key derived for this purpose only (never the
   * token signing key). Throws without a SecretsManager, as token signing does.
   */
  createRenewalChallenge(deviceId: string): string {
    const key = this.getRenewalChallengeKey();
    if (typeof deviceId !== 'string' || deviceId === '') {
      throw new TypeError('A renewal challenge needs the device id it is for');
    }
    const issuedAt = String(Math.floor(Date.now() / 1000));
    return `${issuedAt}.${this.renewalChallengeMac(key, deviceId, issuedAt)}`;
  }

  /**
   * True only for a challenge this server made for `deviceId` at most
   * RENEWAL_CHALLENGE_TTL_SECONDS ago and not in the future. The MAC is
   * compared as text in constant time, so another base64url spelling of the
   * same bytes is refused. Anything malformed, of the wrong type or too long is
   * false and never throws; without a SecretsManager this throws, as token
   * signing does.
   */
  isRenewalChallengeValid(challenge: unknown, deviceId: unknown): boolean {
    const key = this.getRenewalChallengeKey();
    if (typeof challenge !== 'string' || typeof deviceId !== 'string') {
      return false;
    }
    if (deviceId === '') {
      return false;
    }
    const match = RENEWAL_CHALLENGE_PATTERN.exec(challenge);
    if (!match) {
      return false;
    }
    const [, issuedAt, mac] = match;

    const ageSeconds = Math.floor(Date.now() / 1000) - Number(issuedAt);
    if (ageSeconds < 0 || ageSeconds > RENEWAL_CHALLENGE_TTL_SECONDS) {
      return false;
    }

    const provided = Buffer.from(mac, 'utf8');
    const expected = Buffer.from(
      this.renewalChallengeMac(key, deviceId, issuedAt),
      'utf8'
    );
    if (provided.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(provided, expected);
  }

  /** HMAC-SHA256 over `deviceId LF issuedAt`, as unpadded base64url. */
  private renewalChallengeMac(
    key: Buffer,
    deviceId: string,
    issuedAt: string
  ): string {
    return createHmac('sha256', key)
      .update(`${deviceId}\n${issuedAt}`, 'utf8')
      .digest('base64url');
  }

  /**
   * The renewal-challenge MAC key: its own HKDF scope, so a challenge can
   * never be passed off as a token signature or the reverse. Fails closed
   * without a SecretsManager, for the reason getSecret() gives.
   */
  private getRenewalChallengeKey(): Buffer {
    if (!this.secretsManager) {
      throw new Error(
        'DeviceAuthService requires a SecretsManager; refusing to make or check renewal challenges without the instance secret'
      );
    }
    return this.secretsManager.deriveKey(
      'broadcast-box',
      'device-token-renew-challenge'
    );
  }

  /**
   * Get secret for token signing
   * Uses SecretsManager's deriveKey to get a scoped key for device tokens
   */
  private async getSecret(): Promise<string> {
    // FA-BB-011: fail closed. Signing device tokens with a hardcoded default
    // secret would let anyone who read the source forge device tokens. Production
    // always injects a SecretsManager (the DI container throws if it is not
    // registered), so refusing here removes a latent hardcoded credential
    // without affecting any real path.
    if (!this.secretsManager) {
      throw new Error(
        'DeviceAuthService requires a SecretsManager; refusing to sign device tokens with a default secret'
      );
    }
    // Use deriveKey to get a scoped key for device tokens so each scope has its
    // own derived key from the root secret.
    const keyBuffer = this.secretsManager.deriveKey(
      'broadcast-box',
      'device-token'
    );
    return keyBuffer.toString('hex');
  }

  /**
   * Sign token payload with secret using HMAC-SHA256
   */
  private async signToken(payload: string, secret: string): Promise<string> {
    // Use Node.js crypto for HMAC-SHA256 (deterministic, unlike bcrypt)
    const crypto = await import('crypto');
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(payload);
    return hmac.digest('base64url');
  }

  /**
   * Verify token signature in constant time (FA-BB-005) — `===` short-
   * circuits on the first differing byte, a timing side-channel on the
   * bearer credential.
   */
  private async verifyToken(
    payload: string,
    signature: string,
    secret: string
  ): Promise<boolean> {
    const crypto = await import('crypto');
    const expectedSignature = await this.signToken(payload, secret);
    const provided = Buffer.from(signature);
    const expected = Buffer.from(expectedSignature);
    if (provided.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(provided, expected);
  }
}
