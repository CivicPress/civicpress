/**
 * Published recordings and declared closed parts.
 *
 * A manual publish (`capture.all_public`) never opens a segment the device
 * declared closed: the shared resolver enforces it for everything made from
 * now on (services/transcription, visibility.ts). This module covers what is
 * already public:
 *
 *  - {@link PublishedClosedPartsSweep}: at start-up, find session records with
 *    a declared closed part whose public video or transcript is not known to
 *    leave it out;
 *  - the withdrawal itself, shared with SessionController (a manifest that
 *    closes time already shown, whoever published it): the public video AND
 *    the transcript go offline in one record update, and both are queued to be
 *    made again through the normal path.
 *
 * The private original is never touched. A recording without a declared
 * closed part is never touched either. Withdrawing clears `all_public` and
 * `published_by_hand_at`, so a second pass finds nothing to do.
 */

import { coreInfo, coreWarn } from '@civicpress/core';
import {
  declaresClosedPart,
  DEFAULT_LEAD_PAD_S,
  DEFAULT_TRAIL_PAD_S,
  resolveVisibility,
  subtractRanges,
  type CaptureSegment,
  type SessionCapture,
  type TimeRange,
} from '@civicpress/transcription';
import {
  closedPartWithdrawFailedKey,
  type BroadcastBoxAlerts,
} from './operator-alerts.js';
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

/**
 * May what is public have been made under a manual publish? `all_public` says
 * whether one counts NOW (a Retry clears it); `published_by_hand_at` stays
 * until what it made has been withdrawn.
 */
export function publishedByHand(capture: Obj): boolean {
  return capture.all_public === true || !!capture.published_by_hand_at;
}

/** The time a capture lets the public see; null when it cannot be decided. */
function shownTime(capture: Obj): TimeRange[] | null {
  const decision = resolveVisibility(capture as SessionCapture);
  switch (decision.kind) {
    case 'all_public':
      return [{ start: 0, end: Infinity }];
    case 'partial':
      return decision.publicRanges;
    case 'none_public':
      return [];
    default:
      return null;
  }
}

/**
 * Does `after` hide time that `before` let the public see? What was published
 * without a readable decision may show everything; what cannot be decided now
 * shows nothing.
 */
export function hidesShownTime(before: Obj, after: Obj): boolean {
  const was = shownTime(before) ?? [{ start: 0, end: Infinity }];
  return subtractRanges(was, shownTime(after) ?? []).length > 0;
}

/** Is time hidden that only a manual publish had vouched for? */
export function hidesVouchedTime(capture: Obj): boolean {
  return (
    publishedByHand(capture) &&
    hidesShownTime(
      { ...capture, all_public: true },
      { ...capture, all_public: null }
    )
  );
}

/** A record's metadata; extension fields may surface top-level after parse. */
export function metadataOf(record: Obj | null | undefined): Obj {
  return { ...record, ...(isObj(record?.metadata) ? record.metadata : {}) };
}

export function hasTranscript(metadata: Obj): boolean {
  const media = isObj(metadata.media) ? metadata.media : {};
  return !!(media.transcript || media.transcript_data);
}

/**
 * `metadata` as far as it was made from the capture's current recording:
 * nothing when the stored transcript is known to be of another one. The
 * segments of `capture` say nothing about that one; its own manifest decides
 * (SessionController.applySessionManifest).
 */
export function ofCurrentRecording(capture: Obj, metadata: Obj): Obj {
  const of = capture.transcript_av_file;
  return of && capture.av_file && of !== capture.av_file ? {} : metadata;
}

/** The lines of the stored transcript; null when it has none to read. */
function transcriptLines(
  metadata: Obj
): Array<{ start?: number; end?: number } | null> | null {
  const media = isObj(metadata.media) ? metadata.media : {};
  const data = isObj(media.transcript_data) ? media.transcript_data : {};
  return Array.isArray(data.segments) ? data.segments : null;
}

/** Does this line of a transcript fall in a declared closed segment? */
function touchesClosed(
  line: { start?: number; end?: number } | null | undefined,
  segments: unknown,
  leadS = 0,
  trailS = 0
): boolean {
  if (!Array.isArray(segments)) return false;
  return (segments as CaptureSegment[]).some(
    (s) =>
      s?.visibility !== 'public' &&
      // Written so that a time that is not a number counts as touching.
      !(line?.end! <= s?.start - leadS || line?.start! >= s?.end + trailS)
  );
}

