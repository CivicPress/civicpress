<script setup lang="ts">
// Says which chosen camera or microphone is not connected, before a meeting
// finds out. Shows nothing when all are, or when the appliance did not say.
import {
  sourceNameOf,
  type BroadcastDevice,
} from '~/composables/useBroadcastBox';

const props = defineProps<{
  device: BroadcastDevice | null | undefined;
  /** Offer the way to the camera and microphone choice. */
  canChange?: boolean;
}>();
const emit = defineEmits<{ change: [] }>();
const { t } = useI18n();

const lines = computed(() =>
  (props.device?.sourceReadiness?.missing ?? []).map((m) => {
    const what =
      m.kind === 'audio' ? 'microphone' : m.role === 'pip' ? 'inset' : 'camera';
    return {
      key: `${m.kind}-${m.role ?? ''}-${m.configured}`,
      text: t(`settings.broadcastBox.missingSources.${what}`, {
        name: sourceNameOf(props.device, m.kind, m.configured),
      }),
    };
  })
);
</script>

<template>
  <UAlert
    v-if="lines.length > 0"
    color="warning"
    variant="subtle"
    icon="i-lucide-unplug"
    data-testid="missing-sources"
    :title="t('settings.broadcastBox.missingSources.title')"
  >
    <template #description>
      <p v-for="line in lines" :key="line.key">{{ line.text }}</p>
      <UButton
        v-if="canChange"
        class="mt-2"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-video"
        data-testid="missing-sources-change"
        @click="emit('change')"
      >
        {{ t('settings.broadcastBox.missingSources.change') }}
      </UButton>
    </template>
  </UAlert>
</template>
