<script setup lang="ts">
import MediaPlayer from '@/components/storage/MediaPlayer.vue';
import { isPlayableMedia, inferMediaMime } from '@/utils/media-preview';
import { useBroadcastBox } from '~/composables/useBroadcastBox';

interface AttachedFile {
  id: string;
  path: string;
  original_name: string;
  description?: string;
  category?: string | { label: string };
}

interface Props {
  attachedFiles?: AttachedFile[];
  /** The session record's capture block (broadcast-box), when present. */
  capture?: {
    av_file?: string;
    public_file?: string | null;
    redaction_status?: string;
    redaction_hold_reason?: string | null;
    redaction_last_error?: string | null;
    /** Set when the device's segments changed after the public version was made. */
    manifest_changed_after_redaction_at?: string | null;
  };
  /** The record id, for the staff Retry / Publish controls. */
  recordId?: string;
  /** The record's transcript_status; empty while it has no transcript. */
  transcriptStatus?: string | null;
}

const props = defineProps<Props>();

defineEmits<{
  download: [fileId: string, fileName: string];
}>();

const { t } = useI18n();

// Set after a staff Retry / Publish: the recording is back in processing.
const requeued = ref(false);
const redactionStatus = computed(() =>
  requeued.value ? 'pending' : (props.capture?.redaction_status ?? '')
);
const awaitingPublic = computed(
  () => Boolean(props.capture?.av_file) && !props.capture?.public_file
);

// FA-BB-002 G: a captured recording exists but its verified public variant has
// not been published yet — tell the visitor what is happening instead of
// showing nothing. Three different situations, three different messages:
//  - pending: it is being prepared;
//  - awaiting_visibility: held for review (staff must confirm which parts
//    of the meeting are public);
//  - needs_attention: preparing it failed; staff have been told.
const recordingNotice = computed<'processing' | 'held' | 'problem' | null>(
  () => {
    if (!awaitingPublic.value) return null;
    switch (redactionStatus.value) {
      case 'pending':
        return 'processing';
      case 'awaiting_visibility':
        return 'held';
      case 'needs_attention':
        return 'problem';
      default:
        return null;
    }
  }
);
const recordingProcessing = computed(() => recordingNotice.value !== null);
const noticeTitle = computed(() =>
  recordingNotice.value === 'held'
    ? t('records.attachments.recordingHeldTitle')
    : recordingNotice.value === 'problem'
      ? t('records.attachments.recordingProblemTitle')
      : t('records.attachments.recordingProcessingTitle')
);
const noticeDesc = computed(() =>
  recordingNotice.value === 'held'
    ? t('records.attachments.recordingHeldDesc')
    : recordingNotice.value === 'problem'
      ? t('records.attachments.recordingProblemDesc')
      : t('records.attachments.recordingProcessingDesc')
);

// Staff with storage:manage can put a held recording back on its way.
const authStore = useAuthStore();
const canOverride = computed(
  () =>
    Boolean(props.recordId) &&
    (recordingNotice.value === 'held' || recordingNotice.value === 'problem') &&
    authStore.hasPermission('storage:manage')
);
const holdReasonText = computed(() =>
  props.capture?.redaction_hold_reason === 'attempts_exhausted' ||
  redactionStatus.value === 'needs_attention'
    ? t('records.attachments.staff.holdAttempts')
    : t('records.attachments.staff.holdVisibility')
);
const overrideBusy = ref<'retry' | 'publish_public' | null>(null);
const overrideError = ref('');
const publishConfirmOpen = ref(false);
const bb = useBroadcastBox();
const runOverride = async (action: 'retry' | 'publish_public') => {
  if (!props.recordId || overrideBusy.value) return;
  overrideBusy.value = action;
  overrideError.value = '';
  try {
    await bb.overrideRedaction(props.recordId, action);
    publishConfirmOpen.value = false;
    requeued.value = true;
  } catch (err: unknown) {
    overrideError.value =
      (err as { message?: string })?.message ||
      t('records.attachments.staff.failed');
  } finally {
    overrideBusy.value = null;
  }
};

// P1-D: the device sent different segments after the public version was
// made. The published file was NOT changed; staff can have it made again
// (the override Retry; the re-run replaces the published variant).
const canManageMedia = computed(
  () => Boolean(props.recordId) && authStore.hasPermission('storage:manage')
);
const manifestChanged = computed(
  () =>
    canManageMedia.value &&
    !requeued.value &&
    props.capture?.redaction_status === 'complete' &&
    Boolean(props.capture?.manifest_changed_after_redaction_at)
);
const reproduceConfirmOpen = ref(false);
const reproduce = async () => {
  await runOverride('retry');
  if (!overrideError.value) reproduceConfirmOpen.value = false;
};

