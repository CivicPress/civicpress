<script setup lang="ts">
// Live control of a BroadcastBox recording, shown on the session record's own
// page while that session is being recorded.
//
// The visibility shown here is what the DEVICE last confirmed — the server
// only stores a change after the device acks it — never merely what was asked
// for. When this panel can no longer vouch for that (a switch that was not
// confirmed, or polling that keeps failing) it says so instead of guessing.
import {
  apiErrorCode,
  controlPageUrls,
  hasFeature,
  sourceMissingOf,
  useBroadcastBox,
  type BroadcastDevice,
  type BroadcastSession,
  type SessionVisibility,
  type SourceMissing,
  type SourceOverride,
  type SwitchOptions,
} from '~/composables/useBroadcastBox';
import {
  closedSessionOf,
  formatElapsed,
  useClosedReminder,
} from '~/composables/useClosedSession';
import StartRefused from '~/components/broadcast-box/StartRefused.vue';

const props = defineProps<{
  /** The CivicPress session record this page is showing. */
  recordId: string;
}>();
const emit = defineEmits<{
  /** The recording finished processing — the record now has new content. */
  ended: [];
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const toast = useToast();
const bb = useBroadcastBox();

const canView = computed(() =>
  authStore.hasPermission('broadcast-box:sessions:view')
);
const canManage = computed(() =>
  authStore.hasPermission('broadcast-box:sessions:manage')
);

const FINALIZING = ['stopping', 'encoding', 'uploading'];
const session = ref<BroadcastSession | null>(null);
const now = ref(Date.now());
// What the device says it records. Absent: an older one, which always records.
const recordingState = computed(() => session.value?.metadata?.recordingState);
const isBeingRecorded = computed(
  () =>
    !recordingState.value ||
    ['on', 'private', 'stopping'].includes(recordingState.value.reported)
);
const closed = computed(() => closedSessionOf(session.value));
const reminder = useClosedReminder(closed, now);
const isRecording = computed(() => session.value?.status === 'recording');
// The configured camera or microphone is not connected, and the device is
// recording from another input instead. Known from the moment it starts.
const sourceFallbacks = computed(
  () => session.value?.metadata?.sourceFallbacks ?? []
);
// Stopped, but the device reports it has nothing left to send: the recording
// has not arrived and "finishing" would otherwise sit there for ever.
const uploadMissing = computed(
  () =>
    session.value?.status === 'stopping' &&
    !!session.value?.metadata?.uploadMissing
);
// The camera or microphone dropped out, or the device's recording stopped by
// itself: nothing is recorded until the device reports that it continues. The
// gap stays on screen afterwards: that part of the meeting is missing.
const STOPPED_KINDS = ['device_lost', 'process_exited', 'start_failed'];
const CONTINUED_KINDS = ['recovered', 'resumed'];
const captureGap = computed(() => {
  let gap: { kind: string; from: string; to?: string } | null = null;
  for (const a of session.value?.metadata?.captureAlerts ?? []) {
    if (STOPPED_KINDS.includes(a.kind)) {
      if (!gap || gap.to) gap = { kind: a.kind, from: a.at };
    } else if (CONTINUED_KINDS.includes(a.kind) && gap && !gap.to) {
      gap.to = a.at;
    }
  }
  // A return to public starts a new recording, which reports no "continued".
  const state = recordingState.value;
  if (
    gap &&
    !gap.to &&
    (state?.reported === 'on' || state?.reported === 'private') &&
    state.since > gap.from
  ) {
    gap.to = state.since;
  }
  return gap;
});
const clockTime = (iso?: string) => {
  const d = new Date(iso ?? '');
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString();
};
const visibility = computed<SessionVisibility>(
  () => session.value?.metadata?.visibility?.current ?? 'public'
);
// Public, and the device has not proven yet that it records.
const notRecording = computed(
  () =>
    isRecording.value &&
    visibility.value === 'public' &&
    !!recordingState.value &&
    recordingState.value.reported !== 'on'
);
// What the operators were alerted of: no proof in time.
const alertText = computed(() => {
  const state = recordingState.value;
  if (!state?.alertedAt || state.expected === 'private') return undefined;
  const key =
    state.expected === 'on'
      ? state.unheard
        ? 'returnUnknown'
        : 'returnNotRecording'
      : state.unheard
        ? 'closeUnknown'
        : 'closeStillRecording';
  return t(`settings.broadcastBox.live.${key}`);
});
const title = computed(() => {
  const k = (key: string) => t(`settings.broadcastBox.live.${key}`);
  if (!isRecording.value) return k('finalizing');
  if (isBeingRecorded.value) return k('recording');
  return closed.value?.recording === 'not_recorded'
    ? k('closedNotRecorded')
    : k('inProgress');
});
// Set by the server when the device's own reports keep saying something
// else than the state above. What is recorded follows the device, so this
// must never be quiet.
// The device restarted and holds the recording: a switch asked for now is
// applied when the recording resumes (P2), not confirmed yet.
const pendingResume = computed<SessionVisibility | null>(
  () => session.value?.metadata?.visibilityPendingResume?.visibility ?? null
);
// ... and it could not be applied after the resume: the device records with
// the other visibility. Never quiet.
const pendingNotApplied = computed<SessionVisibility | null>(() => {
  const mismatch = session.value?.metadata?.visibilityMismatch;
  const pending = pendingResume.value;
  if (pending) {
    return mismatch && mismatch.deviceReports !== pending ? pending : null;
  }
  return mismatch?.returnNotApplied ? 'public' : null;
});
const deviceDisagrees = computed<SessionVisibility | null>(() => {
  const reported = session.value?.metadata?.visibilityMismatch?.deviceReports;
  return reported && reported !== visibility.value ? reported : null;
});

// In camera, and the device has not proven yet that its live broadcast ended.
const broadcastEnding = computed(
  () => !!session.value?.metadata?.broadcastEnding
);
// In camera was asked for and never confirmed, by the device's answer or by
// its reports: from that press on nothing here may look normal.
const closeUnconfirmed = computed(() =>
  session.value?.metadata?.unconfirmedCloses?.find(
    (c) => !c.confirmedAt && !c.until
  )
);

// Of the sessions recorded against this record, the one worth showing: the
// recording one, else one still being finalized.
const pickLive = (list: BroadcastSession[]) =>
  list.find((s) => s.status === 'recording') ??
  list.find((s) => FINALIZING.includes(s.status)) ??
  null;

// The recording did not survive: the device lost it (restart, crash, power)
// before it was stopped. True when the record's most recent session failed —
// so it also shows after a reload, and clears once a new recording starts.
const interrupted = ref(false);
const latestFailed = (list: BroadcastSession[]) => {
  const latest = [...list].sort((a, b) =>
    (b.createdAt ?? '').localeCompare(a.createdAt ?? '')
  )[0];
  return latest?.status === 'failed';
};

// The device, for its features, its own page and the names of its inputs.
// Not everybody may see devices: the panel works without it.
const device = ref<BroadcastDevice | null>(null);
// The last known address when the device is offline: that is when its page is
// needed.
const controlUrls = ref<string[]>([]);
const loadDevice = async () => {
  const id = session.value?.deviceId;
  if (!id || !authStore.hasPermission('broadcast-box:devices:view')) return;
  const list = await bb
    .listDevices({ suppressErrorToast: true })
    .catch(() => []);
  const found = list.find((d) => d.id === id);
  if (!found) return;
  device.value = found;
  controlUrls.value = controlPageUrls(found.control ?? found.lastControl);
};
const noControlPage = computed(() => {
  if (!device.value || controlUrls.value.length > 0) return false;
  return !!device.value.control || !hasFeature(device.value, 'control_page');
});
const canChooseRecording = computed(
  () => !!recordingState.value || hasFeature(device.value, 'closed_recording')
);

const busy = ref(false);
const stopBusy = ref(false);
// Stays on screen until the next confirmed switch: the operator must not be
// left believing the room went in camera when it did not.
const switchError = ref('');
const confirmPublicOpen = ref(false);
const closeOpen = ref(false);
const recordChoice = ref<'no' | 'private'>('no');
// The device's switch number on this page when the return was asked for.
const seenSeq = ref<number | undefined>(undefined);
// The return was refused because a chosen input is not connected.
const refusal = ref<SourceMissing | null>(null);
// The replacements of the refused try; they still count in the next one.
const replaced = ref<SourceOverride>({});

const openCloseWindow = () => {
  recordChoice.value = 'no';
  closeOpen.value = true;
  void loadDevice();
};
const openReturnWindow = () => {
  seenSeq.value = session.value?.metadata?.switchSeq;
  replaced.value = {};
  confirmPublicOpen.value = true;
};
// Closed by somebody else meanwhile: "you are still in public" is not true.
watch(visibility, (next) => {
  if (next === 'in_camera') closeOpen.value = false;
  else refusal.value = null;
  // It says what the state was before this.
  switchError.value = '';
});

/** What a refused return says; empty when it was not refused. */
const refusedText = (err: unknown): string => {
  switch (apiErrorCode(err)) {
    case 'ERR_CLOSED_ON_BOX': {
      const age = (
        err as {
          data?: { error?: { details?: { switch?: { age_s?: number } } } };
        }
      ).data?.error?.details?.switch?.age_s;
      return t('settings.broadcastBox.live.closedOnBox', {
        time: clockTime(new Date(Date.now() - (age ?? 0) * 1000).toISOString()),
      });
    }
    case 'ERR_STATE_CHANGED':
    case 'ERR_SUPERSEDED':
      return t('settings.broadcastBox.live.stateChanged');
    default:
      return '';
  }
};

const switchVisibility = async (
  next: SessionVisibility,
  options: SwitchOptions
) => {
  const current = session.value;
  if (!current) return;
  const before = visibility.value;
  busy.value = true;
  try {
    const updated = await bb.setSessionVisibility(current.id, next, options);
    answers += 1;
    session.value = updated;
    switchError.value = '';
    refusal.value = null;
    if (updated?.metadata?.visibilityPendingResume?.visibility === next) {
      // kept for the resume, not confirmed: the standing notice says so
      return;
    }
    // in camera, but maybe still on air: the red warning, not a success
    if (broadcastEnding.value) return;
    // ... and the same for a recording that is not as asked
    const state = recordingState.value;
    if (state && state.reported !== state.expected) return;
    toast.add({
      title: t('common.success'),
      description:
        next === 'in_camera'
          ? t('settings.broadcastBox.live.nowInCamera')
          : t('settings.broadcastBox.live.nowPublic'),
      color: 'primary',
    });
  } catch (err: unknown) {
    console.error('Visibility change failed:', err);
    // 409: the device answered that it is not recording this session, or it
    // refused the return. That is not "try again": re-read the session.
    if ((err as { status?: number })?.status === 409) {
      answers += 1;
      await load().catch(() => undefined);
      if (!session.value) return;
      // Somebody else did it meanwhile.
      if (before !== next && visibility.value === next) return;
    }
    refusal.value = next === 'public' ? sourceMissingOf(err) : null;
    if (refusal.value) {
      switchError.value = '';
      return;
    }
    const refused = refusedText(err);
    if (refused) {
      switchError.value = refused;
      return;
    }
    switchError.value =
      next === 'in_camera'
        ? t('settings.broadcastBox.live.closeNotConfirmed')
        : visibility.value === 'in_camera'
          ? t('settings.broadcastBox.live.notConfirmedStillInCamera')
          : t('settings.broadcastBox.live.notConfirmedStillPublic');
    // The server kept the time of the press: its standing warning replaces
    // this one, and goes away once the device does confirm.
    if (next === 'in_camera') {
      answers += 1;
      await load().catch(() => undefined);
      if (closeUnconfirmed.value) switchError.value = '';
    }
  } finally {
    busy.value = false;
  }
};

// Resuming the public session is the direction that can expose a closed
// discussion, so it takes a second, deliberate tap.
const confirmResumePublic = async () => {
  confirmPublicOpen.value = false;
  await switchVisibility('public', { afterSeq: seenSeq.value });
};
const returnWith = (sourceOverride: SourceOverride) => {
  replaced.value = sourceOverride;
  return switchVisibility('public', {
    afterSeq: seenSeq.value,
    sourceOverride,
  });
};

const confirmClose = async () => {
  closeOpen.value = false;
  await switchVisibility('in_camera', {
    recordPrivate: canChooseRecording.value && recordChoice.value === 'private',
  });
};

const stop = async () => {
  const current = session.value;
  if (!current) return;
  stopBusy.value = true;
  try {
    const stopped = await bb.stopSession(current.id);
    answers += 1;
    session.value = stopped;
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sessionStopped'),
      color: 'primary',
    });
  } catch (err: unknown) {
    console.error('Stop session failed:', err);
  } finally {
    stopBusy.value = false;
  }
};

