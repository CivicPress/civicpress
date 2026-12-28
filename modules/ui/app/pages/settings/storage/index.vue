<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar>
        <template #title>
          <h1 class="text-lg font-semibold">{{ t('settings.storage.title') }}</h1>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="space-y-6">
        <UBreadcrumb :items="breadcrumbItems" />

        <!-- Page Header -->
        <div class="page-header">
          <p class="text-gray-600">
            {{ t('settings.storage.description') }}
          </p>
        </div>

        <UAlert
          v-if="loadProblem"
          data-testid="storage-load-problem"
          :color="loadProblem === 'denied' ? 'warning' : 'error'"
          variant="soft"
          :icon="
            loadProblem === 'denied' ? 'i-lucide-lock' : 'i-lucide-alert-circle'
          "
          :title="
            loadProblem === 'denied'
              ? t('settings.storage.noAccessTitle')
              : t('settings.storage.loadFailedTitle')
          "
          :description="
            loadProblem === 'denied'
              ? t('settings.storage.noAccessDescription')
              : t('settings.storage.loadFailedDescription')
          "
        />

        <!-- Storage Overview + Stats (top band) -->
        <div v-if="!selectedFolder && !loadProblem" class="mb-8">
          <!-- Folder cards -->
          <div class="mb-6">
            <div class="storage-grid">
              <div v-for="folder in storageFolders" :key="folder.name" :class="{ 'cursor-pointer': folder.enabled }"
                class="flex" @click="folder.enabled ? selectFolder(folder.name) : null">
                <UCard class="flex-1 flex flex-col">
                  <div class="mb-3 flex justify-center">
                    <UIcon :name="getFolderIcon(folder.name)" class="w-10 h-10"
                      :class="getFolderIconColor(folder.name)" />
                  </div>

                  <h3 class="text-base font-semibold text-gray-900 dark:text-gray-100 mb-1">
                    {{ folder.label }}
                  </h3>

                  <p class="text-sm text-gray-600 dark:text-gray-400 mb-3">
                    {{ folder.description }}
                  </p>

                  <div class="text-xs text-gray-500 dark:text-gray-500 space-y-1 mb-3">
                    <div class="flex justify-between">
                      <span>{{ t('settings.storage.files') }}</span>
                      <span>{{ folder.fileCount || 0 }}</span>
                    </div>
                    <div class="flex justify-between">
                      <span>{{ t('settings.storage.size') }}</span>
                      <span>{{ folder.totalSize || '0 B' }}</span>
                    </div>
                  </div>

                  <UButton v-if="folder.enabled" size="sm" variant="outline" class="w-full">
                    {{ t('settings.storage.browseFiles') }}
                  </UButton>
                  <UButton v-else size="sm" variant="ghost" disabled class="w-full">
                    {{ t('settings.storage.comingSoon') }}
                  </UButton>
                </UCard>
              </div>
            </div>
          </div>

          <!-- Storage overview card -->
          <UCard class="mt-6">
            <h3 class="text-sm font-semibold text-gray-900 dark:text-gray-100 mb-4">
              {{ t('settings.storage.storageOverview') }}
            </h3>

            <div class="space-y-4 text-sm">
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <UIcon name="i-lucide-hard-drive" class="w-4 h-4 text-blue-500" />
                  <span>{{ t('settings.storage.totalFiles') }}</span>
                </div>
                <span class="font-medium text-gray-900 dark:text-gray-100">
                  {{ totalFiles }}
                </span>
              </div>

              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <UIcon name="i-lucide-database" class="w-4 h-4 text-blue-500" />
                  <span>{{ t('settings.storage.totalSize') }}</span>
                </div>
                <span class="font-medium text-gray-900 dark:text-gray-100">
                  {{ totalSize }}
                </span>
              </div>

              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <UIcon name="i-lucide-folder" class="w-4 h-4 text-blue-500" />
                  <span>{{ t('settings.storage.activeFolders') }}</span>
                </div>
                <span class="font-medium text-gray-900 dark:text-gray-100">
                  {{ activeFolders }}
                </span>
              </div>
            </div>
          </UCard>
        </div>

        <!-- Quick Upload Section -->
        <div v-if="!selectedFolder && storageFolders.length > 0" class="quick-upload mt-8">
          <div class="bg-white border border-gray-200 rounded-lg p-6">
            <h3 class="text-lg font-semibold text-gray-900 mb-4">
              {{ t('settings.storage.quickUpload') }}
            </h3>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div v-for="folder in storageFolders.slice(0, 2)" :key="folder.name">
                <h4 class="font-medium text-gray-700 mb-2">{{ folder.label }}</h4>
                <p class="text-sm text-gray-600 mb-3">
                  {{ folder.description }}
                </p>
                <FileUpload :folder="folder.name" :allowed-types="folder.allowedTypes" :max-size="folder.maxSize"
                  @upload-complete="handleUploadComplete" @upload-error="handleUploadError" />
              </div>
            </div>
          </div>
        </div>

        <!-- Selected Folder Browser -->
        <div v-if="selectedFolder" class="mt-8">
          <div class="flex items-center justify-between mb-6">
            <div>
              <h2 class="text-2xl font-semibold text-gray-900 dark:text-gray-100">
                {{ getFolderLabel(selectedFolder) }}
              </h2>
              <p class="text-gray-600 dark:text-gray-400">
                {{ getFolderDescription(selectedFolder) }}
              </p>
            </div>

            <div class="flex items-center space-x-3">
              <UButton variant="ghost" @click="selectedFolder = null">
                <UIcon name="i-lucide-arrow-left" class="w-4 h-4 mr-2" />
                {{ t('settings.storage.backToOverview') }}
              </UButton>

              <UButton @click="refreshFolderFiles" :loading="refreshing" variant="outline" size="sm">
                <UIcon name="i-lucide-refresh-cw" class="w-4 h-4 mr-2" />
                {{ t('common.refresh') }}
              </UButton>

              <UButton v-if="canUpload" @click="showUploadModal = true" color="primary" size="sm">
                <UIcon name="i-lucide-upload" class="w-4 h-4 mr-2" />
                {{ t('settings.storage.uploadFiles') }}
              </UButton>
            </div>
          </div>

          <FileBrowser ref="fileBrowserRef" :folder="selectedFolder"
            :allowed-types="getFolderAllowedTypes(selectedFolder)" :max-size="getFolderMaxSize(selectedFolder)" />
        </div>

      </div>

      <!-- Upload Modal -->
      <UModal v-model:open="showUploadModal" :title="t('settings.storage.uploadFiles')" :description="t('settings.storage.uploadFilesDescription')">
        <template #body>
          <FileUpload :folder="selectedFolder || 'public'"
            :allowed-types="selectedFolder ? getFolderAllowedTypes(selectedFolder) : (storageFolders.find(f => f.name === 'public')?.allowedTypes || [])"
            :max-size="selectedFolder ? getFolderMaxSize(selectedFolder) : (storageFolders.find(f => f.name === 'public')?.maxSize || '10MB')"
            @upload-complete="handleUploadComplete" @upload-error="handleUploadError" />
        </template>
      </UModal>

      <!-- Footer -->
      <SystemFooter />
    </template>
  </UDashboardPanel>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import type { ApiResponse } from '~/utils/api-response';
