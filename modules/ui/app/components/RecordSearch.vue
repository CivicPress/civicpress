<script setup lang="ts">
import { useRecordTypes } from '~/composables/useRecordTypes';
import { useRecordStatuses } from '~/composables/useRecordStatuses';
import { useSearchSuggestions } from '~/composables/useSearchSuggestions';

// Props
interface Props {
  initialFilters?: {
    search?: string;
    types?: string[];
    statuses?: string[];
  };
  recordType?: string | null; // Pre-select a specific record type
  disableTypeFilter?: boolean; // Disable type filter (for type-specific pages)
  sort?:
    | 'relevance'
    | 'updated_desc'
    | 'created_desc'
    | 'title_asc'
    | 'title_desc';
  isSearching?: boolean; // Whether we're in search mode (affects sort options)
}

const props = withDefaults(defineProps<Props>(), {
  initialFilters: () => ({}),
  recordType: null,
  disableTypeFilter: false,
  sort: 'created_desc',
  isSearching: false,
});

// Emits
const emit = defineEmits<{
  search: [query: string]; // Emitted on every keystroke (for suggestions)
  searchSubmit: [query: string]; // Emitted on Enter key or suggestion click
  filterChange: [
    filters: { search: string; types: string[]; statuses: string[] },
  ];
  sortChange: [
    sort:
      | 'relevance'
      | 'updated_desc'
      | 'created_desc'
      | 'title_asc'
      | 'title_desc',
  ];
}>();

// Composables
const {
  loading: recordTypesLoading,
  error: recordTypesError,
  fetchRecordTypes,
  getRecordTypeLabel,
  getRecordTypeOptions,
} = useRecordTypes();

const {
  loading: recordStatusesLoading,
  error: recordStatusesError,
  fetchRecordStatuses,
  recordStatusOptions,
} = useRecordStatuses();

// Search suggestions composable
const {
  words: suggestionWords,
  titles: suggestionTitles,
  isLoading: suggestionsLoading,
  fetchSuggestions,
  clearSuggestions,
} = useSearchSuggestions();

// Record utilities composable
const { getTypeLabel, getStatusLabel } = useRecordUtils();

// i18n
const { t } = useI18n();

