/**
 * Published recordings and declared closed parts.
 *
 * A manual publish (`capture.all_public`) never opens a segment the device
 * declared closed: the shared resolver enforces it for everything made from
 * now on (services/transcription, visibility.ts). This module covers what is
 * already public:
 *
 *  - {@link PublishedClosedPartsSweep}: at start-up, find manually published
 *    session records with a declared closed part whose public video or
 *    transcript is not known to leave it out;
 *  - the withdrawal itself, shared with SessionController (a manifest that
 *    arrives after a manual publish): the public video AND the transcript go
 *    offline in one record update, and both are queued to be made again
 *    through the normal path.
 *
 * The private original is never touched. A recording without a declared
 * closed part is never touched either. Withdrawing clears `all_public`, so a
 * second pass finds nothing to do.
 */

import { coreInfo, coreWarn } from '@civicpress/core';
import { declaresClosedPart, type CaptureSegment } from '@civicpress/transcription';
import type { BroadcastBoxAlerts } from './operator-alerts.js';
import {
  CLOSED_PARTS_RULE,
  type RedactionBlobStore,
  type RedactionRecordStore,
} from './redaction-worker.js';

type Obj = Record<string, unknown>;

const SYSTEM_USER = { id: 1, username: 'system', role: 'admin' };
export const CLOSED_PARTS_SWEEP_DELAY_MS = 1_000;
export const CLOSED_PARTS_SWEEP_RETRY_MS = 60_000;

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A manual publish of a recording with a declared closed part. */
export function publishedOverClosedPart(capture: Obj): boolean {
  return capture.all_public === true && declaresClosedPart(capture.segments);
}

/** Does the transcript hold text from a declared closed segment? */
function transcriptTouchesClosedPart(capture: Obj, metadata: Obj): boolean {
  const media = isObj(metadata.media) ? metadata.media : {};
  if (!media.transcript && !media.transcript_data) return false;
  const lines = (media.transcript_data as { segments?: unknown } | undefined)
    ?.segments;
  if (!Array.isArray(lines)) return true; // cannot tell
  const closed = (capture.segments as CaptureSegment[]).filter(
    (s) => s?.visibility !== 'public'
  );
  return lines.some((line) =>
    // Written so that a time that is not a number counts as touching.
    closed.some((c) => !(line?.end <= c?.start || line?.start >= c?.end))
  );
}

/** Is something public that is not known to leave the closed parts out? */
export function needsWithdrawal(capture: Obj, metadata: Obj): boolean {
  if (!publishedOverClosedPart(capture)) return false;
  return (
    (!!capture.public_file && capture.closed_parts_rule !== CLOSED_PARTS_RULE) ||
    transcriptTouchesClosedPart(capture, metadata)
  );
}

/** The capture fields that take the public video off and queue a new one. */
export function withdrawnCapture(now: Date = new Date()): Obj {
  return {
    all_public: null,
    public_file: null,
    closed_parts_rule: null,
    redaction_status: 'pending',
    redaction_attempts: 0,
    redaction_pending_since: now.toISOString(),
    redaction_hold_reason: null,
    redaction_last_error: null,
    redaction_escalated_at: null,
    manifest_changed_after_redaction_at: null,
  };
}

/**
 * The metadata that takes the transcript off, so that it is made again.
 * Draft minutes were derived from the transcript text and go with it;
 * minutes a clerk has adopted are the clerk's and stay.
 */
export function withdrawnTranscript(metadata: Obj): Obj {
  const patch: Obj = { transcript_status: undefined };
  if (isObj(metadata.media)) {
    const {
      transcript: _path,
      transcript_data: _data,
      ...media
    } = metadata.media;
    patch.media = Object.keys(media).length > 0 ? media : undefined;
  }
  if (metadata.minutes_status === 'draft' && metadata.transcript_status) {
    patch.topics = undefined;
    patch.minutes_status = undefined;
  }
  return patch;
}

/**
 * Generated files a withdrawal leaves unreferenced: the public video, and
 * the transcript unless a clerk had reviewed it.
 */
