/**
 * DeviceTokenRenewalService Unit Tests
 *
 * Renewal issues a new 91-day token to a box that presents a token of at
 * least 20 hours AND signs a fresh server challenge with the Ed25519 key it
 * registered at enrollment. It never cancels or shortens the presented token:
 * whatever the box ends up holding, the server still accepts.
 *
 * Real DeviceAuthService and real gate, a generated key pair, only Date faked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import type { SecretsManager } from '@civicpress/core';
import { DeviceAuthService } from '../services/device-auth.js';
import {
  authenticateDeviceToken,
  type AuthenticatedDeviceConnection,
} from '../services/device-websocket-auth.js';
import {
  DeviceTokenRenewalService,
  buildRenewalProofMessage,
  verifyRenewalProof,
  RENEW_MIN_AGE_SECONDS,
  RENEW_MAX_ISSUES_PER_DAY,
  RENEWAL_PROOF_PREFIX,
  RENEWAL_CHALLENGE_MAX_LENGTH,
  RENEWAL_SIGNATURE_MAX_LENGTH,
} from '../services/device-token-renewal.js';

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

/** The moment the box's current token was minted. */
const T0 = new Date('2026-12-29T10:00:00Z');

/** What the box signs, spelled out here so the wire format is pinned twice. */
const PREFIX = 'civicpress-broadcast-box/device-token-renew/v1';

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// The box's signing key (private half stays on the box) and a stranger's.
const boxKey = crypto.generateKeyPairSync('ed25519');
const strangerKey = crypto.generateKeyPairSync('ed25519');
const pem = (key: crypto.KeyObject) =>
  key.export({ type: 'spki', format: 'pem' }).toString();
const BOX_PUBLIC_KEY_PEM = pem(boxKey.publicKey);

/** The device row as stored. */
const row = {
  id: '7b0f6c1e-3f5a-4a55-9a43-0d6f1c2b3a4d',
  deviceUuid: '0c9d2f6e-51b7-4a0e-8f3c-6f1d2e3a4b5c',
  organizationId: 'org-of-the-row',
  name: 'Council Chamber',
  status: 'active',
  publicKey: BOX_PUBLIC_KEY_PEM as string | undefined,
  capabilities: {},
  config: {},
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};

function makeSecrets(): SecretsManager {
  return {
    deriveKey: vi.fn((scope: string, info?: string) =>
      crypto
        .createHash('sha256')
        .update(`renewal-test|${scope}|${info ?? 'default'}`)
        .digest()
    ),
  } as unknown as SecretsManager;
}

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

/** Sign the renewal proof the way the firmware does. */
function sign(
  challenge: string,
  token: string,
  key: crypto.KeyObject = boxKey.privateKey
): string {
  return crypto
    .sign(null, Buffer.from(`${PREFIX}\n${challenge}\n${token}`, 'utf8'), key)
    .toString('base64');
}

