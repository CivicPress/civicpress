<script setup lang="ts">
// The page a box serves itself, for closing a session and returning to public
// when CivicPress has lost the box: its PIN, address and certificate. A new
// PIN is on this screen once, until the dialog closes.
import {
  apiErrorCode,
  controlPageUrls,
  useBroadcastBox,
  type BroadcastDevice,
} from '~/composables/useBroadcastBox';

const props = defineProps<{
  device: BroadcastDevice | null;
  /** The appliance is online. */
  connected?: boolean;
}>();
const open = defineModel<boolean>('open', { default: false });
const emit = defineEmits<{ changed: [] }>();

const { t } = useI18n();
const k = (key: string) => t(`settings.broadcastBox.controlPage.${key}`);
const bb = useBroadcastBox();

const control = computed(() => props.device?.control);
const urls = computed(() => controlPageUrls(control.value));
// In pairs, as browsers show it, to compare by eye.
const fingerprint = computed(
  () => control.value?.fingerprint?.toUpperCase().match(/../g)?.join(':') ?? ''
);

const pin = ref('');
// There is a PIN, but the box has not opened its page (yet).
const notRunning = computed(
  () =>
    props.connected && control.value?.enabled === true && !control.value.running
);
const asking = ref<'replace' | 'remove' | null>(null);
const busy = ref(false);
const error = ref('');

const reset = () => {
  pin.value = '';
  asking.value = null;
  error.value = '';
};
watch(open, reset);
watch(() => props.device?.id, reset);
onUnmounted(reset);

const ERRORS: Record<string, string> = {
  PIN_NOT_CONFIRMED: 'notConfirmed',
  DEVICE_NOT_CONNECTED: 'offline',
  CERTIFICATE_MISMATCH: 'certificateMismatch',
  CERTIFICATE_NOT_LIMITED: 'certificateNotLimited',
  CERTIFICATE_UNREACHABLE: 'certificateUnreachable',
};
const run = async (task: (deviceId: string) => Promise<void>) => {
  const deviceId = props.device?.id;
  if (!deviceId) return;
  busy.value = true;
  error.value = '';
  try {
    await task(deviceId);
  } catch (err: unknown) {
    error.value = k(ERRORS[apiErrorCode(err) ?? ''] ?? 'failed');
  } finally {
    busy.value = false;
    asking.value = null;
  }
};

const createPin = () =>
  run(async (deviceId) => {
    pin.value = '';
    const made = await bb.createControlPin(deviceId);
    // The dialog was closed, or shows another box: the PIN is not shown.
    if (!open.value || props.device?.id !== deviceId) return;
    pin.value = made.pin;
    emit('changed');
  });
const removePin = () =>
  run(async (deviceId) => {
    await bb.removeControlPin(deviceId);
    pin.value = '';
    emit('changed');
  });
const downloadCertificate = () =>
  run(async (deviceId) => {
    const url = URL.createObjectURL(await bb.getControlCertificate(deviceId));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'broadcast-box.crt';
    link.click();
    URL.revokeObjectURL(url);
  });
</script>

<template>
  <UModal
    v-model:open="open"
    :title="k('title')"
    :description="device?.name ?? ''"
  >
    <template #body>
      <div class="space-y-4" data-testid="control-page">
        <p class="text-sm text-muted">{{ k('help') }}</p>

        <UAlert
          v-if="!connected"
          :title="k('offline')"
          color="warning"
          variant="subtle"
          icon="i-lucide-wifi-off"
          data-testid="control-offline"
        />
        <UAlert
          v-if="control?.error"
          :title="k('pageError')"
          :description="control.error"
          color="error"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          data-testid="control-error"
        />

        <div
          v-if="pin"
          class="rounded-lg border p-4 text-center space-y-2"
          role="status"
          data-testid="control-pin"
        >
          <p class="text-sm">{{ k('newPin') }}</p>
          <p class="text-3xl font-mono tracking-widest">{{ pin }}</p>
          <p class="text-sm font-semibold">{{ k('onlyOnce') }}</p>
        </div>

        <p
          v-if="notRunning"
          class="text-sm text-error"
          data-testid="control-not-running"
        >
          {{ k('notRunning') }}
        </p>
        <template v-if="control?.running">
          <div v-if="urls.length > 0">
            <p class="text-sm font-medium">{{ k('address') }}</p>
            <p v-for="url in urls" :key="url">
              <a
                :href="url"
                target="_blank"
                rel="noopener noreferrer"
                class="underline"
                data-testid="control-address"
                >{{ url }}</a
              >
            </p>
          </div>
          <div v-if="fingerprint" class="space-y-2">
            <p class="text-sm font-medium">{{ k('fingerprint') }}</p>
            <p
              class="text-xs font-mono break-all"
              data-testid="control-fingerprint"
            >
              {{ fingerprint }}
            </p>
            <p class="text-sm text-muted">{{ k('certificateHelp') }}</p>
            <UButton
              v-if="connected"
              size="sm"
              color="neutral"
              variant="soft"
              icon="i-lucide-download"
              :loading="busy"
              data-testid="control-certificate"
              @click="downloadCertificate"
            >
              {{ k('certificate') }}
            </UButton>
          </div>
        </template>
        <p
          v-else-if="connected && !pin && !control?.enabled"
          class="text-sm"
          data-testid="control-off"
        >
          {{ k('noPin') }}
        </p>

        <p class="text-sm" data-testid="control-advice">{{ k('advice') }}</p>

        <UAlert
          v-if="error"
          :title="error"
          color="error"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          role="alert"
          data-testid="control-failed"
        />

        <div v-if="asking" class="space-y-2" data-testid="control-confirm">
          <p class="text-sm">
            {{ k(asking === 'replace' ? 'confirmReplace' : 'confirmRemove') }}
          </p>
          <div class="flex justify-end gap-2">
            <UButton color="neutral" variant="ghost" @click="asking = null">
              {{ t('common.cancel') }}
            </UButton>
            <UButton
              color="error"
              :loading="busy"
              data-testid="control-confirm-yes"
              @click="asking === 'replace' ? createPin() : removePin()"
            >
              {{ k(asking) }}
            </UButton>
          </div>
        </div>
        <div v-else-if="connected" class="flex justify-end gap-2">
          <template v-if="control?.enabled || pin">
            <UButton
              color="neutral"
              variant="soft"
              :disabled="busy"
              data-testid="control-remove"
              @click="asking = 'remove'"
            >
              {{ k('remove') }}
            </UButton>
            <UButton
              color="primary"
              :disabled="busy"
              data-testid="control-replace"
              @click="asking = 'replace'"
            >
              {{ k('replace') }}
            </UButton>
          </template>
          <UButton
            v-else
            color="primary"
            :loading="busy"
            data-testid="control-create"
            @click="createPin"
          >
            {{ k('create') }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
