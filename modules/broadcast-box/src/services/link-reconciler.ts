/**
 * Link reconciler (resilience P1-G, gap G19 / PP-11).
 *
 * A finalized upload is stored in `recordings_raw`, then linked to its
 * session record (`capture.av_file`, which is what starts redaction and
 * transcription). Before P1 a failure of that link was caught and logged:
 * the session showed `complete`, but nothing ever pointed at the file.
 *
 * Now the upload row carries `link_status`:
 *  - `pending`  set by the finalize together with `complete`;
 *  - `linked`   the record points at the file and the session is complete;
 *  - `failed`   it never can be: the broadcast session is gone, or a newer
 *               recording of the same record is already linked.
 *
 * The recording:complete hook makes the first attempt right away
 * ({@link RecordingLinkReconciler.linkUpload}); a failure is retried by
 * {@link RecordingLinkReconciler.reconcile} (at boot, then on a timer) with
 * capped exponential backoff, for as long as it takes. After
 * `alertAfterAttempts` failures the operator gets `bb:link-failed:<uploadId>`
 * (deduped). The session is marked `complete` only after a successful link.
 *
 * Linking is idempotent (linkFileToSession is a no-op when the record
 * already points at the file), so a retry after a half-done attempt is safe.
 */

import type { Logger } from '@civicpress/core';
import { coreInfo, coreWarn } from '@civicpress/core';
import type { UploadJobModel } from '../models/upload-job.js';
import type { UploadJob } from '../types/index.js';
import type { BroadcastBoxAlerts } from './operator-alerts.js';
import type { SessionController } from './session-controller.js';

/** First retry after a failed link; doubles up to {@link LINK_BACKOFF_CAP_MS}. */
export const LINK_BACKOFF_BASE_MS = 30_000;
export const LINK_BACKOFF_CAP_MS = 30 * 60_000;
/** Failed attempts before the operator is told. */
export const LINK_ALERT_AFTER_ATTEMPTS = 3;
/** Boot pass delay and periodic pass interval. */
export const LINK_RECONCILE_BOOT_DELAY_MS = 10_000;
export const LINK_RECONCILE_INTERVAL_MS = 60_000;
/** How long a pass holds a row it is working on (multi-process safety). */
const LINK_ATTEMPT_HOLD_MS = 5 * 60_000;

/** Backoff after `attempts` failed attempts (1 -> base). */
/**
 * Whether the link reconciler runs (P1-G). `BROADCAST_BOX_LINK_RECONCILE_ENABLED=false`
 * switches it off: completed uploads are then not tracked (link_status stays
 * NULL), the recording:complete hook links them the pre-P1 way (alert at
 * once on failure, session completed), and the session sweeps keep watching.
 */
export function linkReconcileEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.BROADCAST_BOX_LINK_RECONCILE_ENABLED !== 'false';
}

export function linkBackoffMs(
  attempts: number,
  baseMs = LINK_BACKOFF_BASE_MS,
  capMs = LINK_BACKOFF_CAP_MS
): number {
  const exp = Math.min(Math.max(attempts, 1) - 1, 30);
  return Math.min(capMs, baseMs * 2 ** exp);
}

export interface LinkInput {
  uploadId?: string;
  sessionId: string;
  storageFileId: string;
  recovered?: boolean;
}

export type LinkOutcome = 'linked' | 'retry' | 'failed' | 'busy';

type LinkUploadStore = Pick<
  UploadJobModel,
  | 'getById'
  | 'listLinkDue'
  | 'claimLinkAttempt'
  | 'markLinked'
  | 'recordLinkFailure'
  | 'hasNewerLinkedRecording'
>;

export interface LinkReconcilerOptions {
  now?: () => Date;
  baseMs?: number;
  capMs?: number;
  alertAfterAttempts?: number;
}

/** The broadcast session row is gone: the file can never be linked. */
const PERMANENT_LINK_ERROR = /^Session not found:/;

export class RecordingLinkReconciler {
  private readonly now: () => Date;
  private readonly inflight = new Set<string>();
  private passing: Promise<number> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly uploads: LinkUploadStore,
    private readonly sessions: Pick<
      SessionController,
      'linkFileToSession' | 'handleSessionComplete'
    >,
    private readonly logger: Logger,
    private readonly alerts?: Pick<BroadcastBoxAlerts, 'linkFailed'>,
    private readonly options: LinkReconcilerOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * One link attempt for a stored upload (the recording:complete hook, and
   * each reconciler pass). Never throws.
   */
  async linkUpload(input: LinkInput): Promise<LinkOutcome> {
    const key = input.uploadId ?? input.storageFileId;
    if (this.inflight.has(key)) return 'busy';
    this.inflight.add(key);
    try {
      return await this.attempt(input);
    } finally {
      this.inflight.delete(key);
    }
  }

