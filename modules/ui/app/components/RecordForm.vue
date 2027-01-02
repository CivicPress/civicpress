<script setup lang="ts">
import type { CivicRecord } from '~/stores/records';
import type { ApiResponse } from '~/utils/api-response';
import EditorHeader from './editor/EditorHeader.vue';
import MarkdownEditor from './editor/MarkdownEditor.vue';
import EditorToolbar from './editor/EditorToolbar.vue';
import PreviewPanel from './editor/PreviewPanel.vue';
import RecordSidebar from './editor/RecordSidebar.vue';
import { useAutosave } from '~/composables/useAutosave';
import { useRecordLock } from '~/composables/useRecordLock';
import {
  extractTitleFromMarkdown,
  stripFirstLineFromMarkdown,
  prependTitleToMarkdown,
} from '~/composables/recordMarkdown';
import { useRecordEditorActions } from '~/composables/useRecordEditorActions';
import {
  useDraftSync,
  statusTransitionRefusal,
} from '~/composables/useDraftSync';

// Props
interface Props {
  record?: CivicRecord | null;
  isEditing?: boolean;
  error?: string | null;
  saving?: boolean;
  canDelete?: boolean;
  recordType?: string | null;
  hideBasicFields?: boolean;
  /**
   * Opt-in to the TipTap+Yjs collaborative editor for the record body. The
   * editor only switches to collaborative mode when this is true, a recordId
   * is present, AND the content round-trips losslessly through the editor
   * schema (the content-loss guard lives in MarkdownEditor). Default off.
   */
  collaborativeMode?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  record: null,
  isEditing: false,
  error: null,
  saving: false,
  canDelete: false,
  recordType: null,
  hideBasicFields: false,
  collaborativeMode: false,
});

// Emits
const emit = defineEmits<{
  delete: [recordId: string];
  saved: [recordData: Record<string, unknown>];
}>();

// Composables
const { t } = useI18n();
const { getRecordTypeOptions, fetchRecordTypes } = useRecordTypes();
const { fetchRecordStatuses } = useRecordStatuses();
const toast = useToast();
const $civicApi = useNuxtApp().$civicApi;
const authStore = useAuthStore();

// Form data
const form = reactive({
  id: '',
  title: '',
  type: '',
  markdownBody: '',
  status: 'draft', // Legal status (stored in YAML + DB)
  workflowState: 'draft', // Internal editorial status (DB-only, never in YAML)
  tags: [] as string[],
  description: '',
  geography: undefined as
    | {
        srid?: number;
        zone_ref?: string;
        bbox?: number[];
        center?: { lon: number; lat: number };
      }
    | undefined,
  attachedFiles: [] as Array<{
    id: string;
    path: string;
    original_name: string;
    description?: string;
    category?: string;
  }>,
  linkedRecords: [] as Array<{
    id: string;
    type: string;
    description: string;
  }>,
  linkedGeographyFiles: [] as Array<{
    id: string;
    name: string;
    description?: string;
  }>,
  metadata: {
    tags: [] as string[],
    description: '',
  },
});

// UI State
const showPreview = ref(
  import.meta.client
    ? localStorage.getItem('editor-preview-visible') === 'true'
    : false
);
const previewWidth = ref(
  import.meta.client
    ? parseInt(localStorage.getItem('editor-preview-width') || '50', 10)
    : 50
);
const isResizing = ref(false);
const allowedTransitions = ref<string[]>([]);
// The status the server holds; the Status field offers it plus
// allowedTransitions. A new record: its initial status.
const savedStatus = ref<string>(form.status);
const isDraft = ref(false);
const hasUnpublishedChanges = ref(false); // Track if there's an unpublished draft for a published record
// The version the public reads while this draft is edited (S11); null when
// the record was never published.
const publishedVersion = ref<{
  status: string;
  updatedAt: string | null;
} | null>(null);
const showSidebar = ref(false);

// Responsive state
const windowWidth = ref(import.meta.client ? window.innerWidth : 1920);
const isMobile = computed(() => windowWidth.value <= 768);

