<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRecordStatuses } from '~/composables/useRecordStatuses';
import { useTypedI18n } from '~/composables/useTypedI18n';
import { useRecordUtils } from '~/composables/useRecordUtils';

const { t, tPlural } = useTypedI18n();

interface Props {
  title: string;
  status: string;
  isDraft?: boolean;
  hasUnpublishedChanges?: boolean;
  isEditing?: boolean;
  autosaveStatus?: 'idle' | 'saving' | 'saved' | 'error';
  lastSaved?: Date | null;
  disabled?: boolean;
  allowedTransitions?: string[];
  /**
   * The version the public reads, when this draft is a change to a record
   * that was published (null: never published). See S11.
   */
  publishedVersion?: { status: string; updatedAt: string | null } | null;
  /**
   * The draft is marked "Internal only": the server refuses to publish it
   * (DRAFT_INTERNAL_ONLY), so Publish is not offered.
   */
  internalOnly?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  isDraft: false,
  hasUnpublishedChanges: false,
  isEditing: false,
  autosaveStatus: 'idle',
  disabled: false,
  allowedTransitions: () => [],
  publishedVersion: null,
  internalOnly: false,
});

const emit = defineEmits<{
  'update:title': [value: string];
  'update:status': [value: string];
  'save-changes': [];
  'save-draft': [];
  publish: [status?: string];
  unpublish: [];
  'delete-unpublished-changes': [];
  archive: [];
  delete: [];
  'view-history': [];
  duplicate: [];
  export: [];
}>();

const { recordStatusOptions, getRecordStatusLabel, isPublicStatus } =
  useRecordStatuses();

// Modal states
const showPublishModal = ref(false);
const showUnpublishModal = ref(false);
const showDeleteUnpublishedModal = ref(false);
const showArchiveModal = ref(false);
const showDeleteModal = ref(false);
const selectedPublishStatus = ref<string | null>(null);

// Get available status transitions
interface StatusOption {
  label: string;
  value: string;
  icon?: string;
}
interface DropdownItem {
  label: string;
  icon?: string;
  disabled?: boolean;
  onClick?: () => void;
}

const availableTransitions = computed(() => {
  const options = recordStatusOptions() as StatusOption[];
  return options.filter((option) =>
    props.allowedTransitions.includes(option.value)
  );
});

// Can an anonymous reader see this record in its current status?
//
// The instance's configuration decides — the `public` flag on each status,
// served by the API — and this component asks. It used to keep its own list,
// ['published', 'active', 'approved'], which called an approved record
// published when the read gate does not serve it to the public, and did not
// know about a status a municipality had declared public itself.
const isPublished = computed(() => isPublicStatus(props.status.toLowerCase()));

// The status the publish dialog is about to write: the one picked from the
// menu, or the record's own when "Save and publish" was chosen.
const publishTargetStatus = computed(
  () => selectedPublishStatus.value ?? props.status
);

// Publishing commits a record to the repository. Whether that makes it PUBLIC
// depends on the status it is published in, so the dialog must not promise
// "publicly accessible" for a status that is not.
const publishMakesPublic = computed(() =>
  isPublicStatus(publishTargetStatus.value.toLowerCase())
);

// "Save and Publish" publishes in the record's own status, so a record still
// in a status that is not public (a recorded session is a Draft) was committed
// and stayed invisible unless the Status field had been changed first. The
// dialog offers the public statuses this user may move the record to instead.
// `allowedTransitions` is the server's answer for this record and this user —
// the workflow graph and the role's can_transition — and the publish endpoint
// checks the status again, so nothing is offered that the server would not
// accept. `archived` keeps its own item and dialog.
const publishingInOwnStatus = ref(false);

const publicTargets = computed(() =>
  availableTransitions.value.filter((option) => {
    const status = option.value.toLowerCase();
    return status !== 'archived' && isPublicStatus(status);
  })
);

const offerPublicStatus = computed(
  () =>
    publishingInOwnStatus.value &&
    !isPublished.value &&
    publicTargets.value.length > 0
);

