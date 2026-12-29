/**
 * Device token renewal (BroadcastBox).
 *
 * A box renews its bearer token over plain HTTP behind the same device gate
 * as uploads (`deviceAuthMiddleware` -> `authenticateDeviceToken`): a valid,
 * unexpired token of a device whose row is 'active' or 'enrolled'. On top of
 * that the box proves it holds the Ed25519 key it registered at enrollment by
 * signing a fresh server challenge, so a copied token alone renews nothing.
 *
 * The rule everything else rests on: renewal never cancels or shortens the
 * presented token. It stays valid to its own expiry (nothing is put on the
 * denylist), so whatever the box ends up holding after a lost reply, a crash
 * or a restored backup, the server still accepts. Issuing is pure signing;
 * the only write is a device event, and a failed event write never turns an
 * issued token into a failure.
 *
 * `renew()` decides, in this order (the route maps outcomes to the wire):
 *  (a) the presented token is younger than RENEW_MIN_AGE_SECONDS, or its age
 *      is unknown                                               -> not_due
 *  (b) the row has no usable Ed25519 public key     -> 403 SIGNING_KEY_REQUIRED
 *  (c) no proof, a malformed one, or a challenge that is not valid for this
 *      device right now                -> proof_required with a new challenge
 *  (d) the signature does not verify against the row's key -> 403 INVALID_PROOF
 *  (e) RENEW_MAX_ISSUES_PER_DAY tokens already issued to the device in the
 *      last 24 hours                             -> 429 RENEWAL_RATE_LIMITED
 *  (f) otherwise a new token for the identity of the device ROW    -> issued
 *
 * State: two maps in this process's memory, keyed by device id (issues, and
 * refusals already logged), both pruned to their 24-hour window whenever they
 * are touched. They start empty when the server restarts.
 *
 * Nothing here logs or records a token, a signature or a challenge.
 */

import { createPublicKey, verify } from 'node:crypto';
import type { Logger } from '@civicpress/core';
import type { DeviceAuthService, DeviceTokenResult } from './device-auth.js';
import type { DeviceManager } from './device-manager.js';
import type { AuthenticatedDeviceConnection } from './device-websocket-auth.js';
import { isValidEd25519PublicKeyPem } from './manifest-signature.js';

/** First line of the signed renewal proof (the wire contract, version 1). */
export const RENEWAL_PROOF_PREFIX =
  'civicpress-broadcast-box/device-token-renew/v1';

/**
 * A token younger than this is 'not due'. Decided from the token's signed
 * issue time and the server's clock alone; the box's clock is never used.
 */
export const RENEW_MIN_AGE_SECONDS = 20 * 60 * 60;

/**
 * Tokens issued to one device in any 24 hours. A healthy box uses one or two;
 * reaching the limit only delays, because the presented token stays valid.
 */
export const RENEW_MAX_ISSUES_PER_DAY = 12;

/**
 * Longest `challenge` read from a request body. A real one is
 * '<10-11 digits>.<43 characters>', at most 55 characters.
 */
export const RENEWAL_CHALLENGE_MAX_LENGTH = 64;

/**
 * Longest `signature` read from a request body. A real one is 88 characters
 * (standard base64 of 64 bytes). Longer ones, or anything that is not a
 * string, count as no proof at all; shorter malformed ones are INVALID_PROOF.
 */
export const RENEWAL_SIGNATURE_MAX_LENGTH = 128;

const WINDOW_MS = 24 * 60 * 60 * 1000;
const MIN_AGE_MS = RENEW_MIN_AGE_SECONDS * 1000;

/**
 * The one spelling accepted for a 64-byte Ed25519 signature: standard base64
 * with padding, 85 characters, a last data character whose four unused bits
 * are zero (A, Q, g or w), then '=='. A lenient decoder maps several spellings
 * to the same bytes; refusing all but this one means that changing any single
 * character of a valid signature invalidates it.
 */
const ED25519_SIGNATURE_BASE64 = /^[A-Za-z0-9+/]{85}[AQgw]==$/;

const ED25519_SIGNATURE_BYTES = 64;

export type RenewalRefusalCode =
  | 'SIGNING_KEY_REQUIRED'
  | 'INVALID_PROOF'
  | 'RENEWAL_RATE_LIMITED';

/** What `renew()` decided. Only `issued` carries a token. */
export type RenewalResult =
  | { outcome: 'not_due' }
  | { outcome: 'proof_required'; challenge: string }
  | {
      outcome: 'refused';
      status: 403 | 429;
      code: RenewalRefusalCode;
      /** For the response body; names no token, signature or challenge. */
      message: string;
    }
  | {
      outcome: 'issued';
      token: string;
      expiresAt: Date;
      /** True when the previous issue to this device is under 20 hours old. */
      reissue: boolean;
    };