// Watch window resize
if (import.meta.client) {
  const updateWidth = () => {
    windowWidth.value = window.innerWidth;
  };
  window.addEventListener('resize', updateWidth);
  onUnmounted(() => {
    window.removeEventListener('resize', updateWidth);
  });
}

// Autosave state
const autosaveStatus = ref<'idle' | 'saving' | 'saved' | 'error'>('idle');
const lastSaved = ref<Date | null>(null);

// Edit lock (advisory). Created here in setup; started once the record has
// loaded (see onMounted), never in collaborative mode, where Yjs merges
// everyone's edits and a lock would shut the second collaborator out.
const recordLock = useRecordLock({
  recordId: () => form.id,
  onLockLost: () => {
    toast.add({
      title: t('messages.lockLost'),
      description: t('messages.lockLostDesc'),
      color: 'error',
    });
  },
  onLockError: (error) => {
    // A lock held by someone else shows the notice below; anything else
    // leaves the editor usable (the lock is advisory).
    console.warn('Record lock:', error.message);
  },
});
// Set on unmount: the record loads over several awaits, and a lock taken
// after the editor is gone would be renewed every 30 s by nobody's form.
let unmounted = false;
const startLock = () => {
  if (unmounted) return;
  if (props.isEditing && form.id && !props.collaborativeMode) {
    void recordLock.start();
  }
};
// Locked = held by SOMEONE ELSE. The person's own lock never disables
// anything.
const isLocked = computed(
  () => !props.collaborativeMode && recordLock.lockedByOther.value
);
const lockHolder = computed(
  () =>
    recordLock.lockInfo.value.lockedByName ||
    recordLock.lockInfo.value.lockedBy ||
    ''
);

// Record metadata for YAML display
const recordAuthor = ref<string>('');
const recordCreatedAt = ref<string>('');
const recordUpdatedAt = ref<string>('');

// Template refs (declared early so action handlers can close over them)
const editorRef = ref<InstanceType<typeof MarkdownEditor> | null>(null);
const editorContainerRef = ref<HTMLDivElement | null>(null);
const sidebarRef = ref<InstanceType<typeof RecordSidebar> | null>(null);

// Draft version this editor's copy is based on (bug 1: a stale tab silently
// overwrote newer saved work). The collaborative surface sends no version:
// Yjs merges collaborators and the snapshot writer bumps the version.
const draftSync = useDraftSync(form, {
  versioned: () => !props.collaborativeMode,
});

// Computed property for preview content (includes title as H1)
const previewContent = computed(() => {
  return prependTitleToMarkdown(form.title || '', form.markdownBody || '');
});

// Fetch allowed transitions
let transitionsFetched = false;
const fetchAllowedTransitions = async () => {
  if (!props.isEditing || !props.record?.id) return;
  transitionsFetched = true;

  try {
    const response = (await $civicApi(
      `/api/v1/records/${props.record.id}/transitions`
    )) as ApiResponse;

    if (response?.success && response?.data?.transitions) {
      allowedTransitions.value = response.data.transitions;
    }
  } catch (err) {
    console.error('Failed to fetch transitions:', err);
  }
};

// "Not saved" came from a change to a saved form (see the watch below).
let unsavedSinceSaved = false;