// --- Keeping the panel current ---
const POLL_MS = 5000;
const MAX_POLL_FAILURES = 3;
const pollFailures = ref(0);
// Polling gave up: what is on screen may no longer match the device.
const stale = computed(() => pollFailures.value >= MAX_POLL_FAILURES);

// Bumped whenever a switch or stop gets its answer from the server. A session
// list requested BEFORE that answer is older than it, and must not overwrite
// it — otherwise the banner could briefly show the state before the switch.
let answers = 0;

const load = async () => {
  const hadSession = !!session.value;
  const asOf = answers;
  const list = await bb.listSessionsForRecord(props.recordId);
  if (asOf !== answers) return;
  session.value = pickLive(list);
  interrupted.value = !session.value && latestFailed(list);
  pollFailures.value = 0;
  if (hadSession && !session.value) emit('ended');
};

// Once the server has flagged that the recording is not arriving, nothing is
// expected to change soon: ask once a minute instead of every 5 seconds.
const SLOW_POLL_MS = 60_000;
let lastPollAt = 0;

const poll = async () => {
  // Not while a switch is in flight: its answer is newer than a poll's.
  if (!session.value || busy.value || stopBusy.value || stale.value) return;
  if (uploadMissing.value && Date.now() - lastPollAt < SLOW_POLL_MS) return;
  lastPollAt = Date.now();
  try {
    await load();
  } catch {
    pollFailures.value += 1;
  }
};

