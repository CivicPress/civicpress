<script setup lang="ts">
// A recording, or the return to public of a closed session, was refused
// because a chosen camera or microphone is not connected: name it, and offer
// the connected ones for this recording only.
import {
  cleanSourceName,
  sourceNameOf,
  type BroadcastDevice,
  type SourceMissing,
  type SourceOverride,
} from '~/composables/useBroadcastBox';

const props = defineProps<{
  refusal: SourceMissing;
  device: BroadcastDevice | null | undefined;
  busy?: boolean;
  /** The replacements the refused try already used; they still count. */
  previous?: SourceOverride;
  /** It was a return to public: the session is still closed. */
  returning?: boolean;
}>();
const emit = defineEmits<{ start: [override: SourceOverride] }>();
const { t } = useI18n();
const k = (key: string, params: Record<string, unknown> = {}) =>
  t(`settings.broadcastBox.startRefused.${key}`, params);

const choice = ref<SourceOverride>({});
// One entry per kind: a layout can miss two cameras, one replaces both.
const kinds = computed(() =>
  (['video', 'audio'] as const)
    .map((kind) => ({
      kind,
      names: props.refusal.missing
        .filter((m) => m.kind === kind)
        .map((m) => sourceNameOf(props.device, kind, m.configured)),
      options: props.refusal.available[kind]
        // The picture-in-picture layout is what just failed.
        .filter((s) => s.identifier !== 'pip')
        .map((s) => ({ value: s.identifier, label: cleanSourceName(s) })),
    }))
    .filter((entry) => entry.names.length > 0)
);
const title = computed(() =>
  props.returning
    ? t('settings.broadcastBox.live.returnMissing', {
        name: kinds.value.flatMap((entry) => entry.names).join(', '),
      })
    : k('title')
);
const replaceable = computed(() =>
  kinds.value.every((entry) => entry.options.length > 0)
);
watch(
  kinds,
  (list) => {
    choice.value = Object.fromEntries(
      list.map((entry) => [entry.kind, entry.options[0]?.value])
    );
  },
  { immediate: true }
);
</script>

<template>
  <UAlert
    color="error"
    variant="subtle"
    icon="i-lucide-unplug"
    data-testid="start-refused"
    :title="title"
  >
    <template #description>
      <div class="space-y-3">
        <div v-for="entry in kinds" :key="entry.kind" class="space-y-1">
          <p v-if="!returning">
            {{ k(`${entry.kind}Missing`, { name: entry.names.join(', ') }) }}
          </p>
          <p
            v-if="entry.options.length === 0"
            :data-testid="`start-refused-no-${entry.kind}`"
          >
            {{ k(`${entry.kind}None`) }}
          </p>
          <UFormField
            v-else-if="replaceable"
            :label="k(`${entry.kind}Instead`)"
          >
            <USelectMenu
              v-model="choice[entry.kind]"
              :items="entry.options"
              value-key="value"
              class="w-full"
              :data-testid="`start-refused-${entry.kind}`"
            />
          </UFormField>
        </div>
        <template v-if="replaceable">
          <p>{{ k('once') }}</p>
          <UButton
            color="primary"
            :loading="busy"
            data-testid="start-refused-start"
            @click="emit('start', { ...previous, ...choice })"
          >
            {{
              returning
                ? t('settings.broadcastBox.live.resumePublic')
                : k('start')
            }}
          </UButton>
        </template>
        <p v-else>{{ k('connect') }}</p>
      </div>
    </template>
  </UAlert>
</template>