import SystemFooter from '~/components/SystemFooter.vue';
import { useAuthStore } from '@/stores/auth';
import FileBrowser from '~/components/storage/FileBrowser.vue';
import FileUpload from '~/components/storage/FileUpload.vue';

definePageMeta({
  middleware: ['require-auth'],
});

// Composables
const toast = useToast();
const authStore = useAuthStore();
const { t } = useI18n();

// State
const selectedFolder = ref<string | null>(null);
const fileBrowserRef = ref<InstanceType<typeof FileBrowser> | null>(null);
const storageStats = ref({
  totalFiles: 0,
  totalSize: '0 B',
  folderStats: {} as Record<string, { fileCount: number; totalSize: string }>,
});
const refreshing = ref(false);
const showUploadModal = ref(false);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const folderConfigs = ref<Record<string, any>>({});
const loadingFolders = ref(false);
// Why the folder list could not be read, if it could not: 'denied' when the
// account has no access (403), 'failed' for anything else. The page used to
// show "0 files / 0 B / 0 folders" in both cases, as if storage were empty.
const loadProblem = ref<'denied' | 'failed' | null>(null);

// Computed
const storageFolders = computed(() => {
  return Object.entries(folderConfigs.value).map(([name, config]) => {
    // Determine if folder is enabled based on access level and permissions
    let enabled = true;
    if (config.access === 'private') {
      enabled = authStore.hasPermission('storage:admin');
    } else if (config.access === 'authenticated') {
      enabled = !!authStore.user; // Any authenticated user
    } else {
      enabled = true; // public
    }

    return {
      name,
      label: getFolderLabelFromName(name),
      description: config.description || '',
      icon: getFolderIcon(name),
      enabled,
      fileCount: storageStats.value.folderStats[name]?.fileCount || 0,
      totalSize: storageStats.value.folderStats[name]?.totalSize || '0 B',
      allowedTypes: config.allowed_types || [],
      maxSize: config.max_size || '10MB',
    };
  });
});