/** The inputs of one proof check. */
export interface RenewalProof {
  /** The device row's registered Ed25519 public key (PEM/SPKI). */
  publicKeyPem: string;
  /** The challenge the server handed out, as the device sent it back. */
  challenge: string;
  /** The bearer token presented with the request (from the header). */
  token: string;
  /** Standard base64, with padding, of the 64-byte Ed25519 signature. */
  signature: string;
}

const REFUSALS: Record<
  RenewalRefusalCode,
  { status: 403 | 429; message: string; hint: string }
> = {
  SIGNING_KEY_REQUIRED: {
    status: 403,
    message:
      'This device has no usable signing key registered, so its token cannot be renewed; enroll the device again',
    hint: 'no usable signing key is registered for it; enroll it again before its token runs out',
  },
  INVALID_PROOF: {
    status: 403,
    message:
      'The renewal proof does not verify against the signing key registered for this device',
    hint: 'its signature does not match the key registered for it',
  },
  RENEWAL_RATE_LIMITED: {
    status: 429,
    message:
      'Too many tokens were issued to this device in the last 24 hours; try again later',
    hint: `${RENEW_MAX_ISSUES_PER_DAY} tokens were already issued to it in 24 hours`,
  },
};

/**
 * The bytes a device signs to renew its token: the UTF-8 of
 * `RENEWAL_PROOF_PREFIX LF challenge LF token`, no trailing line feed.
 * (Firmware: services/device/token_renewal.py, `renewal_proof_message`.)
 */
export function buildRenewalProofMessage(
  challenge: string,
  token: string
): Buffer {
  return Buffer.from(`${RENEWAL_PROOF_PREFIX}\n${challenge}\n${token}`, 'utf8');
}

/**
 * True only when `signature` is a valid Ed25519 signature, by the key in
 * `publicKeyPem`, over `buildRenewalProofMessage(challenge, token)`.
 *
 * Pure (it does not look at time or at challenge validity: the caller checks
 * the challenge first) and total: a signature that is not exactly the
 * standard base64 of 64 bytes, a key that cannot be parsed or is not
 * Ed25519, input that is not text, a challenge or token holding a line feed
 * (which would make the three lines ambiguous) and a verify call that throws
 * all give false, never an exception.
 */
export function verifyRenewalProof(proof: RenewalProof): boolean {
  try {
    if (typeof proof !== 'object' || proof === null) {
      return false;
    }
    const { publicKeyPem, challenge, token, signature } = proof;
    if (
      typeof publicKeyPem !== 'string' ||
      typeof challenge !== 'string' ||
      typeof token !== 'string' ||
      typeof signature !== 'string'
    ) {
      return false;
    }
    if (challenge.includes('\n') || token.includes('\n')) {
      return false;
    }
    if (!ED25519_SIGNATURE_BASE64.test(signature)) {
      return false;
    }
    const signatureBytes = Buffer.from(signature, 'base64');
    if (signatureBytes.length !== ED25519_SIGNATURE_BYTES) {
      return false;
    }
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') {
      return false;
    }
    return verify(
      null,
      buildRenewalProofMessage(challenge, token),
      key,
      signatureBytes
    );
  } catch {
    return false;
  }
}

/**
 * The proof fields of a request body, or null when the body does not hold two
 * strings of bounded length: anything else counts as no proof at all.
 */
function readProof(
  body: unknown
): { challenge: string; signature: string } | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const challenge = Object.hasOwn(body, 'challenge')
    ? (body as Record<string, unknown>).challenge
    : undefined;
  const signature = Object.hasOwn(body, 'signature')
    ? (body as Record<string, unknown>).signature
    : undefined;
  if (typeof challenge !== 'string' || typeof signature !== 'string') {
    return null;
  }
  if (
    challenge.length > RENEWAL_CHALLENGE_MAX_LENGTH ||
    signature.length > RENEWAL_SIGNATURE_MAX_LENGTH
  ) {
    return null;
  }
  return { challenge, signature };
}

