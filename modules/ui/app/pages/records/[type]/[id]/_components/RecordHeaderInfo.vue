<script setup lang="ts">
import type { CivicRecord } from '~/stores/records';
import { useAuthStore } from '~/stores/auth';
import {
  LAST_UPDATED_LABEL_KEY,
  formatRecordDate,
  recordDates,
} from '~/utils/record-dates';

interface Props {
  record: CivicRecord;
  statusDisplay: string;
  formatDate: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    input: any,
    options?: Intl.DateTimeFormatOptions
  ) => string;
  getTypeIcon: (type: string) => string;
  /** Translated name of a record type; the raw type key is shown without it. */
  getTypeLabel?: (type: string) => string;
  /**
   * Name of a metadata field, as the Additional Information panel shows it;
   * the field's key, made readable, is shown without it.
   */
  getMetadataFieldLabel?: (key: string) => string;
}

const props = defineProps<Props>();

const { t } = useI18n();
const authStore = useAuthStore();

// Every date the record has, each under its name. The last update carries
// the label, and the value, the record list shows for this record.
const dates = computed(() =>
  recordDates(props.record).map(({ key, value }) => ({
    key,
    label:
      key === 'updated_at'
        ? t(LAST_UPDATED_LABEL_KEY)
        : (props.getMetadataFieldLabel?.(key) ??
          key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ')),
    text: formatRecordDate(value, props.formatDate),
  }))
);
</script>

<template>
  <div
    class="rounded-lg border border-gray-200 dark:border-gray-800 p-6 space-y-4"
  >
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-gray-600 dark:text-gray-400"
    >
      <span class="font-medium text-gray-800 dark:text-gray-100">
        {{ t('records.raw.recordId') }}{{ t('common.colon') }}
        <code
          class="ml-1 bg-gray-100 dark:bg-gray-800 px-2 py-1 rounded text-xs tracking-tight"
          >{{ record.id }}</code
        >
      </span>
      <span class="inline-flex items-center gap-2">
        <UIcon :name="getTypeIcon(record.type)" class="w-4 h-4 text-gray-500" />
        <span class="uppercase tracking-wide" data-testid="record-type">{{
          props.getTypeLabel?.(record.type) || record.type
        }}</span>
      </span>
      <span v-if="record.author" class="inline-flex items-center gap-2">
        <UIcon name="i-lucide-user" class="w-4 h-4 text-gray-500" />
        {{ record.author }}
      </span>
      <span
        class="inline-flex items-center gap-2 rounded-full px-2 py-1 text-xs font-semibold text-green-700 ring-1 ring-inset ring-green-200 dark:text-green-200 dark:ring-green-800"
      >
        <UIcon name="i-lucide-badge-check" class="w-4 h-4" />
        {{ statusDisplay }}
      </span>
      <UBadge
        v-if="
          authStore.hasPermission('records:edit') &&
          record.hasUnpublishedChanges
        "
        size="xs"
        color="error"
        variant="soft"
        class="flex items-center gap-1 text-sm text-gray-500 dark:text-gray-300"
      >
        <UIcon name="i-lucide-file-edit" class="w-3 h-3" />
        {{ t('records.unpublishedChanges') }}
      </UBadge>
    </div>

    <dl
      v-if="dates.length > 0"
      data-testid="record-dates"
      class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-gray-600 dark:text-gray-400"
    >
      <div
        v-for="date in dates"
        :key="date.key"
        :data-testid="`record-date-${date.key}`"
        class="inline-flex items-center gap-1"
      >
        <dt class="font-medium">{{ date.label }}{{ t('common.colon') }}</dt>
        <dd>{{ date.text }}</dd>
      </div>
    </dl>

    <div
      v-if="record.metadata?.tags && record.metadata.tags.length > 0"
      class="flex flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-400"
    >
      <span class="font-medium"
        >{{ t('common.tags') }}{{ t('common.colon') }}</span
      >
      <div class="flex flex-wrap gap-2">
        <UBadge
          v-for="tag in record.metadata.tags"
          :key="tag"
          color="primary"
          variant="soft"
          size="sm"
        >
          {{ tag }}
        </UBadge>
      </div>
    </div>
  </div>
</template>
