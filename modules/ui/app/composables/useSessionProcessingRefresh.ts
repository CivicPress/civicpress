import { onBeforeUnmount, ref, watch, type Ref } from 'vue';

/**
 * A session recording is processed after it stops: the public video is
 * produced (redaction), then the transcript. Both land on the record minutes
 * later, so a page that loaded the record when the recording ended shows "no
 * attachments" until it is reloaded. While that work is outstanding, re-read
 * the record quietly.
 */
interface SessionProcessingMetadata {
  capture?: {
    av_file?: string | null;
    public_file?: string | null;
    redaction_status?: string | null;
  };
  transcript_status?: string | null;
}

export type ProcessingStage = 'video' | 'transcript' | null;

/** What a session record is still waiting for, if anything. */
export function sessionProcessingStage(metadata: unknown): ProcessingStage {
  const m = (metadata ?? {}) as SessionProcessingMetadata;
  const capture = m.capture;
  if (!capture?.av_file) return null;
  if (!capture.public_file) {
    // Held for review or failed: a person has to act, polling will not help.
    return capture.redaction_status === 'pending' ? 'video' : null;
  }
  return m.transcript_status ? null : 'transcript';
}

export const SESSION_REFRESH_MS = 10_000;
/** Long enough for a long meeting's video; then the reader can reload. */
export const SESSION_REFRESH_VIDEO_LIMIT_MS = 30 * 60_000;
/** A transcript may never come (transcription can be off): give up sooner. */
export const SESSION_REFRESH_TRANSCRIPT_LIMIT_MS = 10 * 60_000;

export function useSessionProcessingRefresh(
  metadata: Ref<unknown>,
  refresh: () => Promise<unknown> | unknown
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stage: ProcessingStage = null;
  // What the page is waiting for, so it can say so instead of showing an
  // empty attachments list; cleared when the wait is given up.
  const waitingFor = ref<ProcessingStage>(null);
  let stageSince = 0;
  let busy = false;

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    waitingFor.value = null;
  };

  const tick = async () => {
    const limit =
      stage === 'video'
        ? SESSION_REFRESH_VIDEO_LIMIT_MS
        : SESSION_REFRESH_TRANSCRIPT_LIMIT_MS;
    if (Date.now() - stageSince > limit) return stop();
    if (busy) return;
    busy = true;
    try {
      await refresh();
    } finally {
      busy = false;
    }
  };

  const evaluate = () => {
    const next = sessionProcessingStage(metadata.value);
    if (next !== stage) {
      stage = next;
      stageSince = Date.now();
      stop();
    }
    if (stage && !timer) {
      timer = setInterval(tick, SESSION_REFRESH_MS);
      waitingFor.value = stage;
    }
  };

  watch(metadata, evaluate, { immediate: true, deep: true });
  onBeforeUnmount(stop);

  return { stop, waitingFor };
}