export function generatedFiles(capture: Obj, metadata: Obj): string[] {
  const out: string[] = [];
  if (typeof capture.public_file === 'string') out.push(capture.public_file);
  const media = isObj(metadata.media) ? metadata.media : {};
  if (
    typeof media.transcript === 'string' &&
    metadata.transcript_status !== 'reviewed'
  ) {
    const id = /(?:^|\/storage\/files\/)([0-9a-f-]{36})(?:[?#].*)?$/i.exec(
      media.transcript
    );
    if (id) out.push(id[1]!);
  }
  return out.filter((id) => id && id !== capture.av_file);
}

type FileStore = Pick<RedactionBlobStore, 'getFileById' | 'deleteFile'>;

/** Is the private original there to make the public files from again? */
export async function originalInStorage(
  storage: FileStore,
  capture: Obj
): Promise<boolean> {
  if (typeof capture.av_file !== 'string' || !capture.av_file) return false;
  try {
    return !!(await storage.getFileById(capture.av_file));
  } catch {
    return false;
  }
}

/**
 * Delete withdrawn files, only while the original they were made from is in
 * storage. A file that stays is referenced by no record, which already keeps
 * it from everyone but staff. Never throws.
 */
export async function removeWithdrawnFiles(
  storage: FileStore,
  recordId: string,
  capture: Obj,
  fileIds: string[]
): Promise<void> {
  if (fileIds.length === 0 || !storage.deleteFile) return;
  if (!(await originalInStorage(storage, capture))) return;
  for (const fileId of fileIds) {
    if (fileId === capture.av_file) continue;
    try {
      await storage.deleteFile(fileId, 'system');
    } catch (error) {
      coreWarn('A withdrawn public file could not be deleted from storage', {
        operation: 'broadcast-box:closed-parts:delete-failed',
        recordId,
        fileId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export interface ClosedPartsSweepSummary {
  withdrawn: number;
  failed: number;
}

export class PublishedClosedPartsSweep {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly deps: {
      records: RedactionRecordStore;
      storage: FileStore;
      alerts?: Pick<
        BroadcastBoxAlerts,
        'closedPartWithdrawn' | 'closedPartWithdrawFailed'
      >;
    }
  ) {}

  /** One pass over the session records. Never throws. */
  async runOnce(): Promise<ClosedPartsSweepSummary> {
    const summary = { withdrawn: 0, failed: 0 };
    let ids: string[];
    try {
      ids = await this.candidates();
    } catch (error) {
      coreWarn('Published recordings could not be listed for closed parts', {
        operation: 'broadcast-box:closed-parts:scan-error',
        error: error instanceof Error ? error.message : String(error),
      });
      return { withdrawn: 0, failed: 1 };
    }
    for (const id of ids) {
      if (this.stopped) break;
      try {
        if (await this.withdraw(id)) summary.withdrawn++;
      } catch (error) {
        summary.failed++;
        coreWarn('A published recording could not be taken offline', {
          operation: 'broadcast-box:closed-parts:withdraw-error',
          recordId: id,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.deps.alerts
          ?.closedPartWithdrawFailed({ recordId: id, error })
          .catch(() => null);
      }
    }
    return summary;
  }

  /**
   * Records worth reading. The row carries the frontmatter as JSON: one that
   * positively says "not published by hand" is dropped without a file read.
   */
  private async candidates(): Promise<string[]> {
    const { records } = await this.deps.records.listRecords({
      type: 'session',
      limit: 'all',
    });
    return records
      .filter((row) => {
        let meta: unknown = row.metadata;
        try {
          if (typeof meta === 'string') meta = JSON.parse(meta);
        } catch {
          return true; // unreadable: ask the record itself
        }
        const capture = isObj(meta) ? meta.capture : undefined;
        return !isObj(capture) || capture.all_public === true;
      })
      .map((row) => row.id);
  }

  private async withdraw(id: string): Promise<boolean> {
    const { records, storage, alerts } = this.deps;
    const record = await records.getRecord(id);
    if (!record) return false;
    // Extension fields may surface top-level after parse.
    const metadata: Obj = { ...record, ...(record.metadata ?? {}) };
    const capture = metadata.capture;
    if (!isObj(capture) || !needsWithdrawal(capture, metadata)) return false;

    // Told first: a crash right after the withdrawal must not leave a
    // recording that disappeared without a word.
    await alerts
      ?.closedPartWithdrawn({
        recordId: id,
        title: typeof record.title === 'string' ? record.title : undefined,
        canRemake: await originalInStorage(storage, capture),
      })
      .catch(() => null);

    let files: string[] = [];
    const merged = await records.mergeCapture(
      id,
      withdrawnCapture(),
      SYSTEM_USER,
      {
        precondition: publishedOverClosedPart,
        removeAttachedFileIds: (existing) =>
          typeof existing.public_file === 'string'
            ? [existing.public_file]
            : [],
        patchMetadata: (current) => {
          files = generatedFiles(capture, current);
          return withdrawnTranscript(current);
        },
      }
    );
    if (!merged) return false; // handled meanwhile
    coreInfo('Published recording with a closed part taken offline', {
      operation: 'broadcast-box:closed-parts:withdrawn',
      recordId: id,
    });
    await removeWithdrawnFiles(storage, id, capture, files);
    return true;
  }

  /** One pass shortly after start-up, repeated only while a pass fails. */
  start(
    delayMs = CLOSED_PARTS_SWEEP_DELAY_MS,
    retryMs = CLOSED_PARTS_SWEEP_RETRY_MS
  ): void {
    this.stop();
    this.stopped = false;
    const schedule = (ms: number) => {
      this.timer = setTimeout(() => {
        void this.runOnce().then(({ failed }) => {
          if (failed > 0 && !this.stopped) schedule(retryMs);
        });
      }, ms);
      this.timer.unref?.();
    };
    schedule(delayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