// RecordForm fetches the transitions when it mounts. If "Save and Publish"
// was opened before they arrived, the dialog holds the record's own status:
// pick the public one once it is known. A choice made in the dialog stays
// (the choice is only shown once the targets are there).
watch(publicTargets, (targets, before) => {
  if (
    showPublishModal.value &&
    publishingInOwnStatus.value &&
    !isPublished.value &&
    (before?.length ?? 0) === 0 &&
    targets.length > 0 &&
    selectedPublishStatus.value === props.status
  ) {
    selectedPublishStatus.value = targets[0]!.value;
  }
});

// No public status within reach: say so rather than publish silently.
const noPublicStatusAllowed = computed(
  () =>
    publishingInOwnStatus.value &&
    !isPublished.value &&
    publicTargets.value.length === 0
);

const publishStatusChoices = computed(() => [
  ...publicTargets.value.map((option) => ({
    label: t('records.editor.publishMakePublicAs', { status: option.label }),
    value: option.value,
  })),
  {
    label: t('records.editor.publishKeepStatus', {
      status: getRecordStatusLabel(props.status),
    }),
    value: props.status,
  },
]);

// `archived` is public by default — a repealed bylaw stays part of the public
// record — but an instance may configure otherwise.
const archivedIsPublic = computed(() => isPublicStatus('archived'));

// Check if status is archived
const isArchived = computed(() => {
  return props.status.toLowerCase() === 'archived';
});

// S11: a person who saved a change to a published record believed it was
// published. Saving only writes the draft; say plainly that the public still
// reads the old version, and put Publish in sight instead of behind the arrow.
const { formatDate } = useRecordUtils();
const hasPublicVersion = computed(
  () =>
    !!props.publishedVersion &&
    isPublicStatus(props.publishedVersion.status.toLowerCase())
);
const publicSeesOlderVersion = computed(
  () =>
    props.isEditing &&
    props.isDraft &&
    hasPublicVersion.value &&
    !props.internalOnly
);
// "Internal only" is not published, and takes a public record out of public
// view at once (2027-01-01): say which.
const internalOnlyNotice = computed(() => {
  if (!props.isEditing || !props.internalOnly) return '';
  const wasPublic =
    (props.isDraft && hasPublicVersion.value) ||
    (!props.isDraft && isPublicStatus(props.status.toLowerCase()));
  return wasPublic
    ? t('records.editor.internalOnlyHiddenFromPublic')
    : t('records.editor.internalOnlyNotPublished');
});
const publishedVersionDate = computed(() =>
  props.publishedVersion?.updatedAt
    ? formatDate(props.publishedVersion.updatedAt, {
        hour: '2-digit',
        minute: '2-digit',
      })
    : ''
);

// "Save and Publish" (menu) and "Publish changes" (S11 notice).
const openSaveAndPublish = () => {
  publishingInOwnStatus.value = true;
  selectedPublishStatus.value = offerPublicStatus.value
    ? publicTargets.value[0]!.value
    : props.status;
  showPublishModal.value = true;
};