const retry = async () => {
  pollFailures.value = 0;
  try {
    await load();
  } catch {
    pollFailures.value = MAX_POLL_FAILURES;
  }
};

let clockTimer: ReturnType<typeof setInterval> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
onMounted(async () => {
  if (!canView.value) return;
  try {
    await load();
  } catch {
    // No panel: the record page works without it.
    return;
  }
  void loadDevice();
  clockTimer = setInterval(() => (now.value = Date.now()), 1000);
  pollTimer = setInterval(poll, POLL_MS);
});
onUnmounted(() => {
  clearInterval(clockTimer);
  clearInterval(pollTimer);
});
</script>

<template>
  <UAlert
    v-if="interrupted"
    :title="t('settings.broadcastBox.live.interrupted')"
    :description="t('settings.broadcastBox.live.interruptedHelp')"
    color="error"
    variant="solid"
    icon="i-lucide-circle-x"
    data-testid="live-interrupted"
  />
  <UCard
    v-else-if="session"
    class="overflow-visible"
    data-testid="live-session"
  >
    <template #header>
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <h3 class="text-lg font-semibold">
            {{ title }}
          </h3>
          <p
            v-if="isRecording && (isBeingRecorded || closed)"
            class="text-sm text-gray-600 dark:text-gray-400 font-mono"
            data-testid="live-clock"
          >
            {{
              formatElapsed(
                isBeingRecorded ? session.startedAt : closed?.since,
                now
              )
            }}
          </p>
          <p
            v-else-if="!isRecording && !uploadMissing"
            class="text-sm text-gray-600 dark:text-gray-400"
            data-testid="live-finalizing-help"
          >
            {{ t('settings.broadcastBox.live.finalizingHelp') }}
          </p>
        </div>
        <span
          v-if="
            isRecording && isBeingRecorded && !(captureGap && !captureGap.to)
          "
          class="relative flex h-3 w-3 shrink-0"
          data-testid="live-rec-dot"
        >
          <span
            class="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-75"
          />
          <span class="relative inline-flex h-3 w-3 rounded-full bg-red-600" />
        </span>
        <UIcon
          v-else-if="!isRecording && !uploadMissing"
          name="i-lucide-loader-2"
          class="w-5 h-5 animate-spin text-gray-400 shrink-0"
        />
      </div>
    </template>

    <UAlert
      v-if="uploadMissing"
      :title="t('settings.broadcastBox.live.uploadMissing')"
      :description="t('settings.broadcastBox.live.uploadMissingHelp')"
      color="error"
      variant="subtle"
      icon="i-lucide-triangle-alert"
      data-testid="live-upload-missing"
    />

    <UAlert
      v-if="broadcastEnding"
      :title="t('settings.broadcastBox.live.broadcastEnding')"
      :description="t('settings.broadcastBox.live.broadcastEndingHelp')"
      color="error"
      variant="solid"
      icon="i-lucide-radio"
      class="mb-4"
      role="alert"
      data-testid="live-broadcast-ending"
    />
    <UAlert
      v-if="closeUnconfirmed?.lostAlertedAt"
      :title="
        t('settings.broadcastBox.live.closeNeverArrived', {
          time: clockTime(closeUnconfirmed.at),
        })
      "
      color="error"
      variant="solid"
      icon="i-lucide-triangle-alert"
      class="mb-4"
      role="alert"
      data-testid="live-close-never-arrived"
    />
    <UAlert
      v-else-if="closeUnconfirmed"
      :title="t('settings.broadcastBox.live.closeNotConfirmed')"
      :description="
        [
          t('settings.broadcastBox.live.closeNotConfirmedHelp', {
            time: clockTime(closeUnconfirmed.at),
          }),
          controlUrls.length > 0
            ? t('settings.broadcastBox.live.orCloseOnBox')
            : '',
        ]
          .join(' ')
          .trim()
      "
      color="error"
      variant="solid"
      icon="i-lucide-triangle-alert"
      class="mb-4"
      role="alert"
      data-testid="live-close-unconfirmed"
    />

    <template v-if="isRecording">
      <UAlert
        v-if="closed?.recording === 'still_recording'"
        :title="t('settings.broadcastBox.live.stillRecording')"
        :description="alertText"
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        role="alert"
        data-testid="live-still-recording"
      />
      <UAlert
        v-else-if="closed?.recording === 'private_stopped'"
        :title="t('settings.broadcastBox.live.privateStopped')"
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        role="alert"
        data-testid="live-private-stopped"
      />
      <UAlert
        v-else-if="closed && session.metadata?.interruptedAt"
        :title="t('settings.broadcastBox.live.restartedClosed')"
        color="warning"
        variant="subtle"
        icon="i-lucide-refresh-cw"
        class="mb-4"
        data-testid="live-restarted-closed"
      />
      <UAlert
        v-else-if="notRecording && !(captureGap && !captureGap.to)"
        :title="t('settings.broadcastBox.live.notRecordingYet')"
        :description="alertText"
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        role="alert"
        data-testid="live-not-recording"
      />
      <UAlert
        v-if="reminder"
        :title="reminder"
        color="warning"
        variant="solid"
        icon="i-lucide-alarm-clock"
        class="mb-4"
        role="status"
        data-testid="live-closed-reminder"
      />
      <UAlert
        v-if="
          visibility === 'public' && session.metadata?.visibility?.by === 'box'
        "
        :title="
          t('settings.broadcastBox.live.returnedOnBox', {
            time: clockTime(session.metadata.visibility.changedAt),
          })
        "
        color="warning"
        variant="subtle"
        icon="i-lucide-eye"
        class="mb-4"
        data-testid="live-returned-on-box"
      />
      <UAlert
        v-if="
          captureGap && !captureGap.to && closed?.recording !== 'not_recorded'
        "
        :title="
          captureGap.kind === 'device_lost'
            ? t('settings.broadcastBox.live.captureLostSource')
            : t('settings.broadcastBox.live.captureLost')
        "
        :description="
          t('settings.broadcastBox.live.captureLostHelp', {
            time: clockTime(captureGap.from),
          })
        "
        color="error"
        variant="solid"
        icon="i-lucide-unplug"
        class="mb-4"
        role="alert"
        data-testid="live-capture-lost"
      />
      <UAlert
        v-else-if="captureGap?.to"
        :title="t('settings.broadcastBox.live.captureBack')"
        :description="
          t('settings.broadcastBox.live.captureBackHelp', {
            from: clockTime(captureGap.from),
            to: clockTime(captureGap.to),
          })
        "
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        data-testid="live-capture-back"
      />
      <UAlert
        v-for="f in sourceFallbacks"
        :key="f.kind"
        :title="
          f.kind === 'audio'
            ? t('settings.broadcastBox.live.wrongMicrophone')
            : t('settings.broadcastBox.live.wrongCamera')
        "
        :description="
          t('settings.broadcastBox.live.wrongSourceHelp', {
            configured: f.configured,
            using: f.using || '?',
          })
        "
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        :data-testid="`live-source-fallback-${f.kind}`"
      />
      <UAlert
        v-if="stale"
        :title="t('settings.broadcastBox.live.stale')"
        color="warning"
        variant="solid"
        icon="i-lucide-wifi-off"
        class="mb-4"
        data-testid="live-stale"
      >
        <template #footer>
          <UButton color="neutral" variant="solid" size="sm" @click="retry">
            {{ t('settings.broadcastBox.refresh') }}
          </UButton>
        </template>
      </UAlert>

      <div
        class="rounded-lg p-4 text-center mb-4"
        :class="
          visibility === 'in_camera'
            ? 'bg-red-600 text-white'
            : notRecording
              ? 'bg-gray-100 text-gray-900 dark:bg-gray-800 dark:text-gray-100'
              : 'bg-green-100 text-green-900 dark:bg-green-900/40 dark:text-green-100'
        "
        data-testid="live-visibility"
        role="status"
        aria-live="assertive"
      >
        <div class="text-xl font-bold uppercase tracking-wide">
          {{
            closed?.recording === 'not_recorded'
              ? t('settings.broadcastBox.live.closedNotRecorded')
              : closed?.recording === 'private'
                ? t('settings.broadcastBox.live.closedPrivate')
                : closed
                  ? t('settings.broadcastBox.live.inCamera')
                  : t('settings.broadcastBox.live.public')
          }}
        </div>
        <div class="text-sm opacity-90">
          <template v-if="visibility === 'in_camera'">
            {{ t('settings.broadcastBox.live.inCameraHelp') }} ·
            <span class="font-mono">{{
              formatElapsed(session.metadata?.visibility?.changedAt, now)
            }}</span>
          </template>
          <template v-else-if="!notRecording">
            {{ t('settings.broadcastBox.live.publicHelp') }}
          </template>
        </div>
      </div>

      <UAlert
        v-if="deviceDisagrees"
        :title="t('settings.broadcastBox.live.mismatchTitle')"
        :description="
          deviceDisagrees === 'public'
            ? t('settings.broadcastBox.live.mismatchDevicePublic')
            : t('settings.broadcastBox.live.mismatchDeviceInCamera')
        "
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        data-testid="live-visibility-mismatch"
      />

      <UAlert
        v-if="pendingNotApplied"
        :title="
          pendingNotApplied === 'in_camera'
            ? t('settings.broadcastBox.live.pendingNotAppliedInCamera')
            : t('settings.broadcastBox.live.pendingNotAppliedPublic')
        "
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        data-testid="live-visibility-not-applied"
      />

      <UAlert
        v-else-if="pendingResume"
        :title="
          pendingResume === 'in_camera'
            ? t(
                recordingState &&
                  !session.metadata?.visibilityPendingResume?.recordPrivate
                  ? 'settings.broadcastBox.live.pendingResumeNotRecorded'
                  : 'settings.broadcastBox.live.pendingResumeInCamera'
              )
            : t('settings.broadcastBox.live.pendingResumePublic')
        "
        color="warning"
        variant="solid"
        icon="i-lucide-refresh-cw"
        class="mb-4"
        data-testid="live-visibility-pending-resume"
      />

      <UAlert
        v-if="switchError"
        :title="switchError"
        color="error"
        variant="solid"
        icon="i-lucide-triangle-alert"
        class="mb-4"
        data-testid="live-switch-error"
      />
      <StartRefused
        v-if="refusal && canManage"
        class="mb-4"
        :refusal="refusal"
        :device="device"
        :busy="busy"
        :previous="replaced"
        returning
        @start="returnWith"
      />

      <div v-if="canManage" class="grid gap-3 sm:grid-cols-2">
        <UButton
          v-if="visibility === 'public'"
          block
          size="xl"
          color="error"
          icon="i-lucide-eye-off"
          :loading="busy"
          data-testid="go-in-camera"
          @click="openCloseWindow"
        >
          {{ t('settings.broadcastBox.live.goInCamera') }}
        </UButton>
        <!-- Also after an unconfirmed close: only a confirmed return to
             public ends the time that is kept closed. -->
        <UButton
          v-if="visibility === 'in_camera' || closeUnconfirmed"
          block
          size="xl"
          color="success"
          icon="i-lucide-eye"
          :loading="busy"
          data-testid="resume-public"
          @click="openReturnWindow"
        >
          {{ t('settings.broadcastBox.live.resumePublic') }}
        </UButton>
        <UButton
          block
          size="xl"
          color="neutral"
          variant="outline"
          icon="i-lucide-circle-stop"
          :loading="stopBusy"
          data-testid="stop-recording"
          @click="stop"
        >
          {{ t('settings.broadcastBox.live.endMeeting') }}
        </UButton>
      </div>
      <p
        v-if="controlUrls.length > 0"
        class="mt-4 text-sm text-gray-600 dark:text-gray-400"
        data-testid="live-control-page"
      >
        {{
          t(
            device?.control
              ? 'settings.broadcastBox.live.controlPage'
              : 'settings.broadcastBox.live.controlPageLastKnown'
          )
        }}
        <a
          v-for="url in controlUrls"
          :key="url"
          :href="url"
          target="_blank"
          rel="noopener noreferrer"
          class="underline mr-2"
          >{{ url }}</a
        >
      </p>
    </template>

    <UModal
      v-model:open="closeOpen"
      :title="t('settings.broadcastBox.live.closeTitle')"
      :description="t('settings.broadcastBox.live.closeStillPublic')"
    >
      <template #body>
        <div class="space-y-4" data-testid="close-window">
          <template v-if="canChooseRecording">
            <URadioGroup
              v-model="recordChoice"
              :legend="t('settings.broadcastBox.live.closeQuestion')"
              :items="[
                {
                  value: 'no',
                  label: t('settings.broadcastBox.live.closeDontRecord'),
                },
                {
                  value: 'private',
                  label: t('settings.broadcastBox.live.closeRecordPrivately'),
                  description: t(
                    'settings.broadcastBox.live.closeRecordPrivatelyHelp'
                  ),
                },
              ]"
              value-key="value"
              data-testid="close-choice"
            />
          </template>
          <p v-else data-testid="close-older-box">
            {{ t('settings.broadcastBox.live.closeOlderBox') }}
          </p>
          <UAlert
            v-if="noControlPage"
            :title="t('settings.broadcastBox.live.closeNoBoxPage')"
            color="warning"
            variant="subtle"
            icon="i-lucide-triangle-alert"
            data-testid="close-no-box-page"
          />
          <div class="flex justify-end gap-2">
            <UButton color="neutral" variant="ghost" @click="closeOpen = false">
              {{ t('common.cancel') }}
            </UButton>
            <UButton
              color="error"
              data-testid="confirm-close"
              @click="confirmClose"
            >
              {{ t('settings.broadcastBox.live.closeNow') }}
            </UButton>
          </div>
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="confirmPublicOpen"
      :title="t('settings.broadcastBox.live.confirmPublicTitle')"
      :description="t('settings.broadcastBox.live.confirmPublicBody')"
    >
      <template #body>
        <p
          v-if="recordingState"
          class="mb-4"
          data-testid="confirm-public-recording"
        >
          {{ t('settings.broadcastBox.live.returnHelp') }}
        </p>
        <div class="flex justify-end gap-2">
          <UButton
            color="neutral"
            variant="ghost"
            @click="confirmPublicOpen = false"
          >
            {{ t('common.cancel') }}
          </UButton>
          <UButton
            color="success"
            data-testid="confirm-resume-public"
            @click="confirmResumePublic"
          >
            {{ t('settings.broadcastBox.live.resumePublic') }}
          </UButton>
        </div>
      </template>
    </UModal>
  </UCard>
</template>
