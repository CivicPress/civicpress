<script setup lang="ts">
// Imported explicitly: taking `type`s from this file would otherwise suppress
// the auto-import of useBroadcastBox.
import {
  hasFeature,
  useBroadcastBox,
  type BroadcastDevice,
  type DisplayAppearance,
  type DisplayDelivery,
} from '~/composables/useBroadcastBox';
import RoomScreenPreview from './RoomScreenPreview.vue';

// The room screen: of one appliance, or (no `device`) the town default that
// every appliance follows unless it has its own settings. Nothing changes
// until Save, the image included.
const props = defineProps<{
  device: BroadcastDevice | null;
  /** The appliance is recording right now. */
  recording?: boolean;
}>();
const open = defineModel<boolean>('open', { default: false });
const emit = defineEmits<{ saved: [] }>();

const { t } = useI18n();
const k = (key: string) => t(`settings.broadcastBox.roomScreen.${key}`);
const bb = useBroadcastBox();
const toast = useToast();

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
// `next_meeting` exists in the settings, but no screen shows it yet.
const WIDGETS = ['clock', 'status', 'title', 'elapsed'] as const;

const loading = ref(false);
const loaded = ref(false);
const busy = ref(false);
const error = ref('');

const enabled = ref(false);
const wasEnabled = ref(false);
/** This appliance follows the town default in everything. */
const follows = ref(true);
const form = ref<DisplayAppearance | null>(null);
const language = ref<'en' | 'fr'>('en');
const town = ref<DisplayAppearance | null>(null);

// Images: the town's, the saved one of what is being edited, and the choice
// made here (a file, "remove", or none yet).
const townImageUrl = ref<string>();
const savedImageUrl = ref<string>();
const pickedUrl = ref<string>();
const pickedFile = ref<File | null>(null);
const removeImage = ref(false);
const hasSavedImage = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

const ownImageUrl = computed(
  () => pickedUrl.value ?? (removeImage.value ? undefined : savedImageUrl.value)
);
const hasOwnImage = computed(
  () => !!pickedFile.value || (hasSavedImage.value && !removeImage.value)
);
const appearance = computed(() =>
  props.device && follows.value ? town.value : form.value
);
const previewImageUrl = computed(() => {
  if (!props.device) return ownImageUrl.value;
  return !follows.value && hasOwnImage.value
    ? ownImageUrl.value
    : townImageUrl.value;
});

const dropUrl = (url: Ref<string | undefined>) => {
  if (url.value) URL.revokeObjectURL(url.value);
  url.value = undefined;
};
const clearPick = () => {
  dropUrl(pickedUrl);
  pickedFile.value = null;
  if (fileInput.value) fileInput.value.value = '';
};
const clearImages = () => {
  clearPick();
  dropUrl(townImageUrl);
  dropUrl(savedImageUrl);
  removeImage.value = false;
};
onUnmounted(clearImages);

const reasonOf = (err: unknown) =>
  (err as { message?: string } | null)?.message ?? '';
const copy = (a: DisplayAppearance): DisplayAppearance => ({
  image_fit: a.image_fit,
  widgets: { ...a.widgets },
  ended_text: a.ended_text,
  ended_seconds: a.ended_seconds,
});

