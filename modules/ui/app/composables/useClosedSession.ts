import type { Ref } from 'vue';
import type { BroadcastSession } from '~/composables/useBroadcastBox';

/**
 * A session that is in camera, and what the appliance proves about the
 * recording. "Not recorded" only when it says that nothing films any more; an
 * appliance that does not say what it records always records.
 */
export interface ClosedSession {
  recording:
    | 'not_recorded'
    | 'private'
    /** Not to be recorded, and no proof yet that it stopped. */
    | 'still_recording'
    /** To be recorded privately, and it is not. */
    | 'private_stopped';
  since: string;
}

export function closedSessionOf(
  session: BroadcastSession | null
): ClosedSession | null {
  const visibility = session?.metadata?.visibility;
  if (session?.status !== 'recording' || visibility?.current !== 'in_camera') {
    return null;
  }
  const since = visibility.changedAt;
  const state = session.metadata?.recordingState;
  if (!state) return { recording: 'private', since };
  if (visibility.recordPrivate === true && state.reported !== 'on') {
    return {
      recording: state.reported === 'private' ? 'private' : 'private_stopped',
      since,
    };
  }
  return {
    recording: state.reported === 'off' ? 'not_recorded' : 'still_recording',
    since,
  };
}

/** "12:05" or "1:02:05" from a time until now. */
export function formatElapsed(fromIso: string | undefined, now: number) {
  if (!fromIso) return '—';
  const total = Math.max(
    0,
    Math.floor((now - new Date(fromIso).getTime()) / 1000)
  );
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const REMIND_AFTER_MIN = 15;
const REMIND_EVERY_MIN = 5;

/**
 * Reminds of a session that is still closed: after 15 minutes, then every 5,
 * with a toast and in the browser tab. Returns the text to show on the page,
 * empty while there is nothing to remind of.
 */
export function useClosedReminder(
  closed: Ref<ClosedSession | null>,
  now: Ref<number>
): Ref<string> {
  const { t } = useI18n();
  const toast = useToast();
  const k = (key: string, minutes: number) =>
    t(`settings.broadcastBox.live.${key}`, { minutes });

  const minutes = computed(() => {
    if (!closed.value) return 0;
    const passed = Math.floor(
      (now.value - Date.parse(closed.value.since)) / 60_000
    );
    return passed >= REMIND_AFTER_MIN
      ? passed - ((passed - REMIND_AFTER_MIN) % REMIND_EVERY_MIN)
      : 0;
  });
  const text = computed(() => {
    if (!minutes.value) return '';
    const recording = closed.value?.recording;
    return k(
      recording === 'not_recorded'
        ? 'reminderNotRecorded'
        : recording === 'private'
          ? 'reminderPrivate'
          : 'reminder',
      minutes.value
    );
  });
  useHead({
    title: () => (minutes.value ? k('reminderTab', minutes.value) : undefined),
  });
  watch(
    minutes,
    (m) => {
      if (m) toast.add({ title: text.value, color: 'warning' });
    },
    { immediate: true }
  );
  return text;
}
