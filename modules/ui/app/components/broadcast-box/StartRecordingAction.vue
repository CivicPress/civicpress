<script setup lang="ts">
// "Start recording" on a session record's own page: the agenda is written
// first, and the meeting is recorded into that same record (one meeting, one
// session record). Offered for a session that has no recording yet and whose
// status is not final — a draft or a published agenda alike — to whoever may
// start a broadcast session and see the devices to start it on.
import {
  useBroadcastBox,
  useSourceReadiness,
  isRecordable,
  sourceMissingOf,
  type BroadcastDevice,
  type SourceMissing,
  type SourceOverride,
} from '~/composables/useBroadcastBox';
import MissingSources from './MissingSources.vue';
import StartRefused from './StartRefused.vue';

const props = defineProps<{
  record: {
    id: string;
    type?: string;
    status?: string;
    metadata?: Record<string, unknown> | null;
  };
}>();
const emit = defineEmits<{
  /** A recording into this record has started (the device confirmed it). */
  started: [];
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const toast = useToast();
const bb = useBroadcastBox();

const IN_FLIGHT = ['pending', 'recording', 'stopping', 'encoding', 'uploading'];

const allowed = computed(
  () =>
    authStore.hasPermission('broadcast-box:sessions:create') &&
    authStore.hasPermission('broadcast-box:devices:view')
);
const recordable = computed(
  () =>
    props.record.type === 'session' &&
    isRecordable(props.record as Parameters<typeof isRecordable>[0])
);
// A recording of this record is already running or still arriving: its live
// controls are on the page instead.
const inFlight = ref(false);
const started = ref(false);
const shown = computed(
  () => allowed.value && recordable.value && !inFlight.value && !started.value
);

const open = ref(false);
const devices = ref<BroadcastDevice[]>([]);
const deviceId = ref<string | undefined>(undefined);
useSourceReadiness(devices, () => open.value);
const busy = ref(false);
const deviceOptions = computed(() =>
  devices.value.map((d) => ({ label: d.name, value: d.id }))
);

const device = computed(() =>
  devices.value.find((d) => d.id === deviceId.value)
);
// Why the last try was refused: a camera or microphone, or something else.
const refusal = ref<SourceMissing | null>(null);
const startError = ref('');
// What the last try asked for instead of the saved choice.
const override = ref<SourceOverride>();
const clearRefusal = () => {
  refusal.value = null;
  startError.value = '';
};
watch(deviceId, clearRefusal);

const openDialog = async () => {
  open.value = true;
  clearRefusal();
  try {
    // The server records only on an active device.
    devices.value = (await bb.listDevices()).filter(
      (d) => d.status === 'active'
    );
  } catch {
    devices.value = [];
  }
  deviceId.value = devices.value[0]?.id;
};

const submit = async (sourceOverride?: SourceOverride) => {
  if (!deviceId.value || busy.value) return;
  busy.value = true;
  startError.value = '';
  override.value = sourceOverride;
  try {
    await bb.startSessionOnRecord({
      deviceId: deviceId.value,
      civicpressSessionId: props.record.id,
      sourceOverride,
    });
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sessionStarted'),
      color: 'primary',
    });
    open.value = false;
    started.value = true;
    emit('started');
  } catch (err: unknown) {
    // The dialog stays open with the reason, so another device can be picked.
    console.error('Start recording failed:', err);
    refusal.value = sourceMissingOf(err);
    if (!refusal.value) {
      startError.value =
        (err as { message?: string })?.message ||
        t('settings.broadcastBox.notStarted');
    }
  } finally {
    busy.value = false;
  }
};

onMounted(async () => {
  if (!allowed.value || !recordable.value) return;
  if (!authStore.hasPermission('broadcast-box:sessions:view')) return;
  try {
    const list = await bb.listSessionsForRecord(props.record.id);
    inFlight.value = list.some((s) => IN_FLIGHT.includes(s.status));
  } catch {
    // The server refuses a second recording anyway.
  }
});
</script>

<template>
  <UAlert
    v-if="shown"
    data-testid="start-recording"
    color="neutral"
    variant="subtle"
    icon="i-lucide-video"
    :title="t('settings.broadcastBox.recordStart.notRecorded')"
  >
    <template #actions>
      <UButton
        color="primary"
        icon="i-lucide-circle-play"
        data-testid="start-recording-open"
        @click="openDialog"
      >
        {{ t('settings.broadcastBox.recordStart.button') }}
      </UButton>
    </template>
  </UAlert>

  <UModal
    v-model:open="open"
    :title="t('settings.broadcastBox.recordStart.button')"
    :description="t('settings.broadcastBox.recordStart.description')"
  >
    <template #body>
      <div class="space-y-4">
        <p
          v-if="devices.length === 0"
          class="text-sm text-gray-600 dark:text-gray-400"
          data-testid="start-recording-no-devices"
        >
          {{ t('settings.broadcastBox.recordStart.noDevices') }}
        </p>
        <UFormField v-else :label="t('settings.broadcastBox.device')" required>
          <USelectMenu
            v-model="deviceId"
            :items="deviceOptions"
            :disabled="busy"
            value-key="value"
            :placeholder="t('settings.broadcastBox.selectDevice')"
          />
        </UFormField>
        <MissingSources v-if="!refusal" :device="device" />
        <StartRefused
          v-if="refusal"
          :refusal="refusal"
          :device="device"
          :busy="busy"
          :previous="override"
          @start="submit"
        />
        <UAlert
          v-if="startError"
          :title="startError"
          color="error"
          variant="subtle"
          data-testid="start-error"
        />
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" @click="open = false">
            {{ t('common.cancel') }}
          </UButton>
          <UButton
            color="primary"
            :loading="busy"
            :disabled="!deviceId"
            data-testid="start-recording-submit"
            @click="submit()"
          >
            {{
              refusal
                ? t('settings.broadcastBox.startRefused.retry')
                : t('settings.broadcastBox.start')
            }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