// P1-C: a transcription that ran out of automatic attempts. Its state lives
// in the media-job queue, so it is asked for only by staff, only when the
// recording is published (or redaction is off) and has no transcript yet.
const transcriptNeedsAttention = ref(false);
const transcriptBusy = ref(false);
const transcriptRequeued = ref(false);
const transcriptError = ref('');
const shouldCheckTranscript = computed(
  () =>
    canManageMedia.value &&
    Boolean(props.capture?.av_file) &&
    !props.transcriptStatus &&
    (props.capture?.redaction_status === 'complete' ||
      !props.capture?.redaction_status)
);
watch(
  () => [shouldCheckTranscript.value, props.recordId] as const,
  async ([check, recordId]) => {
    transcriptNeedsAttention.value = false;
    if (!check || !recordId) return;
    const jobs = await bb.getMediaJobs(recordId);
    transcriptNeedsAttention.value = jobs.some(
      (j) => j.kind === 'transcription' && j.state === 'needs_attention'
    );
  },
  { immediate: true }
);
const retryTranscript = async () => {
  if (!props.recordId || transcriptBusy.value) return;
  transcriptBusy.value = true;
  transcriptError.value = '';
  try {
    await bb.retryTranscription(props.recordId);
    transcriptNeedsAttention.value = false;
    transcriptRequeued.value = true;
  } catch (err: unknown) {
    transcriptError.value =
      (err as { message?: string })?.message ||
      t('records.attachments.staff.failed');
  } finally {
    transcriptBusy.value = false;
  }
};

// MediaPlayer wants a full storage-file shape; attached_files carry no mime_type,
// so infer it from the filename to drive inline audio/video playback.
function toMediaFile(file: AttachedFile) {
  return {
    id: file.id,
    name: file.original_name,
    mime_type: inferMediaMime(file.original_name),
    path: file.path,
    url: '',
    size: 0,
    created: '',
    modified: '',
  };
}
</script>

