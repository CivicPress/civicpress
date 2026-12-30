/**
 * Device gate Unit Tests (authenticateDeviceToken / authenticateDeviceConnection)
 *
 * The gate decides which devices may connect, upload and renew. Token renewal
 * made it return more (the validated token's issue time and expiry, the row's
 * public key) and say more at connect time (the token's expiry, a warning when
 * it runs out soon). These tests pin three things: who is admitted has not
 * changed, the connect-time lines say what an operator needs in their TEXT (the
 * server's logger prints nothing else), and the extra fields never travel on
 * into a WebSocket auth result.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import type { Logger, SecretsManager } from '@civicpress/core';

interface LoggedLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  context: unknown;
}

const logged = vi.hoisted(() => ({ lines: [] as LoggedLine[] }));

// The gate logs through core's coreInfo / coreWarn / coreDebug. Capture the
// message AND the context of every call made anywhere below the test, so the
// secrecy assertions cover the token service's own lines too.
vi.mock('@civicpress/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@civicpress/core')>();
  const capture =
    (level: LoggedLine['level']) => (message: string, context?: unknown) => {
      logged.lines.push({ level, message, context });
    };
  return {
    ...actual,
    coreDebug: capture('debug'),
    coreInfo: capture('info'),
    coreWarn: capture('warn'),
    coreError: (message: unknown, ...rest: unknown[]) => {
      logged.lines.push({
        level: 'error',
        message: String(message),
        context: rest,
      });
    },
  };
});

import { DeviceAuthService } from '../services/device-auth.js';
import {
  authenticateDeviceConnection,
  authenticateDeviceToken,
  DeviceAuthenticationError,
} from '../services/device-websocket-auth.js';
import { createDeviceRoomHandler } from '../realtime/device-room-handler.js';

const DAY_SECONDS = 24 * 60 * 60;
const MINTED_AT = new Date('2026-12-29T10:00:00Z');

const PUBLIC_KEY_PEM =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAf5iFfDYRUgG+Ni7fP5dEys7DJ+YbdaNvuErqO1pw2fA=\n-----END PUBLIC KEY-----\n';

/** The device row as stored: the identity every answer must come from. */
const row = {
  id: '7b0f6c1e-3f5a-4a55-9a43-0d6f1c2b3a4d',
  deviceUuid: '0c9d2f6e-51b7-4a0e-8f3c-6f1d2e3a4b5c',
  organizationId: 'org-of-the-row',
  name: 'Council Chamber',
  status: 'active',
  publicKey: PUBLIC_KEY_PEM,
  capabilities: {},
  config: {},
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

function makeSecrets(): SecretsManager {
  return {
    deriveKey: vi.fn((scope: string, info?: string) =>
      crypto
        .createHash('sha256')
        .update(`gate-test|${scope}|${info ?? 'default'}`)
        .digest()
    ),
  } as unknown as SecretsManager;
}

function makeDeviceManager(stored: Record<string, unknown> | null = row) {
  return {
    getDeviceByUuid: vi.fn(async () => (stored ? { ...stored } : null)),
  } as any;
}

const lines = (level: LoggedLine['level']) =>
  logged.lines.filter((line) => line.level === level);
const everythingLogged = () => JSON.stringify(logged.lines);

describe('device gate', () => {
  let deviceAuth: DeviceAuthService;
  let deviceManager: any;

  /** A token the real service minted for the row at MINTED_AT. */
  async function mintToken() {
    return deviceAuth.generateToken({
      deviceId: row.id,
      deviceUuid: row.deviceUuid,
      organizationId: row.organizationId,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(MINTED_AT);
    logged.lines.length = 0;
    deviceAuth = new DeviceAuthService(logger, makeSecrets());
    deviceManager = makeDeviceManager();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('authenticateDeviceToken', () => {
    it("returns the row's identity, the token's issue time and expiry, and the row's public key", async () => {
      const { token, expiresAt } = await mintToken();

      const device = await authenticateDeviceToken(
        token,
        deviceAuth,
        deviceManager,
        logger
      );

      expect(device).toEqual({
        deviceId: row.id,
        deviceUuid: row.deviceUuid,
        organizationId: row.organizationId,
        tokenIssuedAt: MINTED_AT.getTime() / 1000,
        tokenExpiresAt: expiresAt.getTime() / 1000,
        publicKey: PUBLIC_KEY_PEM,
      });
    });

    it('takes the identity from the device row, not from the token', async () => {
      // A token minted before the row moved to another organization.
      const { token } = await deviceAuth.generateToken({
        deviceId: 'id-in-the-token',
        deviceUuid: row.deviceUuid,
        organizationId: 'org-in-the-token',
      });

      const device = await authenticateDeviceToken(
        token,
        deviceAuth,
        deviceManager,
        logger
      );

      expect(device.deviceId).toBe(row.id);
      expect(device.organizationId).toBe('org-of-the-row');
    });

    it('admits a device without a registered key and reports no key', async () => {
      const { publicKey: _dropped, ...keyless } = row;
      deviceManager = makeDeviceManager(keyless);
      const { token } = await mintToken();

      const device = await authenticateDeviceToken(
        token,
        deviceAuth,
        deviceManager,
        logger
      );

      expect(device.deviceId).toBe(row.id);
      expect(device.publicKey).toBeUndefined();
    });

    // Who is admitted is exactly what it was before renewal existed. A
    // revoked row is refused as TOKEN_REVOKED (final: the device stops); the
    // other refused statuses keep INVALID_STATUS (P1 contract section 7).
    it.each([
      ['active', true, null],
      ['enrolled', true, null],
      ['suspended', false, 'INVALID_STATUS'],
      ['revoked', false, 'TOKEN_REVOKED'],
      ['decommissioned', false, 'INVALID_STATUS'],
      ['something-else', false, 'INVALID_STATUS'],
    ])('device status %s is admitted: %s', async (status, admitted, code) => {
      deviceManager = makeDeviceManager({ ...row, status });
      const { token } = await mintToken();

      const attempt = authenticateDeviceToken(
        token,
        deviceAuth,
        deviceManager,
        logger
      );

      if (admitted) {
        await expect(attempt).resolves.toMatchObject({ deviceId: row.id });
      } else {
        await expect(attempt).rejects.toMatchObject({
          name: 'DeviceAuthenticationError',
          code,
        });
      }
    });

    it('refuses a token whose device row is gone (TOKEN_INVALID, P2 §4)', async () => {
      deviceManager = makeDeviceManager(null);
      const { token } = await mintToken();

      await expect(
        authenticateDeviceToken(token, deviceAuth, deviceManager, logger)
      ).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
    });

    it('refuses a forged token (TOKEN_INVALID) without reading the row; an expired one (TOKEN_EXPIRED) after checking the row', async () => {
      const { token, expiresAt } = await mintToken();
      const [payload, signature] = token.split('.');
      const forged = `${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;

      await expect(
        authenticateDeviceToken(forged, deviceAuth, deviceManager, logger)
      ).rejects.toMatchObject({ code: 'TOKEN_INVALID' });

      vi.setSystemTime(new Date(expiresAt.getTime() + 1000));
      const expired = authenticateDeviceToken(
        token,
        deviceAuth,
        deviceManager,
        logger
      );
      await expect(expired).rejects.toBeInstanceOf(DeviceAuthenticationError);
      await expect(expired).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });

      // the forged token never reached the row; the expired one did (once)
      expect(deviceManager.getDeviceByUuid).toHaveBeenCalledTimes(1);
    });
  });

  describe('authenticateDeviceConnection', () => {
    /** Connect with a real token that has `secondsLeft` to run. */
    async function connectWith(secondsLeft: number) {
      const { token, expiresAt } = await mintToken();
      vi.setSystemTime(new Date(expiresAt.getTime() - secondsLeft * 1000));
      logged.lines.length = 0;
      const connection = await authenticateDeviceConnection(
        token,
        row.deviceUuid,
        deviceAuth,
        deviceManager,
        logger
      );
      return { token, expiresAt, connection };
    }

    it('returns what the token gate returns', async () => {
      const { connection, expiresAt } = await connectWith(91 * DAY_SECONDS);

      expect(connection).toEqual({
        deviceId: row.id,
        deviceUuid: row.deviceUuid,
        organizationId: row.organizationId,
        tokenIssuedAt: MINTED_AT.getTime() / 1000,
        tokenExpiresAt: expiresAt.getTime() / 1000,
        publicKey: PUBLIC_KEY_PEM,
      });
    });

    it("shows the token's expiry in the text of the connect line", async () => {
      const { expiresAt } = await connectWith(60 * DAY_SECONDS);

      const success = lines('info').filter((line) =>
        line.message.startsWith('Device WebSocket connection authenticated')
      );
      expect(success).toHaveLength(1);
      // The logger prints the message and nothing else, so the text itself
      // has to carry the device and the date.
      expect(success[0].message).toBe(
        `Device WebSocket connection authenticated: device 7b0f6c1e, token expires ${expiresAt.toISOString()}`
      );
      expect(success[0].context).toMatchObject({
        operation: 'broadcast-box:ws-auth:device:success',
        deviceId: row.id,
        deviceUuid: row.deviceUuid,
        organizationId: row.organizationId,
        tokenExpiresAt: expiresAt.toISOString(),
      });
    });

    it('never logs the token, the public key or a part of either', async () => {
      const { token } = await connectWith(13 * DAY_SECONDS);

      const all = everythingLogged();
      expect(lines('info').length + lines('warn').length).toBeGreaterThan(1);
      // No run of 12 characters of the token, wherever it starts.
      for (let start = 0; start + 12 <= token.length; start++) {
        expect(
          all.includes(token.slice(start, start + 12)),
          `token characters ${start}-${start + 11} were logged`
        ).toBe(false);
      }
      expect(all).not.toContain('PUBLIC KEY');
      expect(all).not.toContain('MCowBQYDK2VwAyEA');
    });

    it('warns, with the days left in the text, when 13 days remain', async () => {
      const { expiresAt } = await connectWith(13 * DAY_SECONDS);

      const warnings = lines('warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toBe(
        `Device connected with a token that expires soon: device 7b0f6c1e, 13 days left, expires ${expiresAt.toISOString()}`
      );
      expect(warnings[0].context).toMatchObject({
        operation: 'broadcast-box:ws-auth:device:token-expires-soon',
        deviceId: row.id,
        expiresAt: expiresAt.toISOString(),
        daysLeft: 13,
      });
    });

    it('does not warn when 15 days remain', async () => {
      await connectWith(15 * DAY_SECONDS);

      expect(lines('warn')).toHaveLength(0);
    });

    it('draws the line at 14 days: none at exactly 14, a warning one second under', async () => {
      await connectWith(14 * DAY_SECONDS);
      expect(lines('warn')).toHaveLength(0);

      await connectWith(14 * DAY_SECONDS - 1);
      const warnings = lines('warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('13 days left');
      expect(warnings[0].context).toMatchObject({ daysLeft: 13 });
    });

    it('counts whole days and says so in plain words near the end', async () => {
      await connectWith(DAY_SECONDS + 12 * 60 * 60);
      expect(lines('warn')[0].message).toContain(', 1 day left,');
      expect(lines('warn')[0].context).toMatchObject({ daysLeft: 1 });

      await connectWith(5 * 60 * 60);
      expect(lines('warn')[0].message).toContain(', less than 1 day left,');
      expect(lines('warn')[0].context).toMatchObject({ daysLeft: 0 });
    });

    it('still admits a fresh token without any warning', async () => {
      const { connection } = await connectWith(91 * DAY_SECONDS);

      expect(connection.deviceId).toBe(row.id);
      expect(lines('warn')).toHaveLength(0);
    });

    it('refuses a token used on another device room, without a success line or an expiry warning', async () => {
      const { token, expiresAt } = await mintToken();
      vi.setSystemTime(new Date(expiresAt.getTime() - 3 * DAY_SECONDS * 1000));
      logged.lines.length = 0;

      await expect(
        authenticateDeviceConnection(
          token,
          'ffffffff-51b7-4a0e-8f3c-6f1d2e3a4b5c',
          deviceAuth,
          deviceManager,
          logger
        )
      ).rejects.toMatchObject({ code: 'UUID_MISMATCH' });

      expect(
        logged.lines.filter((line) => line.message.includes('authenticated'))
      ).toHaveLength(0);
      expect(
        logged.lines.filter((line) => line.message.includes('expires soon'))
      ).toHaveLength(0);
    });

    it.each([
      ['a payload without iat and exp', {}],
      ['an expiry that is not a number', { iat: 'x', exp: 'soon' }],
      ['an expiry no date can hold', { iat: 1, exp: Number.MAX_VALUE }],
      ['a NaN expiry', { iat: Number.NaN, exp: Number.NaN }],
    ])(
      'admits %s as before and logs no date it cannot format',
      async (_, claims) => {
        // The real service always signs numeric iat/exp; this guards the log
        // formatting, which must never be what refuses a connection.
        const lenientAuth = {
          validateToken: vi.fn(async () => ({
            deviceUuid: row.deviceUuid,
            ...claims,
          })),
        } as any;

        const connection = await authenticateDeviceConnection(
          'opaque-test-token',
          row.deviceUuid,
          lenientAuth,
          deviceManager,
          logger
        );

        expect(connection.deviceId).toBe(row.id);
        expect(lines('warn')).toHaveLength(0);
        const success = lines('info').filter((line) =>
          line.message.startsWith('Device WebSocket connection authenticated')
        );
        expect(success).toHaveLength(1);
        expect(success[0].message).toBe(
          'Device WebSocket connection authenticated: device 7b0f6c1e, token expiry unknown'
        );
      }
    );
  });

  // The object the gate returns now carries the row's public key. It is not a
  // secret, but nothing downstream should start shipping it: the WebSocket
  // handler builds its own auth result and client metadata, which the realtime
  // server keeps for the life of the connection and hands to room code.
  describe('readers of the gate result', () => {
    it('the device room handler passes on the identity only', async () => {
      const { token } = await mintToken();
      const connectionTracker = {
        registerConnection: vi.fn().mockResolvedValue(undefined),
      };
      const handler = createDeviceRoomHandler({
        deviceAuthService: deviceAuth,
        deviceManager,
        connectionTracker,
        deviceCommandService: {},
        deviceEventModel: {},
        authService: {},
        logger,
      } as any);

      const result = await handler.onConnect({
        clientId: 'client-1',
        clientIp: '192.0.2.10',
        token,
        roomId: row.deviceUuid,
        fullRoomId: `device:${row.deviceUuid}`,
      } as any);

      expect(result.success).toBe(true);
      expect(Object.keys(result.deviceAuth ?? {}).sort()).toEqual([
        'deviceId',
        'deviceUuid',
        'organizationId',
      ]);
      const passedOn = JSON.stringify(result);
      expect(passedOn).not.toContain('PUBLIC KEY');
      expect(passedOn).not.toContain('publicKey');
      expect(passedOn).not.toContain('tokenIssuedAt');
      expect(passedOn).not.toContain('tokenExpiresAt');
      expect(passedOn).not.toContain(token);
      // 4th argument: the socket (P0-A), so the tracker can close a
      // superseded connection; this fake context carries none.
      expect(connectionTracker.registerConnection).toHaveBeenCalledWith(
        row.id,
        'client-1',
        'cloud',
        undefined
      );
    });
  });
});
