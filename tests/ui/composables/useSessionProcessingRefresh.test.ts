import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, ref, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import {
  sessionProcessingStage,
  useSessionProcessingRefresh,
  SESSION_REFRESH_MS,
  SESSION_REFRESH_TRANSCRIPT_LIMIT_MS,
} from '~/composables/useSessionProcessingRefresh';

const waitingForVideo = {
  capture: { av_file: 'raw', public_file: null, redaction_status: 'pending' },
};
const waitingForTranscript = {
  capture: { av_file: 'raw', public_file: 'pub', redaction_status: 'complete' },
};
const done = { ...waitingForTranscript, transcript_status: 'automated' };

describe('sessionProcessingStage', () => {
  it('is nothing for a record with no recording', () => {
    expect(sessionProcessingStage(undefined)).toBeNull();
    expect(sessionProcessingStage({})).toBeNull();
    expect(sessionProcessingStage({ capture: {} })).toBeNull();
  });

  it('waits for the video, then the transcript, then nothing', () => {
    expect(sessionProcessingStage(waitingForVideo)).toBe('video');
    expect(sessionProcessingStage(waitingForTranscript)).toBe('transcript');
    expect(sessionProcessingStage(done)).toBeNull();
  });

  it('does not wait on a recording held for review or failed', () => {
    for (const redaction_status of ['awaiting_visibility', 'failed']) {
      expect(
        sessionProcessingStage({
          capture: { av_file: 'raw', public_file: null, redaction_status },
        })
      ).toBeNull();
    }
  });
});

describe('useSessionProcessingRefresh', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = (initial: unknown) => {
    const metadata = ref<unknown>(initial);
    const refresh = vi.fn(async () => undefined);
    let api: ReturnType<typeof useSessionProcessingRefresh> | undefined;
    const wrapper = mount(
      defineComponent({
        setup() {
          api = useSessionProcessingRefresh(metadata, refresh);
          return () => h('div');
        },
      })
    );
    return { metadata, refresh, wrapper, waitingFor: api!.waitingFor };
  };

  it('re-reads the record while the video is outstanding, and stops when all is there', async () => {
    const { metadata, refresh } = setup(waitingForVideo);
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(2);

    metadata.value = waitingForTranscript;
    await nextTick();
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(3);

    metadata.value = done;
    await nextTick();
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS * 5);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('never polls a record that is not waiting for anything', async () => {
    const { refresh } = setup(done);
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS * 5);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('gives up on a transcript that never comes', async () => {
    const { refresh } = setup(waitingForTranscript);
    await vi.advanceTimersByTimeAsync(
      SESSION_REFRESH_TRANSCRIPT_LIMIT_MS + SESSION_REFRESH_MS * 3
    );
    const calls = refresh.mock.calls.length;
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS * 10);
    expect(refresh.mock.calls.length).toBe(calls);
    expect(calls).toBeLessThanOrEqual(
      SESSION_REFRESH_TRANSCRIPT_LIMIT_MS / SESSION_REFRESH_MS + 1
    );
  });

  it('stops when the page is left', async () => {
    const { refresh, wrapper } = setup(waitingForVideo);
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(SESSION_REFRESH_MS * 5);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // The attachments list read "No attachments" for the seconds between the
  // recording ending and its video arriving; the page now says what it is
  // waiting for.
  it('tells the page what it is waiting for, and nothing once it has arrived', async () => {
    const { metadata, waitingFor } = setup(waitingForVideo);
    expect(waitingFor.value).toBe('video');
    metadata.value = waitingForTranscript;
    await nextTick();
    expect(waitingFor.value).toBe('transcript');
    metadata.value = done;
    await nextTick();
    expect(waitingFor.value).toBeNull();
  });

  it('stops saying it is waiting once it has given up', async () => {
    const { waitingFor } = setup(waitingForTranscript);
    await vi.advanceTimersByTimeAsync(
      SESSION_REFRESH_TRANSCRIPT_LIMIT_MS + SESSION_REFRESH_MS * 3
    );
    expect(waitingFor.value).toBeNull();
  });
});
