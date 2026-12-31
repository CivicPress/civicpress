<script setup lang="ts">
// Imported explicitly: taking `type`s from this file would otherwise suppress
// the auto-import of useBroadcastBox.
import {
  useBroadcastBox,
  apiErrorCode,
  cleanSourceName,
  pipCameraId,
  realCameras,
  type BroadcastDevice,
  type CameraControl,
  type CameraControls,
} from '~/composables/useBroadcastBox';
import { useCameraPreview } from '~/composables/useCameraPreview';

// Brightness, exposure and the like, per camera. The camera decides what can
// be set. A change is tried out on the camera at once; only Save keeps it,
// and leaving without Save puts the previous values back.
const props = defineProps<{
  device: BroadcastDevice | null;
  /** The appliance is recording: a change shows in that recording. */
  recording?: boolean;
}>();
const open = defineModel<boolean>('open', { default: false });

const { t, te } = useI18n();
const k = (key: string) => t(`settings.broadcastBox.picture.${key}`);
const bb = useBroadcastBox();
const toast = useToast();

const DEBOUNCE_MS = 250;

/** One camera, from opening it here until leaving it. */
interface Visit {
  deviceId: string;
  camera: string;
  /** What to put back when nothing is saved. */
  original: Record<string, number>;
  /** The camera may have other values than `original`. */
  touched: boolean;
}
let visit: Visit | null = null;
// Moved here, not sent yet.
let pending: Record<string, number> = {};
let timer: ReturnType<typeof setTimeout> | undefined;
let sending: Promise<void> | null = null;

const camera = ref<string | undefined>(undefined);
/** The last answer of the appliance. */
let confirmed: CameraControls | null = null;
/** That answer, with the values moved here since. */
const shown = ref<CameraControls | null>(null);
const loading = ref(false);
const busy = ref<'save' | 'reset' | null>(null);
const error = ref('');

const cameraOptions = computed(() =>
  realCameras(props.device).map((s) => ({
    value: s.identifier,
    label: cleanSourceName(s),
  }))
);
const show = (answer: CameraControls | null) => {
  confirmed = answer;
  shown.value = answer && {
    ...answer,
    controls: answer.controls.map((c) => ({
      ...c,
      value: pending[c.name] ?? c.value,
    })),
  };
};

const has = (key: string) => typeof te === 'function' && te(key);
const controlLabel = (name: string) => {
  const key = `settings.broadcastBox.picture.controls.${name}`;
  return has(key) ? t(key) : name.replace(/_/g, ' ');
};
// The camera names its choices in English.
const menuItems = (c: CameraControl) =>
  (c.options ?? []).map((o) => {
    const key = `settings.broadcastBox.picture.options.${c.name}.${o.value}`;
    return { value: o.value, label: has(key) ? t(key) : o.label };
  });
const REASONS: Record<string, string> = {
  // An appliance from before this feature.
  ERR_INVALID_COMMAND: 'tooOld',
  ERR_CAMERA_NOT_CONNECTED: 'cameraNotConnected',
  DEVICE_NOT_CONNECTED: 'deviceNotConnected',
  TIMEOUT: 'noAnswer',
  ERR_INVALID_CONTROL: 'refused',
};
const explain = (err: unknown) => {
  console.error('Picture settings failed:', err);
  const reason = REASONS[apiErrorCode(err) ?? ''];
  if (reason) return k(reason);
  const message = (err as { message?: string } | null)?.message;
  return message ? `${k('failed')} ${message}` : k('failed');
};

// Every command waits for the one before: never two at once, and what is put
// back on leaving arrives after the last try-out.
let queue: Promise<unknown> = Promise.resolve();
const command = (
  to: Visit,
  verb: 'get' | 'set' | 'reset',
  body: { controls?: Record<string, number>; save?: boolean } = {}
): Promise<CameraControls> => {
  const answer = queue.then(() =>
    bb.cameraControls(to.deviceId, verb, { camera: to.camera, ...body })
  );
  queue = answer.catch(() => undefined);
  return answer;
};

// Only what the camera would take back: one odd value refuses them all.
const settable = (answer: CameraControls) =>
  Object.fromEntries(
    answer.controls
      .filter(
        (c) =>
          !c.inactive &&
          (c.type === 'menu'
            ? !!c.options?.some((o) => o.value === c.value)
            : c.value >= c.min &&
              c.value <= c.max &&
              (c.value - c.min) % (c.step || 1) === 0)
      )
      .map((c) => [c.name, c.value])
  );

