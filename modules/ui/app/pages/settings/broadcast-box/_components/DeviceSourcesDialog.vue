<script setup lang="ts">
// Imported explicitly: taking `type`s from this file would otherwise suppress
// the auto-import of useBroadcastBox.
import {
  useBroadcastBox,
  pipCameraId,
  type BroadcastDevice,
  type CaptureSource,
  type PipLayout,
  type PipPosition,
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
  saved: [confirmed: { video?: string; audio?: string; pip?: PipLayout }];
}>();

const { t } = useI18n();
const bb = useBroadcastBox();
const toast = useToast();

const video = ref<string | undefined>(undefined);
const audio = ref<string | undefined>(undefined);
const busy = ref(false);
const error = ref('');

// Picture-in-picture: one camera full frame with a second one inset. The
// appliance lists it as a camera called `pip`; choosing it needs a layout.
const PIP = 'pip';
const pipMain = ref<string | undefined>(undefined);
const pipInset = ref<string | undefined>(undefined);
const pipPosition = ref<PipPosition>('bottom_right');
const pipSize = ref(0.25);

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
// Real cameras only — what a picture-in-picture layout is built from.
const cameraOptions = computed(() =>
  toOptions(props.device?.capabilities?.videoSourceObjects).filter(
    (o) => o.value !== PIP
  )
);
// Picture-in-picture is offered only when the appliance supports it and has
// two cameras to combine; it gets a translated name instead of the appliance's.
const pipOffered = computed(
  () =>
    props.device?.capabilities?.pipSupported !== false &&
    cameraOptions.value.filter((o) => !o.disabled).length >= 2 &&
    (props.device?.capabilities?.videoSourceObjects ?? []).some(
      (s) => s.identifier === PIP
    )
);
const videoOptions = computed(() => [
  ...cameraOptions.value,
  ...(pipOffered.value
    ? [
        {
          value: PIP,
          label: t('settings.broadcastBox.sources.pip.option'),
          disabled: false,
        },
      ]
    : []),
]);
const insetOptions = computed(() =>
  cameraOptions.value.filter((o) => o.value !== pipMain.value)
);
const positionOptions = computed(() =>
  (['top_left', 'top_right', 'bottom_left', 'bottom_right'] as const).map(
    (value) => ({
      value,
      label: t(`settings.broadcastBox.sources.pip.positions.${value}`),
    })
  )
);
const sizeOptions = computed(() => [
  { value: 0.2, label: t('settings.broadcastBox.sources.pip.sizes.small') },
  { value: 0.25, label: t('settings.broadcastBox.sources.pip.sizes.medium') },
  { value: 0.33, label: t('settings.broadcastBox.sources.pip.sizes.large') },
]);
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
const currentPip = computed(() => props.device?.pipConfig);
const usingPip = computed(() => video.value === PIP);
const pipComplete = computed(
  () => !!pipMain.value && !!pipInset.value && pipMain.value !== pipInset.value
);
const pipChanged = computed(
  () =>
    pipMain.value !== pipCameraId(currentPip.value?.mainSource) ||
    pipInset.value !== pipCameraId(currentPip.value?.pipSource) ||
    pipPosition.value !== (currentPip.value?.position ?? 'bottom_right') ||
    pipSize.value !== (currentPip.value?.size ?? 0.25)
);
const changed = computed(
  () =>
    video.value !== current.value.video ||
    audio.value !== current.value.audio ||
    (usingPip.value && pipChanged.value)
);
const canSave = computed(
  () =>
    hasLists.value && changed.value && (!usingPip.value || pipComplete.value)
);
// Choosing a main camera that was the inset would leave both the same.
watch(pipMain, (main) => {
  if (main && pipInset.value === main) pipInset.value = undefined;
});

// Start from what the appliance is set to, every time the dialog opens.
watch(
  () => [open.value, props.device?.id] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    video.value = current.value.video;
    audio.value = current.value.audio;
    pipMain.value = pipCameraId(currentPip.value?.mainSource);
    pipInset.value = pipCameraId(currentPip.value?.pipSource);
    pipPosition.value = currentPip.value?.position ?? 'bottom_right';
    pipSize.value = currentPip.value?.size ?? 0.25;
    error.value = '';
  },
  { immediate: true }
);

const save = async () => {
  if (!props.device || busy.value || !canSave.value) return;
  busy.value = true;
  error.value = '';
  try {
    // The layout first: the appliance refuses the picture-in-picture camera
    // until it has one. If this fails nothing has changed.
    let pip: PipLayout | undefined;
    if (usingPip.value && pipChanged.value) {
      pip = await bb.setDevicePip(props.device.id, {
        mainSource: pipMain.value!,
        pipSource: pipInset.value!,
        position: pipPosition.value,
        size: pipSize.value,
      });
    }
    const confirmed = await bb.setDeviceSources(props.device.id, {
      video: video.value,
      audio: audio.value,
    });
    toast.add({
      title: t('common.success'),
      description: t('settings.broadcastBox.sources.saved'),
      color: 'primary',
    });
    emit('saved', { video: confirmed.video, audio: confirmed.audio, pip });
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
          <div
            v-if="usingPip"
            class="space-y-4 rounded-lg border border-default p-3"
            data-testid="sources-pip"
          >
            <UFormField :label="t('settings.broadcastBox.sources.pip.main')">
              <USelectMenu
                v-model="pipMain"
                :items="cameraOptions"
                value-key="value"
                class="w-full"
                data-testid="sources-pip-main"
              />
            </UFormField>
            <UFormField :label="t('settings.broadcastBox.sources.pip.inset')">
              <USelectMenu
                v-model="pipInset"
                :items="insetOptions"
                value-key="value"
                class="w-full"
                data-testid="sources-pip-inset"
              />
            </UFormField>
            <div class="grid gap-4 sm:grid-cols-2">
              <UFormField
                :label="t('settings.broadcastBox.sources.pip.position')"
              >
                <USelectMenu
                  v-model="pipPosition"
                  :items="positionOptions"
                  value-key="value"
                  class="w-full"
                  data-testid="sources-pip-position"
                />
              </UFormField>
              <UFormField :label="t('settings.broadcastBox.sources.pip.size')">
                <USelectMenu
                  v-model="pipSize"
                  :items="sizeOptions"
                  value-key="value"
                  class="w-full"
                  data-testid="sources-pip-size"
                />
              </UFormField>
            </div>
            <p
              v-if="!pipComplete"
              class="text-sm text-muted"
              data-testid="sources-pip-incomplete"
            >
              {{ t('settings.broadcastBox.sources.pip.incomplete') }}
            </p>
          </div>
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
            :disabled="!canSave"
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