// Reactive data
const searchQuery = ref(props.initialFilters.search || '');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const selectedRecordTypes = ref<any[]>([]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const selectedRecordStatuses = ref<any[]>([]);
const selectedSort = ref(
  props.sort || (props.isSearching ? 'relevance' : 'created_desc')
);
const inputHasFocus = ref(false);

// Track if we're syncing from props to prevent emitting during initial sync
const isSyncingFromProps = ref(false);

// Watch for changes to initialFilters.search prop (e.g., from URL restoration)
watch(
  () => props.initialFilters.search,
  (newSearch) => {
    if (newSearch !== undefined && newSearch !== searchQuery.value) {
      isSyncingFromProps.value = true;
      searchQuery.value = newSearch || '';
      // Reset flag after next tick to allow the searchQuery watch to skip emitting
      nextTick(() => {
        isSyncingFromProps.value = false;
      });
    }
  },
  { immediate: true }
);

// Initialize filters based on props
onMounted(async () => {
  await Promise.all([fetchRecordTypes(), fetchRecordStatuses()]);

  // Initialize filters
  if (props.initialFilters.types) {
    selectedRecordTypes.value = props.initialFilters.types.map((type) => ({
      value: type,
      label: getTypeLabel(type),
    }));
  }

  if (props.initialFilters.statuses) {
    selectedRecordStatuses.value = props.initialFilters.statuses.map(
      (status) => ({
        value: status,
        label: getStatusLabel(status),
      })
    );
  }

  // Pre-select record type if specified
  if (props.recordType) {
    const typeOption = recordTypeOptionsComputed.value.find(
      (option) => option.value === props.recordType
    );
    if (typeOption) {
      selectedRecordTypes.value = [typeOption];
    }
  }
});
/** Local select-option shape shared by the type/status/sort selects below. */
interface FacetOption {
  label: string;
  value: string;
  icon?: string;
}

// Facet counts from store
const recordsStore = useRecordsStore();
const typeFacetItems = computed(() => {
  const options = recordTypeOptionsComputed.value;
  const counts = recordsStore.facetCounts.types || {};
  return options.map((opt) => ({
    ...opt,
    label: `${opt.label} (${counts[opt.value] || 0})`,
  }));
});

const statusFacetItems = computed(() => {
  const options = recordStatusOptionsComputed.value;
  const counts = recordsStore.facetCounts.statuses || {};
  return options.map((opt) => ({
    ...opt,
    label: `${opt.label} (${counts[opt.value] || 0})`,
  }));
});

// Computed properties for select options
const recordTypeOptionsComputed = computed<FacetOption[]>(() => {
  return (getRecordTypeOptions() as FacetOption[]).map((option) => {
    return {
      label: option.label,
      icon: option.icon,
      value: option.value,
    };
  });
});

// Sort options - different for search vs records listing
const sortOptions = computed(() => {
  if (props.isSearching) {
    // Search context - include relevance
    return [
      { value: 'relevance', label: t('records.sort.relevance') },
      { value: 'updated_desc', label: t('records.sort.updatedDesc') },
      { value: 'created_desc', label: t('records.sort.createdDesc') },
      { value: 'title_asc', label: t('records.sort.titleAsc') },
      { value: 'title_desc', label: t('records.sort.titleDesc') },
    ];
  } else {
    // Records listing context - no relevance
    return [
      { value: 'created_desc', label: t('records.sort.createdDesc') },
      { value: 'updated_desc', label: t('records.sort.updatedDesc') },
      { value: 'title_asc', label: t('records.sort.titleAsc') },
      { value: 'title_desc', label: t('records.sort.titleDesc') },
    ];
  }
});

// Type guard for sort options
const isValidSortOption = (
  value: string
): value is
  | 'relevance'
  | 'updated_desc'
  | 'created_desc'
  | 'title_asc'
  | 'title_desc' => {
  return [
    'relevance',
    'updated_desc',
    'created_desc',
    'title_asc',
    'title_desc',
  ].includes(value);
};

// Computed property to get the selected sort option object
const selectedSortOption = computed({
  get: () => {
    return (
      sortOptions.value.find((opt) => opt.value === selectedSort.value) ||
      sortOptions.value[0]
    );
  },
  set: (option: { value?: string } | string | null | undefined) => {
    if (option && typeof option === 'object' && option.value) {
      if (isValidSortOption(option.value)) {
        selectedSort.value = option.value;
        emit('sortChange', option.value);
      }
    } else if (typeof option === 'string' && isValidSortOption(option)) {
      selectedSort.value = option;
      emit('sortChange', option);
    }
  },
});

// Watch for sort prop changes
watch(
  () => props.sort,
  (newSort) => {
    if (newSort && newSort !== selectedSort.value) {
      selectedSort.value = newSort;
    }
  }
);

// Watch for isSearching changes to update default sort
watch(
  () => props.isSearching,
  (isSearching) => {
    if (isSearching && selectedSort.value === 'created_desc') {
      selectedSort.value = 'relevance';
      emit('sortChange', 'relevance');
    } else if (!isSearching && selectedSort.value === 'relevance') {
      selectedSort.value = 'created_desc';
      emit('sortChange', 'created_desc');
    }
  }
);

const recordStatusOptionsComputed = computed<FacetOption[]>(() => {
  return (recordStatusOptions() as FacetOption[]).map((option) => {
    return {
      label: option.label,
      icon: option.icon,
      value: option.value,
    };
  });
});

// Watch for changes and emit events (but skip if syncing from props)
watch(searchQuery, (newQuery, oldQuery) => {
  // Don't emit if we're syncing from props (prevents duplicate API calls on mount)
  if (isSyncingFromProps.value) return;

  // Only emit search event - don't emit filterChange for search query changes
  // Filter changes should only fire when type/status filters change
  emit('search', newQuery);

  // If query was cleared (empty string), submit the search to reset the list
  if (!newQuery || newQuery.trim().length === 0) {
    if (oldQuery && oldQuery.trim().length > 0) {
      // Query was cleared - submit to reset search results
      emit('searchSubmit', '');
    }
    clearSuggestions();
    return;
  }

  // Only fetch suggestions while typing if input has focus
  // This prevents suggestions from appearing after clicking a suggestion
  if (inputHasFocus.value && newQuery && newQuery.trim().length >= 2) {
    fetchSuggestions(newQuery);
  } else {
    clearSuggestions();
  }
});

watch(
  selectedRecordTypes,
  () => {
    emitFilterChange();
  },
  { deep: true }
);

watch(
  selectedRecordStatuses,
  () => {
    emitFilterChange();
  },
  { deep: true }
);

// Emit filter changes
const emitFilterChange = () => {
  type FacetItem = string | { value?: string; id?: string };
  const typeValues = (selectedRecordTypes.value as FacetItem[]).map((item) =>
    typeof item === 'string' ? item : item.value || item.id || ''
  );
  const statusValues = (selectedRecordStatuses.value as FacetItem[]).map(
    (item) => (typeof item === 'string' ? item : item.value || item.id || '')
  );

  emit('filterChange', {
    search: searchQuery.value,
    types: typeValues,
    statuses: statusValues,
  });
};

// Timeout to delay blur handling (allows suggestion clicks to register)
let blurTimeout: ReturnType<typeof setTimeout> | null = null;

// Search suggestions
const handleInputFocus = () => {
  // Clear any pending blur timeout
  if (blurTimeout) {
    clearTimeout(blurTimeout);
    blurTimeout = null;
  }
  inputHasFocus.value = true;
  // Fetch suggestions when input gains focus (if query has 2+ characters)
  if (searchQuery.value && searchQuery.value.trim().length >= 2) {
    fetchSuggestions(searchQuery.value);
  }
};

const handleInputBlur = () => {
  // Delay blur handling slightly to allow suggestion clicks to register
  blurTimeout = setTimeout(() => {
    inputHasFocus.value = false;
    clearSuggestions();
    blurTimeout = null;
  }, 200); // Small delay to allow click events to fire first
};

// Handle Enter key press to submit search
const handleInputKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    clearSuggestions();
    emit('searchSubmit', searchQuery.value);
  }
};