// The answer for an earlier opening must not fill a later one.
let opening = 0;
const load = async () => {
  const mine = ++opening;
  const deviceId = props.device?.id;
  clearImages();
  loaded.value = false;
  loading.value = true;
  error.value = '';
  try {
    const [defaults, own] = await Promise.all([
      bb.getDisplayDefaults(),
      deviceId ? bb.getDeviceDisplay(deviceId) : null,
    ]);
    // A preview without its picture is still a usable dialog.
    const picture = async (has: unknown, id?: string) => {
      if (!has) return undefined;
      const blob = await bb.getDisplayImage(id).catch(() => null);
      return blob ? URL.createObjectURL(blob) : undefined;
    };
    const [townUrl, ownUrl] = await Promise.all([
      picture(defaults.image),
      picture(own?.image, deviceId),
    ]);
    if (mine !== opening) {
      for (const url of [townUrl, ownUrl]) if (url) URL.revokeObjectURL(url);
      return;
    }
    town.value = copy(defaults.settings);
    language.value = defaults.settings.language;
    if (own) {
      enabled.value = own.enabled;
      wasEnabled.value = own.enabled;
      follows.value = !own.image && Object.keys(own.overrides).length === 0;
      form.value = copy(own.effective.settings);
      hasSavedImage.value = !!own.image;
      townImageUrl.value = townUrl;
      savedImageUrl.value = ownUrl;
    } else {
      form.value = copy(defaults.settings);
      hasSavedImage.value = !!defaults.image;
      savedImageUrl.value = townUrl;
    }
    loaded.value = true;
  } catch (err: unknown) {
    if (mine !== opening) return;
    error.value = [k('loadFailed'), reasonOf(err)].filter(Boolean).join(' ');
  } finally {
    if (mine === opening) loading.value = false;
  }
};
watch(
  () => [open.value, props.device?.id] as const,
  ([isOpen]) => {
    if (isOpen) return load();
    opening++;
    clearImages();
  },
  { immediate: true }
);

const pick = (event: Event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  clearPick();
  error.value = '';
  // Said here at once; the server checks the content itself.
  if (!IMAGE_TYPES.includes(file.type)) {
    error.value = k('image.wrongType');
  } else if (file.size > MAX_IMAGE_BYTES) {
    error.value = k('image.tooLarge');
  } else {
    pickedFile.value = file;
    pickedUrl.value = URL.createObjectURL(file);
    removeImage.value = false;
  }
};
const dropImage = () => {
  clearPick();
  removeImage.value = hasSavedImage.value;
};

const validSeconds = computed(() => {
  const s = form.value?.ended_seconds;
  return typeof s === 'number' && Number.isInteger(s) && s >= 0 && s <= 600;
});
const canSave = computed(
  () =>
    loaded.value &&
    !busy.value &&
    ((!!props.device && follows.value) || validSeconds.value)
);

const fitOptions = computed(() =>
  (['fill', 'fit'] as const).map((value) => ({
    value,
    label: k(`fit.${value}`),
  }))
);
const languageOptions = computed(() =>
  (['en', 'fr'] as const).map((value) => ({
    value,
    label: k(`languages.${value}`),
  }))
);

const save = async () => {
  if (!canSave.value || !form.value) return;
  busy.value = true;
  error.value = '';
  const deviceId = props.device?.id;
  const following = !!deviceId && follows.value;
  let delivery: DisplayDelivery | null = null;
  try {
    // The image first: it is the step that can be refused, and then nothing
    // has changed.
    if (following ? hasSavedImage.value : removeImage.value) {
      await bb.setDisplayImage(null, deviceId);
      hasSavedImage.value = false;
      removeImage.value = false;
      dropUrl(savedImageUrl);
    } else if (!following && pickedFile.value) {
      await bb.setDisplayImage(pickedFile.value, deviceId);
      hasSavedImage.value = true;
      dropUrl(savedImageUrl);
      savedImageUrl.value = pickedUrl.value;
      pickedUrl.value = undefined;
      clearPick();
    }
    if (deviceId) {
      ({ delivery } = await bb.saveDeviceDisplay(deviceId, {
        enabled: enabled.value,
        overrides: following ? {} : copy(form.value),
      }));
    } else {
      await bb.saveDisplayDefaults({
        ...copy(form.value),
        language: language.value,
      });
    }
    toast.add({
      title: t('common.success'),
      description: k(delivery ? `delivery.${delivery}` : 'defaults.saved'),
      color: delivery === 'not_confirmed' ? 'warning' : 'primary',
    });
    emit('saved');
    open.value = false;
  } catch (err: unknown) {
    console.error('Saving the room screen failed:', err);
    error.value = [k('notSaved'), reasonOf(err)].filter(Boolean).join(' ');
  } finally {
    busy.value = false;
  }
};
</script>