/**
 * Topics without the generated descriptions that hold text from a closed
 * part: a description that is still, word for word, a run of transcript lines
 * is transcript. One a clerk wrote or changed is left as it is.
 */
function withoutClosedText(
  topics: unknown[],
  lines: unknown,
  segments: unknown
): unknown[] {
  if (!Array.isArray(lines)) return topics;
  const said = lines
    .map((line) => ({
      text: typeof line?.text === 'string' ? line.text.trim() : '',
      closed: touchesClosed(
        line,
        segments,
        DEFAULT_LEAD_PAD_S,
        DEFAULT_TRAIL_PAD_S
      ),
    }))
    .filter((line) => line.text);
  const holdsClosedText = (description: string): boolean =>
    said.some((first, i) => {
      if (!description.startsWith(first.text)) return false;
      let text = '';
      let closed = false;
      for (let j = i; j < said.length; j++) {
        text += (text ? ' ' : '') + said[j]!.text;
        closed ||= said[j]!.closed;
        if (text.length >= description.length) break;
      }
      return closed && text === description;
    });
  return topics.map((topic) => {
    if (!isObj(topic) || typeof topic.description !== 'string') return topic;
    const { description, ...rest } = topic;
    return holdsClosedText((description as string).trim()) ? rest : topic;
  });
}

/** Does the transcript hold text from a declared closed segment? */
function transcriptTouchesClosedPart(capture: Obj, metadata: Obj): boolean {
  if (!hasTranscript(metadata)) return false;
  const lines = transcriptLines(metadata);
  if (publishedByHand(capture)) {
    if (!lines) return true; // cannot tell
    return lines.some((line) => touchesClosed(line, capture.segments));
  }
  // Made from the public parts alone: the end of a line may run a little past
  // its part, but none begins inside a closed one.
  return !!lines?.some((line) =>
    (capture.segments as CaptureSegment[]).some(
      (s) =>
        s?.visibility !== 'public' &&
        line?.start! >= s?.start &&
        line?.start! < s?.end
    )
  );
}

/**
 * Does the transcript hold text from time the declared segments do not call
 * public, a manual publish left aside?
 */
export function transcriptShowsHiddenTime(
  capture: Obj,
  metadata: Obj
): boolean {
  if (!hasTranscript(metadata)) return false;
  const decision = resolveVisibility(
    { ...(capture as SessionCapture), all_public: null },
    { leadPadS: 0, trailPadS: 0 }
  );
  if (decision.kind === 'all_public') return false;
  if (decision.kind === 'hold') return declaresClosedPart(capture.segments);
  const lines = transcriptLines(metadata);
  if (!lines) return true; // cannot tell
  return lines.some((line) =>
    decision.hiddenRanges.some(
      (r) => !(line?.end! <= r.start || line?.start! >= r.end)
    )
  );
}

/**
 * Is something public that is not known to leave the closed parts out? The
 * public video is in doubt after a manual publish, or after a manifest that
 * changed once it had been made, unless it was made under the current rule.
 */
export function needsWithdrawal(capture: Obj, metadata: Obj): boolean {
  if (!declaresClosedPart(capture.segments)) return false;
  return (
    (!!capture.public_file &&
      capture.closed_parts_rule !== CLOSED_PARTS_RULE &&
      (publishedByHand(capture) ||
        !!capture.manifest_changed_after_redaction_at)) ||
    transcriptTouchesClosedPart(capture, metadata)
  );
}