// Build dropdown menu items (grouped by sections)
const dropdownItems = computed(() => {
  const sections: DropdownItem[][] = [];
  const firstSection: DropdownItem[] = [];

  // Show "Save and Publish" option in dropdown
  // Publishing should always be available if user is editing (not dependent on workflow transitions)
  if (props.isEditing && !isArchived.value) {
    firstSection.push({
      label: t('records.editor.saveAndPublish'),
      icon: 'i-lucide-send',
      disabled: props.internalOnly,
      onClick: openSaveAndPublish,
    });
  }

  // Show "Delete unpublished changes" option if:
  // - We're editing a draft (isDraft=true) - this means there are unpublished changes
  // - OR we're editing a published record that has unpublished changes (hasUnpublishedChanges=true)
  if (
    props.isEditing &&
    !isArchived.value &&
    (props.isDraft || props.hasUnpublishedChanges)
  ) {
    firstSection.push({
      label: t('records.editor.deleteUnpublishedChanges'),
      icon: 'i-lucide-trash-2',
      onClick: () => {
        showDeleteUnpublishedModal.value = true;
      },
    });
  }

  if (firstSection.length > 0) {
    sections.push(firstSection);
  }

  // Status transitions section
  const transitionsSection: DropdownItem[] = [];

  // Back to draft, whenever the workflow allows it. One action whatever the
  // current status; only the wording differs, because only a record that is
  // public is being taken out of public view. (This used to be offered for the
  // hardcoded "published" statuses alone, so a record in any other status had
  // no way back to draft from this menu even when the workflow allowed one.)
  if (props.allowedTransitions.includes('draft')) {
    transitionsSection.push({
      label: isPublished.value
        ? t('records.editor.unpublishToDraft')
        : t('records.editor.returnToDraft'),
      icon: 'i-lucide-undo',
      onClick: () => {
        showUnpublishModal.value = true;
      },
    });
  }
  // Note: Publish option is now in firstSection, not here

  // Archive option (if not already archived and allowed)
  if (!isArchived.value && props.allowedTransitions.includes('archived')) {
    transitionsSection.push({
      label: t('records.editor.archiveRecord'),
      icon: 'i-lucide-archive',
      onClick: () => {
        showArchiveModal.value = true;
      },
    });
  }

  // Every other transition the workflow allows. `draft` and `archived` are left
  // out only because each has its own item, with its own confirmation, above.
  // Nothing is hidden for being "published-like": which statuses are is the
  // configuration's call, and what may be reached is the workflow's.
  const otherTransitions = availableTransitions.value.filter((option) => {
    const status = option.value.toLowerCase();
    return status !== 'draft' && status !== 'archived';
  });

  otherTransitions.forEach((option) => {
    transitionsSection.push({
      label: t('records.editor.changeStatusTo', { status: option.label }),
      icon: option.icon || 'i-lucide-circle',
      onClick: () => {
        publishingInOwnStatus.value = false;
        selectedPublishStatus.value = option.value;
        showPublishModal.value = true;
      },
    });
  });

  if (transitionsSection.length > 0) {
    sections.push(transitionsSection);
  }

  return sections;
});

// More menu items (grouped by sections)
const moreMenuItems = computed(() => {
  const sections: DropdownItem[][] = [];

  if (props.isEditing) {
    const toolsSection: DropdownItem[] = [];

    toolsSection.push({
      label: t('records.editor.viewHistory'),
      icon: 'i-lucide-history',
      onClick: () => emit('view-history'),
    });

    toolsSection.push({
      label: t('records.editor.duplicateRecord'),
      icon: 'i-lucide-copy',
      onClick: () => emit('duplicate'),
    });

    toolsSection.push({
      label: t('records.editor.exportAsMarkdown'),
      icon: 'i-lucide-download',
      onClick: () => emit('export'),
    });

    sections.push(toolsSection);

    // Delete section (separate)
    sections.push([
      {
        label: t('common.delete'),
        icon: 'i-lucide-trash-2',
        onClick: () => {
          showDeleteModal.value = true;
        },
      },
    ]);
  }

  return sections;
});

const confirmPublish = () => {
  emit('publish', selectedPublishStatus.value || undefined);
  showPublishModal.value = false;
  selectedPublishStatus.value = null;
  publishingInOwnStatus.value = false;
};

const confirmUnpublish = () => {
  emit('unpublish');
  showUnpublishModal.value = false;
};

const confirmDeleteUnpublishedChanges = () => {
  emit('delete-unpublished-changes');
  showDeleteUnpublishedModal.value = false;
};

const confirmArchive = () => {
  emit('archive');
  showArchiveModal.value = false;
};

const confirmDelete = () => {
  emit('delete');
  showDeleteModal.value = false;
};

