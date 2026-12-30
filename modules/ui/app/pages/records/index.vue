<script setup lang="ts">
import SystemFooter from '~/components/SystemFooter.vue';

const { t } = useI18n();
const recordsStore = useRecordsStore();
const authStore = useAuthStore();
const { buildQueryFromState, parseQueryToState } =
  await import('~/composables/useRecordQueryState');

// Route and router for URL state management
const route = useRoute();

// Reactive data
const searchQuery = ref('');
const filters = ref({
  search: '',
  types: [] as string[],
  statuses: [] as string[],
});
const page = ref(1);
const pageSize = ref(50); // Default page size
const sort = ref<
  'relevance' | 'updated_desc' | 'created_desc' | 'title_asc' | 'title_desc'
>(
  'created_desc' // Default for records listing
);
const filtersResetKey = ref(0);

// Track when user is typing/searching (for showing loading state)
const isSearching = ref(false);

// URL state management functions
const updateURL = () => {
  const query = buildQueryFromState({
    search: searchQuery.value,
    types: filters.value.types,
    statuses: filters.value.statuses,
    page: page.value,
    pageSize: pageSize.value,
    sort: sort.value,
  });
  // The route changes a moment after this call (the router waits for the
  // browser to paint), and the watcher below then sees a new query. Mark it as
  // ours: it says what the page already holds, so there is nothing to restore.
  // Restoring it put the text of that moment back over what had been typed
  // since.
  initialQuery.value = JSON.stringify(query);
  navigateTo({ query }, { replace: true });
};

const restoreFromURL = () => {
  const state = parseQueryToState(route);
  if (state.search) {
    searchQuery.value = state.search;
    filters.value.search = state.search;
  }
  if (state.types) filters.value.types = state.types;
  if (state.statuses) filters.value.statuses = state.statuses;
  if (state.page) page.value = state.page;
  if (state.pageSize) {
    pageSize.value = state.pageSize;
    recordsStore.setPageSize(state.pageSize);
  }
  if (state.sort) {
    // Sanitize: relevance is only valid when there's a search query
    if (state.sort === 'relevance' && !searchQuery.value) {
      sort.value = 'created_desc';
    } else {
      sort.value = state.sort;
    }
  } else {
    // Set default based on context
    sort.value = searchQuery.value ? 'relevance' : 'created_desc';
  }
};

// Handle search input changes (only updates local state, doesn't execute search)
const handleSearch = (query: string) => {
  // The first character makes this a search, and a search is sorted by
  // relevance unless the reader chose another order. Choose it here, quietly,
  // as restoreFromURL and handleSearchSubmit do. Left to RecordSearch, the
  // switch comes back as a sortChange event — the event for a sort the reader
  // picked — and the page answered a keystroke by going to page 1, writing the
  // unfinished text to the URL and loading the list (or searching) again.
  // RecordSearch has nothing left to announce because it is told the sort
  // before it is told that a search has begun: `sort` comes before
  // `is-searching`, in the template below and among its own props.
  if (query && !searchQuery.value && sort.value === 'created_desc') {
    sort.value = 'relevance';
  }
  searchQuery.value = query;
  filters.value.search = query;
  // Don't update URL or trigger search - wait for Enter key or suggestion click
};

// Handle search submission (Enter key or suggestion click)
const handleSearchSubmit = (query?: string) => {
  const queryToUse = query !== undefined ? query : searchQuery.value;
  searchQuery.value = queryToUse;
  filters.value.search = queryToUse;

  // A plain list cannot be sorted by relevance (the server answers 400), so
  // an empty search goes back to the list's own order, in the URL too.
  if (!queryToUse?.trim() && sort.value === 'relevance')
    sort.value = 'created_desc';
  const trimmedQuery = queryToUse?.trim() || '';

  // Both branches below load page 1, and the URL written next has to say so.
  // (It used to be right by accident: the first character typed had already
  // sent the reader back to page 1.)
  page.value = 1;
  // Update URL when search is actually submitted
  updateURL();

  // Execute search or load initial records
  if (trimmedQuery.length === 0) {
    // Clear search
    isSearching.value = false;
    const typeFilter =
      filters.value.types.length > 0
        ? filters.value.types.join(',')
        : undefined;
    const statusFilter =
      filters.value.statuses.length > 0
        ? filters.value.statuses.join(',')
        : undefined;
    recordsStore.loadInitialRecords({
      type: typeFilter,
      status: statusFilter,
      sort: sort.value,
    });
  } else {
    // Execute search (no minimum character requirement when user explicitly submits)
    isSearching.value = true;
    const typeFilter =
      filters.value.types.length > 0
        ? filters.value.types.join(',')
        : undefined;
    const statusFilter =
      filters.value.statuses.length > 0
        ? filters.value.statuses.join(',')
        : undefined;
    // Set sort to relevance for search if not already set
    if (!sort.value || sort.value === 'created_desc') {
      sort.value = 'relevance';
    }
    recordsStore.searchRecords(trimmedQuery, {
      type: typeFilter,
      status: statusFilter,
      page: 1, // Always start at page 1 for new searches
      sort: sort.value,
    });
    isSearching.value = false;
  }
};