const dropPending = () => {
  clearTimeout(timer);
  timer = undefined;
  pending = {};
};

const putBack = async (left: Visit) => {
  try {
    await command(left, 'set', { controls: left.original, save: false });
  } catch (err: unknown) {
    console.error('Putting the picture settings back failed:', err);
    toast.add({ title: k('notPutBack'), color: 'error' });
  }
};
const leave = () => {
  const left = visit;
  visit = null;
  dropPending();
  if (left?.touched) void putBack(left);
};

const enter = async (identifier: string | undefined) => {
  leave();
  camera.value = identifier;
  show(null);
  error.value = '';
  busy.value = null;
  loading.value = false;
  if (!props.device || !identifier) return;
  const mine: Visit = {
    deviceId: props.device.id,
    camera: identifier,
    original: {},
    touched: false,
  };
  visit = mine;
  loading.value = true;
  try {
    const answer = await command(mine, 'get');
    if (visit !== mine) return;
    mine.original = settable(answer);
    show(answer);
  } catch (err: unknown) {
    if (visit === mine) error.value = explain(err);
  } finally {
    if (visit === mine) loading.value = false;
  }
};

const tryOut = async (on: Visit) => {
  const controls = pending;
  pending = {};
  on.touched = true;
  try {
    const answer = await command(on, 'set', { controls, save: false });
    if (visit !== on) return;
    error.value = '';
    show(answer);
  } catch (err: unknown) {
    if (visit !== on) return;
    error.value = explain(err);
    show(confirmed);
  }
};
// One try-out at a time. What moved meanwhile goes in the next one, and only
// its last value.
const flush = () => {
  timer = undefined;
  if (sending || !visit || Object.keys(pending).length === 0) return;
  sending = tryOut(visit).finally(() => {
    sending = null;
    if (!timer) flush();
  });
};
const change = (control: CameraControl, value: number | boolean) => {
  control.value = Number(value);
  pending[control.name] = control.value;
  clearTimeout(timer);
  timer = setTimeout(flush, DEBOUNCE_MS);
};

const keep = async (verb: 'set' | 'reset') => {
  const on = visit;
  if (!on || busy.value) return;
  busy.value = verb === 'set' ? 'save' : 'reset';
  error.value = '';
  const controls = pending;
  dropPending();
  // A try-out still on its way may be refused: then there is nothing to save.
  if (sending) await sending;
  if (visit !== on) {
    // Closed while waiting: that put the previous values back.
    return;
  }
  if (error.value) {
    show(confirmed);
    busy.value = null;
    return;
  }
  const wasTouched = on.touched;
  // Closing now must not undo what is being saved.
  on.touched = false;
  try {
    const answer = await command(
      on,
      verb,
      verb === 'set' ? { controls, save: true } : {}
    );
    on.original = settable(answer);
    toast.add({
      title: t('common.success'),
      description: k(verb === 'set' ? 'saved' : 'resetDone'),
      color: 'primary',
    });
    if (visit !== on) return;
    show(answer);
    if (verb === 'set') open.value = false;
  } catch (err: unknown) {
    on.touched = wasTouched || Object.keys(controls).length > 0;
    if (visit === on) {
      error.value = explain(err);
      show(confirmed);
    } else {
      toast.add({ title: k('failed'), color: 'error' });
      if (on.touched) void putBack(on);
    }
  } finally {
    if (visit === on) busy.value = null;
  }
};

watch(
  () => [open.value, props.device?.id] as const,
  ([isOpen]) => {
    if (!isOpen) return leave();
    // The camera it records from, or the first one.
    const active = props.device?.activeSources?.video?.identifier;
    const main =
      active === 'pip'
        ? pipCameraId(props.device?.pipConfig?.mainSource)
        : active;
    const options = cameraOptions.value;
    void enter((options.find((o) => o.value === main) ?? options[0])?.value);
  },
  { immediate: true }
);
onUnmounted(leave);

// The picture has its own requests, beside the queue above: a slider never
// waits for one. After the watch above, so that it starts on its camera.
const {
  src: previewSrc,
  state: previewState,
  onShown: onPreviewShown,
  onBroken: onPreviewBroken,
} = useCameraPreview(
  () =>
    open.value && props.device && camera.value
      ? { deviceId: props.device.id, camera: camera.value }
      : null,
  () => !!props.recording
);
const cameraLabel = computed(
  () => cameraOptions.value.find((o) => o.value === camera.value)?.label ?? ''
);
</script>