const handleSuggestionClick = (suggestion: string) => {
  // Clear any pending blur timeout
  if (blurTimeout) {
    clearTimeout(blurTimeout);
    blurTimeout = null;
  }
  // Remove focus from input to hide suggestions
  inputHasFocus.value = false;
  searchQuery.value = suggestion;
  clearSuggestions();
  // Submit the search when suggestion is clicked
  emit('searchSubmit', suggestion);
};

const handleClickOutside = (event: Event) => {
  const target = event.target as Element;
  // Don't hide suggestions if clicking:
  // 1. Inside the search suggestions container (input + dropdown)
  // 2. On the suggestions dropdown itself
  // 3. On any USelectMenu dropdown (type, status, sort filters)
  const isInSuggestionsContainer = target.closest(
    '.search-suggestions-container'
  );
  const isInSuggestionsDropdown = target.closest(
    '.search-suggestions-dropdown'
  );
  const isInSelectMenu =
    target.closest('[role="listbox"]') ||
    target.closest('[role="option"]') ||
    target.closest('.ui-select-menu') ||
    target.closest('[data-headlessui-state]');

  if (
    !isInSuggestionsContainer &&
    !isInSuggestionsDropdown &&
    !isInSelectMenu
  ) {
    // Clicked outside - remove focus (this will hide suggestions via blur handler)
    inputHasFocus.value = false;
    clearSuggestions();
  }
};

onMounted(() => {
  document.addEventListener('click', handleClickOutside);
});

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside);
  // Clean up blur timeout
  if (blurTimeout) {
    clearTimeout(blurTimeout);
  }
});
</script>

