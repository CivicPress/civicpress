<script setup lang="ts">
import { computed, ref } from 'vue';
import SystemFooter from '~/components/SystemFooter.vue';
import RecordHeaderInfo from './_components/RecordHeaderInfo.vue';
import RecordContentBody from './_components/RecordContentBody.vue';
import RecordDetailAccordion from './_components/RecordDetailAccordion.vue';
import ClosedPeriods from './_components/ClosedPeriods.vue';
import TranscriptViewer from './_components/TranscriptViewer.vue';
import LiveSessionPanel from './_components/LiveSessionPanel.vue';
import StartRecordingAction from '~/components/broadcast-box/StartRecordingAction.vue';
import { useRecordDetail } from '~/composables/useRecordDetail';
import { useSessionProcessingRefresh } from '~/composables/useSessionProcessingRefresh';

// Route parameters
const route = useRoute();
const type = route.params.type as string;
const id = route.params.id as string;

// i18n
const { t } = useI18n();

// Template ref to markdown container (forwarded into composable so it can
// rewrite links / handle clicks against the rendered DOM).
const contentBodyRef = ref<InstanceType<typeof RecordContentBody> | null>(null);
const markdownContainer = computed<HTMLElement | null>(
  () => contentBodyRef.value?.markdownContainer ?? null
);

// State + handlers extracted to composable in Phase 2d (W2-T17 decomposition).
const {
  record,
  loading,
  error,
  authStore,
  renderedContent,
  statusDisplay,
  statusHistory,
  canEditRecords,
  recordName,
  breadcrumbItems,
  detailAccordionItems,
  additionalMetadata,
  formatDate,
  getTypeIcon,
  getTypeLabel,
  getMetadataFieldLabel,
  fetchRecord,
  goBack,
  handleStatusChanged,
  handleContentClick,
  downloadFile,
} = useRecordDetail({
  type,
  id,
  markdownContainer,
  t,
});

// BroadcastBox session media: the transcript artifact URL + its verification label
// (top-level frontmatter on a `session` record: `media.transcript`, `transcript_status`).
type SessionMediaMetadata = {
  media?: { transcript?: string };
  capture?: { gaps?: unknown };
  transcript_status?: string;
};
const sessionMetadata = computed(
  () => record.value?.metadata as SessionMediaMetadata | undefined
);
// A recording's video and transcript arrive minutes after it stops: keep the
// open page current instead of leaving "No attachments" until a reload.
const sessionWaitingFor =
  type === 'session'
    ? useSessionProcessingRefresh(
        computed(() => record.value?.metadata),
        () => fetchRecord({ silent: true })
      ).waitingFor
    : ref(null);
