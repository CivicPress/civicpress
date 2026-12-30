/**
 * Device WebSocket Authentication
 *
 * Handles authentication for device WebSocket connections.
 * This module provides the authentication functions that are used by the
 * device room handler when processing device connections.
 *
 * Extracted from realtime module to decouple broadcast-box specific logic.
 */

import type { Logger, AuthService, AuthUser } from '@civicpress/core';
import { coreWarn, coreInfo, coreDebug } from '@civicpress/core';
import {
  DeviceAuthUnavailableError,
  type DeviceAuthService,
  type DeviceTokenPayload,
  type DeviceTokenRefusal,
} from './device-auth.js';

export { DeviceAuthUnavailableError };
import type { DeviceManager } from './device-manager.js';

/** A device that connects with less than this left on its token is warned about. */
const TOKEN_EXPIRY_WARNING_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Device authentication result.
 *
 * The identity is always the device ROW's (not the token's). The three
 * optional fields serve token renewal, so that the route validates once and
 * reads the row once: the validated token's own `iat`/`exp` and the signing
 * key the row registered at enrollment. They are for decisions on the server
 * only. Readers copy the identity fields they need (uploads read `deviceId`,
 * the WebSocket handler builds its own AuthResult from the three identity
 * fields); never serialise this object into a response, a frame or a log.
 */
export interface AuthenticatedDeviceConnection {
  deviceId: string;
  deviceUuid: string;
  organizationId: string;
  /** When the presented token was issued (its `iat`, Unix seconds). */
  tokenIssuedAt?: number;
  /** When the presented token expires (its `exp`, Unix seconds). */
  tokenExpiresAt?: number;
  /** The device row's Ed25519 public key (PEM/SPKI), when one is registered. */
  publicKey?: string;
}

