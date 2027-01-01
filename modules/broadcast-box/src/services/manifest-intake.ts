/**
 * session.manifest intake (resilience P1-D, P1 contract sections 5 and 6).
 *
 * The ONE code path that validates and applies a device manifest, shared by
 * the WebSocket `session.manifest` frame and the HTTP fallback
 * `POST /api/v1/broadcast-box/sessions/:sessionId/manifest`:
 *
 *   1. shape: `session_id` and a capture block (or a signed envelope);
 *   2. FA-BB-001 ownership: the authenticated device owns the session;
 *   3. FA-BB-001 residual: the signature, when the device registered a key
 *      (stale `signed_at` is ERR_SIGNATURE_STALE, retryable after a re-sign
 *      with the server's time);
 *   4. idempotent apply (SessionController.applySessionManifest): the same
 *      capture block again is `duplicate` and writes nothing; a different
 *      block after redaction completed is stored but never resets or redoes
 *      the redaction (operator alert).
 *
 * The outcome is transport-neutral: the WS handler turns it into an
 * ack/nack frame (only for devices advertising `protocol.manifest_ack`), the
 * HTTP route into a status code. Never throws.
 */

import { createHash } from 'node:crypto';
import { coreInfo, coreWarn } from '@civicpress/core';
import { resolveManifestCapture } from './manifest-signature.js';
import {
  canonicalJson,
  ManifestSessionMismatchError,
  SessionRecordNotFoundError,
  type SessionController,
} from './session-controller.js';
import type { DeviceManager } from './device-manager.js';

export type ManifestNackCode =
  | 'ERR_SIGNATURE_STALE'
  | 'ERR_SIGNATURE_INVALID'
  | 'ERR_NOT_OWNER'
  | 'ERR_SESSION_UNKNOWN'
  | 'ERR_TRANSIENT';

/** Whether the device should try the same manifest again (section 5). */
export const MANIFEST_NACK_RETRYABLE: Record<ManifestNackCode, boolean> = {
  ERR_SIGNATURE_STALE: true,
  ERR_SIGNATURE_INVALID: false,
  ERR_NOT_OWNER: false,
  ERR_SESSION_UNKNOWN: true,
  ERR_TRANSIENT: true,
};

/** HTTP status for each nack code (section 6). */
export const MANIFEST_NACK_HTTP_STATUS: Record<ManifestNackCode, number> = {
  ERR_SIGNATURE_STALE: 422,
  ERR_SIGNATURE_INVALID: 422,
  ERR_NOT_OWNER: 403,
  ERR_SESSION_UNKNOWN: 409,
  ERR_TRANSIENT: 503,
};

/** Retry-After (seconds) for a 503 ERR_TRANSIENT on the HTTP route. */
export const MANIFEST_TRANSIENT_RETRY_AFTER_S = 30;

export type ManifestIntakeOutcome =
  | {
      ok: true;
      status: 'applied' | 'duplicate';
      sessionId: string;
      digest: string;
      serverTime: string;
    }
  | {
      ok: false;
      code: ManifestNackCode;
      retryable: boolean;
      message: string;
      sessionId: string;
      digest: string;
      serverTime: string;
    };