// Copy a GET ?edit=true answer into the form (load and "Load the newer
// version"), and record which draft version it is.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const applyServerRecord = (data: any) => {
  isDraft.value = data.isDraft || false;
  // Track if there are unpublished changes (when viewing a published record with a draft)
  hasUnpublishedChanges.value = data.hasUnpublishedChanges || false;
  publishedVersion.value =
    data.isDraft && data.publishedVersion ? data.publishedVersion : null;

  form.id = data.id;
  form.type = data.type;
  form.status = data.status; // Legal status (stored in YAML + DB)
  savedStatus.value = data.status;
  // Initialize workflowState from API, default to 'draft' only if not provided
  form.workflowState =
    data.workflowState !== undefined && data.workflowState !== null
      ? data.workflowState
      : 'draft'; // Internal editorial status (DB-only, never in YAML)

  // Extract title from markdown content if first line is H1, otherwise use data.title
  const rawContent = data.markdownBody || data.content || '';
  const extractedTitle = extractTitleFromMarkdown(rawContent);
  form.title = extractedTitle || data.title || '';
  form.markdownBody = extractedTitle
    ? stripFirstLineFromMarkdown(rawContent)
    : rawContent;

  form.description = data.metadata?.description || '';
  form.tags = data.metadata?.tags || [];
  form.geography = data.geography;
  form.attachedFiles = data.attachedFiles || [];
  form.linkedRecords = data.linkedRecords || [];
  form.linkedGeographyFiles = data.linkedGeographyFiles || [];
  form.metadata = data.metadata || { tags: [], description: '' };

  // Store metadata for YAML display
  recordAuthor.value =
    data.author || data.created_by || authStore.user?.username || '';
  recordCreatedAt.value =
    data.created_at || data.created || new Date().toISOString();
  recordUpdatedAt.value =
    data.updated_at || data.updated || new Date().toISOString();

  draftSync.noteLoaded(data);
  unsavedSinceSaved = false;

  // A loaded draft is saved as it stands: say so instead of "Not saved".
  if (isDraft.value) {
    const savedAt = new Date(data.last_draft_saved_at || data.updated_at || '');
    autosaveStatus.value = 'saved';
    lastSaved.value = Number.isNaN(savedAt.getTime()) ? null : savedAt;
  }
};

// A change after the last load or save shows "Not saved" until it is saved,
// and undoing it goes back to "Saved". (Collaborative mode: the realtime
// server writes the text back instead.)
watch(
  form,
  () => {
    if (props.collaborativeMode) return;
    if (autosaveStatus.value === 'saved' && !draftSync.isClean()) {
      autosaveStatus.value = 'idle';
      unsavedSinceSaved = true;
    } else if (
      autosaveStatus.value === 'idle' &&
      unsavedSinceSaved &&
      draftSync.isClean()
    ) {
      autosaveStatus.value = 'saved';
      unsavedSinceSaved = false;
    }
  },
  { deep: true }
);

// Initialize form
onMounted(async () => {
  await Promise.all([fetchRecordTypes(), fetchRecordStatuses()]);

  if (props.isEditing && props.record) {
    // Load record (check draft first, then published)
    // Use ?edit=true to get draft version if it exists (for authenticated users with edit permission)
    try {
      const response = (await $civicApi(
        `/api/v1/records/${props.record.id}?edit=true`
      )) as ApiResponse;

      if (response?.success && response?.data) {
        applyServerRecord(response.data);

        await fetchAllowedTransitions();

        // Take the edit lock now that the record id is known.
        startLock();
      }
    } catch (err) {
      console.error('Failed to load record:', err);
      // Fallback to props.record if API fails
      if (props.record) {
        // CivicRecord doesn't model workflowState / geography / attachedFiles /
        // linkedRecords / linkedGeographyFiles directly; the record is a loose
        // server payload here. Narrow once via a structural type.
        const r = props.record as typeof props.record & {
          workflowState?: string;
          geography?: typeof form.geography;
          attachedFiles?: typeof form.attachedFiles;
          linkedRecords?: typeof form.linkedRecords;
          linkedGeographyFiles?: typeof form.linkedGeographyFiles;
        };
        form.id = r.id;
        form.type = r.type;
        form.status = r.status; // Legal status (stored in YAML + DB)
        savedStatus.value = r.status;
        // Initialize workflowState from props, default to 'draft' only if not provided
        form.workflowState =
          r.workflowState !== undefined && r.workflowState !== null
            ? r.workflowState
            : 'draft'; // Internal editorial status (DB-only, never in YAML)

        // Extract title from markdown content if first line is H1, otherwise use props.record.title
        const rawContent = r.content || '';
        const extractedTitle = extractTitleFromMarkdown(rawContent);
        form.title = extractedTitle || r.title || '';
        form.markdownBody = extractedTitle
          ? stripFirstLineFromMarkdown(rawContent)
          : rawContent;
        form.description =
          (typeof r.metadata?.description === 'string'
            ? r.metadata.description
            : '') || '';
        form.tags = r.metadata?.tags || [];
        form.geography = r.geography;
        form.attachedFiles = r.attachedFiles || [];
        form.linkedRecords = r.linkedRecords || [];
        form.linkedGeographyFiles = r.linkedGeographyFiles || [];
        const metadata = r.metadata || {};
        form.metadata = {
          tags: metadata.tags || [],
          description:
            (typeof metadata.description === 'string'
              ? metadata.description
              : '') || '',
        };

        // Store metadata for YAML display
        recordAuthor.value =
          props.record.author || authStore.user?.username || '';
        recordCreatedAt.value =
          props.record.created_at || new Date().toISOString();
        recordUpdatedAt.value =
          props.record.updated_at || new Date().toISOString();

        // The version of this copy is unknown: its saves carry none.
        draftSync.markSynced();

        // Take the edit lock now that the record id is known.
        startLock();
      }
    }
  } else if (props.recordType) {
    form.type = props.recordType;
  } else if (!props.isEditing) {
    // For new records: Set default type to first item in dropdown
    const recordTypeOptions = getRecordTypeOptions();
    const firstOption = recordTypeOptions[0];
    if (firstOption && !form.type) {
      form.type = firstOption.value;
    }
  }

  // Initialize author for new records
  if (!props.isEditing) {
    recordAuthor.value = authStore.user?.username || '';
    const now = new Date().toISOString();
    recordCreatedAt.value = now;
    recordUpdatedAt.value = now;
  }

  // Start autosave ONLY if record already has a draft
  if (props.isEditing && form.id && isDraft.value) {
    startAutosave();
  }
});