/** The capture fields that take the public video off and queue a new one. */
export function withdrawnCapture(now: Date = new Date()): Obj {
  return {
    all_public: null,
    published_by_hand_at: null,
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
 * Draft minutes were derived from the transcript text and go with it.
 * Minutes a clerk has adopted are the clerk's and stay, except generated text
 * from a part closed by `segments`; the alert asks for them to be checked.
 */
export function withdrawnTranscript(metadata: Obj, segments: unknown): Obj {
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
  } else if (Array.isArray(metadata.topics) && isObj(metadata.media)) {
    const data = metadata.media.transcript_data;
    patch.topics = withoutClosedText(
      metadata.topics,
      isObj(data) ? data.segments : undefined,
      segments
    );
  }
  return patch;
}

/** What a withdrawal does with minutes that may hold transcript text. */
export function minutesAfterWithdrawal(
  metadata: Obj
): 'kept' | 'removed' | undefined {
  if (!Array.isArray(metadata.topics) || metadata.topics.length === 0) {
    return undefined;
  }
  return metadata.minutes_status === 'draft' && metadata.transcript_status
    ? 'removed'
    : 'kept';
}

/** Would a withdrawal remove a transcript a clerk has reviewed? */
export function reviewedTranscript(metadata: Obj): boolean {
  return hasTranscript(metadata) && metadata.transcript_status === 'reviewed';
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

/** `unknown`: storage could not be read. */
export type OriginalState = 'present' | 'missing' | 'unknown';

/** Is the private original there to make the public files from again? */
export async function originalInStorage(
  storage: FileStore,
  capture: Obj
): Promise<OriginalState> {
  if (typeof capture.av_file !== 'string' || !capture.av_file) return 'missing';
  try {
    return (await storage.getFileById(capture.av_file)) ? 'present' : 'missing';
  } catch {
    return 'unknown';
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
  if ((await originalInStorage(storage, capture)) !== 'present') return;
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
  /** Records whose "could not be taken offline" alert may still be open. */
  private failedIds = new Set<string>();

  constructor(
    private readonly deps: {
      records: RedactionRecordStore;
      storage: FileStore;
      alerts?: Pick<
        BroadcastBoxAlerts,
        'closedPartWithdrawn' | 'closedPartWithdrawFailed'
      > &
        Partial<Pick<BroadcastBoxAlerts, 'dismissKey'>>;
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
        const withdrawn = await this.withdraw(id);
        if (withdrawn) summary.withdrawn++;
        if (withdrawn || this.failedIds.delete(id)) {
          await this.deps.alerts
            ?.dismissKey?.(closedPartWithdrawFailedKey(id))
            .catch(() => null);
        }
      } catch (error) {
        summary.failed++;
        this.failedIds.add(id);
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
   * positively says it needs nothing is dropped without a file read.
   */
  private async candidates(): Promise<string[]> {
    const { records } = await this.deps.records.listRecords({
      type: 'session',
      limit: 'all',
      includeInternalOnly: true,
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
        return (
          !isObj(capture) ||
          publishedByHand(capture) ||
          needsWithdrawal(capture, ofCurrentRecording(capture, meta as Obj))
        );
      })
      .map((row) => row.id);
  }

  private async withdraw(id: string): Promise<boolean> {
    const { records, storage, alerts } = this.deps;
    const record = await records.getRecord(id);
    if (!record) return false;
    const metadata = metadataOf(record);
    const capture = metadata.capture;
    if (!isObj(capture)) return false;
    const made = ofCurrentRecording(capture, metadata);
    if (!needsWithdrawal(capture, made)) return false;

    // Told first: a crash right after the withdrawal must not leave a
    // recording that disappeared without a word.
    await alerts
      ?.closedPartWithdrawn({
        recordId: id,
        title: typeof record.title === 'string' ? record.title : undefined,
        underway: true,
        original: await originalInStorage(storage, capture),
        minutes: minutesAfterWithdrawal(made),
        reviewed: reviewedTranscript(made),
        vouchedTimeHidden: hidesVouchedTime(capture),
      })
      .catch(() => null);

    let files: string[] = [];
    const merged = await records.mergeCapture(
      id,
      withdrawnCapture(),
      SYSTEM_USER,
      {
        precondition: (existing, current) =>
          needsWithdrawal(
            existing,
            ofCurrentRecording(
              existing,
              current ? metadataOf(current) : metadata
            )
          ),
        removeAttachedFileIds: (existing) =>
          typeof existing.public_file === 'string'
            ? [existing.public_file]
            : [],
        patchMetadata: (current) => {
          const now = isObj(current.capture) ? current.capture : capture;
          const own = ofCurrentRecording(now, current);
          files = generatedFiles(now, own);
          return own === current
            ? withdrawnTranscript(current, now.segments)
            : {};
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
