<script setup lang="ts">
import { useMediaQuery } from '@vueuse/core';
import { extractErrorMessage, type ApiResponse } from '~/utils/api-response';
import { errorMessage } from '~/utils/errors';

interface StatusHistoryEntry {
  status: string;
  user?: string;
  date?: string;
}

interface Props {
  recordId: string;
  currentStatus: string;
  userCanChangeStatus?: boolean;
  statusHistory?: StatusHistoryEntry[];
}

const props = defineProps<Props>();
const { t } = useI18n();
const emit = defineEmits<{
  changed: [{ newStatus: string; record?: Record<string, unknown> }];
}>();

interface StatusOption {
  label: string;
  value: string;
  icon?: string;
  description?: string;
}

interface TimelineItem {
  value: string;
  title: string;
  icon?: string;
  description?: string;
  status: string;
  isCurrent: boolean;
  isTransition: boolean;
  color: 'primary' | 'neutral';
}

const { getStatusColor, getStatusLabel, getStatusIcon, formatDate } =
  useRecordUtils();
const isDesktop = useMediaQuery('(min-width: 1024px)');

const timelineOrientation = computed(() =>
  isDesktop.value ? 'horizontal' : 'vertical'
);
const {
  recordStatusOptions,
  fetchRecordStatuses,
  loading: statusesLoading,
  error: statusesError,
} = useRecordStatuses();

const pendingStatus = ref<string | null>(null);
const showConfirm = ref(false);
const saving = ref(false);
const inlineError = ref<string | null>(null);

// The timeline hands back the entries it was given, typed as its own item.
const entryOf = (item: unknown) => item as TimelineItem;

const timelineEntries = computed<TimelineItem[]>(() => {
  const historyEntries = Array.isArray(props.statusHistory)
    ? props.statusHistory
    : [];
  const historyMap = new Map<string, StatusHistoryEntry>();
  historyEntries.forEach((entry) => {
    if (entry?.status) {
      historyMap.set(entry.status, entry);
    }
  });

  const options = recordStatusOptions() as StatusOption[];
  const availableSet = new Set(
    (availableTargets.value as StatusOption[]).map((opt) => opt.value)
  );

  const items = options.map<TimelineItem>((opt) => {
    const history = historyMap.get(opt.value);
    const formattedDate = history?.date ? formatDate(history.date) : undefined;
    const details = [formattedDate, history?.user].filter(Boolean).join(' · ');
    const isCurrent = opt.value === props.currentStatus;

    return {
      value: opt.value as string,
      title: getStatusLabel(opt.value),
      icon: getStatusIcon(opt.value),
      description: details || undefined,
      status: opt.value as string,
      isCurrent,
      isTransition: availableSet.has(opt.value),
      color: isCurrent ? 'primary' : 'neutral',
    };
  });

  const seen = new Set(items.map((item) => item.status));
  historyEntries.forEach((entry) => {
    if (entry?.status && !seen.has(entry.status)) {
      const formattedDate = entry.date ? formatDate(entry.date) : undefined;
      const details = [formattedDate, entry.user].filter(Boolean).join(' · ');
      items.push({
        value: entry.status,
        title: getStatusLabel(entry.status),
        icon: getStatusIcon(entry.status),
        description: details || undefined,
        status: entry.status,
        isCurrent: entry.status === props.currentStatus,
        isTransition: availableSet.has(entry.status),
        color: entry.status === props.currentStatus ? 'primary' : 'neutral',
      });
    }
  });

  return items;
});

onMounted(async () => {
  if (!props.userCanChangeStatus) {
    return;
  }

  try {
    await fetchRecordStatuses();
    try {
      const { $civicApi } = useNuxtApp();
      const res = (await $civicApi(
        `/api/v1/records/${props.recordId}/transitions`
      )) as ApiResponse;
      if (res?.success && res?.data?.transitions) {
        allowedTargets.value = res.data.transitions as string[];
      }
    } catch {
      // Ignore; will fall back to status list
    }
  } catch {
    // handled via statusesError
  }
});

// Allowed transitions fetched from API, fall back to system status transitions if API call fails
const allowedTargets = ref<string[] | null>(null);

const availableTargets = computed<StatusOption[]>(() => {
  const options = recordStatusOptions() as StatusOption[];
  const base = options.filter((opt) => opt.value !== props.currentStatus);
  if (Array.isArray(allowedTargets.value) && allowedTargets.value.length > 0) {
    return base.filter((opt) => allowedTargets.value!.includes(opt.value));
  }
  return base;
});

// Only show component if user has permission to change status
const shouldShowComponent = computed(() => true);

// Show different content based on permission
const showStatusTransitions = computed(() => {
  return props.userCanChangeStatus === true;
});

const openConfirm = (status: string) => {
  inlineError.value = null;
  pendingStatus.value = status;
  showConfirm.value = true;
};