// Autosave
const autosave = useAutosave(form, {
  debounceMs: 2000,
  enabled: props.isEditing,
  // In collaborative mode the realtime server owns periodic Markdown writeback,
  // so per-change client autosave is disabled (it would race PUTs across
  // collaborators). The client save shifts to a defense-in-depth backstop
  // fired on editor blur (handleEditorBlur) and on explicit save. (spec §5.4)
  collaborativeMode: props.collaborativeMode,
  onSave: async () => {
    if (!props.isEditing || !form.id) return;
    // Someone else holds the lock: do not save over their work.
    if (isLocked.value) return;
    // Every autosave, blur-save and retry passes here: nothing is sent while a
    // conflict is unresolved, while publishing, or when nothing changed.
    const save = draftSync.beginSave();
    if (!save) return;

    autosaveStatus.value = 'saving';

    try {
      const response = (await $civicApi(`/api/v1/records/${form.id}/draft`, {
        method: 'PUT',
        body: save.body,
      })) as ApiResponse;
      save.done(response?.data);
      if (typeof save.body.status === 'string') {
        savedStatus.value = save.body.status;
      }

      // Changed while the save was in flight: not saved yet.
      if (props.collaborativeMode || draftSync.isClean()) {
        autosaveStatus.value = 'saved';
      } else {
        autosaveStatus.value = 'idle';
        unsavedSinceSaved = true;
      }
      lastSaved.value = new Date();

      // Refresh YAML in sidebar if it's loaded (after autosave)
      if (
        sidebarRef.value &&
        typeof sidebarRef.value.refreshYaml === 'function'
      ) {
        sidebarRef.value.refreshYaml();
      }
    } catch (err) {
      // A refused stale save: the notice takes over; no retries.
      if (save.conflicted(err)) {
        autosaveStatus.value = draftSync.conflict.value ? 'error' : 'idle';
        return;
      }
      // The role may not move the record to that status: say why and put
      // the field back. The change to the form re-triggers autosave, which
      // saves everything else; retrying the refused status would not help.
      const refusal = statusTransitionRefusal(err);
      if (refusal !== null) {
        revertRefusedStatus(refusal);
        autosaveStatus.value = 'idle';
        unsavedSinceSaved = true;
        return;
      }
      autosaveStatus.value = 'error';
      throw err;
    }
  },
  onError: (error) => {
    console.error('Autosave failed:', error);
  },
});

const startAutosave = () => {
  autosave.start();
};

