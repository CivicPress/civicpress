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
 *   bb:stop-not-received:<sessionId>       a stop the device did not confirm;
 *                                          dismissed when it has stopped
 *   bb:manifest-changed-after-redaction:<recordId>
 *                                          a different manifest arrived after
 *                                          the public version was published
 *   bb:recording-resumed:<sessionId>[:<n>] capture resumed after a restart
 *                                          (the n-th resume of the session,
 *                                          from the second one on)
 *   bb:recording-interrupted:<sessionId>   a restart ended the recording
 *   bb:recording-resume-failed:<sessionId> a resume failed, being retried
 *   bb:visibility-not-applied:<sessionId>  a switch kept for a resume failed
 *   bb:closed-part-withdrawn:<recordId>    a public recording was taken offline
 *                                          to hide a declared closed part
 *   bb:closed-part-withdraw-failed:<recordId>  ... and that did not work (yet)
 *   bb:closed-on-request:<recordId>        time kept closed because a switch
 *                                          to in camera was never confirmed
 *   bb:closed-part-unclear:<recordId>      held: where the closed part is in the
 *                                          recording cannot be relied on
 *   bb:manifest-other-recording:<recordId>:<file>
 *                                          a manifest of another recording than
 *                                          the record's current one
 *   bb:broadcast-not-ended:<sessionId>:<at> no proof that the broadcast ended
 *                                          when the session was closed
 *   bb:reopened-before-proof:<sessionId>:<at> public again before that proof came
 *   bb:public-not-recorded:<sessionId>     the device recorded nothing of a
 *                                          session that had been public
 *   bb:recording-not-as-asked:<sessionId>:<since>
 *                                          no proof that the device records, or
 *                                          stopped recording, as asked
 *   bb:close-never-arrived:<sessionId>:<at> the device never got a closing
 *   bb:returned-on-box:<sessionId>:<seq>   a return to public made on the box
 *   bb:resumed-closed:<sessionId>:<at>     resumed closed: the device did not
 *                                          say whether the session was public
 *   bb:control-page-wrong-pins:<deviceId>  many wrong PINs on the box's page;
 *                                          never closed by itself
 *   bb:control-page-not-open:<deviceId>    that page has a PIN but stays closed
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
export const stopNotReceivedKey = (sessionId: string) =>
  `bb:stop-not-received:${sessionId}`;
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

export const closedPartWithdrawnKey = (recordId: string) =>
  `bb:closed-part-withdrawn:${recordId}`;
export const closedPartWithdrawFailedKey = (recordId: string) =>
  `bb:closed-part-withdraw-failed:${recordId}`;
export const manifestOfOtherRecordingKey = (recordId: string, file: string) =>
  `bb:manifest-other-recording:${recordId}:${file}`;
export const closedPartUnclearKey = (recordId: string) =>
  `bb:closed-part-unclear:${recordId}`;
export const closedOnRequestKey = (recordId: string) =>
  `bb:closed-on-request:${recordId}`;
/** `since`: when the box answered, so a second closed part gets its own entry. */
export const broadcastNotEndedKey = (sessionId: string, since: string) =>
  `bb:broadcast-not-ended:${sessionId}:${since}`;

/** The device recorded nothing of a session that had been public. */
export const publicNotRecordedKey = (sessionId: string) =>
  `bb:public-not-recorded:${sessionId}`;

/** `since`: when the switch was confirmed, so each one gets its own entry. */
export const recordingNotAsAskedKey = (sessionId: string, since: string) =>
  `bb:recording-not-as-asked:${sessionId}:${since}`;
export const closeNeverArrivedKey = (sessionId: string, at: string) =>
  `bb:close-never-arrived:${sessionId}:${at}`;
export const returnedOnBoxKey = (sessionId: string, seq: number) =>
  `bb:returned-on-box:${sessionId}:${seq}`;
export const resumedClosedKey = (sessionId: string, at: string) =>
  `bb:resumed-closed:${sessionId}:${at}`;

export const reopenedBeforeProofKey = (sessionId: string, since: string) =>
  `bb:reopened-before-proof:${sessionId}:${since}`;

export const controlPageWrongPinsKey = (deviceId: string) =>
  `bb:control-page-wrong-pins:${deviceId}`;
