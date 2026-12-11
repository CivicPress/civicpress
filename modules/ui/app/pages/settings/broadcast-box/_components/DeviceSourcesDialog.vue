<script setup lang="ts">
// Imported explicitly: taking `type`s from this file would otherwise suppress
// the auto-import of useBroadcastBox.
import {
  useBroadcastBox,
  type BroadcastDevice,
  type CaptureSource,
} from '~/composables/useBroadcastBox';

// Choose which camera and microphone an appliance records from.
//
// The lists are what the appliance last reported; the choice is sent to the
// appliance and only shown as saved once IT has accepted it. Nothing here is
// assumed: a source the appliance refuses (unplugged since the list was
// reported) is reported back, and the previous choice stays in effect.
const props = defineProps<{
  device: BroadcastDevice | null;
  /** The appliance is recording: a change takes effect in that recording. */
  recording?: boolean;
}>();
const open = defineModel<boolean>('open', { default: false });
// `saved` carries the identifiers the appliance confirmed, so the page can
// show them at once: the appliance's own report of its sources only reaches
// CivicPress with its next status message, up to half a minute later.
const emit = defineEmits<{
  saved: [confirmed: { video?: string; audio?: string }];
}>();

const { t } = useI18n();
const bb = useBroadcastBox();
const toast = useToast();

const video = ref<string | undefined>(undefined);
const audio = ref<string | undefined>(undefined);
const busy = ref(false);
const error = ref('');

const toOptions = (list: CaptureSource[] | undefined) => {
  // The appliance can list a source more than once; show each one once.
  const seen = new Set<string>();
  return (list ?? [])
    .filter((s) => !seen.has(s.identifier) && seen.add(s.identifier))
    .map((s) => ({
      value: s.identifier,
      label:
        s.available === false
          ? `${s.name || s.identifier} — ${t('settings.broadcastBox.sources.notConnected')}`
          : s.name || s.identifier,
      disabled: s.available === false,
    }));
};
const videoOptions = computed(() =>
  toOptions(props.device?.capabilities?.videoSourceObjects)
);
const audioOptions = computed(() =>
  toOptions(props.device?.capabilities?.audioSourceObjects)
);
const hasLists = computed(
  () => videoOptions.value.length > 0 || audioOptions.value.length > 0
);

const current = computed(() => ({
  video: props.device?.activeSources?.video?.identifier ?? undefined,
  audio: props.device?.activeSources?.audio?.identifier ?? undefined,
}));
const changed = computed(
  () =>
    video.value !== current.value.video || audio.value !== current.value.audio
);

// Start from what the appliance is set to, every time the dialog opens.
watch(
  () => [open.value, props.device?.id] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    video.value = current.value.video;
    audio.value = current.value.audio;
    error.value = '';
  },
  { immediate: true }
);

const save = async () => {
  if (!props.device || busy.value || !changed.value) return;
  busy.value = true;
  error.value = '';
  try {
    const confirmed = await bb.setDeviceSources(props.device.id, {
      video: video.value,
      audio: audio.value,
    });
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sources.saved'),
      color: 'primary',
    });
    emit('saved', { video: confirmed.video, audio: confirmed.audio });
    open.value = false;
  } catch (err: unknown) {
    console.error('Setting sources failed:', err);
    const reason = (err as { message?: string })?.message;
    error.value = reason
      ? `${t('settings.broadcastBox.sources.notSaved')} ${reason}`
      : t('settings.broadcastBox.sources.notSaved');
  } finally {
    busy.value = false;
  }
};
</script>

<template>
  <UModal
    v-model:open="open"
    :title="t('settings.broadcastBox.sources.title')"
    :description="device?.name"
  >
    <template #body>
      <div class="space-y-4" data-testid="device-sources">
        <UAlert
          v-if="!hasLists"
          :title="t('settings.broadcastBox.sources.noneReported')"
          color="neutral"
          variant="subtle"
          icon="i-lucide-unplug"
          data-testid="sources-none"
        />
        <template v-else>
          <UFormField :label="t('settings.broadcastBox.sources.camera')">
            <USelectMenu
              v-model="video"
              :items="videoOptions"
              value-key="value"
              class="w-full"
              data-testid="sources-video"
            />
          </UFormField>
          <UFormField :label="t('settings.broadcastBox.sources.microphone')">
            <USelectMenu
              v-model="audio"
              :items="audioOptions"
              value-key="value"
              class="w-full"
              data-testid="sources-audio"
            />
          </UFormField>
          <UAlert
            v-if="recording"
            :title="t('settings.broadcastBox.sources.recordingWarning')"
            color="warning"
            variant="subtle"
            icon="i-lucide-circle-dot"
            data-testid="sources-recording-warning"
          />
        </template>
        <UAlert
          v-if="error"
          :title="error"
          color="error"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          data-testid="sources-error"
        />
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" @click="open = false">
            {{ t('common.cancel') }}
          </UButton>
          <UButton
            color="primary"
            :loading="busy"
            :disabled="!hasLists || !changed"
            data-testid="sources-save"
            @click="save"
          >
            {{ t('common.save') }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
