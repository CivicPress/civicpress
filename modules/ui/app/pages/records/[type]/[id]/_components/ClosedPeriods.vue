<script setup lang="ts">
// The closed parts of a meeting, so that the video and the transcript do not
// jump without an explanation. Public with the record, in the town's time.
import { getFieldValue, type LegacyOrMeta } from '~/utils/config';

interface ClosedGap {
  wall_start: string;
  wall_end: string;
  reason: string;
  recorded: boolean;
}
const props = defineProps<{
  /** `metadata.capture.gaps` of the record. */
  gaps: unknown;
}>();

const { t, locale } = useI18n();
const periods = computed(() =>
  (Array.isArray(props.gaps) ? (props.gaps as ClosedGap[]) : []).filter(
    (g) =>
      g?.reason === 'closed' &&
      !Number.isNaN(Date.parse(g.wall_start)) &&
      !Number.isNaN(Date.parse(g.wall_end))
  )
);

// Null until asked: a time in the wrong zone must not flash by.
const timeZone = ref<string | undefined | null>(null);
let asked = false;
watch(
  () => periods.value.length > 0,
  async (any) => {
    if (!any || asked) return;
    asked = true;
    let zone: string | undefined;
    try {
      const res = (await useNuxtApp().$civicApi('/api/v1/info', {
        suppressErrorToast: true,
      })) as {
        data?: { organization?: { timezone?: LegacyOrMeta<string> } };
      };
      zone = getFieldValue(res?.data?.organization?.timezone);
      new Intl.DateTimeFormat('en', { timeZone: zone });
    } catch {
      zone = undefined; // unknown or not valid: the reader's own
    }
    timeZone.value = zone;
  },
  { immediate: true }
);

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(locale.value === 'fr' ? 'fr-CA' : 'en-CA', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timeZone.value ?? undefined,
  });
</script>

<template>
  <ul
    v-if="periods.length > 0 && timeZone !== null"
    class="space-y-1 text-sm"
    data-testid="closed-periods"
  >
    <li
      v-for="g in periods"
      :key="g.wall_start"
      class="flex items-center gap-2"
    >
      <UIcon name="i-lucide-eye-off" class="w-4 h-4 shrink-0" />
      <span>{{
        t(
          g.recorded
            ? 'records.closedPeriods.private'
            : 'records.closedPeriods.notRecorded',
          { from: clock(g.wall_start), to: clock(g.wall_end) }
        )
      }}</span>
    </li>
  </ul>
</template>