const totalFiles = computed(() => storageStats.value.totalFiles);
const totalSize = computed(() => storageStats.value.totalSize);
const activeFolders = computed(
  () => storageFolders.value.filter((f) => f.enabled).length
);

const breadcrumbItems = computed(() => [
  { label: t('common.home'), to: '/' },
  { label: t('settings.title'), to: '/settings' },
  { label: t('settings.storage.title'), to: '/settings/storage' },
]);

// Methods
const selectFolder = (folderName: string) => {
  selectedFolder.value = folderName;
};

const getFolderLabel = (folderName: string): string => {
  const folder = storageFolders.value.find((f) => f.name === folderName);
  return folder?.label || folderName;
};

const getFolderDescription = (folderName: string): string => {
  const folder = storageFolders.value.find((f) => f.name === folderName);
  return folder?.description || '';
};

const getFolderAllowedTypes = (folderName: string): string[] => {
  const folder = storageFolders.value.find((f) => f.name === folderName);
  return folder?.allowedTypes || [];
};

const getFolderMaxSize = (folderName: string): string => {
  const folder = storageFolders.value.find((f) => f.name === folderName);
  return folder?.maxSize || '10MB';
};

const getFolderIcon = (folderName: string): string => {
  const iconMap: Record<string, string> = {
    public: 'i-lucide-globe',
    sessions: 'i-lucide-video',
    permits: 'i-lucide-file-text',
    private: 'i-lucide-lock',
    icons: 'i-lucide-image',
  };
  return iconMap[folderName] || 'i-lucide-folder';
};

const getFolderLabelFromName = (name: string): string => {
  const labelMap: Record<string, string> = {
    public: t('settings.storage.folders.public'),
    sessions: t('settings.storage.folders.sessions'),
    permits: t('settings.storage.folders.permits'),
    private: t('settings.storage.folders.private'),
    icons: t('settings.storage.folders.icons'),
  };
  return labelMap[name] || name.charAt(0).toUpperCase() + name.slice(1);
};

const getFolderIconColor = (_folderName: string): string => {
  return 'text-blue-500';
};

const canUpload = computed(() => {
  return authStore.hasPermission('storage:upload');
});