export const controlPageNotOpenKey = (deviceId: string) =>
  `bb:control-page-not-open:${deviceId}`;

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
  list?(): Promise<{
    notifications: Array<{ id: number; status: string; dedupeKey?: string }>;
  }>;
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

  /**
   * Close the open alert raised under `key`, also one from before a restart:
   * what it reports is over. Never throws.
   */
  async dismissKey(key: string): Promise<void> {
    try {
      const open = await this.resolveNotifier()?.list?.();
      for (const row of open?.notifications ?? []) {
        if (row.dedupeKey === key && row.status !== 'dismissed') {
          await this.dismiss(row.id);
        }
      }
    } catch (error) {
      coreWarn('Operator alert could not be dismissed', {
        operation: 'broadcast-box:alerts:dismiss-failed',
        dedupeKey: key,
        error: errorText(error),
      });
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
        `recording is public. If a part was closed, it cannot be published ` +
        `this way: cut that part out of a copy of the original recording and ` +
        `add the result to the record as a file.`,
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

  /** A published recording with a declared closed part is taken offline. */
  closedPartWithdrawn(input: {
    recordId: string;
    title?: string;
    /** Told before the record is changed; see closedPartWithdrawFailed. */
    underway?: boolean;
    /** Is the private original there, so that both can be made again? */
    original: 'present' | 'missing' | 'unknown';
    /** Minutes that may hold transcript text: left in the record, or not. */
    minutes?: 'kept' | 'removed';
    /** The transcript had been reviewed by a clerk. */
    reviewed?: boolean;
    /** Time nobody declared, vouched for by a manual publish, is hidden. */
    vouchedTimeHidden?: boolean;
    /** They were made from an earlier recording than the current one. */
    earlierRecording?: boolean;
  }): Promise<number | null> {
    const verb = input.underway ? 'are being taken' : 'were taken';
    const minutes =
      input.minutes === 'kept'
        ? 'CHECK THE MINUTES NOW: the topics in this record are kept and may ' +
          'contain text from the closed part. Check any open draft of the ' +
          'record too. '
        : input.minutes === 'removed'
          ? 'The draft minutes made from the transcript are removed with it. ' +
            'An open draft of the record may still contain them: check its ' +
            'topics before it is published. '
          : '';
    return this.raise({
      title: `Public recording ${input.underway ? 'being taken' : 'taken'} offline: ${input.title || input.recordId}`,
      body:
        'A part of the meeting is declared closed. The public video and ' +
        'transcript did not leave that part out for certain, so both ' +
        `${verb} offline. ` +
        (input.earlierRecording
          ? 'They were made from an earlier recording of this record and are ' +
            'not made again automatically. '
          : input.original === 'present'
            ? 'The video is made again without the closed part if redaction ' +
              'runs on this server, and the transcript if transcription does; ' +
              'otherwise they stay offline. '
            : input.original === 'missing'
              ? 'The original recording was not found in storage, so they ' +
                'cannot be made again automatically. '
              : 'Storage could not be read, so it is not known whether the ' +
                'original recording is there to make them again. ') +
        (input.reviewed
          ? 'The transcript had been reviewed: a new one is automatic and ' +
            'must be reviewed again. '
          : '') +
        (input.vouchedTimeHidden
          ? 'Time the device never described, public until now because ' +
            'someone published the recording by hand, is hidden too; it ' +
            'takes a new manual publish to show it. '
          : '') +
        minutes +
        'The original recording is not changed. Check whether anyone ' +
        'downloaded the published version. Earlier versions of the record ' +
        'may still hold the old transcript text: in its history only people ' +
        'who may see unpublished records can read it, but every copy of the ' +
        'data repository has it.',
      data: {
        recordId: input.recordId,
        original: input.original,
        ...(input.minutes ? { minutes: input.minutes } : {}),
      },
      dedupeKey: closedPartWithdrawnKey(input.recordId),
      severity: 'critical',
    });
  }

  /** Taking it offline failed; it is tried again every minute. */
  closedPartWithdrawFailed(input: {
    recordId: string;
    error: unknown;
  }): Promise<number | null> {
    const error = errorText(input.error);
    return this.raise({
      title: `A closed part may still be public: ${input.recordId}`,
      body:
        `CivicPress could not take this public recording offline: ${error}. ` +
        `It tries again every minute. Until it works, change the record's ` +
        `status so that it is not public.`,
      data: { recordId: input.recordId, error },
      dedupeKey: closedPartWithdrawFailedKey(input.recordId),
      severity: 'critical',
    });
  }

  /**
   * A manifest came for a recording that is no longer (or not) the one of its
   * record: it was not applied to the current recording.
   */
  manifestOfOtherRecording(input: {
    recordId: string;
    title?: string;
    recording: string;
  }): Promise<number | null> {
    return this.raise({
      title: `Two recordings for one session record: ${input.title || input.recordId}`,
      body:
        `The device described which parts were public in recording ` +
        `${input.recording}, which is not the current recording of this ` +
        `record. The description was kept for that recording and was not ` +
        `used for the current one. Check that the record has the recording ` +
        `you expect.`,
      data: { recordId: input.recordId, recording: input.recording },
      dedupeKey: manifestOfOtherRecordingKey(input.recordId, input.recording),
      severity: 'warning',
    });
  }

  /**
   * Nothing is published: the session had a closed part, and the device does
   * not say where it is in the recording, or its account cannot be right.
   */
  closedPartUnclear(input: {
    recordId: string;
    title?: string;
  }): Promise<number | null> {
    return this.raise({
      title: `Recording held, closed part unclear: ${input.title || input.recordId}`,
      body:
        `This session was closed for a part of the meeting, and the box could ` +
        `not say reliably where that part is in the recording (its clock may ` +
        `have been wrong). Nothing is published, and the original recording ` +
        `is complete and private. Check it, cut the closed part out of a ` +
        `copy, and add the result to the record as a file. Check the clock ` +
        `of the box before the next meeting.`,
      data: { recordId: input.recordId },
      dedupeKey: closedPartUnclearKey(input.recordId),
      severity: 'critical',
    });
  }

  /**
   * Parts of a recording are kept closed because the operator asked for it
   * and the device never confirmed: public time may be hidden with them.
   * `nothingPublic`: with them closed, no public part is left.
   */
  closedOnRequest(input: {
    recordId: string;
    windows: Array<{ start: number; end: number }>;
    nothingPublic?: boolean;
  }): Promise<number | null> {
    const clock = (s: number) => {
      const t = Math.round(s);
      const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
      const ss = String(t % 60).padStart(2, '0');
      return `${Math.floor(t / 3600)}:${mm}:${ss}`;
    };
    const parts = input.windows
      .map((w) => `${clock(w.start)} to ${clock(w.end)}`)
      .join(', ');
    return this.raise({
      title: input.nothingPublic
        ? `Nothing of this recording is public: ${input.recordId}`
        : `Part of a recording kept closed: ${input.recordId}`,
      body:
        `The switch to in camera was asked for, but the device did not ` +
        `confirm it at the time, and its description of the recording calls ` +
        `this part public: ${parts}. CivicPress treats it as closed until ` +
        `the confirmed return to public. ` +
        (input.nothingPublic
          ? `With it closed, no public part is left: nothing of this ` +
            `recording is public, and no public video or transcript is made. `
          : `It is left out of the public video and transcript. `) +
        `The times are estimated on the safe side, so some public minutes may ` +
        `be hidden too; the original recording is complete.`,
      data: { recordId: input.recordId, windows: input.windows },
      dedupeKey: closedOnRequestKey(input.recordId),
      severity: 'warning',
    });
  }

  /** The session was closed and nothing proves that the broadcast ended. */
  broadcastNotEnded(input: {
    sessionId: string;
    deviceId: string;
    civicpressSessionId?: string;
    label: string;
    since: string;
    /** False: this box has no way to say that its broadcast has ended. */
    canConfirm?: boolean;
  }): Promise<number | null> {
    return this.raise({
      title: `The broadcast may still be on during a closed session: ${input.label}`,
      body:
        `The session was switched to in camera at ${input.since}, and ` +
        (input.canConfirm === false
          ? `this box cannot confirm that its live broadcast ended: look at ` +
            `the broadcast service. Viewers may `
          : `the device has not confirmed that its live broadcast ended. ` +
            `Viewers may `) +
        `still see and hear the room. Stop the event on the broadcast ` +
        `service, or disconnect the box from the network.`,
      data: {
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        civicpressSessionId: input.civicpressSessionId,
        since: input.since,
      },
      dedupeKey: broadcastNotEndedKey(input.sessionId, input.since),
      severity: 'critical',
    });
  }

  /** Stop was pressed and the device did not confirm it. */
  stopNotReceived(input: {
    sessionId: string;
    deviceId: string;
    civicpressSessionId?: string;
    label: string;
    at: string;
  }): Promise<number | null> {
    return this.raise({
      title: `The box has not received the stop; it is still recording: ${input.label}`,
      body:
        `Stop was pressed at ${input.at}, and the box did not confirm it. The ` +
        `room may still be recorded until the box is connected again: the ` +
        `stop is then sent again. This notice goes away when the box has ` +
        `stopped.`,
      data: {
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        civicpressSessionId: input.civicpressSessionId,
        stopPressedAt: input.at,
      },
      dedupeKey: stopNotReceivedKey(input.sessionId),
      severity: 'warning',
    });
  }

  /** Public again before it was proven that the broadcast had stopped. */
  reopenedBeforeProof(input: {
    sessionId: string;
    deviceId: string;
    civicpressSessionId?: string;
    label: string;
    since: string;
    until: string;
  }): Promise<number | null> {
    return this.raise({
      title: `Closed part not proven off the air: ${input.label}`,
      body:
        `The session is public again. It was in camera from ${input.since} to ` +
        `${input.until}, and nothing proved that the live broadcast stopped in ` +
        `between: part of the closed session may have gone out. Check the ` +
        `recording kept by the broadcast service for that time.`,
      data: {
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        civicpressSessionId: input.civicpressSessionId,
        since: input.since,
        until: input.until,
      },
      dedupeKey: reopenedBeforeProofKey(input.sessionId, input.since),
      severity: 'warning',
    });
  }

  /**
   * No proof in time that the device records as asked. `heard`: it is
   * connected and reported since, so its own word is given; otherwise nothing
   * is known for certain. `reportedSince`: it did report before that.
   */
  recordingNotAsAsked(input: {
    sessionId: string;
    deviceId: string;
    civicpressSessionId?: string;
    label: string;
    since: string;
    expected: 'on' | 'off' | 'private';
    reported: string;
    heard: boolean;
    reportedSince?: boolean;
  }): Promise<number | null> {
    const said = {
      on: 'The session is public, but nothing is being recorded',
      off: 'The session is closed, but the box is still recording',
      private: 'The private recording is not running',
    }[input.expected];
    const unknown = {
      on: 'CivicPress cannot confirm that recording has started',
      off: 'CivicPress cannot confirm that recording has stopped',
      private:
        'CivicPress cannot confirm that the private recording is running',
    }[input.expected];
    const look = `Look at the room screen or the box's page.`;
    return this.raise({
      title: `${input.heard ? said : unknown}: ${input.label}`,
      body: input.heard
        ? `The box reports "${input.reported}". ${look}`
        : input.reportedSince
          ? `The box last reported "${input.reported}"; CivicPress has lost ` +
            `contact with it since. ${look}`
          : `The box has sent no report since. ${look}`,
      data: {
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        civicpressSessionId: input.civicpressSessionId,
        since: input.since,
        expected: input.expected,
        reported: input.heard ? input.reported : null,
      },
      dedupeKey: recordingNotAsAskedKey(input.sessionId, input.since),
    });
  }

  /** Somebody may be guessing the PIN of a box's control page. */
  controlPageWrongPins(input: {
    deviceId: string;
    label: string;
  }): Promise<number | null> {
    return this.raise({
      title: `Many wrong PINs on the box's page: ${input.label}`,
      body:
        `Within an hour, many wrong PINs were entered on the control page of ` +
        `this box. If nobody of your staff did this, find out who can reach ` +
        `the box on the network, and replace the PIN.`,
      data: { deviceId: input.deviceId },
      dedupeKey: controlPageWrongPinsKey(input.deviceId),
      severity: 'warning',
    });
  }

  /** The control page has a PIN but has not been open for a while. */
  controlPageNotOpen(input: {
    deviceId: string;
    label: string;
    error: string | null;
  }): Promise<number | null> {
    return this.raise({
      title: `The box's own page is not open: ${input.label}`,
      body:
        `If CivicPress loses this box during a closed session, nobody can ` +
        `return to public on the box. The box keeps trying to open the page.` +
        (input.error ? ` It reports: ${input.error}` : ''),
      data: { deviceId: input.deviceId },
      dedupeKey: controlPageNotOpenKey(input.deviceId),
      severity: 'warning',
    });
  }

  /**
   * A closing was pressed a while ago and the device is still public.
   * `returnedAt`: people at the device closed it and returned around then, and
   * it is not known whether that return is newer than the press.
   */
  closeNeverArrived(input: {
    sessionId: string;
    deviceId: string;
    civicpressSessionId?: string;
    label: string;
    at: string;
    returnedAt?: string;
  }): Promise<number | null> {
    return this.raise({
      title: input.returnedAt
        ? `The box is public after Close was pressed: ${input.label}`
        : `The box never closed: ${input.label}`,
      body:
        `Close was pressed at ${input.at}, but the box never received it and ` +
        `is still recording. ` +
        (input.returnedAt
          ? `Someone at the box closed the session and returned to public at ` +
            `about ${input.returnedAt}, so CivicPress did not close it again. `
          : '') +
        `Close now, or return to public if the closed ` +
        `discussion is over. The time since then stays hidden in the public ` +
        `video and transcript; it is in the original recording.`,
      data: {
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        civicpressSessionId: input.civicpressSessionId,
        at: input.at,
      },
      dedupeKey: closeNeverArrivedKey(input.sessionId, input.at),
    });
  }
}