// A save was refused with 403 INVALID_STATUS_TRANSITION.
const revertRefusedStatus = (reason: string) => {
  form.status = savedStatus.value;
  toast.add({
    title: t('records.editor.statusRefusedTitle'),
    description: t('records.editor.statusRefused', {
      reason,
      status: savedStatus.value,
    }),
    color: 'warning',
  });
};

// The moves on offer depend on the saved status: ask again when a save or a
// reload changes it (the first load asks by itself).
watch(savedStatus, () => {
  if (transitionsFetched) void fetchAllowedTransitions();
});

// Editor blur → immediate save flush. In collaborative mode this is the
// primary client-side backstop (the change-driven autosave watcher is off);
// in single-user mode it is an extra flush alongside the debounced watcher.
// Only meaningful for an existing editable draft (matches autosave gating).
const handleEditorBlur = () => {
  if (props.isEditing && form.id && isDraft.value) {
    autosave.saveOnBlur();
  }
};

// Watch isDraft and automatically start/stop autosave when draft status changes
watch(
  () => isDraft.value,
  (newValue) => {
    if (props.isEditing && form.id) {
      if (newValue) {
        // Draft created - start autosave
        autosave.start();
      } else {
        // Draft published or deleted - stop autosave
        autosave.stop();
      }
    }
  },
  { immediate: false } // Don't run on initial mount (handled in onMounted)
);

// Action handlers (extracted to composable in Phase 2d for ui-008)
const {
  handleSaveDraft: saveDraftAction,
  handlePublish,
  handleDelete,
  handleDeleteUnpublishedChanges,
  handleUnpublish,
  handleArchive,
  handleViewHistory,
  handleDuplicate,
  handleExport,
  handleToolbarAction,
} = useRecordEditorActions({
  form,
  props,
  emit,
  allowedTransitions,
  isDraft,
  hasUnpublishedChanges,
  autosave,
  autosaveStatus,
  lastSaved,
  recordAuthor,
  recordUpdatedAt,
  editorRef,
  sidebarRef,
  startAutosave,
  draftSync,
  savedStatus,
  revertRefusedStatus,
  publishedVersion,
  showSidebar,
});

// Save. Not while someone else holds the lock (the person's own lock never
// blocks it).
const handleSaveDraft = async () => {
  if (isLocked.value) return;
  await saveDraftAction();
};

// Conflict notice, choice 1: replace the form with the saved version (the
// person's unsaved text is given up).
const loadOtherVersion = async () => {
  if (!form.id) return;
  try {
    const response = (await $civicApi(
      `/api/v1/records/${form.id}?edit=true`
    )) as ApiResponse;
    if (!response?.success || !response?.data) {
      throw new Error('No record in the answer');
    }
    applyServerRecord(response.data);
    // A loaded draft shows saved (applyServerRecord); otherwise neutral.
    if (!response.data.isDraft) autosaveStatus.value = 'idle';
    if (response.data.isDraft) {
      emit('saved', response.data);
    }
  } catch (err) {
    console.error('Failed to load the other version:', err);
    toast.add({
      title: t('common.error'),
      description: t('records.editor.conflictLoadFailed'),
      color: 'error',
    });
  }
};

// Conflict notice, choice 2: save the person's text over the newer version.
// Still a compare-and-swap, based on the version the server reported.
const saveMineAnyway = async () => {
  draftSync.rebaseOnCurrent();
  await handleSaveDraft();
};

// S8: when someone else's lock goes away (they left, or it expired), this
// page may still show the text from when it was opened, and they may have
// saved and published since.
// - Nothing unsaved here: reload before the editor can be used again.
// - S9: unsaved text (typed before this page lost the lock, e.g. a laptop
//   that slept): never discard it. If the record changed meanwhile, show the
//   conflict notice so the person chooses; otherwise keep editing. If the
//   check fails, the server still refuses a save from an outdated copy.
watch(isLocked, async (lockedNow, lockedBefore) => {
  if (!(lockedBefore && !lockedNow && props.isEditing && form.id)) return;
  if (draftSync.isClean()) {
    void loadOtherVersion();
    return;
  }
  try {
    const response = (await $civicApi(
      `/api/v1/records/${form.id}?edit=true`
    )) as ApiResponse;
    if (
      response?.success &&
      response.data &&
      draftSync.changedSince(response.data)
    ) {
      draftSync.raiseConflict(response.data);
    }
  } catch (err) {
    console.error('Failed to check the record after the lock ended:', err);
  }
});

