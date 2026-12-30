/**
 * DeviceAuthService Unit Tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import {
  DeviceAuthService,
  RENEWAL_CHALLENGE_TTL_SECONDS,
} from '../services/device-auth.js';
import type { Logger, SecretsManager } from '@civicpress/core';

describe('DeviceAuthService', () => {
  let deviceAuth: DeviceAuthService;
  let mockLogger: Logger;
  let mockSecretsManager: SecretsManager;

  beforeEach(() => {
    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as any;

    mockSecretsManager = {
      deriveKey: vi
        .fn()
        .mockReturnValue(Buffer.from('test-secret-key', 'utf-8')),
    } as any;

    deviceAuth = new DeviceAuthService(mockLogger, mockSecretsManager);
  });

  describe('generateToken', () => {
    it('should generate a valid token', async () => {
      const deviceId = 'device-id';
      const deviceUuid = 'device-uuid';
      const organizationId = 'default';

      mockSecretsManager.deriveKey = vi
        .fn()
        .mockReturnValue(Buffer.from('test-secret-key', 'utf-8'));

      const result = await deviceAuth.generateToken({
        deviceId,
        deviceUuid,
        organizationId,
      });

      expect(result.token).toBeDefined();
      expect(typeof result.token).toBe('string');
      expect(result.expiresAt).toBeInstanceOf(Date);
    });
  });

  // The lifetime is 91 days: the promise is that a box which makes contact
  // once in any 90-day period always arrives with a token the server still
  // accepts. A renewal check that finds the token "not due" (younger than the
  // 20 h minimum renewal age) leaves it at least 91 d - 20 h = 90 d 4 h to
  // run, so 90 days + 20 h + 4 h of margin = 91 days. With 90 days the promise
  // would only be about 89. (Seven days locked the test appliance out twice.)
  // The renewal tests pin the other half: lifetime - minimum age >= 90 days.
  describe('token lifetime', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const mintedAt = new Date('2026-12-28T12:00:00Z');
    const device = {
      deviceId: 'device-id',
      deviceUuid: 'device-uuid',
      organizationId: 'default',
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(mintedAt);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reports an expiry 91 days after the token is minted', async () => {
      const { expiresAt } = await deviceAuth.generateToken(device);

      expect(expiresAt.getTime() - mintedAt.getTime()).toBe(91 * DAY_MS);
    });

    it('carries the same 91 days in the signed payload (iat and exp)', async () => {
      const { token } = await deviceAuth.generateToken(device);

      const payload = await deviceAuth.validateToken(token);
      expect(payload?.iat).toBe(mintedAt.getTime() / 1000);
      expect(payload!.exp - payload!.iat).toBe(91 * 24 * 60 * 60);
    });

    it('still accepts the token 90 days later', async () => {
      const { token } = await deviceAuth.generateToken(device);

      vi.setSystemTime(new Date(mintedAt.getTime() + 90 * DAY_MS));

      const payload = await deviceAuth.validateToken(token);
      expect(payload?.deviceId).toBe('device-id');
    });

    it('refuses the token once the 91 days are over', async () => {
      const { token } = await deviceAuth.generateToken(device);

      vi.setSystemTime(new Date(mintedAt.getTime() + 91 * DAY_MS + 1000));

      expect(await deviceAuth.validateToken(token)).toBeNull();
    });
  });

  describe('validateToken', () => {
    it('should validate a valid token', async () => {
      // Mock secret manager to return a consistent derived key
      const testKey = Buffer.from('test-secret-key-for-validation', 'utf-8');
      mockSecretsManager.deriveKey = vi.fn().mockReturnValue(testKey);

      // First generate a token
      const tokenResult = await deviceAuth.generateToken({
        deviceId: 'device-id',
        deviceUuid: 'device-uuid',
        organizationId: 'default',
      });

      // Then validate it (should use the same derived key)
      const result = await deviceAuth.validateToken(tokenResult.token);

      expect(result).toBeDefined();
      if (result) {
        expect(result.deviceId).toBe('device-id');
        expect(result.deviceUuid).toBe('device-uuid');
      }
    });

    it('should return null for invalid token', async () => {
      const invalidToken = 'invalid-token';

      const result = await deviceAuth.validateToken(invalidToken);

      expect(result).toBeNull();
    });
  });

  // The old refresh rotated: it cancelled the presented token the moment the
  // replacement was signed, which strands a box whose reply is lost. It had no
  // caller and is gone; renewal (device-token-renewal.ts) never cancels.
  describe('removed surface', () => {
    it('no longer has refreshToken', () => {
      expect((deviceAuth as any).refreshToken).toBeUndefined();
    });

    it('holds no hard-coded secret constant', () => {
      expect((deviceAuth as any).TOKEN_SECRET_KEY).toBeUndefined();
    });
  });

  describe('FA-BB-005: constant-time signature verification', () => {
    it('rejects a tampered same-length signature', async () => {
      const testKey = Buffer.from('test-secret-key-bb005', 'utf-8');
      mockSecretsManager.deriveKey = vi.fn().mockReturnValue(testKey);

      const { token } = await deviceAuth.generateToken({
        deviceId: 'device-id',
        deviceUuid: 'device-uuid',
        organizationId: 'default',
      });
      const [payload, signature] = token.split('.');
      // Flip one character, keep the length identical.
      const flipped =
        (signature[0] === 'A' ? 'B' : 'A') + signature.substring(1);

      expect(
        await deviceAuth.validateToken(`${payload}.${flipped}`)
      ).toBeNull();
    });

    it('rejects a signature of a different length', async () => {
      const testKey = Buffer.from('test-secret-key-bb005', 'utf-8');
      mockSecretsManager.deriveKey = vi.fn().mockReturnValue(testKey);

      const { token } = await deviceAuth.generateToken({
        deviceId: 'device-id',
        deviceUuid: 'device-uuid',
        organizationId: 'default',
      });
      const [payload, signature] = token.split('.');

      expect(
        await deviceAuth.validateToken(`${payload}.${signature}extra`)
      ).toBeNull();
      expect(await deviceAuth.validateToken(`${payload}.x`)).toBeNull();
    });
  });

  describe('FA-BB-006: token-level revocation', () => {
    const makeDenylist = () => {
      const revoked = new Map<string, string>();
      return {
        store: revoked,
        isRevoked: vi.fn(async (jti: string) => revoked.has(jti)),
        revoke: vi.fn(
          async (
            jti: string,
            _deviceId: string,
            _exp: Date,
            reason: string
          ) => {
            revoked.set(jti, reason);
          }
        ),
        cleanupExpired: vi.fn(async () => 0),
      };
    };

    const newAuthWithDenylist = () => {
      const denylist = makeDenylist();
      const testKey = Buffer.from('test-secret-key-bb006', 'utf-8');
      mockSecretsManager.deriveKey = vi.fn().mockReturnValue(testKey);
      const auth = new DeviceAuthService(
        mockLogger,
        mockSecretsManager,
        denylist as any
      );
      return { auth, denylist };
    };

    const deviceInfo = {
      deviceId: 'device-id',
      deviceUuid: 'device-uuid',
      organizationId: 'default',
    };

    it('revokeToken kills a leaked token immediately', async () => {
      const { auth } = newAuthWithDenylist();
      const { token } = await auth.generateToken(deviceInfo);

      expect(await auth.validateToken(token)).not.toBeNull();
      expect(await auth.revokeToken(token, 'leaked')).toBe(true);
      expect(await auth.validateToken(token)).toBeNull();
    });

    it('issuing a second token leaves the first valid and never calls denylist.revoke', async () => {
      const { auth, denylist } = newAuthWithDenylist();
      const first = await auth.generateToken(deviceInfo);
      const second = await auth.generateToken(deviceInfo);

      expect(second.token).not.toBe(first.token);
      // Nothing is retired: both tokens run to their own expiry.
      expect(await auth.validateToken(first.token)).not.toBeNull();
      expect(await auth.validateToken(second.token)).not.toBeNull();
      expect(denylist.revoke).not.toHaveBeenCalled();
      expect(denylist.store.size).toBe(0);
    });

    it('revokeToken refuses forged tokens (nothing lands on the denylist)', async () => {
      const { auth, denylist } = newAuthWithDenylist();
      const payload = Buffer.from(
        JSON.stringify({ deviceId: 'x', jti: 'forged', exp: 9999999999 })
      ).toString('base64url');

      expect(await auth.revokeToken(`${payload}.forged-signature`)).toBe(false);
      expect(denylist.revoke).not.toHaveBeenCalled();
    });
  });

  // Token renewal asks the box to sign a fresh server challenge. The server
  // stores nothing: a challenge is '<issuedAtSeconds>.<base64url HMAC-SHA256>',
  // the MAC binds the device id and the issue time under a key of its own, and
  // it is accepted for 120 s on the server's clock.
  describe('renewal challenge', () => {
    const NOW = new Date('2026-12-29T10:00:00Z');
    const nowSeconds = NOW.getTime() / 1000;
    const deviceId = '7b0f6c1e-3f5a-4a55-9a43-0d6f1c2b3a4d';
    const otherDeviceId = '7b0f6c1e-3f5a-4a55-9a43-0d6f1c2b3a4e';
    const BASE64URL =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

    /** A SecretsManager stand-in that derives a different key per scope. */
    const derivingSecrets = (root = 'unit-test-root') =>
      ({
        deriveKey: vi.fn((scope: string, info?: string) =>
          crypto
            .createHash('sha256')
            .update(`${root}|${scope}|${info ?? 'default'}`)
            .digest()
        ),
      }) as unknown as SecretsManager;

    let secrets: SecretsManager;
    let auth: DeviceAuthService;

    /** Move the server clock to `seconds` after NOW. */
    const at = (seconds: number) =>
      vi.setSystemTime(new Date(NOW.getTime() + seconds * 1000));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
      secrets = derivingSecrets();
      auth = new DeviceAuthService(mockLogger, secrets);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('has the form <issuedAtSeconds>.<base64url MAC>', () => {
      const challenge = auth.createRenewalChallenge(deviceId);

      expect(challenge).toMatch(/^[0-9]+\.[A-Za-z0-9_-]{43}$/);
      expect(challenge.split('.')[0]).toBe(String(nowSeconds));
    });

    it('is HMAC-SHA256 over deviceId LF issuedAt under the key derived for it', () => {
      const challenge = auth.createRenewalChallenge(deviceId);

      const key = secrets.deriveKey(
        'broadcast-box',
        'device-token-renew-challenge'
      );
      const mac = crypto
        .createHmac('sha256', key)
        .update(`${deviceId}\n${nowSeconds}`, 'utf8')
        .digest('base64url');
      expect(challenge).toBe(`${nowSeconds}.${mac}`);
    });

    it('uses its own derived key, not the token signing key', async () => {
      const challenge = auth.createRenewalChallenge(deviceId);
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(true);

      expect(secrets.deriveKey).toHaveBeenCalledWith(
        'broadcast-box',
        'device-token-renew-challenge'
      );
      expect(secrets.deriveKey).not.toHaveBeenCalledWith(
        'broadcast-box',
        'device-token'
      );

      // A server that shares the token key but not the challenge key accepts
      // this server's tokens and refuses its challenges.
      const foreign = derivingSecrets('another-root');
      const sameTokenKeyOnly = {
        deriveKey: vi.fn((scope: string, info?: string) =>
          info === 'device-token'
            ? secrets.deriveKey(scope, info)
            : foreign.deriveKey(scope, info)
        ),
      } as unknown as SecretsManager;
      const other = new DeviceAuthService(mockLogger, sameTokenKeyOnly);
      const { token } = await auth.generateToken({
        deviceId,
        deviceUuid: 'device-uuid',
        organizationId: 'default',
      });

      expect(await other.validateToken(token)).not.toBeNull();
      expect(other.isRenewalChallengeValid(challenge, deviceId)).toBe(false);
    });

    it('is valid at once and at 120 s, invalid at 121 s', () => {
      expect(RENEWAL_CHALLENGE_TTL_SECONDS).toBe(120);
      const challenge = auth.createRenewalChallenge(deviceId);

      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(true);

      at(120);
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(true);

      at(121);
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(false);
    });

    it('is invalid while its issue time lies in the future', () => {
      at(60);
      const challenge = auth.createRenewalChallenge(deviceId);

      at(59);
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(false);
      at(0);
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(false);

      // The same challenge is fine once the clock has reached its issue time.
      at(60);
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(true);
    });

    it('is invalid for another device id', () => {
      const challenge = auth.createRenewalChallenge(deviceId);

      expect(auth.isRenewalChallengeValid(challenge, otherDeviceId)).toBe(
        false
      );
      expect(auth.isRenewalChallengeValid(challenge, deviceId)).toBe(true);
    });

    it('is invalid when any single character is changed', () => {
      const challenge = auth.createRenewalChallenge(deviceId);

      for (let i = 0; i < challenge.length; i++) {
        const original = challenge[i];
        const replacement = /[0-9]/.test(original)
          ? String((Number(original) + 1) % 10)
          : original === 'A'
            ? 'B'
            : 'A';
        const changed =
          challenge.slice(0, i) + replacement + challenge.slice(i + 1);

        expect(
          auth.isRenewalChallengeValid(changed, deviceId),
          `character ${i} changed from '${original}' to '${replacement}'`
        ).toBe(false);
      }
    });

    it('compares the MAC as text: another encoding of the same bytes is refused', () => {
      const challenge = auth.createRenewalChallenge(deviceId);
      const mac = challenge.split('.')[1];
      // 32 bytes fill 42 characters and 4 bits of the 43rd; its last 2 bits are
      // padding, so the next character in the alphabet decodes to the same MAC.
      const twin = mac.slice(0, -1) + BASE64URL[BASE64URL.indexOf(mac[42]) + 1];
      expect(
        Buffer.from(twin, 'base64url').equals(Buffer.from(mac, 'base64url'))
      ).toBe(true);

      expect(
        auth.isRenewalChallengeValid(`${nowSeconds}.${twin}`, deviceId)
      ).toBe(false);
    });

    it('returns false, never throws, for empty, malformed and non-string input', () => {
      const challenge = auth.createRenewalChallenge(deviceId);
      const [issuedAt, mac] = challenge.split('.');
      const malformed: unknown[] = [
        '',
        ' ',
        '.',
        '..',
        'garbage',
        issuedAt,
        `${issuedAt}.`,
        `.${mac}`,
        'abc.def',
        `${issuedAt}..${mac}`,
        `${issuedAt}.${mac}.${mac}`,
        `${challenge}x`,
        `x${challenge}`,
        ` ${challenge}`,
        `${challenge} `,
        `${challenge}\n`,
        `0${challenge}`,
        `+${challenge}`,
        `-${challenge}`,
        `${issuedAt}e0.${mac}`,
        `${issuedAt}.0.${mac}`,
        `0x10.${mac}`,
        `${'9'.repeat(400)}.${mac}`,
        `${issuedAt}.${'A'.repeat(100_000)}`,
        'x'.repeat(100_000),
        undefined,
        null,
        0,
        nowSeconds,
        true,
        {},
        [],
        [challenge],
        { toString: () => challenge },
      ];

      for (const input of malformed) {
        let result: unknown;
        expect(
          () => {
            result = auth.isRenewalChallengeValid(input as any, deviceId);
          },
          `threw for ${String(input).slice(0, 40)}`
        ).not.toThrow();
        expect(result, `accepted ${String(input).slice(0, 40)}`).toBe(false);
      }
    });

    it('is not interchangeable with a device token', async () => {
      const challenge = auth.createRenewalChallenge(deviceId);
      const { token } = await auth.generateToken({
        deviceId,
        deviceUuid: 'device-uuid',
        organizationId: 'default',
      });

      expect(await auth.validateToken(challenge)).toBeNull();
      expect(auth.isRenewalChallengeValid(token, deviceId)).toBe(false);

      // Even where one key were handed out for both purposes (the shared mock
      // above returns the same bytes for every scope) the two MACs differ.
      const sameKey = deviceAuth.createRenewalChallenge(deviceId);
      expect(await deviceAuth.validateToken(sameKey)).toBeNull();
    });

    it('is stateless: a restarted server with the same secret accepts it', () => {
      const challenge = auth.createRenewalChallenge(deviceId);

      const restarted = new DeviceAuthService(mockLogger, derivingSecrets());

      expect(restarted.isRenewalChallengeValid(challenge, deviceId)).toBe(true);
    });

    it('needs a device id to bind the challenge to', () => {
      const challenge = auth.createRenewalChallenge(deviceId);

      expect(() => auth.createRenewalChallenge('')).toThrow();
      expect(auth.isRenewalChallengeValid(challenge, '')).toBe(false);
    });

    it('refuses to work without a SecretsManager, as token signing does', () => {
      const bare = new DeviceAuthService(mockLogger);

      expect(() => bare.createRenewalChallenge(deviceId)).toThrow(
        /SecretsManager/
      );
      expect(() => bare.isRenewalChallengeValid('1.a', deviceId)).toThrow(
        /SecretsManager/
      );
    });
  });
});