const transcriptSrc = computed(() => sessionMetadata.value?.media?.transcript);
const transcriptStatus = computed(
  () => sessionMetadata.value?.transcript_status
);
// A recording started from this page: remount the live controls so they
// pick it up, and re-read the record (a draft now has its record row).
const liveKey = ref(0);
const onRecordingStarted = () => {
  liveKey.value += 1;
  fetchRecord({ silent: true });
};
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar>
        <template #title>
          <!-- A title can be long: one that does not fit ends with "…"
               instead of being cut off against the buttons. -->
          <h1 class="text-2xl font-semibold truncate">
            {{ recordName }}
          </h1>
        </template>
        <template #description>
          {{
            record?.title
              ? t('records.viewRecordDetails', { title: record.title })
              : t('records.viewRecordDetailsDefault')
          }}
        </template>
        <template #right>
          <HeaderActions
            :actions="[
              {
                label: t('records.viewRaw'),
                icon: 'i-lucide-code',
                to: `/records/${type}/${id}/raw`,
                color: 'neutral',
                // Not on the not-found page: it would lead to the same answer.
                show: !error,
                disabled: loading || !record,
              },
              {
                label: t('records.editRecord'),
                icon: 'i-lucide-edit',
                to: `/records/${type}/${id}/edit`,
                color: 'primary',
                show: canEditRecords,
                disabled: loading || !record,
              },
            ]"
          />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <!-- The last item is the record's title, which can be long. The
           breadcrumb shrinks all its items alike, which left "H… › A… › B…"
           before a long title: the title takes the room the links leave
           instead (a quarter of the row at least), and is the one cut
           short. -->
      <UBreadcrumb
        :items="breadcrumbItems"
        :ui="{ item: 'last:flex-1 last:min-w-1/4' }"
      />

      <!-- Loading State -->
      <div v-if="loading" class="flex justify-center items-center h-64">
        <div class="text-center">
          <UIcon
            name="i-lucide-loader-2"
            class="w-8 h-8 animate-spin text-gray-400 mx-auto mb-4"
          />
          <p class="text-gray-600">{{ t('records.raw.loading') }}</p>
        </div>
      </div>

      <!-- Error State -->
      <UAlert
        v-else-if="error"
        color="error"
        variant="soft"
        :title="error"
        icon="i-lucide-alert-circle"
        class="mb-4"
      >
        <template #footer>
          <UButton color="error" variant="soft" @click="fetchRecord">
            Try Again
          </UButton>
        </template>
      </UAlert>

      <!-- Record Content -->
      <div v-else-if="record" class="space-y-6">
        <RecordHeaderInfo
          :record="record"
          :status-display="statusDisplay"
          :format-date="formatDate"
          :get-type-icon="getTypeIcon"
          :get-type-label="getTypeLabel"
          :get-metadata-field-label="getMetadataFieldLabel"
        />

        <!-- BroadcastBox: record this session, when it has no recording yet -->
        <StartRecordingAction
          v-if="type === 'session'"
          :record="record"
          @started="onRecordingStarted"
        />

        <!-- BroadcastBox: live controls while this session is being recorded -->
        <LiveSessionPanel
          v-if="type === 'session'"
          :key="liveKey"
          :record-id="id"
          @ended="fetchRecord"
        />

        <!-- Between the end of a recording and its video / transcript
             arriving, say so: the attachments list below is still empty. -->
        <UAlert
          v-if="sessionWaitingFor"
          data-testid="session-processing"
          color="info"
          variant="soft"
          icon="i-lucide-loader-2"
          :ui="{ icon: 'animate-spin' }"
          :title="
            sessionWaitingFor === 'video'
              ? t('settings.broadcastBox.live.processingVideo')
              : t('settings.broadcastBox.live.processingTranscript')
          "
          :description="t('settings.broadcastBox.live.processingHelp')"
        />

        <RecordContentBody
          ref="contentBodyRef"
          :content="record.content"
          :rendered-content="renderedContent"
          @content-click="handleContentClick"
        />

        <ClosedPeriods
          v-if="type === 'session'"
          :gaps="sessionMetadata?.capture?.gaps"
        />

        <TranscriptViewer
          v-if="transcriptSrc"
          :src="transcriptSrc"
          :status="transcriptStatus"
        />

        <RecordDetailAccordion
          :record="record"
          :items="detailAccordionItems"
          :status-history="statusHistory"
          :additional-metadata="additionalMetadata"
          :can-change-status="authStore.hasPermission('records:status')"
          :get-metadata-field-label="getMetadataFieldLabel"
          @download="downloadFile"
          @status-changed="handleStatusChanged"
        />

        <SystemFooter v-if="record" />
      </div>

      <!-- No Record Found -->
      <div v-else class="flex justify-center items-center h-64">
        <div class="text-center">
          <UIcon
            name="i-lucide-file-x"
            class="w-12 h-12 text-gray-400 mx-auto mb-4"
          />
          <h3 class="text-lg font-medium mb-2">
            {{ t('messages.recordNotFound') }}
          </h3>
          <p class="text-gray-600 dark:text-gray-400 mb-4">
            {{ t('messages.recordNotFoundHelp') }}
          </p>
          <UButton color="primary" variant="soft" @click="goBack">
            Back to Records
          </UButton>
        </div>
      </div>
    </template>
  </UDashboardPanel>
</template>