const autosaveIndicator = computed(() => {
  switch (props.autosaveStatus) {
    case 'saving':
      return {
        icon: 'i-lucide-loader-2',
        text: t('records.editor.saving'),
        color: 'primary',
      };
    case 'saved':
      return {
        icon: 'i-lucide-check',
        text: props.lastSaved
          ? `${t('records.editor.saved')} ${formatTime(props.lastSaved)}`
          : t('records.editor.saved'),
        color: 'success',
      };
    case 'error':
      return {
        icon: 'i-lucide-alert-circle',
        text: t('records.editor.saveFailed'),
        color: 'error',
      };
    default:
      return {
        icon: 'i-lucide-circle',
        text: t('records.editor.notSaved'),
        color: 'gray',
      };
  }
});

const formatTime = (date: Date) => {
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);

  if (minutes < 1) return t('records.editor.justNow');
  if (minutes === 1) return t('records.editor.oneMinuteAgo');
  if (minutes < 60)
    // vue-i18n's `t()` has multiple overloads but TS picks the simplest;
    // cast to access the (key, count, named-params) overload for pluralization.
    return tPlural('records.editor.minutesAgo', minutes);
  return date.toLocaleTimeString();
};
</script>

<template>
  <div
    class="editor-header bg-white dark:bg-gray-900 px-6 border-b border-gray-200 dark:border-gray-800 w-full"
  >
    <div class="flex items-center gap-6 w-full py-4">
      <!-- Left: Title Input (Full width) -->
      <div class="flex-1 min-w-0">
        <UInput
          :model-value="title"
          @update:model-value="emit('update:title', $event)"
          :disabled="disabled"
          :placeholder="t('records.recordTitle')"
          class="w-full text-2xl font-medium !border-0 border-b border-gray-300 dark:border-gray-700 !rounded-none !px-0 py-3 focus:ring-0 focus:border-primary-500 dark:focus:border-primary-400 !bg-transparent placeholder-gray-400 dark:placeholder-gray-500 !shadow-none"
          :aria-label="t('records.recordTitle')"
        />
      </div>

      <!-- Right: Status + Actions Group -->
      <div class="flex items-center gap-2.5 flex-shrink-0">
        <!-- Autosave Indicator (Small, muted) -->
        <div
          class="hidden md:flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400"
        >
          <UIcon
            :name="autosaveIndicator.icon"
            class="w-3.5 h-3.5 flex-shrink-0"
            :class="{
              'animate-spin': autosaveStatus === 'saving',
              'text-green-500 dark:text-green-400': autosaveStatus === 'saved',
              'text-red-500 dark:text-red-400': autosaveStatus === 'error',
              'text-gray-400': autosaveStatus === 'idle',
            }"
            aria-hidden="true"
          />
          <span class="truncate max-w-[100px]">{{
            autosaveIndicator.text
          }}</span>
        </div>

        <!-- Save Split Button -->
        <div class="flex items-center gap-0">
          <UButton
            color="primary"
            size="sm"
            :disabled="disabled || autosaveStatus === 'saving'"
            @click="emit('save-changes')"
            class="rounded-r-none"
          >
            {{ t('common.save') }}
          </UButton>

          <UDropdownMenu
            :items="dropdownItems"
            :content="{ align: 'end', collisionPadding: 8 }"
          >
            <UButton
              color="primary"
              size="sm"
              icon="i-lucide-chevron-down"
              :disabled="disabled"
              class="rounded-l-none border-l border-primary-600 dark:border-primary-500"
              :aria-label="t('records.editor.saveOptions')"
            />
          </UDropdownMenu>
        </div>

        <!-- More Menu -->
        <UDropdownMenu
          v-if="isEditing && moreMenuItems.length > 0"
          :items="moreMenuItems"
          :content="{ align: 'end', collisionPadding: 8 }"
        >
          <UButton
            icon="i-lucide-more-vertical"
            variant="ghost"
            size="sm"
            :disabled="disabled"
            :aria-label="t('common.actions')"
          />
        </UDropdownMenu>
      </div>
    </div>

    <!-- S11: the public still reads the published version -->
    <div
      v-if="publicSeesOlderVersion"
      data-testid="public-sees-older-version"
      role="status"
      class="flex flex-wrap items-center gap-3 mb-3 px-4 py-2.5 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-sm text-amber-800 dark:text-amber-200"
    >
      <UIcon name="i-lucide-eye-off" class="w-4 h-4 flex-shrink-0" />
      <span class="flex-1 min-w-0">
        {{
          publishedVersionDate
            ? t('records.editor.publicSeesOlderVersion', {
                date: publishedVersionDate,
              })
            : t('records.editor.publicSeesOlderVersionNoDate')
        }}
      </span>
      <UButton
        v-if="!isArchived"
        data-testid="publish-changes"
        color="primary"
        size="xs"
        icon="i-lucide-send"
        :disabled="disabled"
        @click="openSaveAndPublish"
      >
        {{ t('records.editor.publishChanges') }}
      </UButton>
    </div>

    <!-- A draft marked "Internal only" is not published -->
    <div
      v-if="internalOnlyNotice"
      data-testid="internal-only-not-published"
      role="status"
      class="flex flex-wrap items-center gap-3 mb-3 px-4 py-2.5 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-sm text-amber-800 dark:text-amber-200"
    >
      <UIcon name="i-lucide-lock" class="w-4 h-4 flex-shrink-0" />
      <span class="flex-1 min-w-0">{{ internalOnlyNotice }}</span>
    </div>

    <!-- Publish Confirmation Modal -->
    <UModal
      v-model:open="showPublishModal"
      :title="t('records.editor.publishRecord')"
    >
      <template #body>
        <div class="space-y-4">
          <p class="text-gray-700 dark:text-gray-300">
            {{
              publishMakesPublic
                ? t('records.editor.publishDescription')
                : t('records.editor.publishDescriptionNotPublic', {
                    status: getRecordStatusLabel(publishTargetStatus),
                  })
            }}
          </p>
          <URadioGroup
            v-if="offerPublicStatus"
            :model-value="publishTargetStatus"
            @update:model-value="selectedPublishStatus = String($event)"
            :legend="t('records.editor.publishStatusChoice')"
            :items="publishStatusChoices"
            value-key="value"
          />
          <p
            v-else-if="noPublicStatusAllowed"
            class="text-sm text-gray-600 dark:text-gray-400"
          >
            {{ t('records.editor.publishNoPublicStatusAllowed') }}
          </p>
          <div
            class="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4"
          >
            <div class="flex items-start space-x-3">
              <UIcon
                name="i-lucide-alert-triangle"
                class="w-5 h-5 text-yellow-600 mt-0.5"
              />
              <div class="text-sm text-yellow-700 dark:text-yellow-300">
                <p class="font-medium">{{ t('records.editor.warning') }}</p>
                <ul class="mt-1 space-y-1">
                  <li>• {{ t('records.editor.willBeCommittedToGit') }}</li>
                  <li>
                    •
                    {{
                      publishMakesPublic
                        ? t('records.editor.changesPubliclyVisible')
                        : t('records.editor.changesNotPubliclyVisible')
                    }}
                  </li>
                  <li>• {{ t('records.editor.cannotBeUndone') }}</li>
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
          <UButton color="primary" @click="confirmPublish">
            {{ t('records.editor.publish') }}
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Unpublish Confirmation Modal -->
    <UModal
      v-model:open="showUnpublishModal"
      :title="
        isPublished
          ? t('records.editor.unpublishRecord')
          : t('records.editor.returnToDraft')
      "
    >
      <template #body>
        <div class="space-y-4">
          <p class="text-gray-700 dark:text-gray-300">
            {{
              isPublished
                ? t('records.editor.unpublishDescription')
                : t('records.editor.returnToDraftDescription')
            }}
          </p>
          <div
            class="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4"
          >
            <div class="flex items-start space-x-3">
              <UIcon
                name="i-lucide-alert-triangle"
                class="w-5 h-5 text-yellow-600 mt-0.5"
              />
              <div class="text-sm text-yellow-700 dark:text-yellow-300">
                <p class="font-medium">{{ t('records.editor.warning') }}</p>
                <ul class="mt-1 space-y-1">
                  <li>• {{ t('records.editor.willRevertToDraft') }}</li>
                  <li v-if="isPublished">
                    • {{ t('records.editor.willNoLongerBePublic') }}
                  </li>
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
          <UButton color="primary" @click="confirmUnpublish">
            {{
              isPublished
                ? t('records.editor.unpublishToDraft')
                : t('records.editor.returnToDraft')
            }}
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Archive Confirmation Modal -->
    <UModal
      v-model:open="showArchiveModal"
      :title="t('records.editor.archiveRecord')"
    >
      <template #body>
        <div class="space-y-4">
          <p class="text-gray-700 dark:text-gray-300">
            {{
              archivedIsPublic
                ? t('records.editor.archiveDescriptionPublic')
                : t('records.editor.archiveDescription')
            }}
          </p>
          <div
            class="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4"
          >
            <div class="flex items-start space-x-3">
              <UIcon
                name="i-lucide-alert-triangle"
                class="w-5 h-5 text-yellow-600 mt-0.5"
              />
              <div class="text-sm text-yellow-700 dark:text-yellow-300">
                <p class="font-medium">{{ t('records.editor.warning') }}</p>
                <ul class="mt-1 space-y-1">
                  <li>• {{ t('records.editor.willBeArchived') }}</li>
                  <li>• {{ t('records.editor.willBeReadOnly') }}</li>
                  <li>
                    •
                    {{
                      archivedIsPublic
                        ? t('records.editor.willRemainPublic')
                        : t('records.editor.willNotBePublic')
                    }}
                  </li>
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
          <UButton color="primary" @click="confirmArchive">
            {{ t('records.editor.archiveRecord') }}
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Delete Unpublished Changes Confirmation Modal -->
    <UModal
      v-model:open="showDeleteUnpublishedModal"
      :title="t('records.editor.deleteUnpublishedChanges')"
    >
      <template #body>
        <div class="space-y-4">
          <p class="text-gray-700 dark:text-gray-300">
            {{ t('records.editor.deleteUnpublishedChangesDescription') }}
          </p>
          <div
            class="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4"
          >
            <div class="flex items-start space-x-3">
              <UIcon
                name="i-lucide-alert-triangle"
                class="w-5 h-5 text-yellow-600 mt-0.5"
              />
              <div class="text-sm text-yellow-700 dark:text-yellow-300">
                <p class="font-medium">{{ t('records.editor.warning') }}</p>
                <ul class="mt-1 space-y-1">
                  <li>• {{ t('records.editor.willDeleteDraftChanges') }}</li>
                  <li>
                    • {{ t('records.editor.publishedVersionWillRemain') }}
                  </li>
                  <li>• {{ t('records.editor.cannotBeUndone') }}</li>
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
          <UButton color="error" @click="confirmDeleteUnpublishedChanges">
            {{ t('records.editor.deleteUnpublishedChanges') }}
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Delete Confirmation Modal -->
    <UModal
      v-model:open="showDeleteModal"
      :title="t('records.editor.deleteRecord')"
    >
      <template #body>
        <div class="space-y-4">
          <p class="text-gray-700 dark:text-gray-300">
            {{ t('records.editor.deleteDescription') }}
          </p>
          <div
            class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4"
          >
            <div class="flex items-start space-x-3">
              <UIcon
                name="i-lucide-alert-triangle"
                class="w-5 h-5 text-red-600 mt-0.5"
              />
              <div class="text-sm text-red-700 dark:text-red-300">
                <p class="font-medium">{{ t('records.editor.warning') }}</p>
                <ul class="mt-1 space-y-1">
                  <li>• {{ t('records.editor.cannotBeUndone') }}</li>
                  <li>• {{ t('records.editor.allDataWillBeLost') }}</li>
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
          <UButton color="error" @click="confirmDelete">
            {{ t('common.delete') }}
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>

<style scoped>
.editor-header {
  /* Clean, minimal header */
  background-color: rgb(255, 255, 255);
}

.dark .editor-header {
  background-color: rgb(17, 24, 39);
}
</style>