const refreshFolderFiles = async () => {
  if (!selectedFolder.value) return;

  refreshing.value = true;
  try {
    // Refresh the FileBrowser component's file list
    if (
      fileBrowserRef.value &&
      typeof fileBrowserRef.value.refreshFiles === 'function'
    ) {
      await fileBrowserRef.value.refreshFiles();
    }

    // Also refresh storage stats
    await loadStorageStats();

    toast.add({
      title: t('common.success'),
      description: t('settings.storage.storageInformationRefreshed'),
      color: 'primary',
    });
  } catch {
    toast.add({
      title: t('common.error'),
      description: t('settings.storage.failedToRefresh'),
      color: 'error',
    });
  } finally {
    refreshing.value = false;
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const handleUploadComplete = (uploadedFiles: any[]) => {
  toast.add({
    title: t('settings.storage.uploadComplete'),
    description: t('settings.storage.filesUploadedSuccessfully', { count: uploadedFiles.length }),
    color: 'primary',
  });
  showUploadModal.value = false;
  // Refresh storage stats to show updated file counts
  loadStorageStats();
};

const handleUploadError = (error: string) => {
  toast.add({
    title: t('settings.storage.uploadFailed'),
    description: error,
    color: 'error',
  });
};

const loadStorageConfig = async () => {
  try {
    loadingFolders.value = true;
    const response = (await useNuxtApp().$civicApi(
      '/api/v1/storage/config'
    )) as ApiResponse<{
      config?: { folders?: Record<string, unknown> };
    }>;

    if (response.success && response.data?.config?.folders) {
      folderConfigs.value = response.data.config.folders;
      loadProblem.value = null;
    } else {
      console.error('Failed to load storage config:', response);
      folderConfigs.value = {};
      loadProblem.value = 'failed';
    }
  } catch (error) {
    console.error('Failed to load storage config:', error);
    folderConfigs.value = {};
    const status =
      (error as { status?: number; statusCode?: number })?.status ??
      (error as { statusCode?: number })?.statusCode;
    loadProblem.value = status === 403 ? 'denied' : 'failed';
  } finally {
    loadingFolders.value = false;
  }
};

const loadStorageStats = async () => {
  try {
    // Load stats for each folder
    for (const folder of storageFolders.value) {
      if (folder.enabled) {
        const response = (await useNuxtApp().$civicApi(
          `/api/v1/storage/folders/${folder.name}/files`
        )) as ApiResponse<{ files: Array<{ size: number }> }>;

        if (response.success) {
          const files = response.data.files;
          const totalSize = files.reduce((sum, file) => sum + file.size, 0);

          storageStats.value.folderStats[folder.name] = {
            fileCount: files.length,
            totalSize: formatFileSize(totalSize),
          };
        }
      }
    }

    // Calculate totals
    storageStats.value.totalFiles = Object.values(
      storageStats.value.folderStats
    ).reduce((sum, stats) => sum + stats.fileCount, 0);

    const totalSizeBytes = Object.values(storageStats.value.folderStats).reduce(
      (sum, stats) => sum + parseFileSize(stats.totalSize || '0 B'),
      0
    );

    storageStats.value.totalSize = formatFileSize(totalSizeBytes);
  } catch (error) {
    console.error('Failed to load storage stats:', error);
  }
};

const formatFileSize = (bytes: number): string => {
  if (bytes === 0) return '0 B';

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

const parseFileSize = (sizeStr: string): number => {
  const units: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 * 1024,
    GB: 1024 * 1024 * 1024,
  };

  const match = sizeStr.match(/^(\d+(?:\.\d+)?)\s*([KMGT]?B)$/i);
  if (!match || !match[1] || !match[2]) return 0;

  const value = parseFloat(match[1]);
  const unit = match[2].toUpperCase();

  return value * (units[unit] || 1);
};

// Lifecycle
onMounted(async () => {
  // Load folder config first, then stats
  await loadStorageConfig();
  await loadStorageStats();
});
</script>

<style scoped>
.page-header {
  /* @apply text-center; */
}

/* Storage folder grid: 1 / 3 / 6 columns */
.storage-grid {
  display: grid;
  grid-template-columns: repeat(1, minmax(0, 1fr));
  gap: 1.5rem;
  /* 24px ~ Tailwind gap-6 */
}

@media (min-width: 768px) {

  /* md */
  .storage-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (min-width: 1024px) {

  /* lg */
  .storage-grid {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
}
</style>