const conflictGone = computed(
  () => draftSync.conflict.value?.currentVersion === null
);
const conflictActions = computed(() => [
  {
    label: conflictGone.value
      ? t('records.editor.conflictLoadCurrent')
      : t('records.editor.conflictLoadNewer'),
    color: 'neutral' as const,
    variant: 'outline' as const,
    onClick: loadOtherVersion,
  },
  {
    label: conflictGone.value
      ? t('records.editor.conflictSaveMineAsNew')
      : t('records.editor.conflictSaveMine'),
    color: 'warning' as const,
    variant: 'solid' as const,
    onClick: saveMineAnyway,
  },
]);

// Preview toggle
const togglePreview = () => {
  showPreview.value = !showPreview.value;
  if (import.meta.client) {
    localStorage.setItem('editor-preview-visible', String(showPreview.value));
  }
};

// Resize handlers
const startResize = () => {
  isResizing.value = true;
};

const handleResize = (e: MouseEvent) => {
  if (!isResizing.value) return;

  const container = editorContainerRef.value;
  if (!container) return;

  const rect = container.getBoundingClientRect();
  const newWidth = ((e.clientX - rect.left) / rect.width) * 100;
  const clampedWidth = Math.max(20, Math.min(80, newWidth));

  previewWidth.value = clampedWidth;
  if (import.meta.client) {
    localStorage.setItem('editor-preview-width', String(clampedWidth));
  }
};

const stopResize = () => {
  isResizing.value = false;
};

onMounted(() => {
  if (import.meta.client) {
    document.addEventListener('mousemove', handleResize);
    document.addEventListener('mouseup', stopResize);
  }
});

onUnmounted(() => {
  unmounted = true;
  if (import.meta.client) {
    document.removeEventListener('mousemove', handleResize);
    document.removeEventListener('mouseup', stopResize);
  }
  autosave.stop();
  recordLock.stop();
  void recordLock.releaseLock();
});

// Handle template loading
const handleLoadTemplate = async (templateId: string, content: string) => {
  // Confirm before loading template (will overwrite existing content)
  if (form.markdownBody && form.markdownBody.trim()) {
    const confirmed = confirm(
      t('records.confirmLoadTemplate') ||
        'Loading a template will replace your current content. Continue?'
    );
    if (!confirmed) return;
  }

  // Extract title if first line is H1
  const lines = content.split('\n');
  const firstLine = lines[0]?.trim();
  if (firstLine?.startsWith('# ')) {
    form.title = firstLine.substring(2).trim();
    // Remove first line and any following blank lines
    let startIndex = 1;
    while (startIndex < lines.length && lines[startIndex]?.trim() === '') {
      startIndex++;
    }
    form.markdownBody = lines.slice(startIndex).join('\n');
  } else {
    form.markdownBody = content;
  }

  toast.add({
    title: t('records.templateLoaded') || 'Template loaded',
    description:
      t('records.templateLoadedDesc') ||
      'Template content has been loaded into the editor',
    color: 'primary',
  });
};

// Expose for parent components
defineExpose({
  form,
  handleSaveDraft,
  handlePublish,
});
</script>