<template>
  <UModal v-model:open="open" :title="k('title')" :description="device?.name">
    <template #body>
      <div class="space-y-4" data-testid="picture-settings">
        <!-- Stays in view while the settings scroll under it. The negative top
             is the padding of the dialog: else they show above the picture. -->
        <div
          v-if="camera && previewState !== 'unsupported'"
          class="sticky -top-4 z-10 flex aspect-video max-h-[40vh] w-full items-center justify-center overflow-hidden rounded-md bg-black sm:-top-6"
          data-testid="picture-preview"
        >
          <img
            v-if="previewSrc"
            :src="previewSrc"
            :alt="
              t('settings.broadcastBox.picture.preview.alt', {
                camera: cameraLabel,
              })
            "
            class="h-full w-full object-contain"
            data-testid="picture-preview-image"
            @load="onPreviewShown"
            @error="onPreviewBroken"
          />
          <p
            v-else
            class="px-4 text-center text-sm text-white"
            role="status"
            data-testid="picture-preview-text"
          >
            {{ k(`preview.${previewState}`) }}
          </p>
        </div>
        <UFormField :label="t('settings.broadcastBox.sources.camera')">
          <USelectMenu
            :model-value="camera"
            :items="cameraOptions"
            value-key="value"
            class="w-full"
            :disabled="!!busy"
            data-testid="picture-camera"
            @update:model-value="enter"
          />
        </UFormField>
        <UAlert
          v-if="recording"
          :title="k('recordingWarning')"
          color="warning"
          variant="subtle"
          icon="i-lucide-circle-dot"
          data-testid="picture-recording-warning"
        />
        <p v-if="loading" class="text-sm text-muted">
          {{ t('common.loading') }}
        </p>
        <template v-else-if="shown">
          <p
            v-if="!shown.connected || shown.controls.length === 0"
            class="text-sm text-muted"
            data-testid="picture-none"
          >
            {{ k(shown.connected ? 'none' : 'cameraNotConnected') }}
          </p>
          <template v-else>
            <p class="text-sm text-muted" data-testid="picture-help">
              {{ k(shown.saved ? 'helpSaved' : 'helpNotSaved') }}
            </p>
            <UFormField
              v-for="c in shown.controls"
              :key="c.name"
              :label="controlLabel(c.name)"
              :hint="c.type === 'int' ? String(c.value) : undefined"
            >
              <USwitch
                v-if="c.type === 'bool'"
                :model-value="c.value !== 0"
                :disabled="c.inactive || !!busy"
                :data-testid="`picture-${c.name}`"
                @update:model-value="change(c, $event)"
              />
              <USelectMenu
                v-else-if="c.type === 'menu'"
                :model-value="c.value"
                :items="menuItems(c)"
                value-key="value"
                class="w-full"
                :disabled="c.inactive || !!busy"
                :data-testid="`picture-${c.name}`"
                @update:model-value="change(c, $event)"
              />
              <USlider
                v-else
                :model-value="c.value"
                :min="c.min"
                :max="c.max"
                :step="c.step || 1"
                :disabled="c.inactive || !!busy"
                :data-testid="`picture-${c.name}`"
                @update:model-value="change(c, $event as number)"
              />
            </UFormField>
          </template>
        </template>
        <UAlert
          v-if="error"
          :title="error"
          color="error"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          data-testid="picture-error"
        />
        <div class="flex flex-wrap justify-end gap-2">
          <UButton
            v-if="shown?.controls.length"
            class="mr-auto"
            color="neutral"
            variant="outline"
            :loading="busy === 'reset'"
            :disabled="!!busy"
            data-testid="picture-reset"
            @click="keep('reset')"
          >
            {{ k('reset') }}
          </UButton>
          <UButton
            color="neutral"
            variant="ghost"
            data-testid="picture-cancel"
            @click="open = false"
          >
            {{ t('common.cancel') }}
          </UButton>
          <UButton
            color="primary"
            :loading="busy === 'save'"
            :disabled="!shown?.controls.length || !!busy"
            data-testid="picture-save"
            @click="keep('set')"
          >
            {{ t('common.save') }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