/** A finite number, or undefined. Token claims are passed on only as such. */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/** Unix seconds as an ISO 8601 date, or undefined when no date can hold it. */
function isoFromUnixSeconds(seconds: number | undefined): string | undefined {
  if (seconds === undefined) {
    return undefined;
  }
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** '13 days left', '1 day left', 'less than 1 day left'. */
function describeDaysLeft(daysLeft: number): string {
  if (daysLeft < 1) {
    return 'less than 1 day left';
  }
  return daysLeft === 1 ? '1 day left' : `${daysLeft} days left`;
}

/**
 * User authentication result for device room observers
 */
export interface AuthenticatedUserObserver {
  user: AuthUser;
  permissions: {
    canView: boolean;
    canEdit: boolean;
  };
}

/**
 * Authentication error for WebSocket connections
 */
export class DeviceAuthenticationError extends Error {
  public readonly code: string;

  constructor(message: string, code: string = 'AUTH_FAILED') {
    super(message);
    this.name = 'DeviceAuthenticationError';
    this.code = code;
  }
}

/**
 * Permission error for WebSocket connections
 */
export class DevicePermissionError extends Error {
  public readonly code: string;
  public readonly context: Record<string, unknown>;

  constructor(
    resourceId: string,
    context: Record<string, unknown> = {},
    message?: string
  ) {
    super(message || `Permission denied for resource: ${resourceId}`);
    this.name = 'DevicePermissionError';
    this.code = 'PERMISSION_DENIED';
    this.context = { resourceId, ...context };
  }
}

/**
 * Validate a device bearer token and resolve the authenticated device.
 *
 * The shared core of device authentication, with no transport-specific checks:
 * validate the token (signature / expiry / `type === 'device'`), load the
 * device, and verify it is in a status that may connect or upload
 * (`active` / `enrolled`). Both the WebSocket path
 * (`authenticateDeviceConnection`, which additionally matches the URL device
 * UUID) and the HTTP device routes (`deviceAuthMiddleware`: uploads, token
 * renewal) build on this, so the "what counts as an authenticated device" rule
 * has a single source of truth.
 *
 * @param token - Device authentication token (the bearer credential)
 * @param deviceAuthService - Device authentication service
 * @param deviceManager - Device manager service
 * @param logger - Logger instance
 * @returns The device row's identity, plus the validated token's issue time
 *   and expiry and the row's public key when present (for token renewal)
 * @throws DeviceAuthenticationError if authentication fails
 */
export async function authenticateDeviceToken(
  token: string,
  deviceAuthService: DeviceAuthService,
  deviceManager: DeviceManager,
  logger: Logger,
  options: { timeoutMs?: number } = {}
): Promise<AuthenticatedDeviceConnection> {
  // P1 contract section 7: a check that cannot be made (database error,
  // timeout) is DeviceAuthUnavailableError (503 AUTH_UNAVAILABLE), never a
  // bad token. The whole check is bounded so a locked database cannot hold
  // a device's request (or its WebSocket join) open indefinitely.
  return withAuthTimeout(
    authenticateDeviceTokenUnbounded(
      token,
      deviceAuthService,
      deviceManager,
      logger
    ),
    options.timeoutMs ?? DEVICE_AUTH_TIMEOUT_MS
  );
}

/** How long a device credential check may take before it is "unavailable". */
export const DEVICE_AUTH_TIMEOUT_MS = 10_000;

function withAuthTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new DeviceAuthUnavailableError(
          `Device credential check did not finish within ${timeoutMs} ms`
        )
      );
    }, timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function authenticateDeviceTokenUnbounded(
  token: string,
  deviceAuthService: DeviceAuthService,
  deviceManager: DeviceManager,
  _logger: Logger
): Promise<AuthenticatedDeviceConnection> {
  // Validate the device token (signature, expiry, type === 'device', denylist).
  // checkToken says why a token is refused; a service without it (an older
  // stub) only says "refused", which is TOKEN_INVALID.
  let tokenPayload: DeviceTokenPayload | null;
  let refusal: DeviceTokenRefusal = 'TOKEN_INVALID';
  if (typeof deviceAuthService.checkToken === 'function') {
    const result = await deviceAuthService.checkToken(token);
    tokenPayload = result.ok ? result.payload : null;
    if (!result.ok) {
      refusal = result.code;
      // P2 contract section 4: revocation is checked first. An expired
      // token whose device row is revoked is TOKEN_REVOKED (the device
      // stops instead of renewing), and one whose row is gone is
      // TOKEN_INVALID (it goes dormant). A lookup that fails is "could not
      // check" (AUTH_UNAVAILABLE).
      if (result.code === 'TOKEN_EXPIRED' && result.expiredPayload) {
        refusal = await refusalOfExpired(result.expiredPayload, deviceManager);
      }
    }
  } else {
    tokenPayload = await deviceAuthService.validateToken(token);
  }
  if (!tokenPayload) {
    coreWarn(`Device authentication failed: ${refusal}`, {
      operation: 'broadcast-box:device-auth:invalid-token',
      code: refusal,
      tokenLength: token.length,
    });
    throw new DeviceAuthenticationError(
      refusal === 'TOKEN_EXPIRED'
        ? 'Device token expired'
        : refusal === 'TOKEN_REVOKED'
          ? 'Device token revoked'
          : 'Invalid device token',
      refusal
    );
  }

  // Verify the device still exists. A lookup that fails is "could not
  // check", not "no such device".
  let device: Awaited<ReturnType<DeviceManager['getDeviceByUuid']>>;
  try {
    device = await deviceManager.getDeviceByUuid(tokenPayload.deviceUuid);
  } catch (error) {
    coreWarn('Device authentication could not load the device', {
      operation: 'broadcast-box:device-auth:lookup-unavailable',
      deviceUuid: tokenPayload.deviceUuid,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DeviceAuthUnavailableError(
      'Device record could not be read',
      error
    );
  }
  if (!device) {
    // P2 contract section 4: a token whose device row no longer exists is
    // TOKEN_INVALID (the device goes dormant; it must be enrolled again).
    coreWarn('Device authentication failed: device not found', {
      operation: 'broadcast-box:device-auth:device-not-found',
      deviceUuid: tokenPayload.deviceUuid,
    });
    throw new DeviceAuthenticationError(
      'Device not found: the token is no longer valid',
      'TOKEN_INVALID'
    );
  }

  // A revoked device row refuses every token it was given: TOKEN_REVOKED,
  // so the device stops (revocation is final). Other statuses that may not
  // connect (suspended, decommissioned) keep INVALID_STATUS: a suspension
  // can be lifted, so the device keeps retrying.
  if (device.status === 'revoked') {
    coreWarn('Device authentication denied: device revoked', {
      operation: 'broadcast-box:device-auth:device-revoked',
      deviceUuid: device.deviceUuid,
      deviceId: device.id,
    });
    throw new DeviceAuthenticationError(
      'Device has been revoked',
      'TOKEN_REVOKED'
    );
  }

  // Only 'active' and 'enrolled' devices may connect or upload.
  if (device.status !== 'active' && device.status !== 'enrolled') {
    coreWarn('Device authentication denied: invalid device status', {
      operation: 'broadcast-box:device-auth:invalid-status',
      deviceUuid: device.deviceUuid,
      deviceId: device.id,
      status: device.status,
    });
    throw new DeviceAuthenticationError(
      `Device status '${device.status}' does not allow connections`,
      'INVALID_STATUS'
    );
  }

  const connection: AuthenticatedDeviceConnection = {
    deviceId: device.id,
    deviceUuid: device.deviceUuid,
    organizationId: device.organizationId,
  };
  // Extras for token renewal, set only when present (see the interface).
  const issuedAt = finiteNumber(tokenPayload.iat);
  if (issuedAt !== undefined) {
    connection.tokenIssuedAt = issuedAt;
  }
  const expiresAt = finiteNumber(tokenPayload.exp);
  if (expiresAt !== undefined) {
    connection.tokenExpiresAt = expiresAt;
  }
  if (typeof device.publicKey === 'string' && device.publicKey !== '') {
    connection.publicKey = device.publicKey;
  }
  return connection;
}

/**
 * The refusal for a genuine but expired token: TOKEN_REVOKED when its device
 * row is revoked, TOKEN_INVALID when the row is gone, else TOKEN_EXPIRED.
 * Throws DeviceAuthUnavailableError when the row cannot be read.
 */
async function refusalOfExpired(
  payload: DeviceTokenPayload,
  deviceManager: DeviceManager
): Promise<DeviceTokenRefusal> {
  if (typeof payload.deviceUuid !== 'string' || payload.deviceUuid === '') {
    return 'TOKEN_EXPIRED';
  }
  let device: Awaited<ReturnType<DeviceManager['getDeviceByUuid']>>;
  try {
    device = await deviceManager.getDeviceByUuid(payload.deviceUuid);
  } catch (error) {
    throw new DeviceAuthUnavailableError(
      'Device record could not be read',
      error
    );
  }
  if (!device) return 'TOKEN_INVALID';
  if (device.status === 'revoked') return 'TOKEN_REVOKED';
  return 'TOKEN_EXPIRED';
}

/**
 * Authenticate device WebSocket connection
 *
 * Validates the device token + device status (via `authenticateDeviceToken`),
 * then enforces that the device UUID in the connection URL matches the token's
 * device. This prevents using one device's token on another device's WS
 * endpoint.
 *
 * @param token - Device authentication token
 * @param deviceUuid - Device UUID from the connection URL
 * @param deviceAuthService - Device authentication service
 * @param deviceManager - Device manager service
 * @param logger - Logger instance
 * @returns Authenticated device connection info
 * @throws DeviceAuthenticationError if authentication fails
 */
export async function authenticateDeviceConnection(
  token: string,
  deviceUuid: string,
  deviceAuthService: DeviceAuthService,
  deviceManager: DeviceManager,
  logger: Logger
): Promise<AuthenticatedDeviceConnection> {
  // FA-BB-010: never log token material, not even a prefix.
  coreDebug('Authenticating device connection', {
    operation: 'broadcast-box:ws-auth:device:start',
    deviceUuid,
    tokenLength: token.length,
  });

  // Validate token + load device + status check (shared with the HTTP upload
  // path). Returns the token's device identity.
  const connection = await authenticateDeviceToken(
    token,
    deviceAuthService,
    deviceManager,
    logger
  );

  // Critical security check: the device UUID in the URL must match the token's
  // device. This prevents token reuse for different devices.
  if (connection.deviceUuid !== deviceUuid) {
    coreWarn('Device WebSocket authentication failed: UUID mismatch', {
      operation: 'broadcast-box:ws-auth:device:uuid-mismatch',
      tokenDeviceUuid: connection.deviceUuid,
      urlDeviceUuid: deviceUuid,
    });
    throw new DeviceAuthenticationError(
      'Device UUID mismatch',
      'UUID_MISMATCH'
    );
  }

  // The logger prints the message text only, so what an operator needs (which
  // device, until when its token runs) goes into the text as well.
  const shortId = connection.deviceId.slice(0, 8);
  const expiresIso = isoFromUnixSeconds(connection.tokenExpiresAt);
  coreInfo(
    `Device WebSocket connection authenticated: device ${shortId}, ${
      expiresIso ? `token expires ${expiresIso}` : 'token expiry unknown'
    }`,
    {
      operation: 'broadcast-box:ws-auth:device:success',
      deviceId: connection.deviceId,
      deviceUuid: connection.deviceUuid,
      organizationId: connection.organizationId,
      tokenExpiresAt: expiresIso ?? null,
    }
  );

  // A box whose renewal works always connects with about 90 days left; one
  // that connects with less than 14 needs attention (firmware without
  // renewal, a missing signing key, refused renewals) before it is locked
  // out. The warning changes nothing about who is admitted.
  if (expiresIso && connection.tokenExpiresAt !== undefined) {
    const msLeft = connection.tokenExpiresAt * 1000 - Date.now();
    if (msLeft < TOKEN_EXPIRY_WARNING_DAYS * DAY_MS) {
      const daysLeft = Math.max(0, Math.floor(msLeft / DAY_MS));
      coreWarn(
        `Device connected with a token that expires soon: device ${shortId}, ${describeDaysLeft(
          daysLeft
        )}, expires ${expiresIso}`,
        {
          operation: 'broadcast-box:ws-auth:device:token-expires-soon',
          deviceId: connection.deviceId,
          deviceUuid: connection.deviceUuid,
          expiresAt: expiresIso,
          daysLeft,
        }
      );
    }
  }

  return connection;
}

/**
 * Authenticate user observing device room
 *
 * Allows users to connect to device rooms as observers (read-only).
 * Checks user permissions for broadcast-box:devices:view.
 *
 * @param token - User authentication token (session token)
 * @param deviceUuid - Device UUID from the connection URL
 * @param authService - Auth service for user validation
 * @param deviceManager - Device manager service
 * @param logger - Logger instance
 * @returns Authenticated user connection info
 * @throws DeviceAuthenticationError if authentication fails
 * @throws DevicePermissionError if permission denied
 */
export async function authenticateUserObservingDevice(
  token: string,
  deviceUuid: string,
  authService: AuthService,
  deviceManager: DeviceManager,
  logger: Logger
): Promise<AuthenticatedUserObserver> {
  // Validate user token
  const user = await authService.validateSession(token);
  if (!user) {
    coreWarn('User device observation failed: invalid token', {
      operation: 'broadcast-box:ws-auth:user-device:invalid-token',
    });
    throw new DeviceAuthenticationError('Invalid user session');
  }

  // Verify device exists
  const device = await deviceManager.getDeviceByUuid(deviceUuid);
  if (!device) {
    coreWarn('User device observation failed: device not found', {
      operation: 'broadcast-box:ws-auth:user-device:device-not-found',
      userId: user.id,
      deviceUuid,
    });
    throw new DevicePermissionError(deviceUuid, {
      userId: user.id,
      reason: 'device_not_found',
    });
  }

  // Check user permissions (users need broadcast-box:devices:view permission)
  const canView = await authService.userCan(
    user,
    'broadcast-box:devices:view',
    {
      action: 'view',
    }
  );

  if (!canView) {
    coreWarn('User device observation denied: no view access', {
      operation: 'broadcast-box:ws-auth:user-device:permission-denied',
      userId: user.id,
      deviceUuid,
    });
    throw new DevicePermissionError(deviceUuid, {
      userId: user.id,
      deviceUuid,
    });
  }

  coreInfo('User device observation authenticated', {
    operation: 'broadcast-box:ws-auth:user-device:success',
    userId: user.id,
    username: user.username,
    deviceUuid,
  });

  return {
    user,
    permissions: {
      canView: true,
      canEdit: false, // Users observing device rooms are read-only
    },
  };
}
