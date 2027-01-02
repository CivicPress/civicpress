<script setup lang="ts">
// On the page where the minutes are typed: the session is closed, for how
// long, whether it is recorded, and the way to the live controls.
import {
  useBroadcastBox,
  type BroadcastSession,
} from '~/composables/useBroadcastBox';
import {
  closedSessionOf,
  formatElapsed,
  useClosedReminder,
} from '~/composables/useClosedSession';

const props = defineProps<{ recordId: string }>();
const { t } = useI18n();
const k = (key: string) => t(`settings.broadcastBox.live.${key}`);
const authStore = useAuthStore();
const bb = useBroadcastBox();

const session = ref<BroadcastSession | null>(null);
const now = ref(Date.now());
const closed = computed(() => closedSessionOf(session.value));
const reminder = useClosedReminder(closed, now);
const title = computed(
  () =>
    ({
      not_recorded: k('closedNotRecorded'),
      private: k('closedPrivate'),
      still_recording: k('stillRecording'),
      private_stopped: k('privateStopped'),
    })[closed.value?.recording ?? 'not_recorded']
);

const POLL_MS = 5000;
const MAX_FAILURES = 3;
const failures = ref(0);
const stale = computed(() => failures.value >= MAX_FAILURES);
let asking = false;
const load = async () => {
  if (asking) return;
  asking = true;
  try {
    const list = await bb.listSessionsForRecord(props.recordId, {
      suppressErrorToast: true,
    });
    session.value = list.find((s) => s.status === 'recording') ?? null;
    failures.value = 0;
  } catch {
    failures.value += 1;
  } finally {
    asking = false;
  }
};

let clockTimer: ReturnType<typeof setInterval> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  if (!authStore.hasPermission('broadcast-box:sessions:view')) return;
  void load();
  clockTimer = setInterval(() => (now.value = Date.now()), 1000);
  pollTimer = setInterval(load, POLL_MS);
});
onUnmounted(() => {
  clearInterval(clockTimer);
  clearInterval(pollTimer);
});
</script>

<template>
  <UAlert
    v-if="closed"
    :color="
      closed.recording === 'still_recording' ||
      closed.recording === 'private_stopped'
        ? 'error'
        : 'warning'
    "
    variant="subtle"
    icon="i-lucide-eye-off"
    :title="title"
    data-testid="closed-notice"
  >
    <template #description>
      <p class="font-mono" data-testid="closed-notice-timer">
        {{ formatElapsed(closed.since, now) }}
      </p>
      <p v-if="stale" data-testid="closed-notice-stale">{{ k('stale') }}</p>
      <p v-if="reminder" role="status" data-testid="closed-notice-reminder">
        {{ reminder }}
      </p>
      <NuxtLink
        :to="`/records/session/${recordId}`"
        class="underline"
        data-testid="closed-notice-link"
      >
        {{ k('openLive') }}
      </NuxtLink>
    </template>
  </UAlert>
</template>