/** Unix seconds as an ISO 8601 date, or undefined when no date can hold it. */
function isoFromUnixSeconds(seconds: unknown): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    return undefined;
  }
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** What the log text names a device by: the first 8 characters of its id. */
function shortDeviceId(deviceId: string): string {
  return deviceId.slice(0, 8);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Renews device tokens. One instance per server process (the allowance and
 * the refusal throttle live in it).
 */
export class DeviceTokenRenewalService {
  /** Issue times (ms) per device id, pruned to the last 24 hours. */
  private readonly issuesByDevice = new Map<string, number[]>();

  /** When each refusal code was last logged (ms), per device id; 24 hours. */
  private readonly refusalLogByDevice = new Map<
    string,
    Map<RenewalRefusalCode, number>
  >();

  constructor(
    private readonly deviceAuth: DeviceAuthService,
    private readonly deviceManager: DeviceManager,
    private readonly logger: Logger
  ) {}

  /**
   * Decide one renewal request.
   *
   * @param device - `req.device` as the device middleware set it: the row's
   *   identity, the presented token's issue time and expiry, the row's key
   * @param presentedToken - the bearer token of the request (from the
   *   Authorization header, as the middleware read it)
   * @param body - the parsed request body, untrusted: `{}` on the first call,
   *   `{ challenge, signature }` on the second
   * @throws when a token cannot be signed (the route answers 500); the
   *   allowance slot taken for it is given back first
   */
  async renew(
    device: AuthenticatedDeviceConnection,
    presentedToken: string,
    body: unknown
  ): Promise<RenewalResult> {
    if (typeof presentedToken !== 'string' || presentedToken === '') {
      throw new TypeError('Token renewal needs the token the device presented');
    }
    const nowMs = Date.now();

    // (a) Not due: younger than the minimum age, or of unknown age.
    const issuedAt = device.tokenIssuedAt;
    if (
      typeof issuedAt !== 'number' ||
      !Number.isFinite(issuedAt) ||
      nowMs - issuedAt * 1000 < MIN_AGE_MS
    ) {
      return { outcome: 'not_due' };
    }

    // (b) Without the key registered at enrollment there is nothing to prove.
    const publicKeyPem = device.publicKey;
    if (
      typeof publicKeyPem !== 'string' ||
      !isValidEd25519PublicKeyPem(publicKeyPem)
    ) {
      return this.refuse(device, 'SIGNING_KEY_REQUIRED', nowMs);
    }

    // (c) No usable proof yet: hand out a challenge (stateless, 120 s).
    const proof = readProof(body);
    if (
      !proof ||
      !this.deviceAuth.isRenewalChallengeValid(proof.challenge, device.deviceId)
    ) {
      return {
        outcome: 'proof_required',
        challenge: this.deviceAuth.createRenewalChallenge(device.deviceId),
      };
    }

    // (d) The proof must be the device key's signature over this challenge
    //     and the token presented with this very request.
    if (
      !verifyRenewalProof({
        publicKeyPem,
        challenge: proof.challenge,
        token: presentedToken,
        signature: proof.signature,
      })
    ) {
      return this.refuse(device, 'INVALID_PROOF', nowMs);
    }

    // (e) The allowance counts issued tokens only.
    const issues = this.issuesInWindow(device.deviceId, nowMs);
    if (issues.length >= RENEW_MAX_ISSUES_PER_DAY) {
      return this.refuse(device, 'RENEWAL_RATE_LIMITED', nowMs);
    }
    const previousIssueMs = issues.length > 0 ? Math.max(...issues) : undefined;

    // (f) Take the slot BEFORE the first await, so two simultaneous requests
    //     cannot both pass a full allowance.
    issues.push(nowMs);
    this.issuesByDevice.set(device.deviceId, issues);

    let issued: DeviceTokenResult;
    try {
      // The row's identity, as the gate resolved it; never the token's.
      issued = await this.deviceAuth.generateToken({
        deviceId: device.deviceId,
        deviceUuid: device.deviceUuid,
        organizationId: device.organizationId,
      });
    } catch (error) {
      this.releaseIssue(device.deviceId, nowMs);
      throw error;
    }

    const reissue =
      previousIssueMs !== undefined && nowMs - previousIssueMs < MIN_AGE_MS;
    await this.reportIssue(device, issued.expiresAt, reissue, previousIssueMs);

    return {
      outcome: 'issued',
      token: issued.token,
      expiresAt: issued.expiresAt,
      reissue,
    };
  }

  /** Log and record an issued token (no token text anywhere). */
  private async reportIssue(
    device: AuthenticatedDeviceConnection,
    expiresAt: Date,
    reissue: boolean,
    previousIssueMs: number | undefined
  ): Promise<void> {
    const shortId = shortDeviceId(device.deviceId);
    const expiresIso = expiresAt.toISOString();
    const previousIso = isoFromUnixSeconds(device.tokenExpiresAt) ?? null;

    this.logger.info(
      `Device token issued by renewal: device ${shortId}, expires ${expiresIso}, previous token expires ${
        previousIso ?? 'unknown'
      }, reissue ${reissue ? 'yes' : 'no'}`,
      {
        operation: 'broadcast-box:device-token:renewed',
        deviceId: device.deviceId,
        expiresAt: expiresIso,
        previousExpiresAt: previousIso,
        reissue,
      }
    );
    if (reissue && previousIssueMs !== undefined) {
      this.logger.warn(
        `Device token issued again within 20 hours of the previous issue: device ${shortId}. Either the box did not keep the last token (a lost reply) or a second holder of its key is renewing`,
        {
          operation: 'broadcast-box:device-token:reissued',
          deviceId: device.deviceId,
          previousIssueAt: new Date(previousIssueMs).toISOString(),
        }
      );
    }

    await this.recordEvent(device.deviceId, 'device.token_issued', {
      expiresAt: expiresIso,
      previousExpiresAt: previousIso,
      reissue,
    });
  }

  /**
   * Answer a refusal; log it and record an event the first time in 24 hours
   * for this device and code.
   */
  private async refuse(
    device: AuthenticatedDeviceConnection,
    code: RenewalRefusalCode,
    nowMs: number
  ): Promise<RenewalResult> {
    const { status, message, hint } = REFUSALS[code];

    if (this.isFirstRefusalToday(device.deviceId, code, nowMs)) {
      const expiresIso = isoFromUnixSeconds(device.tokenExpiresAt) ?? null;
      this.logger.warn(
        `Device token renewal refused: device ${shortDeviceId(
          device.deviceId
        )}, code ${code} (${hint}), current token expires ${
          expiresIso ?? 'unknown'
        }`,
        {
          operation: 'broadcast-box:device-token:renewal-refused',
          deviceId: device.deviceId,
          code,
          currentExpiresAt: expiresIso,
        }
      );
      await this.recordEvent(device.deviceId, 'device.token_renewal_refused', {
        code,
      });
    }

    return { outcome: 'refused', status, code, message };
  }

  /** Record a device event; a failure is logged and goes no further. */
  private async recordEvent(
    deviceId: string,
    eventType: string,
    eventData: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.deviceManager.recordDeviceEvent(
        deviceId,
        eventType,
        eventData
      );
    } catch (error) {
      this.logger.warn(
        `Could not record ${eventType} for device ${shortDeviceId(
          deviceId
        )} (${errorMessage(error)}); the answer to the device is unaffected`,
        {
          operation: 'broadcast-box:device-token:event-failed',
          deviceId,
          eventType,
          error: errorMessage(error),
        }
      );
    }
  }

  /**
   * The device's issue times inside the 24-hour window (the array stored in
   * the map, or a new empty one). Drops every device's expired entries first,
   * in both maps, so neither keeps entries while only issues happen.
   */
  private issuesInWindow(deviceId: string, nowMs: number): number[] {
    this.pruneRefusalLog(nowMs);
    for (const [id, times] of this.issuesByDevice) {
      const kept = times.filter((issuedAtMs) => nowMs - issuedAtMs < WINDOW_MS);
      if (kept.length === 0) {
        this.issuesByDevice.delete(id);
      } else if (kept.length !== times.length) {
        this.issuesByDevice.set(id, kept);
      }
    }
    return this.issuesByDevice.get(deviceId) ?? [];
  }

  /** Give back a slot taken for an issue that failed. */
  private releaseIssue(deviceId: string, issuedAtMs: number): void {
    const times = this.issuesByDevice.get(deviceId);
    if (!times) {
      return;
    }
    const index = times.indexOf(issuedAtMs);
    if (index !== -1) {
      times.splice(index, 1);
    }
    if (times.length === 0) {
      this.issuesByDevice.delete(deviceId);
    }
  }

  /** Drop every logged refusal older than the 24-hour window. */
  private pruneRefusalLog(nowMs: number): void {
    for (const [id, codes] of this.refusalLogByDevice) {
      for (const [loggedCode, loggedAtMs] of codes) {
        if (nowMs - loggedAtMs >= WINDOW_MS) {
          codes.delete(loggedCode);
        }
      }
      if (codes.size === 0) {
        this.refusalLogByDevice.delete(id);
      }
    }
  }

  /**
   * True the first time in 24 hours that `code` is refused to this device
   * (and remembers it). Drops every expired entry first.
   */
  private isFirstRefusalToday(
    deviceId: string,
    code: RenewalRefusalCode,
    nowMs: number
  ): boolean {
    this.pruneRefusalLog(nowMs);

    let codes = this.refusalLogByDevice.get(deviceId);
    if (codes?.has(code)) {
      return false;
    }
    if (!codes) {
      codes = new Map();
      this.refusalLogByDevice.set(deviceId, codes);
    }
    codes.set(code, nowMs);
    return true;
  }
}