<template>
  <div class="space-y-4">
    <!-- Search and Filters -->
    <div
      class="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-800 dark:bg-gray-900/40 space-y-3"
    >
      <div class="sm:hidden">
        <span class="text-sm font-semibold text-gray-700 dark:text-gray-200">
          Filters
        </span>
      </div>

      <div class="flex flex-col gap-3 sm:flex-row sm:items-center">
        <!-- Search Input with Suggestions -->
        <div class="flex-1 relative search-suggestions-container">
          <UInput
            v-model="searchQuery"
            data-test="search-input"
            @focus="handleInputFocus"
            @blur="handleInputBlur"
            @keydown="handleInputKeydown"
            :placeholder="t('records.filters.searchPlaceholder')"
            icon="i-lucide-search"
            class="w-full"
            :ui="{ trailing: 'pe-1' }"
          >
            <template v-if="searchQuery?.length" #trailing>
              <UButton
                color="neutral"
                variant="link"
                size="sm"
                icon="i-lucide-circle-x"
                :aria-label="t('common.clearSearch')"
                data-test="clear-search"
                @click="searchQuery = ''"
              />
            </template>
          </UInput>

          <!-- Suggestions Dropdown (only show when input has focus) -->
          <div
            v-if="
              inputHasFocus &&
              (suggestionWords.length > 0 || suggestionTitles.length > 0)
            "
            class="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg shadow-lg z-50 max-h-60 overflow-y-auto search-suggestions-dropdown"
          >
            <div class="p-2">
              <div class="text-xs text-gray-500 dark:text-gray-400 mb-2 px-2">
                <UIcon name="i-lucide-lightbulb" class="w-3 h-3 inline mr-1" />
                {{ t('records.filters.suggestions') }}
              </div>

              <!-- Word Suggestions (as badges) -->
              <div v-if="suggestionWords.length > 0" class="mb-2 px-2">
                <div class="flex flex-wrap gap-1.5">
                  <button
                    v-for="word in suggestionWords"
                    :key="`word-${word}`"
                    class="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-md bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-200 hover:bg-blue-100 dark:hover:bg-blue-900/40 border border-blue-200 dark:border-blue-800 transition-colors"
                    @click="handleSuggestionClick(word)"
                  >
                    <UIcon name="i-lucide-hash" class="w-3 h-3" />
                    {{ word }}
                  </button>
                </div>
              </div>

              <!-- Separator between words and titles -->
              <div
                v-if="suggestionWords.length > 0 && suggestionTitles.length > 0"
                class="border-t border-gray-200 dark:border-gray-800 my-2"
              />

              <!-- Title Suggestions (with icons) -->
              <div v-if="suggestionTitles.length > 0">
                <div
                  v-for="title in suggestionTitles"
                  :key="`title-${title}`"
                  class="px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded cursor-pointer text-sm"
                  @click="handleSuggestionClick(title)"
                >
                  <UIcon
                    name="i-lucide-file-text"
                    class="w-3 h-3 inline mr-2 text-gray-400"
                  />
                  {{ title }}
                </div>
              </div>
            </div>
          </div>

          <!-- Loading indicator for suggestions (only show when input has focus) -->
          <div
            v-if="
              inputHasFocus &&
              suggestionsLoading &&
              searchQuery &&
              searchQuery.trim().length >= 2
            "
            class="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg shadow-lg z-50 p-3"
          >
            <div
              class="flex items-center justify-center text-sm text-gray-500 dark:text-gray-400"
            >
              <UIcon
                name="i-lucide-loader-2"
                class="w-4 h-4 animate-spin mr-2"
              />
              {{ t('records.filters.loadingSuggestions') }}
            </div>
          </div>
        </div>

        <USelectMenu
          v-if="!disableTypeFilter"
          v-model="selectedRecordTypes"
          :items="typeFacetItems"
          multiple
          :loading="recordTypesLoading"
          :placeholder="t('records.filters.filterByTypePlaceholder')"
          class="w-full sm:w-48"
        >
          <template #trailing>
            <UButton
              v-if="selectedRecordTypes.length > 0"
              icon="i-lucide-x"
              color="neutral"
              variant="ghost"
              size="xs"
              @click="selectedRecordTypes = []"
            />
          </template>
        </USelectMenu>

        <USelectMenu
          v-model="selectedRecordStatuses"
          :items="statusFacetItems"
          multiple
          :loading="recordStatusesLoading"
          :placeholder="t('records.filters.statusPlaceholder')"
          class="w-full sm:w-48"
        >
          <template #trailing>
            <UButton
              v-if="selectedRecordStatuses.length > 0"
              icon="i-lucide-x"
              color="neutral"
              variant="ghost"
              size="xs"
              @click="selectedRecordStatuses = []"
            />
          </template>
        </USelectMenu>

        <!-- Sort Dropdown -->
        <USelectMenu
          v-model="selectedSortOption"
          :items="sortOptions"
          :placeholder="t('records.filters.sortPlaceholder')"
          class="w-full sm:w-40"
        >
          <template #leading>
            <UIcon name="i-lucide-arrow-up-down" class="w-4 h-4" />
          </template>
        </USelectMenu>
      </div>
    </div>

    <!-- Records Summary -->
    <div class="text-sm text-gray-600">
      <span
        v-if="
          selectedRecordTypes.length > 0 ||
          selectedRecordStatuses.length > 0 ||
          searchQuery
        "
      >
        {{ t('records.filters.showingFilteredRecords') }}
        <span v-if="disableTypeFilter && recordType" class="text-gray-500">
          ({{ getRecordTypeLabel(recordType) }} {{ t('common.only') }})
        </span>
      </span>
      <span v-else>
        <span v-if="disableTypeFilter && recordType">
          {{
            t('records.filters.showingAllTypeRecords', {
              type: getRecordTypeLabel(recordType),
            })
          }}
        </span>
        <span v-else>{{ t('records.filters.showingAllRecords') }}</span>
      </span>
    </div>

    <!-- Error Display -->
    <UAlert
      v-if="recordTypesError"
      color="error"
      variant="soft"
      :title="recordTypesError"
      icon="i-lucide-alert-circle"
    />
    <UAlert
      v-if="recordStatusesError"
      color="error"
      variant="soft"
      :title="recordStatusesError"
      icon="i-lucide-alert-circle"
    />
  </div>
</template>