<template>
  <div class="record-form h-full flex flex-col bg-white dark:bg-gray-900">
    <!-- Header - Sticky -->
    <div
      class="sticky top-0 z-30 bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800"
    >
      <EditorHeader
        :title="form.title"
        :status="form.status"
        :is-draft="isDraft"
        :has-unpublished-changes="hasUnpublishedChanges"
        :published-version="publishedVersion"
        :internal-only="form.workflowState === 'internal_only'"
        :is-editing="isEditing"
        :autosave-status="autosaveStatus"
        :last-saved="lastSaved"
        :disabled="saving || isLocked"
        :allowed-transitions="allowedTransitions"
        @update:title="form.title = $event"
        @update:status="form.status = $event"
        @save-changes="handleSaveDraft"
        @save-draft="handleSaveDraft"
        @publish="handlePublish"
        @unpublish="handleUnpublish"
        @delete-unpublished-changes="handleDeleteUnpublishedChanges"
        @archive="handleArchive"
        @delete="handleDelete"
        @view-history="handleViewHistory"
        @duplicate="handleDuplicate"
        @export="handleExport"
      />
    </div>

    <!-- Lock Warning. UAlert is w-full: the spacing sits on a wrapper, as for
         the conflict notice below. -->
    <div
      v-if="isLocked"
      data-testid="record-lock-notice-wrapper"
      class="px-4 pt-4"
    >
      <UAlert
        data-testid="record-lock-notice"
        color="neutral"
        variant="soft"
        :title="
          lockHolder
            ? t('messages.recordLockedBy', { name: lockHolder })
            : t('messages.recordLocked')
        "
        :description="t('messages.recordLockedDesc')"
        icon="i-lucide-lock"
      />
    </div>

    <!-- Draft conflict: a newer version was saved elsewhere (bug 1).
         UAlert is w-full: the spacing sits on a wrapper, since a margin on
         the alert itself made it wider than the editor. -->
    <div
      v-if="draftSync.conflict.value"
      data-testid="draft-conflict-notice-wrapper"
      class="px-4 pt-4"
    >
      <UAlert
        data-testid="draft-conflict-notice"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        :title="
          conflictGone
            ? t('records.editor.conflictGoneTitle')
            : t('records.editor.conflictTitle')
        "
        :description="
          conflictGone
            ? t('records.editor.conflictGoneDescription')
            : t('records.editor.conflictDescription')
        "
        :actions="conflictActions"
      />
    </div>

    <!-- Main Content Area - Responsive Grid Layout -->
    <div class="flex-1 flex overflow-hidden bg-white dark:bg-gray-900">
      <!-- Editor + Preview Section (Left + Middle) -->
      <div
        ref="editorContainerRef"
        class="flex-1 flex flex-col lg:flex-row overflow-hidden"
        :class="{ 'pointer-events-none': isLocked }"
      >
        <!-- Editor Section -->
        <div
          class="flex-1 flex flex-col overflow-hidden"
          :class="{
            'lg:w-1/2 border-r border-gray-200 dark:border-gray-800':
              showPreview && !isMobile,
            'lg:w-full': !showPreview || isMobile,
          }"
          :style="{
            width: showPreview && !isMobile ? `${previewWidth}%` : '100%',
          }"
        >
          <!-- Mobile View Toggle -->
          <div
            class="lg:hidden flex items-center justify-between px-4 py-2 border-b border-gray-200 dark:border-gray-800"
          >
            <div class="flex gap-2">
              <UButton
                :variant="!showPreview ? 'solid' : 'ghost'"
                color="primary"
                size="xs"
                @click="showPreview = false"
              >
                {{ t('messages.editorTab') }}
              </UButton>
              <UButton
                :variant="showPreview ? 'solid' : 'ghost'"
                color="primary"
                size="xs"
                @click="showPreview = true"
              >
                {{ t('common.preview') }}
              </UButton>
            </div>
            <UButton
              :icon="showSidebar ? 'i-lucide-x' : 'i-lucide-panel-right'"
              variant="ghost"
              size="xs"
              @click="showSidebar = !showSidebar"
              :aria-label="t('records.editor.toggleSidebar')"
            />
          </div>

          <!-- Toolbar -->
          <EditorToolbar
            :disabled="saving || isLocked"
            :show-preview="showPreview"
            @undo="handleToolbarAction('undo')"
            @redo="handleToolbarAction('redo')"
            @bold="handleToolbarAction('bold')"
            @italic="handleToolbarAction('italic')"
            @code="handleToolbarAction('code')"
            @heading="handleToolbarAction('heading', $event)"
            @bullet-list="handleToolbarAction('bulletList')"
            @numbered-list="handleToolbarAction('numberedList')"
            @blockquote="handleToolbarAction('blockquote')"
            @horizontal-rule="handleToolbarAction('horizontalRule')"
            @link="handleToolbarAction('link')"
            @image="handleToolbarAction('image')"
            @toggle-preview="togglePreview"
          />

          <!-- Editor -->
          <div class="flex-1 overflow-hidden">
            <MarkdownEditor
              ref="editorRef"
              v-model="form.markdownBody"
              :disabled="saving || isLocked"
              :collaborative-mode="collaborativeMode"
              :record-id="form.id"
              :placeholder="t('messages.editorPlaceholder')"
              class="h-full"
              @blur="handleEditorBlur"
            />
          </div>
        </div>

        <!-- Resize Handle (Desktop only) -->
        <div
          v-if="showPreview && !isMobile"
          class="hidden lg:block w-1 bg-gray-200 dark:bg-gray-800 cursor-col-resize hover:bg-primary-500 dark:hover:bg-primary-600 transition-colors"
          @mousedown="startResize"
          role="separator"
          :aria-label="t('records.editor.resizeEditorPreview')"
        />

        <!-- Preview Section -->
        <div
          v-if="showPreview || isMobile"
          class="flex-1 flex flex-col overflow-hidden"
          :class="{
            'lg:w-1/2': !isMobile,
            'absolute inset-0 z-20': isMobile && showPreview,
          }"
          :style="{
            width: showPreview && !isMobile ? `${100 - previewWidth}%` : '100%',
          }"
        >
          <!-- Mobile Preview Header -->
          <div
            class="lg:hidden flex items-center justify-between px-4 py-2 border-b border-gray-200 dark:border-gray-800"
          >
            <span class="text-sm font-medium">{{ t('common.preview') }}</span>
            <UButton
              icon="i-lucide-x"
              variant="ghost"
              size="xs"
              @click="showPreview = false"
              :aria-label="t('records.editor.closePreview')"
            />
          </div>
          <PreviewPanel
            :content="previewContent"
            :show="showPreview || !isMobile"
          />
        </div>
      </div>

      <!-- Sidebar (Right) - Desktop: Always visible, Mobile: Slide-over -->
      <div
        v-if="!isMobile || showSidebar"
        class="lg:relative fixed inset-y-0 right-0 z-30 lg:z-auto"
        :class="{
          'lg:w-80 w-full max-w-sm': true,
          'translate-x-0': showSidebar || !isMobile,
          'translate-x-full': isMobile && !showSidebar,
        }"
      >
        <RecordSidebar
          ref="sidebarRef"
          :record-id="form.id"
          :record-type="form.type"
          :title="form.title"
          :status="form.status"
          :workflow-state="form.workflowState"
          :author="recordAuthor || authStore.user?.username || ''"
          :created-at="recordCreatedAt"
          :updated-at="recordUpdatedAt"
          :tags="form.tags"
          :attached-files="form.attachedFiles"
          :linked-records="form.linkedRecords"
          :linked-geography-files="form.linkedGeographyFiles"
          :metadata="form.metadata"
          :disabled="saving || isLocked"
          :is-editing="isEditing"
          :saved-status="savedStatus"
          :allowed-transitions="allowedTransitions"
          @update:attached-files="form.attachedFiles = $event"
          @update:linked-records="form.linkedRecords = $event"
          @update:linked-geography-files="form.linkedGeographyFiles = $event"
          @update:record-type="form.type = $event"
          @update:status="form.status = $event"
          @update:workflow-state="form.workflowState = $event"
          @update:tags="form.tags = $event"
          @load-template="handleLoadTemplate"
          @close="showSidebar = false"
        />
      </div>

      <!-- Mobile Sidebar Overlay -->
      <div
        v-if="isMobile && showSidebar"
        class="fixed inset-0 bg-black/50 z-20 lg:hidden"
        @click="showSidebar = false"
        :aria-label="t('records.editor.closeSidebar')"
      />
    </div>
  </div>
</template>

<style scoped>
.record-form {
  display: flex;
  flex-direction: column;
  height: 100%;
}

/* Smooth transitions for mobile sidebar */
@media (max-width: 1024px) {
  .record-form > div > div:last-child {
    transition: transform 0.3s ease-in-out;
  }
}
</style>