describe('device token renewal', () => {
  let denylist: {
    isRevoked: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
    cleanupExpired: ReturnType<typeof vi.fn>;
  };
  let deviceAuth: DeviceAuthService;
  let deviceManager: {
    getDeviceByUuid: ReturnType<typeof vi.fn>;
    recordDeviceEvent: ReturnType<typeof vi.fn>;
  };
  let logger: ReturnType<typeof makeLogger>;
  let service: DeviceTokenRenewalService;
  let storedRow: Record<string, unknown>;

  /** Move the server clock to `seconds` after T0. */
  const at = (seconds: number) =>
    vi.setSystemTime(new Date(T0.getTime() + seconds * 1000));

  /** Mint a token for the row at the current (faked) time. */
  const mint = (identity?: {
    deviceId: string;
    deviceUuid: string;
    organizationId: string;
  }) =>
    deviceAuth.generateToken(
      identity ?? {
        deviceId: row.id,
        deviceUuid: row.deviceUuid,
        organizationId: row.organizationId,
      }
    );

  /** What the route gets from the device middleware for this token. */
  const gate = (token: string) =>
    authenticateDeviceToken(
      token,
      deviceAuth,
      deviceManager as any,
      logger as any
    );

  /** A gate result for a device that exists only in this test. */
  function deviceObject(
    overrides: Partial<AuthenticatedDeviceConnection> = {}
  ): AuthenticatedDeviceConnection {
    const now = Math.floor(Date.now() / 1000);
    return {
      deviceId: row.id,
      deviceUuid: row.deviceUuid,
      organizationId: row.organizationId,
      tokenIssuedAt: now - 21 * HOUR,
      tokenExpiresAt: now - 21 * HOUR + 91 * DAY,
      publicKey: BOX_PUBLIC_KEY_PEM,
      ...overrides,
    };
  }

  /** The two calls a box makes: ask, then answer the challenge. */
  async function renewWithProof(
    token: string,
    options: {
      device?: AuthenticatedDeviceConnection;
      key?: crypto.KeyObject;
    } = {}
  ) {
    const device = options.device ?? (await gate(token));
    const first: any = await service.renew(device, token, {});
    expect(first.outcome).toBe('proof_required');
    const proof = {
      challenge: first.challenge as string,
      signature: sign(first.challenge, token, options.key),
    };
    const result: any = await service.renew(device, token, proof);
    return { device, proof, result };
  }

  const events = (eventType?: string) =>
    deviceManager.recordDeviceEvent.mock.calls
      .filter((call) => !eventType || call[1] === eventType)
      .map((call) => ({
        deviceId: call[0],
        eventType: call[1],
        data: call[2],
      }));

  const messages = (level: 'info' | 'warn' | 'error' | 'debug') =>
    logger[level].mock.calls.map((call) => String(call[0]));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    storedRow = { ...row };
    denylist = {
      isRevoked: vi.fn(async () => false),
      revoke: vi.fn(async () => undefined),
      cleanupExpired: vi.fn(async () => 0),
    };
    logger = makeLogger();
    deviceAuth = new DeviceAuthService(
      logger as any,
      makeSecrets(),
      denylist as any
    );
    deviceManager = {
      getDeviceByUuid: vi.fn(async () => ({ ...storedRow })),
      recordDeviceEvent: vi.fn(async () => undefined),
    };
    service = new DeviceTokenRenewalService(
      deviceAuth,
      deviceManager as any,
      logger as any
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('thresholds', () => {
    it('pins the constants both repositories rely on', () => {
      expect(RENEW_MIN_AGE_SECONDS).toBe(20 * 60 * 60);
      expect(RENEW_MAX_ISSUES_PER_DAY).toBe(12);
      expect(RENEWAL_PROOF_PREFIX).toBe(
        'civicpress-broadcast-box/device-token-renew/v1'
      );
    });

    it('a token that is "not due" always has at least 90 days left', async () => {
      // The arithmetic behind the 91-day lifetime: a box that makes contact
      // once in any 90-day period must always arrive with a valid token.
      const { token } = await mint();
      const payload = await deviceAuth.validateToken(token);

      const lifetime = payload!.exp - payload!.iat;
      expect(lifetime - RENEW_MIN_AGE_SECONDS).toBeGreaterThanOrEqual(90 * DAY);
    });
  });

  // PART 0 of the design: one vector, pinned here and in the firmware tests.
  // The private key never appears: the firmware derives it from a seed phrase,
  // the server needs only the public key and the signature.
  describe('the proof (shared test vector)', () => {
    const vector = {
      challenge: '1798502400.dGVzdC12ZWN0b3ItY2hhbGxlbmdlLW1hYw',
      token: 'eyJ0ZXN0IjoidmVjdG9yIn0.dGVzdC12ZWN0b3ItdG9rZW4tc2lnbmF0dXJl',
      publicKeyPem:
        '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAf5iFfDYRUgG+Ni7fP5dEys7DJ+YbdaNvuErqO1pw2fA=\n-----END PUBLIC KEY-----\n',
      signature:
        'Odrmlsiyhpk5A/IRx7RpgEUM/G0xbm0lV+jiH9UmAACibuHkJj0RHAHD/YzerNe5GGO9LZkaad5yKeTKnPXGDA==',
    };

    /** Replace the character at `index` with a different one. */
    const changed = (text: string, index: number, replacement?: string) => {
      const original = text[index];
      const other = replacement ?? (original === 'A' ? 'B' : 'A');
      expect(other).not.toBe(original);
      return text.slice(0, index) + other + text.slice(index + 1);
    };

    it('builds the signed message: prefix LF challenge LF token, no trailing LF', () => {
      const message = buildRenewalProofMessage(vector.challenge, vector.token);

      expect(Buffer.isBuffer(message)).toBe(true);
      expect(message.toString('utf8')).toBe(
        `civicpress-broadcast-box/device-token-renew/v1\n${vector.challenge}\n${vector.token}`
      );
      expect(message.length).toBe(153);
      expect(crypto.createHash('sha256').update(message).digest('hex')).toBe(
        '60562c25c27d2d7e0bea86824ecabe42efc91a81163734033d1040bbd37efd49'
      );
    });

    it('accepts the pinned signature', () => {
      expect(verifyRenewalProof(vector)).toBe(true);
    });

    it('rejects the vector when one character of the challenge is changed', () => {
      expect(
        verifyRenewalProof({
          ...vector,
          challenge: changed(vector.challenge, 0, '2'),
        })
      ).toBe(false);
    });

    it('rejects the vector when one character of the token is changed', () => {
      expect(
        verifyRenewalProof({ ...vector, token: changed(vector.token, 30) })
      ).toBe(false);
    });

    it('rejects the vector when one character of the signature is changed', () => {
      expect(
        verifyRenewalProof({
          ...vector,
          signature: changed(vector.signature, 0),
        })
      ).toBe(false);
    });

    it('rejects a change at every position of the challenge and of the token', () => {
      for (let i = 0; i < vector.challenge.length; i++) {
        expect(
          verifyRenewalProof({
            ...vector,
            challenge: changed(vector.challenge, i),
          }),
          `challenge character ${i}`
        ).toBe(false);
      }
      for (let i = 0; i < vector.token.length; i++) {
        expect(
          verifyRenewalProof({ ...vector, token: changed(vector.token, i) }),
          `token character ${i}`
        ).toBe(false);
      }
    });

    it('rejects a change at every position of the signature', () => {
      // Including the positions where a lenient base64 decoder would hand
      // back the very same 64 bytes: the last data character carries only two
      // significant bits, and the padding carries none.
      expect(vector.signature).toHaveLength(88);
      for (let i = 0; i < vector.signature.length; i++) {
        const original = vector.signature[i];
        const next = BASE64[(BASE64.indexOf(original) + 1) % BASE64.length];
        for (const replacement of new Set([next, 'A', 'B', '=', '-', ' '])) {
          if (replacement === original) continue;
          expect(
            verifyRenewalProof({
              ...vector,
              signature: changed(vector.signature, i, replacement),
            }),
            `signature character ${i} changed from '${original}' to '${replacement}'`
          ).toBe(false);
        }
      }
      // Every other value of the last data character, one by one.
      for (const replacement of BASE64) {
        if (replacement === vector.signature[85]) continue;
        expect(
          verifyRenewalProof({
            ...vector,
            signature: changed(vector.signature, 85, replacement),
          }),
          `last data character changed to '${replacement}'`
        ).toBe(false);
      }
    });

    it('accepts only standard base64 with padding of exactly 64 bytes', () => {
      const bytes = Buffer.from(vector.signature, 'base64');
      expect(bytes).toHaveLength(64);
      const variants: Record<string, string> = {
        empty: '',
        'four characters': 'AAAA',
        '63 bytes': bytes.subarray(0, 63).toString('base64'),
        '65 bytes': Buffer.concat([bytes, Buffer.from([0])]).toString('base64'),
        'without padding': vector.signature.replace(/=+$/, ''),
        'base64url alphabet': bytes.toString('base64url'),
        'base64url alphabet, padded': `${bytes.toString('base64url')}==`,
        'leading space': ` ${vector.signature}`,
        'trailing newline': `${vector.signature}\n`,
        'trailing characters after the padding': `${vector.signature}AAAA`,
        hex: bytes.toString('hex'),
      };

      for (const [name, signature] of Object.entries(variants)) {
        expect(verifyRenewalProof({ ...vector, signature }), name).toBe(false);
      }
    });

    it('rejects a signature made with another key', () => {
      const signature = sign(vector.challenge, vector.token);

      expect(
        verifyRenewalProof({
          ...vector,
          publicKeyPem: BOX_PUBLIC_KEY_PEM,
          signature,
        })
      ).toBe(true);
      expect(verifyRenewalProof({ ...vector, signature })).toBe(false);
    });

    it('answers false, never throws, for a key that cannot be used', () => {
      const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const keys: unknown[] = [
        '',
        'not a key',
        '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n',
        pem(rsa.publicKey),
        undefined,
        null,
        42,
        {},
      ];

      for (const publicKeyPem of keys) {
        let result: unknown;
        expect(() => {
          result = verifyRenewalProof({
            ...vector,
            publicKeyPem: publicKeyPem as any,
          });
        }).not.toThrow();
        expect(result).toBe(false);
      }
    });

    it('answers false, never throws, for input that is not text', () => {
      const junk: unknown[] = [undefined, null, 0, 42, true, {}, [], ['x']];

      for (const value of junk) {
        for (const field of ['challenge', 'token', 'signature'] as const) {
          let result: unknown;
          expect(() => {
            result = verifyRenewalProof({ ...vector, [field]: value as any });
          }).not.toThrow();
          expect(result, `${field} = ${String(value)}`).toBe(false);
        }
      }
      expect(verifyRenewalProof(undefined as any)).toBe(false);
      expect(verifyRenewalProof(null as any)).toBe(false);
    });

    it('refuses a challenge or token holding a line feed (the three lines would be ambiguous)', () => {
      // 'a' LF 'b' + 'c' and 'a' + 'b' LF 'c' would build the same message.
      const challenge = 'a';
      const token = 'b\nc';
      const signature = sign(challenge, token);
      expect(
        buildRenewalProofMessage('a\nb', 'c').equals(
          buildRenewalProofMessage(challenge, token)
        )
      ).toBe(true);

      const proof = { publicKeyPem: BOX_PUBLIC_KEY_PEM, signature };
      expect(verifyRenewalProof({ ...proof, challenge, token })).toBe(false);
      expect(
        verifyRenewalProof({ ...proof, challenge: 'a\nb', token: 'c' })
      ).toBe(false);
    });
  });

  describe('when a token is due', () => {
    it('is not due at 19 h 59 min 59 s and due at 20 h', async () => {
      const { token } = await mint();
      const device = await gate(token);

      at(20 * HOUR - 1);
      expect(await service.renew(device, token, {})).toEqual({
        outcome: 'not_due',
      });

      at(20 * HOUR);
      const due: any = await service.renew(device, token, {});
      expect(due.outcome).toBe('proof_required');
    });

    it('is not due for a brand-new token, whatever the body says', async () => {
      const { token } = await mint();
      const device = await gate(token);
      const challenge = deviceAuth.createRenewalChallenge(row.id);

      expect(
        await service.renew(device, token, {
          challenge,
          signature: sign(challenge, token),
        })
      ).toEqual({ outcome: 'not_due' });
    });

    it('is not due when the issue time is unknown or lies in the future', async () => {
      at(30 * HOUR);
      const now = Math.floor(Date.now() / 1000);

      for (const tokenIssuedAt of [
        undefined,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        now + 1,
        now + 365 * DAY,
        '0' as any,
      ]) {
        expect(
          await service.renew(deviceObject({ tokenIssuedAt }), 'opaque', {})
        ).toEqual({ outcome: 'not_due' });
      }
    });

    it('decides "not due" without logging, recording or issuing anything', async () => {
      const { token } = await mint();
      const device = await gate(token);
      const generate = vi.spyOn(deviceAuth, 'generateToken');
      logger.info.mockClear();

      at(19 * HOUR);
      await service.renew(device, token, {});

      expect(generate).not.toHaveBeenCalled();
      expect(deviceManager.recordDeviceEvent).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('answers "not due" before looking at the signing key', async () => {
      const { token } = await mint();
      storedRow.publicKey = undefined;
      const device = await gate(token);

      at(19 * HOUR);
      expect(await service.renew(device, token, {})).toEqual({
        outcome: 'not_due',
      });
    });
  });

  describe('a device without a usable signing key (403 SIGNING_KEY_REQUIRED)', () => {
    const rsaPem = pem(
      crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
    );

    it.each([
      ['no key on the row', undefined],
      ['an empty key', ''],
      ['a garbage key', 'this is not a PEM public key'],
      [
        'a truncated key',
        '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n',
      ],
      ['a key of another kind (RSA)', rsaPem],
    ])('refuses %s', async (_name, publicKey) => {
      const { token } = await mint();
      storedRow.publicKey = publicKey;
      const device = await gate(token);
      const generate = vi.spyOn(deviceAuth, 'generateToken');

      at(21 * HOUR);
      const result = await service.renew(device, token, {});

      expect(result).toMatchObject({
        outcome: 'refused',
        status: 403,
        code: 'SIGNING_KEY_REQUIRED',
      });
      expect(generate).not.toHaveBeenCalled();
    });

    it('refuses even when the request carries a well-formed proof', async () => {
      const { token } = await mint();
      storedRow.publicKey = undefined;
      const device = await gate(token);

      at(21 * HOUR);
      const challenge = deviceAuth.createRenewalChallenge(row.id);
      const result = await service.renew(device, token, {
        challenge,
        signature: sign(challenge, token),
      });

      expect(result).toMatchObject({
        outcome: 'refused',
        status: 403,
        code: 'SIGNING_KEY_REQUIRED',
      });
      expect(events('device.token_issued')).toHaveLength(0);
    });
  });

  describe('the challenge', () => {
    let token: string;
    let device: AuthenticatedDeviceConnection;

    beforeEach(async () => {
      ({ token } = await mint());
      device = await gate(token);
      at(21 * HOUR);
    });

    it.each([
      ['an empty object', {}],
      ['nothing', undefined],
      ['null', null],
      ['a string', 'renew please'],
      ['a number', 7],
      ['an array', []],
      ['an array holding a proof', [{ challenge: 'x', signature: 'y' }]],
    ])('asks for a proof when the body is %s', async (_name, body) => {
      const result: any = await service.renew(device, token, body);

      expect(result.outcome).toBe('proof_required');
      expect(result.challenge).toMatch(/^[0-9]+\.[A-Za-z0-9_-]{43}$/);
      expect(deviceAuth.isRenewalChallengeValid(result.challenge, row.id)).toBe(
        true
      );
      expect(Object.keys(result).sort()).toEqual(['challenge', 'outcome']);
    });

    it('binds the challenge to the device of the row', async () => {
      const result: any = await service.renew(device, token, {});

      expect(
        deviceAuth.isRenewalChallengeValid(result.challenge, 'another-device')
      ).toBe(false);
    });

    it('treats a proof that is not two short strings as no proof at all', async () => {
      const challenge = deviceAuth.createRenewalChallenge(row.id);
      const signature = sign(challenge, token);
      const generate = vi.spyOn(deviceAuth, 'generateToken');
      expect(RENEWAL_CHALLENGE_MAX_LENGTH).toBeGreaterThanOrEqual(
        challenge.length
      );
      expect(RENEWAL_SIGNATURE_MAX_LENGTH).toBeGreaterThanOrEqual(
        signature.length
      );
      const bodies: unknown[] = [
        { challenge },
        { signature },
        { challenge, signature: null },
        { challenge, signature: 12345 },
        { challenge, signature: [signature] },
        { challenge, signature: { toString: () => signature } },
        { challenge: [challenge], signature },
        { challenge: Number(challenge.split('.')[0]), signature },
        { challenge: { toString: () => challenge }, signature },
        { challenge: null, signature },
        {
          challenge,
          signature: signature.padEnd(RENEWAL_SIGNATURE_MAX_LENGTH + 1, '='),
        },
        { challenge, signature: 'A'.repeat(5 * 1024 * 1024) },
        {
          challenge: challenge.padEnd(RENEWAL_CHALLENGE_MAX_LENGTH + 1, 'A'),
          signature,
        },
        { challenge: '9'.repeat(5 * 1024 * 1024), signature },
        { CHALLENGE: challenge, SIGNATURE: signature },
        { proof: { challenge, signature } },
      ];

      for (const body of bodies) {
        const result: any = await service.renew(device, token, body);
        expect(result.outcome, JSON.stringify(body).slice(0, 80)).toBe(
          'proof_required'
        );
        expect(result.challenge).toBe(challenge);
      }
      expect(generate).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('answers a challenge older than 120 s with a new one and issues nothing', async () => {
      const first: any = await service.renew(device, token, {});
      const signature = sign(first.challenge, token);
      const generate = vi.spyOn(deviceAuth, 'generateToken');

      at(21 * HOUR + 121);
      const late: any = await service.renew(device, token, {
        challenge: first.challenge,
        signature,
      });

      expect(late.outcome).toBe('proof_required');
      expect(late.challenge).not.toBe(first.challenge);
      expect(deviceAuth.isRenewalChallengeValid(late.challenge, row.id)).toBe(
        true
      );
      expect(generate).not.toHaveBeenCalled();
      expect(events()).toHaveLength(0);
    });

    it('still accepts the challenge 120 s after it was handed out', async () => {
      const first: any = await service.renew(device, token, {});

      at(21 * HOUR + 120);
      const result: any = await service.renew(device, token, {
        challenge: first.challenge,
        signature: sign(first.challenge, token),
      });

      expect(result.outcome).toBe('issued');
    });

    it('does not accept a challenge handed to another device', async () => {
      const foreign = deviceAuth.createRenewalChallenge('another-device');

      const result: any = await service.renew(device, token, {
        challenge: foreign,
        signature: sign(foreign, token),
      });

      expect(result.outcome).toBe('proof_required');
      expect(result.challenge).not.toBe(foreign);
    });

    it('does not accept a challenge it did not make', async () => {
      const first: any = await service.renew(device, token, {});
      const [issuedAt, mac] = first.challenge.split('.');
      const forged = `${issuedAt}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`;

      const result: any = await service.renew(device, token, {
        challenge: forged,
        signature: sign(forged, token),
      });

      expect(result.outcome).toBe('proof_required');
      expect(events()).toHaveLength(0);
    });
  });

  describe('the proof (403 INVALID_PROOF)', () => {
    let token: string;
    let device: AuthenticatedDeviceConnection;
    let challenge: string;

    beforeEach(async () => {
      ({ token } = await mint());
      device = await gate(token);
      at(21 * HOUR);
      challenge = ((await service.renew(device, token, {})) as any).challenge;
    });

    const expectInvalidProof = (result: unknown) =>
      expect(result).toMatchObject({
        outcome: 'refused',
        status: 403,
        code: 'INVALID_PROOF',
      });

    it('refuses a signature made with another key', async () => {
      const generate = vi.spyOn(deviceAuth, 'generateToken');

      const result = await service.renew(device, token, {
        challenge,
        signature: sign(challenge, token, strangerKey.privateKey),
      });

      expectInvalidProof(result);
      expect(generate).not.toHaveBeenCalled();
      expect(events('device.token_issued')).toHaveLength(0);
    });

    it('refuses a proof made for another token of the same device', async () => {
      const { token: otherToken } = await mint();

      expectInvalidProof(
        await service.renew(device, token, {
          challenge,
          signature: sign(challenge, otherToken),
        })
      );
    });

    it('refuses a proof made for another challenge', async () => {
      at(21 * HOUR + 1);
      const later = ((await service.renew(device, token, {})) as any).challenge;
      expect(later).not.toBe(challenge);

      expectInvalidProof(
        await service.renew(device, token, {
          challenge,
          signature: sign(later, token),
        })
      );
    });

    it('refuses a manifest-style signature over other bytes', async () => {
      const signature = crypto
        .sign(
          null,
          Buffer.from(JSON.stringify({ challenge, token }), 'utf8'),
          boxKey.privateKey
        )
        .toString('base64');

      expectInvalidProof(
        await service.renew(device, token, { challenge, signature })
      );
    });

    it('refuses, and never throws on, a signature that is not 64 bytes of standard base64', async () => {
      const good = sign(challenge, token);
      const bytes = Buffer.from(good, 'base64');
      const signatures = [
        '',
        'AAAA',
        '!!!! not base64 !!!!',
        bytes.subarray(0, 63).toString('base64'),
        Buffer.concat([bytes, Buffer.from([0])]).toString('base64'),
        bytes.toString('base64url'),
        good.replace(/=+$/, ''),
        `${good}\n`,
        bytes.toString('hex'),
      ];

      for (const signature of signatures) {
        expectInvalidProof(
          await service.renew(device, token, { challenge, signature })
        );
      }
      // The untouched signature is good: only the changes were refused.
      expect(
        (await service.renew(device, token, { challenge, signature: good }))
          .outcome
      ).toBe('issued');
    });
  });

  describe('issuing', () => {
    it('issues a 91-day token for a valid proof', async () => {
      const { token } = await mint();
      at(21 * HOUR);

      const { result } = await renewWithProof(token);

      expect(result.outcome).toBe('issued');
      expect(Object.keys(result).sort()).toEqual([
        'expiresAt',
        'outcome',
        'reissue',
        'token',
      ]);
      expect(result.reissue).toBe(false);
      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(result.expiresAt.getTime()).toBe(
        T0.getTime() + (21 * HOUR + 91 * DAY) * 1000
      );
      expect(result.token).not.toBe(token);
      const payload = await deviceAuth.validateToken(result.token);
      expect(payload).toMatchObject({
        type: 'device',
        deviceId: row.id,
        deviceUuid: row.deviceUuid,
        organizationId: row.organizationId,
        iat: T0.getTime() / 1000 + 21 * HOUR,
        exp: T0.getTime() / 1000 + 21 * HOUR + 91 * DAY,
      });
    });

    it('never cancels the presented token: both stay valid to their own expiry', async () => {
      const { token, expiresAt } = await mint();
      at(21 * HOUR);

      const { result } = await renewWithProof(token);

      expect(await deviceAuth.validateToken(result.token)).not.toBeNull();
      expect(await deviceAuth.validateToken(token)).not.toBeNull();
      expect(denylist.revoke).not.toHaveBeenCalled();

      // One second before the old token's own expiry it is still accepted.
      vi.setSystemTime(new Date(expiresAt.getTime() - 1000));
      expect(await deviceAuth.validateToken(token)).not.toBeNull();
      expect(await gate(token)).toMatchObject({ deviceId: row.id });
      expect(denylist.revoke).not.toHaveBeenCalled();
    });

    it('issues for the identity of the device object it is given, not the one in the token', async () => {
      // A token minted when the row still carried other ids: the gate reports
      // the row, and the new token must carry the row's identity.
      const { token } = await mint({
        deviceId: 'id-in-the-old-token',
        deviceUuid: row.deviceUuid,
        organizationId: 'org-in-the-old-token',
      });
      at(21 * HOUR);
      const device = await gate(token);
      expect(device.deviceId).toBe(row.id);

      const { result } = await renewWithProof(token, { device });

      const payload = await deviceAuth.validateToken(result.token);
      expect(payload).toMatchObject({
        deviceId: row.id,
        deviceUuid: row.deviceUuid,
        organizationId: 'org-of-the-row',
      });
    });

    it('records device.token_issued with the new and the previous expiry', async () => {
      const { token, expiresAt: previous } = await mint();
      at(21 * HOUR);

      const { result } = await renewWithProof(token);

      expect(events()).toEqual([
        {
          deviceId: row.id,
          eventType: 'device.token_issued',
          data: {
            expiresAt: result.expiresAt.toISOString(),
            previousExpiresAt: previous.toISOString(),
            reissue: false,
          },
        },
      ]);
    });

    it('says who, until when and whether it is a reissue in the text of the log line', async () => {
      const { token, expiresAt: previous } = await mint();
      at(21 * HOUR);
      logger.info.mockClear();

      const { result } = await renewWithProof(token);

      expect(logger.info).toHaveBeenCalledTimes(1);
      const [message, context] = logger.info.mock.calls[0];
      expect(message).toBe(
        `Device token issued by renewal: device 7b0f6c1e, expires ${result.expiresAt.toISOString()}, previous token expires ${previous.toISOString()}, reissue no`
      );
      expect(context).toMatchObject({
        operation: 'broadcast-box:device-token:renewed',
        deviceId: row.id,
        expiresAt: result.expiresAt.toISOString(),
        previousExpiresAt: previous.toISOString(),
        reissue: false,
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('makes the renewed token wait its own 20 hours', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      const { result } = await renewWithProof(token);
      const renewed = await gate(result.token);

      at(21 * HOUR + 20 * HOUR - 1);
      expect(await service.renew(renewed, result.token, {})).toEqual({
        outcome: 'not_due',
      });

      at(21 * HOUR + 20 * HOUR);
      expect(
        ((await service.renew(renewed, result.token, {})) as any).outcome
      ).toBe('proof_required');
    });

    it('needs the presented token to build the proof from', async () => {
      at(21 * HOUR);

      await expect(
        service.renew(deviceObject(), '', {})
      ).rejects.toBeInstanceOf(TypeError);
      await expect(
        service.renew(deviceObject(), undefined as any, {})
      ).rejects.toBeInstanceOf(TypeError);
    });
  });

  describe('a replayed request', () => {
    it('issues nothing once the challenge is older than 120 s', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      const { device, proof, result } = await renewWithProof(token);
      expect(result.outcome).toBe('issued');
      const generate = vi.spyOn(deviceAuth, 'generateToken');

      at(21 * HOUR + 121);
      const replay: any = await service.renew(device, token, proof);

      expect(replay.outcome).toBe('proof_required');
      expect(replay.challenge).not.toBe(proof.challenge);
      expect(generate).not.toHaveBeenCalled();
      expect(events('device.token_issued')).toHaveLength(1);
    });

    it('inside the 120 s is one more issue, marked as a reissue', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      const { device, proof } = await renewWithProof(token);

      at(21 * HOUR + 60);
      const replay: any = await service.renew(device, token, proof);

      expect(replay.outcome).toBe('issued');
      expect(replay.reissue).toBe(true);
    });
  });

  describe('reissue', () => {
    it('marks a second issue inside 20 hours and warns about it', async () => {
      // The reply carrying the first new token was lost: the box asks again
      // with the token it still has.
      const { token } = await mint();
      at(21 * HOUR);
      const first = await renewWithProof(token);
      logger.info.mockClear();

      at(21 * HOUR + 300);
      const second = await renewWithProof(token);

      expect(first.result.reissue).toBe(false);
      expect(second.result.outcome).toBe('issued');
      expect(second.result.reissue).toBe(true);
      expect(second.result.token).not.toBe(first.result.token);
      expect(messages('info')[0]).toContain('reissue yes');
      const warnings = messages('warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('issued again');
      expect(warnings[0]).toContain('device 7b0f6c1e');
      expect(events('device.token_issued').map((e) => e.data.reissue)).toEqual([
        false,
        true,
      ]);
      // All three tokens are accepted: nothing was retired.
      for (const t of [token, first.result.token, second.result.token]) {
        expect(await deviceAuth.validateToken(t)).not.toBeNull();
      }
    });

    it('does not mark an issue 20 hours or more after the previous one', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      const first = await renewWithProof(token);

      at(21 * HOUR + 20 * HOUR - 1);
      const early = await renewWithProof(token);
      at(21 * HOUR + 40 * HOUR - 1);
      const onTime = await renewWithProof(first.result.token);

      expect(early.result.reissue).toBe(true);
      expect(onTime.result.outcome).toBe('issued');
      expect(onTime.result.reissue).toBe(false);
    });

    it('keeps the count per device', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      await renewWithProof(token);

      const other = deviceObject({ deviceId: 'another-device-id' });
      const { result } = await renewWithProof('another-opaque-token', {
        device: other,
      });

      expect(result.outcome).toBe('issued');
      expect(result.reissue).toBe(false);
    });
  });

  describe('the daily allowance (429 RENEWAL_RATE_LIMITED)', () => {
    /** Issue `count` tokens, 10 s apart, starting at `start`. */
    async function issue(token: string, count: number, start: number) {
      for (let i = 0; i < count; i++) {
        at(start + i * 10);
        const { result } = await renewWithProof(token);
        expect(result.outcome, `issue ${i + 1}`).toBe('issued');
      }
    }

    it('refuses the 13th issue within 24 hours and allows it again after the window', async () => {
      const { token } = await mint();
      const start = 21 * HOUR;
      await issue(token, 12, start);

      at(start + 200);
      const thirteenth = await renewWithProof(token);
      expect(thirteenth.result).toMatchObject({
        outcome: 'refused',
        status: 429,
        code: 'RENEWAL_RATE_LIMITED',
      });
      expect(events('device.token_issued')).toHaveLength(12);

      // One second before the first issue leaves the window: still refused.
      at(start + DAY - 1);
      expect((await renewWithProof(token)).result.outcome).toBe('refused');

      // The first issue is now 24 h old: one slot is free again.
      at(start + DAY);
      expect((await renewWithProof(token)).result.outcome).toBe('issued');
      expect((await renewWithProof(token)).result.outcome).toBe('refused');
      // The token the box presented all along is still good.
      expect(await deviceAuth.validateToken(token)).not.toBeNull();
    });

    it('counts per device', async () => {
      const { token } = await mint();
      const start = 21 * HOUR;
      await issue(token, 12, start);

      at(start + 200);
      const other = deviceObject({ deviceId: 'another-device-id' });
      const { result } = await renewWithProof('another-opaque-token', {
        device: other,
      });

      expect(result.outcome).toBe('issued');
    });

    it('is looked at only after the proof: a bad proof at a full allowance is INVALID_PROOF', async () => {
      const { token } = await mint();
      const start = 21 * HOUR;
      await issue(token, 12, start);
      at(start + 200);
      const device = await gate(token);

      const asked: any = await service.renew(device, token, {});
      expect(asked.outcome).toBe('proof_required');

      const bad = await service.renew(device, token, {
        challenge: asked.challenge,
        signature: sign(asked.challenge, token, strangerKey.privateKey),
      });
      expect(bad).toMatchObject({ status: 403, code: 'INVALID_PROOF' });
    });

    it('lets only one of two simultaneous requests take the last slot', async () => {
      const { token } = await mint();
      const start = 21 * HOUR;
      await issue(token, 11, start);
      at(start + 200);
      const device = await gate(token);
      const asked: any = await service.renew(device, token, {});
      const proof = {
        challenge: asked.challenge,
        signature: sign(asked.challenge, token),
      };

      const results: any[] = await Promise.all([
        service.renew(device, token, proof),
        service.renew(device, token, proof),
      ]);

      expect(results.map((r) => r.outcome).sort()).toEqual([
        'issued',
        'refused',
      ]);
      expect(results.find((r) => r.outcome === 'refused')).toMatchObject({
        status: 429,
        code: 'RENEWAL_RATE_LIMITED',
      });
      expect(events('device.token_issued')).toHaveLength(12);
    });

    it('does not count an issue that failed', async () => {
      const { token } = await mint();
      const start = 21 * HOUR;
      await issue(token, 11, start);
      at(start + 200);
      const device = await gate(token);
      const asked: any = await service.renew(device, token, {});
      const proof = {
        challenge: asked.challenge,
        signature: sign(asked.challenge, token),
      };
      vi.spyOn(deviceAuth, 'generateToken').mockRejectedValueOnce(
        new Error('signing failed')
      );

      await expect(service.renew(device, token, proof)).rejects.toThrow(
        'signing failed'
      );

      // The failed attempt took no slot: the twelfth issue still works...
      const twelfth: any = await service.renew(device, token, proof);
      expect(twelfth.outcome).toBe('issued');
      // ...and the thirteenth is refused.
      expect(await service.renew(device, token, proof)).toMatchObject({
        status: 429,
      });
      expect(events('device.token_issued')).toHaveLength(12);
    });
  });

  describe('refusals are visible, once a day', () => {
    it('warns with device and code in the text and records an event', async () => {
      const { token, expiresAt } = await mint();
      storedRow.publicKey = undefined;
      const device = await gate(token);
      at(21 * HOUR);

      await service.renew(device, token, {});

      const warnings = messages('warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Device token renewal refused');
      expect(warnings[0]).toContain('device 7b0f6c1e');
      expect(warnings[0]).toContain('code SIGNING_KEY_REQUIRED');
      expect(warnings[0]).toContain(expiresAt.toISOString());
      expect(logger.warn.mock.calls[0][1]).toMatchObject({
        operation: 'broadcast-box:device-token:renewal-refused',
        deviceId: row.id,
        code: 'SIGNING_KEY_REQUIRED',
      });
      expect(events()).toEqual([
        {
          deviceId: row.id,
          eventType: 'device.token_renewal_refused',
          data: { code: 'SIGNING_KEY_REQUIRED' },
        },
      ]);
    });

    it('answers every refusal but logs it at most once per device and code in 24 hours', async () => {
      const { token } = await mint();
      storedRow.publicKey = undefined;
      const device = await gate(token);
      const start = 21 * HOUR;

      // A box without a key asks every hour.
      for (let hour = 0; hour < 24; hour++) {
        at(start + hour * HOUR);
        expect(await service.renew(device, token, {})).toMatchObject({
          outcome: 'refused',
          code: 'SIGNING_KEY_REQUIRED',
        });
      }
      expect(messages('warn')).toHaveLength(1);
      expect(events('device.token_renewal_refused')).toHaveLength(1);

      at(start + DAY - 1);
      await service.renew(device, token, {});
      expect(messages('warn')).toHaveLength(1);

      at(start + DAY);
      await service.renew(device, token, {});
      expect(messages('warn')).toHaveLength(2);
      expect(events('device.token_renewal_refused')).toHaveLength(2);
    });

    it('logs each code and each device separately', async () => {
      at(21 * HOUR);
      const keyless = deviceObject({ publicKey: undefined });
      const otherKeyless = deviceObject({
        deviceId: 'another-device-id',
        publicKey: undefined,
      });
      const keyed = deviceObject();
      const challenge = deviceAuth.createRenewalChallenge(row.id);
      const badProof = {
        challenge,
        signature: sign(challenge, 'opaque', strangerKey.privateKey),
      };

      await service.renew(keyless, 'opaque', {});
      await service.renew(keyless, 'opaque', {});
      await service.renew(otherKeyless, 'opaque', {});
      await service.renew(keyed, 'opaque', badProof);
      await service.renew(keyed, 'opaque', badProof);

      expect(
        events('device.token_renewal_refused').map(
          (e) => `${e.deviceId} ${e.data.code}`
        )
      ).toEqual([
        `${row.id} SIGNING_KEY_REQUIRED`,
        'another-device-id SIGNING_KEY_REQUIRED',
        `${row.id} INVALID_PROOF`,
      ]);
      expect(messages('warn')).toHaveLength(3);
    });

    it('logs the rate limit once, however often the box comes back', async () => {
      const { token } = await mint();
      const start = 21 * HOUR;
      for (let i = 0; i < 12; i++) {
        at(start + i * 10);
        await renewWithProof(token);
      }
      logger.warn.mockClear();

      for (let i = 0; i < 5; i++) {
        at(start + 200 + i * 300);
        expect((await renewWithProof(token)).result.status).toBe(429);
      }

      const refusals = messages('warn').filter((m) => m.includes('refused'));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toContain('code RENEWAL_RATE_LIMITED');
      expect(events('device.token_renewal_refused').map((e) => e.data)).toEqual(
        [{ code: 'RENEWAL_RATE_LIMITED' }]
      );
    });

    it('gives the route a message for each refusal, without secrets', async () => {
      at(21 * HOUR);
      const challenge = deviceAuth.createRenewalChallenge(row.id);
      const signature = sign(challenge, 'opaque', strangerKey.privateKey);

      const noKey: any = await service.renew(
        deviceObject({ publicKey: undefined }),
        'opaque',
        {}
      );
      const badProof: any = await service.renew(deviceObject(), 'opaque', {
        challenge,
        signature,
      });

      for (const refusal of [noKey, badProof]) {
        expect(Object.keys(refusal).sort()).toEqual([
          'code',
          'message',
          'outcome',
          'status',
        ]);
        expect(typeof refusal.message).toBe('string');
        expect(refusal.message.length).toBeGreaterThan(10);
        expect(JSON.stringify(refusal)).not.toContain(challenge);
        expect(JSON.stringify(refusal)).not.toContain(signature);
        expect(JSON.stringify(refusal)).not.toContain('opaque');
      }
    });
  });

  describe('when the event store fails', () => {
    it('still issues the token', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      deviceManager.recordDeviceEvent.mockRejectedValue(
        new Error('database is locked')
      );

      const { result } = await renewWithProof(token);

      expect(result.outcome).toBe('issued');
      expect(await deviceAuth.validateToken(result.token)).not.toBeNull();
      const warnings = messages('warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('device.token_issued');
      expect(warnings[0]).toContain('device 7b0f6c1e');
    });

    it('still issues when recording throws instead of rejecting', async () => {
      const { token } = await mint();
      at(21 * HOUR);
      deviceManager.recordDeviceEvent.mockImplementation(() => {
        throw new Error('no database');
      });

      const { result } = await renewWithProof(token);

      expect(result.outcome).toBe('issued');
    });

    it('still answers the refusal', async () => {
      at(21 * HOUR);
      deviceManager.recordDeviceEvent.mockRejectedValue(
        new Error('database is locked')
      );

      const result = await service.renew(
        deviceObject({ publicKey: undefined }),
        'opaque',
        {}
      );

      expect(result).toMatchObject({
        outcome: 'refused',
        status: 403,
        code: 'SIGNING_KEY_REQUIRED',
      });
    });
  });

  describe('secrecy', () => {
    it('puts no token, signature or challenge into a log line, an event or a refusal', async () => {
      const printed: unknown[][] = [];
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          printed.push(args);
        });
      }
      // Every token, signature and challenge that passes through the service.
      const secrets = new Set<string>();
      const remember = (...values: string[]) => {
        for (const value of values) secrets.add(value);
      };
      const refusals: unknown[] = [];

      // 1. A healthy box: not due, then due, proof, issue; a lost reply; a
      //    replay; a stale challenge.
      const { token } = await mint();
      remember(token);
      const device = await gate(token);
      await service.renew(device, token, {});
      at(21 * HOUR);
      const first = await renewWithProof(token);
      remember(first.proof.challenge, first.proof.signature);
      remember(first.result.token);
      at(21 * HOUR + 30);
      const second = await renewWithProof(token);
      remember(second.proof.challenge, second.proof.signature);
      remember(second.result.token);
      at(21 * HOUR + 400);
      const stale: any = await service.renew(device, token, first.proof);
      remember(stale.challenge);

      // 2. A stolen token without the key.
      const forgedSignature = sign(
        stale.challenge,
        token,
        strangerKey.privateKey
      );
      remember(forgedSignature);
      refusals.push(
        await service.renew(device, token, {
          challenge: stale.challenge,
          signature: forgedSignature,
        })
      );

      // 3. The allowance runs out.
      for (let i = 0; i < 12; i++) {
        at(21 * HOUR + 500 + i);
        const { proof, result } = await renewWithProof(token);
        remember(proof.challenge, proof.signature);
        if (result.outcome === 'issued') remember(result.token);
        else refusals.push(result);
      }

      // 4. A row without a key, and an event store that fails.
      storedRow.publicKey = undefined;
      const keyless = await gate(token);
      refusals.push(await service.renew(keyless, token, first.proof));
      storedRow.publicKey = BOX_PUBLIC_KEY_PEM;
      deviceManager.recordDeviceEvent.mockRejectedValue(
        new Error('database is locked')
      );
      at(21 * HOUR + DAY + 600);
      const last = await renewWithProof(token);
      remember(last.proof.challenge, last.proof.signature, last.result.token);

      expect(refusals.map((r: any) => r.code)).toEqual(
        expect.arrayContaining([
          'INVALID_PROOF',
          'RENEWAL_RATE_LIMITED',
          'SIGNING_KEY_REQUIRED',
        ])
      );
      expect(last.result.outcome).toBe('issued');
      expect(logger.info.mock.calls.length).toBeGreaterThan(5);
      expect(logger.warn.mock.calls.length).toBeGreaterThan(3);

      const written = JSON.stringify({
        logger: {
          info: logger.info.mock.calls,
          warn: logger.warn.mock.calls,
          error: logger.error.mock.calls,
          debug: logger.debug.mock.calls,
        },
        printed,
        events: deviceManager.recordDeviceEvent.mock.calls,
        refusals,
      });
      // No run of 16 characters of any of them, wherever it starts.
      const RUN = 16;
      const writtenRuns = new Set<string>();
      for (let i = 0; i + RUN <= written.length; i++) {
        writtenRuns.add(written.slice(i, i + RUN));
      }
      let runsChecked = 0;
      for (const secret of secrets) {
        for (let i = 0; i + RUN <= secret.length; i++) {
          runsChecked++;
          if (writtenRuns.has(secret.slice(i, i + RUN))) {
            throw new Error(
              `characters ${i}-${i + RUN - 1} of a token, signature or challenge were written`
            );
          }
        }
      }
      expect(secrets.size).toBeGreaterThan(40);
      expect(runsChecked).toBeGreaterThan(5000);
    });
  });

  describe('memory', () => {
    const tracked = () => ({
      issues: (service as any).issuesByDevice.size as number,
      refusals: (service as any).refusalLogByDevice.size as number,
    });

    it('forgets issues and logged refusals once they are older than their window', async () => {
      at(21 * HOUR);
      // 40 devices renew once, 40 others are refused once.
      for (let i = 0; i < 40; i++) {
        const renewing = deviceObject({ deviceId: `renewing-${i}` });
        const { result } = await renewWithProof(`opaque-${i}`, {
          device: renewing,
        });
        expect(result.outcome).toBe('issued');
        await service.renew(
          deviceObject({ deviceId: `keyless-${i}`, publicKey: undefined }),
          'opaque',
          {}
        );
      }
      expect(tracked()).toEqual({ issues: 40, refusals: 40 });

      // A day later one unrelated device touches each map.
      at(21 * HOUR + DAY);
      await renewWithProof('opaque-late', {
        device: deviceObject({ deviceId: 'late-renewing' }),
      });
      await service.renew(
        deviceObject({ deviceId: 'late-keyless', publicKey: undefined }),
        'opaque',
        {}
      );

      expect(tracked()).toEqual({ issues: 1, refusals: 1 });
    });

    it('an issue alone also forgets logged refusals older than their window', async () => {
      at(21 * HOUR);
      for (let i = 0; i < 3; i++) {
        await service.renew(
          deviceObject({ deviceId: `keyless-${i}`, publicKey: undefined }),
          'opaque',
          {}
        );
      }
      expect(tracked()).toEqual({ issues: 0, refusals: 3 });

      // A day later no device is refused, one renews.
      at(21 * HOUR + DAY);
      const { result } = await renewWithProof('opaque-late', {
        device: deviceObject({ deviceId: 'late-renewing' }),
      });
      expect(result.outcome).toBe('issued');

      expect(tracked()).toEqual({ issues: 1, refusals: 0 });
    });

    it('holds at most the allowance per device, however often it asks', async () => {
      const { token } = await mint();
      for (let i = 0; i < 60; i++) {
        at(21 * HOUR + i * 60);
        await renewWithProof(token);
      }

      expect((service as any).issuesByDevice.get(row.id)).toHaveLength(
        RENEW_MAX_ISSUES_PER_DAY
      );
      expect(tracked()).toEqual({ issues: 1, refusals: 1 });
    });
  });
});