<template>
  <div class="space-y-4">
    <div
      v-if="recordingProcessing"
      class="flex items-start gap-3 border rounded-lg p-4 bg-amber-50 border-amber-200 dark:bg-amber-950 dark:border-amber-800"
    >
      <UIcon
        name="i-lucide-clock"
        class="w-5 h-5 mt-0.5 text-amber-600 dark:text-amber-400"
      />
      <div class="min-w-0 flex-1" data-testid="recording-notice">
        <h4 class="text-sm font-medium text-amber-900 dark:text-amber-100">
          {{ noticeTitle }}
        </h4>
        <p class="text-sm text-amber-800 dark:text-amber-200">
          {{ noticeDesc }}
        </p>
        <div
          v-if="canOverride"
          class="mt-3 space-y-2 text-sm"
          data-testid="redaction-override"
        >
          <p class="text-amber-900 dark:text-amber-100">
            {{ holdReasonText }}
          </p>
          <p
            v-if="capture?.redaction_last_error"
            class="font-mono text-xs text-amber-800 dark:text-amber-200 break-words"
            data-testid="redaction-last-error"
          >
            {{ capture.redaction_last_error }}
          </p>
          <div class="flex flex-wrap gap-2">
            <UButton
              size="xs"
              color="primary"
              variant="soft"
              icon="i-lucide-rotate-ccw"
              :loading="overrideBusy === 'retry'"
              data-testid="redaction-retry"
              @click="runOverride('retry')"
            >
              {{ t('records.attachments.staff.retry') }}
            </UButton>
            <UButton
              size="xs"
              color="warning"
              variant="soft"
              icon="i-lucide-globe"
              data-testid="redaction-publish"
              @click="publishConfirmOpen = true"
            >
              {{ t('records.attachments.staff.publish') }}
            </UButton>
          </div>
          <div
            v-if="publishConfirmOpen"
            class="rounded border border-amber-300 dark:border-amber-700 p-2 space-y-2"
            data-testid="redaction-publish-confirm"
          >
            <p>{{ t('records.attachments.staff.publishConfirm') }}</p>
            <div class="flex gap-2">
              <UButton
                size="xs"
                color="warning"
                :loading="overrideBusy === 'publish_public'"
                data-testid="redaction-publish-yes"
                @click="runOverride('publish_public')"
              >
                {{ t('records.attachments.staff.publishYes') }}
              </UButton>
              <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                @click="publishConfirmOpen = false"
              >
                {{ t('common.cancel') }}
              </UButton>
            </div>
          </div>
          <p
            v-if="overrideError"
            class="text-red-700 dark:text-red-300"
            data-testid="redaction-override-error"
          >
            {{ overrideError }}
          </p>
        </div>
      </div>
    </div>

    <div
      v-if="manifestChanged"
      class="border rounded-lg p-4 bg-amber-50 border-amber-200 dark:bg-amber-950 dark:border-amber-800 space-y-2 text-sm"
      data-testid="manifest-changed"
    >
      <p class="text-amber-900 dark:text-amber-100">
        {{ t('records.attachments.staff.manifestChanged') }}
      </p>
      <UButton
        v-if="!reproduceConfirmOpen"
        size="xs"
        color="warning"
        variant="soft"
        icon="i-lucide-rotate-ccw"
        data-testid="manifest-reproduce"
        @click="reproduceConfirmOpen = true"
      >
        {{ t('records.attachments.staff.reproduce') }}
      </UButton>
      <div v-else class="space-y-2" data-testid="manifest-reproduce-confirm">
        <p>{{ t('records.attachments.staff.reproduceConfirm') }}</p>
        <div class="flex gap-2">
          <UButton
            size="xs"
            color="warning"
            :loading="overrideBusy === 'retry'"
            data-testid="manifest-reproduce-yes"
            @click="reproduce"
          >
            {{ t('records.attachments.staff.reproduceYes') }}
          </UButton>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            @click="reproduceConfirmOpen = false"
          >
            {{ t('common.cancel') }}
          </UButton>
        </div>
      </div>
      <p
        v-if="overrideError"
        class="text-red-700 dark:text-red-300"
        data-testid="manifest-reproduce-error"
      >
        {{ overrideError }}
      </p>
    </div>

    <div
      v-if="transcriptNeedsAttention || transcriptRequeued"
      class="border rounded-lg p-4 bg-amber-50 border-amber-200 dark:bg-amber-950 dark:border-amber-800 space-y-2 text-sm"
      data-testid="transcript-problem"
    >
      <template v-if="transcriptRequeued">
        <p class="text-amber-900 dark:text-amber-100">
          {{ t('records.attachments.staff.transcriptRequeued') }}
        </p>
      </template>
      <template v-else>
        <p class="text-amber-900 dark:text-amber-100">
          {{ t('records.attachments.staff.transcriptProblem') }}
        </p>
        <UButton
          size="xs"
          color="primary"
          variant="soft"
          icon="i-lucide-rotate-ccw"
          :loading="transcriptBusy"
          data-testid="transcript-retry"
          @click="retryTranscript"
        >
          {{ t('records.attachments.staff.retryTranscript') }}
        </UButton>
        <p
          v-if="transcriptError"
          class="text-red-700 dark:text-red-300"
          data-testid="transcript-retry-error"
        >
          {{ transcriptError }}
        </p>
      </template>
    </div>

    <div v-if="attachedFiles && attachedFiles.length > 0" class="space-y-4">
      <div
        v-for="file in attachedFiles"
        :key="file.id"
        class="border rounded-lg p-4 bg-gray-50 dark:bg-gray-800"
      >
        <div class="flex items-start justify-between">
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-3 mb-2">
              <h3 class="text-sm font-medium text-gray-900 dark:text-white">
                {{ file.original_name }}
              </h3>
              <span
                v-if="file.category"
                class="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200"
              >
                {{
                  typeof file.category === 'object'
                    ? file.category.label
                    : file.category
                }}
              </span>
            </div>
            <div class="space-y-1 text-sm text-gray-600 dark:text-gray-400">
              <div class="flex items-center gap-2">
                <UIcon name="i-lucide-link" class="w-4 h-4" />
                <span class="font-mono text-xs">{{ file.id }}</span>
              </div>
              <div class="flex items-center gap-2">
                <UIcon name="i-lucide-folder" class="w-4 h-4" />
                <span>{{ file.path }}</span>
              </div>
              <div v-if="file.description" class="flex items-center gap-2">
                <UIcon name="i-lucide-file-text" class="w-4 h-4" />
                <span>{{ file.description }}</span>
              </div>
            </div>
          </div>
          <div class="ml-4">
            <UButton
              icon="i-lucide-download"
              color="primary"
              variant="outline"
              size="sm"
              :title="t('records.downloadFile')"
              @click="$emit('download', file.id, file.original_name)"
            >
              {{ t('records.download') }}
            </UButton>
          </div>
        </div>

        <!-- Inline player for audio/video recordings (e.g. a BroadcastBox capture) -->
        <div v-if="isPlayableMedia(file.original_name)" class="mt-3">
          <MediaPlayer :file="toMediaFile(file)" />
        </div>
      </div>
    </div>
    <div v-else-if="!recordingProcessing" class="text-center py-8">
      <UIcon
        name="i-lucide-paperclip"
        class="w-12 h-12 text-gray-400 mx-auto mb-4"
      />
      <h4 class="text-lg font-medium text-gray-900 dark:text-gray-100 mb-2">
        {{ t('records.attachments.noFilesAttachedTitle') }}
      </h4>
      <p class="text-gray-600 dark:text-gray-400 mb-4">
        {{ t('records.attachments.noFilesAttachedDesc') }}
      </p>
    </div>
  </div>
</template>
