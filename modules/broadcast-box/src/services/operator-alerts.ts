/**
 * Operator inbox alerts for the recording path (resilience P0-E, platform).
 *
 * Every terminal or stuck point of a recording's journey raises ONE operator
 * notification with a stable dedupe key (P0 contract section 6), so a fault
 * that repeats (a finalize retried by the device, a worker failing every
 * cycle) collapses into one open inbox row instead of a flood:
 *
 *   bb:upload-finalize-failed:<uploadId>   finalize failed (file not stored;
 *                                          first failed upload per session)
 *   bb:link-failed:<uploadId>              stored, but not linked to its record
 *   bb:redaction-escalated:<recordId>      redaction gave up / held for review
 *   bb:transcription-failing:<recordId>    transcription keeps failing
 *   bb:disk-low                            platform disk past a watermark
 *                                          (raised by the API health monitor)
 *   bb:disk-full                           recording data refused for disk
 *   bb:unclean-boot                        the API did not shut down cleanly
 *   bb:capture-alert:<sessionId>:<kind>    the device's capture.alert event
 *   bb:session-stuck-stopping:<sessionId>  `stopping` with no device report
 *   bb:manifest-changed-after-redaction:<recordId>
 *                                          a different manifest arrived after
 *                                          the public version was published
 *   bb:recording-resumed:<sessionId>[:<n>] capture resumed after a restart
 *                                          (the n-th resume of the session,
 *                                          from the second one on)
 *   bb:recording-interrupted:<sessionId>   a restart ended the recording
 *   bb:recording-resume-failed:<sessionId> a resume failed, being retried
 *   bb:visibility-not-applied:<sessionId>  a switch kept for a resume failed
 *
 * (`bb:recording-unconfirmed:*` and `bb:recording-needs-attention:*` are
 * raised by RecordingStatusService.)
 *
 * Writes are failure-isolated: an alert is a side effect of a failure that is
 * already being handled, so it must never throw into that path. Every method
 * resolves to the notification id, or null when nothing was written.
 */

import { coreWarn } from '@civicpress/core';

export const uploadFinalizeFailedKey = (uploadId: string) =>
  `bb:upload-finalize-failed:${uploadId}`;
export const linkFailedKey = (uploadId: string) => `bb:link-failed:${uploadId}`;
export const redactionEscalatedKey = (recordId: string) =>
  `bb:redaction-escalated:${recordId}`;
export const transcriptionFailingKey = (recordId: string) =>
  `bb:transcription-failing:${recordId}`;
export const DISK_LOW_KEY = 'bb:disk-low';
/**
 * Recording data refused for lack of disk. Not DISK_LOW_KEY: an open
 * watermark entry ("Server disk 91% full") would swallow it, and the operator
 * would never read that uploads are now being refused.
 */
export const DISK_FULL_KEY = 'bb:disk-full';
export const UNCLEAN_BOOT_KEY = 'bb:unclean-boot';
/** `sessionId` may be empty (an alert outside any session): the device id is used. */
export const captureAlertKey = (sessionOrDevice: string, kind: string) =>
  `bb:capture-alert:${sessionOrDevice}:${kind}`;
export const stuckStoppingKey = (sessionId: string) =>
  `bb:session-stuck-stopping:${sessionId}`;
export const manifestChangedAfterRedactionKey = (recordId: string) =>
  `bb:manifest-changed-after-redaction:${recordId}`;
/**
 * P2 section 5: capture resumed into the same session after a restart.
 * `resume` is the resume's number in the session (1 = first): each one gets
 * its own entry, so a second gap is not hidden by the first one's entry.
 */
export const recordingResumedKey = (sessionId: string, resume = 1) =>
  resume > 1
    ? `bb:recording-resumed:${sessionId}:${resume}`
    : `bb:recording-resumed:${sessionId}`;
/** P2 section 5: resuming a held session failed (retried); dismissed on success. */
export const recordingResumeFailedKey = (sessionId: string) =>
  `bb:recording-resume-failed:${sessionId}`;
/** P2 section 5: a switch asked for while held was not applied after the resume. */
export const visibilityNotAppliedKey = (sessionId: string) =>
  `bb:visibility-not-applied:${sessionId}`;
/** P2 section 5: the device no longer held the session it was asked to resume. */
export const recordingInterruptedKey = (sessionId: string) =>
  `bb:recording-interrupted:${sessionId}`;

/** The slice of core's OperatorNotifier used here. */
export interface AlertNotifier {
  systemError(input: {
    title: string;
    body?: string;
    data?: Record<string, unknown>;
    dedupeKey?: string;
    severity?: 'warning' | 'critical';
  }): Promise<number | null>;
  /** Present on core's OperatorNotifier: close one row. */
  dismiss?(id: number): Promise<boolean>;
}

export type AlertSeverity = 'warning' | 'critical';

const MAX_TEXT = 500;
const clip = (s: string) =>
  s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
const errorText = (error: unknown) =>
  clip(error instanceof Error ? error.message : String(error ?? ''));

export class BroadcastBoxAlerts {
  /**
   * @param resolveNotifier returns the inbox, or null when there is none.
   *   Called on every alert, so a notifier registered after this service
   *   (registration order) is still used.
   */
  constructor(
    private readonly resolveNotifier: () => AlertNotifier | null | undefined
  ) {}

  /** Raise one alert. Never throws. */
  async raise(input: {
    title: string;
    body?: string;
    data?: Record<string, unknown>;
    dedupeKey: string;
    severity?: AlertSeverity;
  }): Promise<number | null> {
    let notifier: AlertNotifier | null | undefined;
    try {
      notifier = this.resolveNotifier();
    } catch {
      notifier = null;
    }
    if (!notifier) return null;
    try {
      return await notifier.systemError({
        ...input,
        severity: input.severity ?? 'critical',
      });
    } catch (error) {
      coreWarn('Operator alert could not be written', {
        operation: 'broadcast-box:alerts:write-failed',
        dedupeKey: input.dedupeKey,
        error: errorText(error),
      });
      return null;
    }
  }