const confirmChange = async () => {
  if (!pendingStatus.value) return;
  saving.value = true;
  inlineError.value = null;
  try {
    const { $civicApi } = useNuxtApp();
    const response = (await $civicApi(
      `/api/v1/records/${props.recordId}/status`,
      {
        method: 'POST',
        body: {
          status: pendingStatus.value,
        },
      }
    )) as ApiResponse;

    if (response && response.success) {
      emit('changed', {
        newStatus: pendingStatus.value,
        record: response.data?.record,
      });
      showConfirm.value = false;
      pendingStatus.value = null;
    } else {
      inlineError.value =
        extractErrorMessage(response) || t('statusChange.failed');
    }
  } catch (err: unknown) {
    inlineError.value = errorMessage(err, t('statusChange.failed'));
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <div v-if="shouldShowComponent" class="space-y-4">
    <UTimeline
      v-if="timelineEntries.length > 0"
      :orientation="timelineOrientation"
      color="neutral"
      size="sm"
      :items="timelineEntries as never"
      :default-value="currentStatus"
      class="mt-2"
    >
      <!-- The timeline has no default slot; `wrapper` is its per-item content. -->
      <template #wrapper="{ item: raw }">
        <div
          v-for="item in [entryOf(raw)]"
          :key="item.status"
          class="flex flex-col gap-1 w-full max-w-xs lg:max-w-sm"
        >
          <div class="flex items-center justify-between">
            <span
              :class="[
                'text-sm font-medium',
                item.isCurrent
                  ? 'text-primary-600'
                  : 'text-gray-800 dark:text-gray-100',
              ]"
            >
              {{ item.title }}
            </span>
            <UBadge
              v-if="item.isCurrent"
              color="primary"
              variant="soft"
              size="xs"
            >
              {{ t('statusChange.current') }}
            </UBadge>
          </div>
          <div
            v-if="item.description"
            class="text-xs text-gray-500 dark:text-gray-400"
          >
            {{ item.description }}
          </div>
          <div v-else class="text-xs text-gray-400">—</div>
          <div
            v-if="item.isTransition"
            class="mt-2 rounded-lg border border-dashed border-gray-300 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/40 p-2"
            :data-test="`transition-${item.status}`"
          >
            <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">
              {{
                t('statusChange.transitionTo', {
                  status: getStatusLabel(item.status),
                })
              }}
              <span v-if="!showStatusTransitions">{{
                t('statusChange.permissionRequired')
              }}</span>
            </p>
            <UButton
              :data-test="`transition-button-${item.status}`"
              size="xs"
              :color="
                getStatusColor(item.status) as 'error' | 'primary' | 'neutral'
              "
              :icon="getStatusIcon(item.status)"
              variant="outline"
              :disabled="!showStatusTransitions"
              @click="openConfirm(item.status)"
            >
              {{ t('statusChange.change') }}
            </UButton>
          </div>
        </div>
      </template>
    </UTimeline>

    <UAlert
      v-if="statusesError"
      color="error"
      variant="soft"
      :title="statusesError"
      icon="i-lucide-alert-circle"
    />
    <UAlert
      v-if="inlineError"
      color="error"
      variant="soft"
      :title="inlineError"
      icon="i-lucide-alert-triangle"
    />

    <div
      v-if="statusesLoading"
      class="text-sm text-gray-500 flex items-center gap-2"
    >
      <UIcon name="i-lucide-loader-2" class="w-4 h-4 animate-spin" />
      {{ t('statusChange.loadingStatuses') }}
    </div>
    <div
      v-else-if="!showStatusTransitions"
      data-test="no-permission"
      class="text-sm text-gray-500"
    >
      {{ t('statusChange.noPermission') }}
    </div>

    <UModal
      v-model:open="showConfirm"
      :title="t('statusChange.confirmTitle')"
      :description="t('statusChange.confirmDescription')"
    >
      <template #body>
        <div class="space-y-4">
          <p class="text-gray-700 dark:text-gray-300">
            {{ t('statusChange.changeTo') }}
            <strong>{{ getStatusLabel(pendingStatus || '') }}</strong
            >{{ t('statusChange.questionMark') }}
          </p>

          <div
            class="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4"
          >
            <div class="flex items-start space-x-3">
              <UIcon
                name="i-lucide-info"
                class="w-5 h-5 text-blue-600 mt-0.5"
              />
              <div class="text-sm text-blue-700 dark:text-blue-300">
                <p class="font-medium">
                  {{ t('statusChange.validationTitle') }}
                </p>
                <ul class="mt-1 space-y-1">
                  <li>• {{ t('statusChange.validationRules') }}</li>
                  <li>• {{ t('statusChange.validationLogged') }}</li>
                  <li>• {{ t('statusChange.validationHistory') }}</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      </template>

      <template #footer="{ close }">
        <div class="flex justify-end space-x-3">
          <UButton color="neutral" variant="outline" @click="close">
            {{ t('common.cancel') }}
          </UButton>
          <UButton :loading="saving" color="primary" @click="confirmChange">
            {{ t('statusChange.confirm') }}
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