// Handle filter changes
const handleFilterChange = (newFilters: {
  search: string;
  types: string[];
  statuses: string[];
}) => {
  filters.value = newFilters;
  page.value = 1; // Reset to page 1 when filters change
  updateURL();

  // Trigger search with new filters
  const typeFilter =
    newFilters.types.length > 0 ? newFilters.types.join(',') : undefined;
  const statusFilter =
    newFilters.statuses.length > 0 ? newFilters.statuses.join(',') : undefined;

  // Only use searchRecords if there's a search query with at least 3 characters
  const trimmedQuery = searchQuery.value?.trim() || '';
  if (trimmedQuery.length >= 3) {
    // Reset to page 1 when filters change during search
    page.value = 1;
    recordsStore.searchRecords(trimmedQuery, {
      type: typeFilter,
      status: statusFilter,
      page: 1,
      sort: sort.value,
    });
  } else {
    // Sanitize sort: relevance is only valid for search, not for records listing
    const sanitizedSort =
      sort.value === 'relevance' ? 'created_desc' : sort.value;
    recordsStore.loadInitialRecords({
      type: typeFilter,
      status: statusFilter,
      sort: sanitizedSort,
    });
  }
};

const resetAllFilters = async () => {
  searchQuery.value = '';
  filters.value = {
    search: '',
    types: [],
    statuses: [],
  };
  page.value = 1;
  if (sort.value === 'relevance') sort.value = 'created_desc';
  filtersResetKey.value += 1;
  updateURL();
  await recordsStore.loadInitialRecords({});
};

// Handle pagination changes
const handlePageChange = async (newPage: number) => {
  page.value = newPage;
  updateURL();
  await loadRecordsFromState();
  scrollToTop();
};

const handlePageSizeChange = async (newSize: number) => {
  pageSize.value = newSize;
  page.value = 1;
  recordsStore.setPageSize(newSize);
  updateURL();
  await loadRecordsFromState();
  scrollToTop();
};

// Function to load records based on current state
const loadRecordsFromState = async () => {
  // Prevent duplicate concurrent calls
  if (isLoading.value) {
    return;
  }

  const typeFilter =
    filters.value.types.length > 0 ? filters.value.types.join(',') : undefined;
  const statusFilter =
    filters.value.statuses.length > 0
      ? filters.value.statuses.join(',')
      : undefined;

  // Ensure pageSize is synced to store
  recordsStore.setPageSize(pageSize.value);

  // Ensure we have a valid search query with at least 3 characters before calling searchRecords
  const trimmedQuery = searchQuery.value?.trim() || '';
  if (trimmedQuery.length >= 3) {
    // URL has a search query with at least 3 chars, trigger search with page-based pagination
    await recordsStore.searchRecords(trimmedQuery, {
      type: typeFilter,
      status: statusFilter,
      page: page.value,
      sort: sort.value,
    });
  } else {
    // No search query or less than 3 chars, load page using page-based pagination
    // Sanitize sort: relevance is only valid for search, not for records listing
    const sanitizedSort =
      sort.value === 'relevance' ? 'created_desc' : sort.value;
    await recordsStore.loadPage(page.value, {
      type: typeFilter,
      status: statusFilter,
      sort: sanitizedSort,
    });
  }
};

// The query the page state is in step with: the one it was last restored
// from, or the one updateURL last wrote. A route change to anything else came
// from outside the page (a link, back/forward).
const initialQuery = ref<string | null>(null);
const isInitialMount = ref(true);
const isLoading = ref(false); // Guard to prevent duplicate loads