<template>
  <UModal
    v-model:open="open"
    :title="device ? k('title') : k('defaults.title')"
    :description="device ? device.name : k('defaults.description')"
  >
    <template #body>
      <div class="space-y-4" data-testid="room-screen">
        <p v-if="loading" class="text-sm text-muted">
          {{ t('common.loading') }}
        </p>
        <template v-if="loaded && form && appearance">
          <div v-if="device" class="space-y-2">
            <USwitch
              v-model="enabled"
              :label="k('enabled')"
              data-testid="screen-enabled"
            />
            <p class="text-sm text-muted" data-testid="screen-closed-note">
              {{
                k(
                  hasFeature(device, 'closed_recording')
                    ? 'closedSessionNoPicture'
                    : 'closedSessionNote'
                )
              }}
            </p>
            <UAlert
              v-if="recording && enabled && !wasEnabled"
              :title="k('midRecording')"
              color="warning"
              variant="subtle"
              icon="i-lucide-circle-dot"
              data-testid="screen-mid-recording"
            />
          </div>

          <RoomScreenPreview
            :appearance="appearance"
            :image-url="previewImageUrl"
          />

          <USwitch
            v-if="device"
            v-model="follows"
            :label="k('follows')"
            :description="k('followsHelp')"
            data-testid="screen-follows"
          />

          <div
            v-if="!device || !follows"
            class="space-y-4"
            data-testid="screen-appearance"
          >
            <UFormField :label="k('image.label')" :help="k('image.help')">
              <div class="flex flex-wrap items-center gap-2">
                <input
                  ref="fileInput"
                  type="file"
                  class="hidden"
                  :accept="IMAGE_TYPES.join(',')"
                  data-testid="screen-file"
                  @change="pick"
                />
                <UButton
                  size="sm"
                  color="neutral"
                  variant="soft"
                  icon="i-lucide-image-up"
                  data-testid="screen-choose-image"
                  @click="fileInput?.click()"
                >
                  {{ hasOwnImage ? k('image.replace') : k('image.choose') }}
                </UButton>
                <UButton
                  v-if="hasOwnImage"
                  size="sm"
                  color="neutral"
                  variant="ghost"
                  icon="i-lucide-trash-2"
                  data-testid="screen-remove-image"
                  @click="dropImage"
                >
                  {{ k('image.remove') }}
                </UButton>
                <span
                  v-else-if="device"
                  class="text-sm text-muted"
                  data-testid="screen-town-image"
                  >{{ k('image.usesTown') }}</span
                >
              </div>
            </UFormField>
            <UFormField :label="k('fit.label')">
              <USelectMenu
                v-model="form.image_fit"
                :items="fitOptions"
                value-key="value"
                class="w-full"
                data-testid="screen-fit"
              />
            </UFormField>
            <fieldset class="space-y-2">
              <legend class="mb-1 text-sm font-medium">
                {{ k('widgets.label') }}
              </legend>
              <USwitch
                v-for="name in WIDGETS"
                :key="name"
                v-model="form.widgets[name]"
                size="sm"
                :label="k(`widgets.${name}`)"
                :data-testid="`screen-widget-${name}`"
              />
              <p class="text-xs text-muted">{{ k('widgets.always') }}</p>
            </fieldset>
            <UFormField :label="k('endedText')" :help="k('endedTextHelp')">
              <UInput
                v-model="form.ended_text"
                maxlength="120"
                class="w-full"
                data-testid="screen-ended-text"
              />
            </UFormField>
            <UFormField
              :label="k('endedSeconds')"
              :error="validSeconds ? undefined : k('endedSecondsInvalid')"
            >
              <UInput
                v-model.number="form.ended_seconds"
                type="number"
                min="0"
                max="600"
                data-testid="screen-ended-seconds"
              />
            </UFormField>
            <UFormField v-if="!device" :label="k('languages.label')">
              <USelectMenu
                v-model="language"
                :items="languageOptions"
                value-key="value"
                class="w-full"
                data-testid="screen-language"
              />
            </UFormField>
          </div>
        </template>
        <UAlert
          v-if="error"
          :title="error"
          color="error"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          data-testid="screen-error"
        />
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" @click="open = false">
            {{ t('common.cancel') }}
          </UButton>
          <UButton
            color="primary"
            :loading="busy"
            :disabled="!canSave"
            data-testid="screen-save"
            @click="save"
          >
            {{ t('common.save') }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