  private async attempt(input: LinkInput): Promise<LinkOutcome> {
    let row: UploadJob | null = null;
    if (input.uploadId) {
      try {
        row = await this.uploads.getById(input.uploadId);
      } catch {
        row = null; // unknown: still try the link, it is idempotent
      }
      if (row?.linkStatus === 'linked') {
        // Linked already (another pass): just make sure the session is done.
        await this.completeSession(input.sessionId).catch(() => {});
        return 'linked';
      }
      if (row?.linkStatus === 'failed') return 'failed';
      if (row && (await this.superseded(row))) {
        await this.uploads
          .recordLinkFailure(
            row.id,
            {
              status: 'failed',
              attempts: (row.linkAttempts ?? 0) + 1,
              nextAt: null,
              error: 'Superseded by a newer recording of the same record',
            },
            this.now()
          )
          .catch(() => false);
        coreWarn('Not linking an older recording over a newer one', {
          operation: 'broadcast-box:link:superseded',
          uploadId: row.id,
          sessionId: input.sessionId,
        });
        return 'failed';
      }
    }

    try {
      await this.sessions.linkFileToSession(
        input.sessionId,
        input.storageFileId,
        ...((input.recovered ?? row?.metadata?.recovered === true)
          ? [{ recovered: true }]
          : [])
      );
      // Only a linked recording completes its session (P1-G).
      await this.completeSession(input.sessionId);
    } catch (error) {
      return this.onFailure(input, row, error);
    }

    if (input.uploadId) {
      await this.uploads.markLinked(input.uploadId, this.now()).catch((e) => {
        // The record is linked; the next pass sees linked=pending, re-links
        // (a no-op) and marks it again.
        coreWarn('Could not record a successful link', {
          operation: 'broadcast-box:link:mark-linked-error',
          uploadId: input.uploadId,
          error: e,
        });
      });
    }
    coreInfo('Recording file linked to session record', {
      operation: 'broadcast-box:workflows:file-linked',
      sessionId: input.sessionId,
      storageFileId: input.storageFileId,
      uploadId: input.uploadId,
      attempts: (row?.linkAttempts ?? 0) + 1,
    });
    return 'linked';
  }

  private async completeSession(sessionId: string): Promise<void> {
    await this.sessions.handleSessionComplete(sessionId);
  }

  private async superseded(row: UploadJob): Promise<boolean> {
    try {
      return await this.uploads.hasNewerLinkedRecording(row);
    } catch {
      return false;
    }
  }

  private async onFailure(
    input: LinkInput,
    row: UploadJob | null,
    error: unknown
  ): Promise<LinkOutcome> {
    const message = error instanceof Error ? error.message : String(error);
    const attempts = (row?.linkAttempts ?? 0) + 1;
    const permanent = PERMANENT_LINK_ERROR.test(message);
    this.logger.error('Failed to link recording file to session', {
      operation: 'broadcast-box:workflows:file-link-error',
      sessionId: input.sessionId,
      storageFileId: input.storageFileId,
      uploadId: input.uploadId,
      attempts,
      permanent,
      error: message,
    });

    const nextAt = permanent
      ? null
      : new Date(
          this.now().getTime() +
            linkBackoffMs(attempts, this.options.baseMs, this.options.capMs)
        );
    if (input.uploadId) {
      await this.uploads
        .recordLinkFailure(
          input.uploadId,
          {
            status: permanent ? 'failed' : 'pending',
            attempts,
            nextAt,
            error: message.slice(0, 1000),
          },
          this.now()
        )
        .catch((e) => {
          coreWarn('Could not record a failed link attempt', {
            operation: 'broadcast-box:link:record-failure-error',
            uploadId: input.uploadId,
            error: e,
          });
        });
    }

    // Repeated failure, one that can never succeed, or one nothing will
    // retry (no tracked row: an older finalize, or the row could not be
    // read): the file is stored but not redacted, published or transcribed.
    const tracked = row?.linkStatus === 'pending';
    const alertAfter =
      this.options.alertAfterAttempts ?? LINK_ALERT_AFTER_ATTEMPTS;
    if (this.alerts && (permanent || !tracked || attempts >= alertAfter)) {
      await this.alerts
        .linkFailed({
          uploadId: input.uploadId,
          sessionId: input.sessionId,
          storageFileId: input.storageFileId,
          error,
        })
        .catch(() => null);
    }
    return permanent ? 'failed' : 'retry';
  }

  /**
   * One pass: every stored upload whose link is pending and due, one at a
   * time. Returns how many were linked. Concurrent calls share the pass.
   */
  reconcile(): Promise<number> {
    if (!this.passing) {
      this.passing = this.doReconcile().finally(() => {
        this.passing = null;
      });
    }
    return this.passing;
  }

  private async doReconcile(): Promise<number> {
    let due: UploadJob[];
    const now = this.now();
    try {
      due = await this.uploads.listLinkDue(now);
    } catch (error) {
      coreWarn('Link reconciler could not list pending links', {
        operation: 'broadcast-box:link:list-error',
        error,
      });
      return 0;
    }
    let linked = 0;
    for (const row of due) {
      if (!row.storageLocation || this.inflight.has(row.id)) continue;
      try {
        const claimed = await this.uploads.claimLinkAttempt(
          row.id,
          new Date(now.getTime() + LINK_ATTEMPT_HOLD_MS),
          now
        );
        if (!claimed) continue;
        const outcome = await this.linkUpload({
          uploadId: row.id,
          sessionId: row.sessionId,
          storageFileId: row.storageLocation,
          ...(row.metadata?.recovered === true ? { recovered: true } : {}),
        });
        if (outcome === 'linked') linked++;
      } catch (error) {
        coreWarn('Link reconciler failed for an upload', {
          operation: 'broadcast-box:link:reconcile-error',
          uploadId: row.id,
          error,
        });
      }
    }
    if (linked > 0) {
      coreInfo('Link reconciler linked stored recordings', {
        operation: 'broadcast-box:link:reconciled',
        linked,
      });
    }
    return linked;
  }

  /** Boot pass after `bootDelayMs`, then a pass every `intervalMs`. */
  start(
    intervalMs = LINK_RECONCILE_INTERVAL_MS,
    bootDelayMs = LINK_RECONCILE_BOOT_DELAY_MS
  ): void {
    this.stop();
    const run = () => {
      void this.reconcile().catch(() => {});
    };
    this.bootTimer = setTimeout(run, bootDelayMs);
    this.bootTimer.unref?.();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.timer) clearInterval(this.timer);
    this.bootTimer = null;
    this.timer = null;
  }
}