  /** Close an alert this service raised (superseded). Never throws. */
  async dismiss(id: number): Promise<boolean> {
    try {
      const notifier = this.resolveNotifier();
      if (!notifier?.dismiss) return false;
      return await notifier.dismiss(id);
    } catch (error) {
      coreWarn('Operator alert could not be dismissed', {
        operation: 'broadcast-box:alerts:dismiss-failed',
        id,
        error: errorText(error),
      });
      return false;
    }
  }

  /** Finalize failed: the recording was not stored. */
  /**
   * The server refused recording data for lack of disk (P2 follow-up). The
   * upload is kept and the device retries after Retry-After, so nothing is
   * lost yet, but nothing will finish until space is freed: say so. One
   * inbox entry (DISK_FULL_KEY), whatever the number of refused chunks.
   */
  diskFull(input: {
    reason: string;
    uploadId?: string;
    sessionId?: string;
    usedPercent?: number;
    freeBytes?: number;
  }): Promise<number | null> {
    return this.raise({
      title: 'Server disk is full: recordings cannot be received',
      body:
        `CivicPress refused recording data: ${input.reason}. ` +
        `The device keeps its copy and retries every few minutes; the ` +
        `upload finishes on its own once space is freed on the server.`,
      data: {
        reason: input.reason,
        uploadId: input.uploadId,
        sessionId: input.sessionId,
        usedPercent: input.usedPercent,
        freeBytes: input.freeBytes,
      },
      dedupeKey: DISK_FULL_KEY,
    });
  }

  finalizeFailed(input: {
    uploadId: string;
    sessionId?: string;
    deviceId?: string;
    fileName?: string;
    fileSize?: number;
    error: unknown;
  }): Promise<number | null> {
    const error = errorText(input.error);
    return this.raise({
      title: `Recording upload could not be finished${
        input.fileName ? `: ${input.fileName}` : ''
      }`,
      body:
        `CivicPress received the recording but could not store it: ${error}. ` +
        `The device keeps its copy and can send it again once the cause is ` +
        `fixed (for example, free disk space on the server).`,
      data: {
        uploadId: input.uploadId,
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        fileName: input.fileName,
        fileSize: input.fileSize,
        error,
      },
      dedupeKey: uploadFinalizeFailedKey(input.uploadId),
    });
  }

  /** The recording is stored but could not be attached to its record. */
  linkFailed(input: {
    uploadId?: string;
    sessionId: string;
    storageFileId: string;
    error: unknown;
  }): Promise<number | null> {
    const error = errorText(input.error);
    return this.raise({
      title: 'Recording stored but not attached to its session record',
      body:
        `The recording file ${input.storageFileId} was stored, but CivicPress ` +
        `could not attach it to its session record: ${error}. Until it is ` +
        `attached it is not redacted, published or transcribed.`,
      data: {
        uploadId: input.uploadId,
        sessionId: input.sessionId,
        storageFileId: input.storageFileId,
        error,
      },
      // The upload id is the contract key; a hook payload from an older
      // finalize may lack it, so fall back to the stored file.
      dedupeKey: linkFailedKey(input.uploadId || input.storageFileId),
    });
  }

  /** Redaction stopped on its own and needs a person (Retry or Publish). */
  redactionEscalated(input: {
    recordId: string;
    reason: 'visibility_unknown' | 'attempts_exhausted';
    attempts?: number;
    lastError?: string;
  }): Promise<number | null> {
    const why =
      input.reason === 'visibility_unknown'
        ? 'the device never said which parts of the meeting were in camera, so ' +
          'nothing can be published safely'
        : `redaction failed ${input.attempts ?? 'several'} time(s)` +
          (input.lastError ? ` (last error: ${clip(input.lastError)})` : '');
    return this.raise({
      title: `Recording held for review: ${input.recordId}`,
      body:
        `The public version of this recording was not produced: ${why}. ` +
        `Open the session record and choose Retry, or Publish if the whole ` +
        `recording is public.`,
      data: {
        recordId: input.recordId,
        reason: input.reason,
        attempts: input.attempts,
        lastError: input.lastError ? clip(input.lastError) : undefined,
      },
      dedupeKey: redactionEscalatedKey(input.recordId),
      severity: input.reason === 'visibility_unknown' ? 'warning' : 'critical',
    });
  }
  /**
   * A device sent a DIFFERENT capture block (segments, timing) after the
   * public recording was already redacted and published (P1 contract
   * section 5). The new block is stored, but the published file was cut
   * from the old one and is NOT redone automatically: a person must check
   * which is right.
   */
  manifestChangedAfterRedaction(input: {
    recordId: string;
    deviceId?: string;
    previousDigest?: string | null;
    digest: string;
  }): Promise<number | null> {
    return this.raise({
      title: `Recording visibility changed after publishing: ${input.recordId}`,
      body:
        'The recording device sent a new description of which parts of the ' +
        'meeting were public after the public version of the recording had ' +
        'already been produced. The new description was saved, but the ' +
        'published recording was made from the old one and was not changed. ' +
        'Check the session record: under its attachments, "Produce the ' +
        'public version again" re-cuts it from the new description and ' +
        'replaces the published version.',
      data: {
        recordId: input.recordId,
        deviceId: input.deviceId,
        previousDigest: input.previousDigest ?? null,
        digest: input.digest,
      },
      dedupeKey: manifestChangedAfterRedactionKey(input.recordId),
      severity: 'critical',
    });
  }
}