export interface ManifestIntakeDeps {
  sessionController?: Pick<
    SessionController,
    'getSessionByCivicPressId' | 'applySessionManifest'
  >;
  deviceManager: Pick<DeviceManager, 'getDevice'>;
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** sha256 (lowercase hex) of the canonical JSON of a capture block. */
export function manifestContentDigest(capture: unknown): string {
  return createHash('sha256').update(canonicalJson(capture), 'utf8').digest('hex');
}

/** The device's `digest` when it is a lowercase hex sha256, else undefined. */
export function deviceDigestOf(payload: unknown): string | undefined {
  const d = (payload as { digest?: unknown } | null | undefined)?.digest;
  return typeof d === 'string' && HEX_SHA256.test(d) ? d : undefined;
}

/**
 * Validate and apply a manifest sent by `deviceId` (the authenticated
 * device's DB id). `payload` is the WS frame payload / the HTTP body.
 */
export async function processSessionManifest(
  payload: unknown,
  deviceId: string,
  deps: ManifestIntakeDeps,
  nowMs: number = Date.now()
): Promise<ManifestIntakeOutcome> {
  const body = (payload && typeof payload === 'object' ? payload : {}) as Record<
    string,
    any
  >;
  const sessionId = typeof body.session_id === 'string' ? body.session_id : '';
  const deviceDigest = deviceDigestOf(body);
  const serverTime = () => new Date().toISOString();
  const nack = (
    code: ManifestNackCode,
    message: string,
    digest: string = deviceDigest ?? ''
  ): ManifestIntakeOutcome => ({
    ok: false,
    code,
    retryable: MANIFEST_NACK_RETRYABLE[code],
    message,
    sessionId,
    digest,
    serverTime: serverTime(),
  });

  if (!sessionId) {
    coreWarn('session.manifest missing session_id — refused', {
      operation: 'broadcast-box:device-handler:manifest:invalid',
      deviceId,
    });
    return nack('ERR_SIGNATURE_INVALID', 'The manifest has no session_id');
  }

  const controller = deps.sessionController;
  if (!controller) {
    coreWarn('session.manifest received but no SessionController — dropped', {
      operation: 'broadcast-box:device-handler:manifest:no-controller',
      deviceId,
      sessionId,
    });
    return nack('ERR_TRANSIENT', 'Manifests cannot be stored right now');
  }

  // FA-BB-001: a device may only rewrite the capture block of a session it
  // owns. The manifest carries `capture.segments`, which the server trusts to
  // exclude in-camera content from the transcript AND from the published
  // video — so an unchecked manifest lets any enrolled device relabel another
  // session's closed segments as public, or repoint its `av_file` (FA-BB-013).
  // Both ids are the device DB id (`device.id`), so a direct comparison is
  // authoritative.
  let ownedSession: Awaited<
    ReturnType<SessionController['getSessionByCivicPressId']>
  >;
  let device: Awaited<ReturnType<DeviceManager['getDevice']>>;
  try {
    ownedSession = await controller.getSessionByCivicPressId(sessionId);
  } catch (error) {
    return transient(error, nack, deviceId, sessionId);
  }
  if (!ownedSession) {
    coreWarn('session.manifest for a session that does not exist (yet)', {
      operation: 'broadcast-box:device-handler:manifest:unknown-session',
      deviceId,
      sessionId,
    });
    return nack('ERR_SESSION_UNKNOWN', 'No broadcast session for this record');
  }
  if (ownedSession.deviceId !== deviceId) {
    coreWarn(
      'session.manifest rejected — device does not own the session — dropped',
      {
        operation: 'broadcast-box:device-handler:manifest:forbidden',
        deviceId,
        sessionId,
        ownerDeviceId: ownedSession.deviceId,
      }
    );
    return nack('ERR_NOT_OWNER', 'This device does not own the session');
  }

  // FA-BB-001 residual: cryptographic manifest verification. A device that
  // registered an Ed25519 key at enrollment must SIGN its manifests — a
  // stolen bearer token alone can then no longer forge the capture
  // segments. Keyless (legacy) devices are accepted unverified, with a warn.
  try {
    device = await deps.deviceManager.getDevice(deviceId);
  } catch (error) {
    return transient(error, nack, deviceId, sessionId);
  }
  const resolved = resolveManifestCapture(
    body,
    sessionId,
    device?.publicKey,
    nowMs
  );
  if (!resolved.ok || !resolved.capture) {
    coreWarn('session.manifest rejected — signature check failed — dropped', {
      operation: 'broadcast-box:device-handler:manifest:bad-signature',
      deviceId,
      sessionId,
      reason: resolved.reason,
      stale: resolved.stale === true,
    });
    return resolved.stale
      ? nack(
          'ERR_SIGNATURE_STALE',
          'signed_at is outside the accepted window; re-sign with the server time'
        )
      : nack('ERR_SIGNATURE_INVALID', resolved.reason ?? 'Invalid manifest');
  }
  if (!resolved.verified) {
    coreWarn(
      'session.manifest accepted UNVERIFIED — device has no registered signing key (re-enroll to enable manifest signing)',
      {
        operation: 'broadcast-box:device-handler:manifest:unverified',
        deviceId,
        sessionId,
      }
    );
  }

  const capture = resolved.capture as Record<string, any>;
  const contentDigest = manifestContentDigest(capture);
  const digest = deviceDigest ?? contentDigest;
  try {
    const result = await controller.applySessionManifest(
      sessionId,
      capture as Parameters<SessionController['applySessionManifest']>[1],
      { contentDigest, digest, deviceId }
    );
    // An older/stubbed controller returns nothing: it applied it.
    const status = result?.status === 'duplicate' ? 'duplicate' : 'applied';
    coreInfo(
      status === 'duplicate'
        ? 'session.manifest already applied (duplicate)'
        : 'session.manifest applied to session record',
      {
        operation:
          status === 'duplicate'
            ? 'broadcast-box:device-handler:manifest:duplicate'
            : 'broadcast-box:device-handler:manifest:applied',
        deviceId,
        sessionId,
        verified: resolved.verified,
        segments: Array.isArray(capture.segments) ? capture.segments.length : 0,
      }
    );
    return { ok: true, status, sessionId, digest, serverTime: serverTime() };
  } catch (error) {
    if (error instanceof SessionRecordNotFoundError) {
      return nack(
        'ERR_SESSION_UNKNOWN',
        'The session record does not exist (yet)',
        digest
      );
    }
    if (error instanceof ManifestSessionMismatchError) {
      coreWarn('session.manifest names a session that is not its own', {
        operation: 'broadcast-box:device-handler:manifest:session-mismatch',
        deviceId,
        sessionId,
      });
      return nack('ERR_NOT_OWNER', error.message, digest);
    }
    return transient(error, (code, message) => nack(code, message, digest), deviceId, sessionId);
  }
}

function transient(
  error: unknown,
  nack: (code: ManifestNackCode, message: string) => ManifestIntakeOutcome,
  deviceId: string,
  sessionId: string
): ManifestIntakeOutcome {
  // Lock timeouts, database errors, anything unexpected: the manifest is
  // what keeps in-camera content out of the public file, so the device is
  // always told to try again rather than to give up.
  coreWarn('session.manifest could not be applied now — device will retry', {
    operation: 'broadcast-box:device-handler:manifest:error',
    deviceId,
    sessionId,
    error: error instanceof Error ? error.message : String(error),
  });
  return nack('ERR_TRANSIENT', 'The manifest could not be stored right now');
}