// On mounted - restore from URL and fetch data
onMounted(async () => {
  // Skip if not on client side (SSR)
  if (!import.meta.client) return;

  // Prevent duplicate calls
  if (isLoading.value) return;
  isLoading.value = true;

  try {
    // Restore state from URL first
    restoreFromURL();
    // Store initial query state BEFORE loading (to prevent watcher from triggering)
    initialQuery.value = JSON.stringify(route.query);
    // Load records based on restored state
    await loadRecordsFromState();
  } finally {
    // Mark initial mount as complete
    isInitialMount.value = false;
    isLoading.value = false;
  }
});

// Watch for route query changes (e.g., browser back/forward)
// Use immediate: false to prevent firing on initial mount
watch(
  () => route.query,
  async (newQuery, oldQuery) => {
    // Skip watcher on initial mount - onMounted handles it
    if (isInitialMount.value || isLoading.value) return;

    // Skip if oldQuery is null/undefined (first watch after mount)
    if (!oldQuery) return;

    const newQueryString = JSON.stringify(newQuery);
    const oldQueryString = JSON.stringify(oldQuery);

    // Only run if query actually changed
    if (
      newQueryString === oldQueryString ||
      newQueryString === initialQuery.value
    ) {
      return;
    }

    isLoading.value = true;
    try {
      // Update initial query reference
      initialQuery.value = newQueryString;

      // Restore state from URL when route changes
      restoreFromURL();

      // Don't reload records if search query is 1-2 characters (user is still typing)
      const trimmedSearchQuery = searchQuery.value?.trim() || '';
      if (trimmedSearchQuery.length > 0 && trimmedSearchQuery.length < 3) {
        // User is typing 1-2 characters - don't reload records, just update state
        return;
      }

      // Reload records based on new state
      await loadRecordsFromState();
    } finally {
      isLoading.value = false;
    }
  },
  { deep: true, immediate: false }
);

const breadcrumbItems = computed(() => [
  {
    label: t('common.home'),
    to: '/',
  },
  {
    label: t('records.allRecords'),
  },
]);

// Breadcrumbs ref for scroll-to-top functionality
const breadcrumbsRef = ref<HTMLElement | undefined>();

// Scroll to top helper - scrolls the scrollable pane inside the dashboard panel
// The pending scroll is dropped when the page goes away: a reader who has left
// must not be scrolled, and the timer must not outlive the page's DOM.
let scrollTimer: ReturnType<typeof setTimeout> | undefined;
onUnmounted(() => clearTimeout(scrollTimer));
const scrollToTop = () => {
  // Use a small delay to ensure DOM updates are complete before scrolling
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    // Find the scrollable container (the div with overflow-y-auto inside dashboard panel)
    const dashboardPanel = document.querySelector('[id^="dashboard-panel"]');
    if (dashboardPanel) {
      const scrollablePane = dashboardPanel.querySelector(
        '.overflow-y-auto'
      ) as HTMLElement;
      if (scrollablePane) {
        scrollablePane.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
    }
    // Fallback to window scroll if we can't find the pane
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, 100);
};
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar>
        <template #title>
          <h1 class="text-2xl font-semibold">{{ t('records.allRecords') }}</h1>
        </template>
        <template #description>
          {{ t('records.browseCatalog') }}
        </template>
        <template #right>
          <div class="flex items-center gap-2">
            <HeaderActions
              v-if="
                authStore.isLoggedIn &&
                authStore.hasPermission('records:create')
              "
              :actions="[
                {
                  label: t('records.createRecord'),
                  icon: 'i-lucide-plus',
                  to: '/records/new',
                  color: 'primary',
                },
              ]"
            />
          </div>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="space-y-6">
        <UBreadcrumb ref="breadcrumbsRef" :items="breadcrumbItems" />

        <!-- Search and Filters Component -->
        <RecordSearch
          :key="filtersResetKey"
          :initial-filters="filters"
          :sort="sort"
          :is-searching="!!searchQuery"
          @search="handleSearch"
          @search-submit="handleSearchSubmit"
          @filter-change="handleFilterChange"
          @sort-change="
            (newSort) => {
              sort = newSort;
              page = 1;
              updateURL();
              loadRecordsFromState();
            }
          "
        />

        <!-- Records List Component -->
        <RecordList
          :filters="filters"
          :search-query="searchQuery"
          :breadcrumbs-ref="breadcrumbsRef"
          :is-searching="isSearching"
          :current-page="page"
          :page-size="pageSize"
          @reset-filters="resetAllFilters"
          @page-change="handlePageChange"
          @page-size-change="handlePageSizeChange"
        />

        <!-- Footer -->
        <SystemFooter />
      </div>
    </template>
  </UDashboardPanel>
</template>
