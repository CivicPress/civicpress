import { defineStore } from 'pinia';
import { validateApiResponse } from '~/utils/api-response';
import type { RecordResponse, RecordListResponse } from '~/types/api-responses';

export interface CivicRecord {
  id: string;
  title: string;
  type:
    | 'bylaw'
    | 'ordinance'
    | 'policy'
    | 'proclamation'
    | 'resolution'
    | 'geography'
    | 'session';
  content: string;
  status:
    | 'draft'
    | 'pending_review'
    | 'under_review'
    | 'approved'
    | 'published'
    | 'rejected'
    | 'archived'
    | 'expired'; // Legal status (stored in YAML + DB)
  workflowState?: string; // Internal editorial status (DB-only, never in YAML)
  hasUnpublishedChanges?: boolean; // Indicates if there's a draft version of this published record
  path: string;
  author: string; // Required: primary author username
  authors?: Array<{
    // Optional: detailed author info
    name: string;
    username: string;
    role?: string;
    email?: string;
  }>;
  created_at: string;
  updated_at: string;
  source?: {
    // Optional: for imported/legacy documents
    reference: string;
    original_title?: string;
    original_filename?: string;
    url?: string;
    type?: 'legacy' | 'import' | 'external';
    imported_at?: string;
    imported_by?: string;
  };
  geography?: {
    srid?: number;
    zone_ref?: string;
    bbox?: [number, number, number, number];
    center?: { lon: number; lat: number };
    attachments?: Array<{ path: string; role: string; description?: string }>;
  };
  attachedFiles?: Array<{
    id: string;
    path: string;
    original_name: string;
    description?: string;
    category?:
      | string
      | {
          label: string;
          value: string;
          description: string;
        };
  }>;
  linkedRecords?: Array<{
    id: string;
    type: string;
    description: string;
    path?: string;
    category?: string;
  }>;
  linkedGeographyFiles?: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
  metadata: {
    author?: string;
    created?: string;
    updated?: string;
    tags?: string[];
    module?: string;
    source?: string;
    file_path?: string;
    updated_by?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- metadata is freeform user-supplied JSON; consumers (RecordList) need direct .summary / .description access without per-site narrowing
    [key: string]: any;
  };
}

export interface RecordsState {
  records: CivicRecord[];
  loading: boolean;
  loadingMessage: string;
  error: string | null;
  filters: {
    type?: string;
    status?: string;
    search?: string;
  };
  // Page-based pagination
  currentPage: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  summaryCounts: RecordSummaryCounts | null;
}

interface RecordSummaryCounts {
  total: number;
  types: Record<string, number>;
  statuses: Record<string, number>;
}

const calculateCountsFromRecords = (
  records: CivicRecord[]
): RecordSummaryCounts => {
  const summary: RecordSummaryCounts = {
    total: records.length,
    types: {},
    statuses: {},
  };

  for (const record of records) {
    if (record.type) {
      summary.types[record.type] = (summary.types[record.type] || 0) + 1;
    }
    if (record.status) {
      summary.statuses[record.status] =
        (summary.statuses[record.status] || 0) + 1;
    }
  }

  return summary;
};

// Track last fetch times to prevent duplicate calls (outside store state)
const summaryFetchCache = new Map<string, number>();
const searchFetchCache = new Map<string, number>();

export const useRecordsStore = defineStore('records', {
  state: (): RecordsState => ({
    records: [],
    loading: false,
    loadingMessage: '',
    error: null,
    filters: {},
    currentPage: 1,
    pageSize: 50, // Default page size
    totalCount: 0,
    totalPages: 0,
    summaryCounts: null,
  }),

  getters: {
    /**
     * Facet counts computed from the currently loaded records
     */
    facetCounts: (state) => {
      const summary =
        state.summaryCounts ?? calculateCountsFromRecords(state.records);

      const tags: Record<string, number> = {};
      for (const record of state.records) {
        if (Array.isArray(record.metadata?.tags)) {
          for (const tag of record.metadata.tags) {
            tags[tag] = (tags[tag] || 0) + 1;
          }
        }
      }

      return {
        types: summary.types,
        statuses: summary.statuses,
        tags,
      };
    },
    /**
     * Get filtered records (client-side filtering)
     */
    filteredRecords: (state) => {
      let filtered = state.records;

      // Apply type filter (handle comma-separated values)
      if (state.filters.type) {
        const typeFilters = state.filters.type.split(',').map((t) => t.trim());
        filtered = filtered.filter((record) =>
          typeFilters.includes(record.type)
        );
      }

      // Apply status filter (handle comma-separated values)
      if (state.filters.status) {
        const statusFilters = state.filters.status
          .split(',')
          .map((s) => s.trim());
        filtered = filtered.filter((record) =>
          statusFilters.includes(record.status)
        );
      }

      // Apply search filter (client-side search)
      if (state.filters.search) {
        const search = state.filters.search.toLowerCase();
        filtered = filtered.filter(
          (record) =>
            record.title.toLowerCase().includes(search) ||
            record.content.toLowerCase().includes(search) ||
            record.metadata?.tags?.some((tag: string) =>
              tag.toLowerCase().includes(search)
            ) ||
            false
        );
      }

      return filtered;
    },

    /**
     * Get records grouped by type
     */
    recordsByType: (state) => {
      return state.records.reduce(
        (acc, record) => {
          if (!acc[record.type]) {
            acc[record.type] = [];
          }
          acc[record.type]!.push(record);
          return acc;
        },
        {} as Record<string, CivicRecord[]>
      );
    },

    /**
     * Get records grouped by status
     */
    recordsByStatus: (state) => {
      return state.records.reduce(
        (acc, record) => {
          if (!acc[record.status]) {
            acc[record.status] = [];
          }
          acc[record.status]!.push(record);
          return acc;
        },
        {} as Record<string, CivicRecord[]>
      );
    },

    isLoading: (state) => state.loading,
    recordsError: (state) => state.error,
    currentFilters: (state) => state.filters,
    totalRecords: (state) => state.records.length,
    totalFilteredRecords: (_state) => {
      // Use the filteredRecords getter to get the count
      const store = useRecordsStore();
      return store.filteredRecords.length;
    },

    /**
     * Check if we have more records to load
     */
    hasMoreRecords: (state) => {
      return state.currentPage < state.totalPages;
    },
  },

  actions: {
    /**
     * Replace all records (for fresh loads)
     */
    replaceRecords(newRecords: CivicRecord[]) {
      this.records = [...newRecords];
    },

    /**
     * Add records to existing ones (for loading more)
     */
    addRecords(newRecords: CivicRecord[]) {
      this.records.push(...newRecords);
    },

    /**
     * Fetch aggregated record counts from API (fallback to local counts on error)
     */
    async fetchSummaryCounts(params?: { type?: string; status?: string }) {
      // Create a cache key to prevent duplicate calls with same params
      const cacheKey = JSON.stringify({
        type: params?.type,
        status: params?.status,
      });
      const lastFetchTime = summaryFetchCache.get(cacheKey);
      const now = Date.now();

      // Skip if we fetched this exact query within the last 200ms (prevent rapid duplicate calls)
      if (lastFetchTime && now - lastFetchTime < 200) {
        return;
      }

      // Update cache
      summaryFetchCache.set(cacheKey, now);

      try {
        const queryParams = new URLSearchParams();
        if (params?.type) queryParams.append('type', params.type);
        if (params?.status) queryParams.append('status', params.status);
        const queryString = queryParams.toString();
        const url = `/api/v1/records/summary${
          queryString ? `?${queryString}` : ''
        }`;
        const response = await useNuxtApp().$civicApi(url);
        const data = validateApiResponse<{
          total?: number;
          types?: Record<string, number>;
          statuses?: Record<string, number>;
        }>(response);
        this.summaryCounts = {
          total: data.total || 0,
          types: data.types || {},
          statuses: data.statuses || {},
        };
      } catch {
        // Fallback to counts derived from currently loaded records
        this.summaryCounts = calculateCountsFromRecords(this.records);
      }
    },

    /**
     * Load records for a specific page
     */
    async loadPage(
      page: number,
      params?: { type?: string; status?: string; sort?: string }
    ) {
      // Prevent duplicate concurrent calls
      if (this.loading) {
        return;
      }

      this.loading = true;
      this.loadingMessage = `Loading page ${page}...`;
      this.error = null;

      try {
        const queryParams = new URLSearchParams();
        queryParams.append('page', page.toString());
        queryParams.append('limit', this.pageSize.toString());

        if (params?.type) queryParams.append('type', params.type);
        if (params?.status) queryParams.append('status', params.status);
        if (params?.sort) queryParams.append('sort', params.sort);

        const url = `/api/v1/records?${queryParams.toString()}`;
        const response = await useNuxtApp().$civicApi(url);

        const data = validateApiResponse<RecordListResponse>(response);

        // Replace records with current page's records (not accumulating)
        this.replaceRecords((data.records || []) as unknown as CivicRecord[]);

        // Update pagination state
        this.currentPage = data.currentPage || page;
        this.totalCount = data.totalCount || 0;
        this.totalPages = data.totalPages || 0;

        this.filters = {
          type: params?.type,
          status: params?.status,
        };

        await this.fetchSummaryCounts({
          type: params?.type,
          status: params?.status,
        });
      } catch (error: unknown) {
        const { handleError } = useErrorHandler();
        const errorMessage = handleError(error, {
          title: translate(
            'messages.recordsLoadFailed',
            'Failed to load records'
          ),
          showToast: true,
        });
        this.error = errorMessage;
        throw error;
      } finally {
        this.loading = false;
        this.loadingMessage = '';
      }
    },

    /**
     * Load initial records (page 1) - convenience method
     */
    async loadInitialRecords(params?: {
      type?: string;
      status?: string;
      sort?: string;
    }) {
      this.currentPage = 1;
      return this.loadPage(1, params);
    },

    /**
     * Search records using API with page-based pagination
     */
    async searchRecords(
      query: string,
      params?: { type?: string; status?: string; page?: number; sort?: string }
    ) {
      // Prevent duplicate concurrent calls
      if (this.loading) {
        return;
      }

      // Don't search with empty queries
      if (!query || !query.trim()) {
        console.warn(
          'searchRecords called with empty query, using loadInitialRecords instead'
        );
        return this.loadInitialRecords(params);
      }

      // Create a cache key to prevent duplicate calls with same params
      const cacheKey = JSON.stringify({
        query: query.trim(),
        type: params?.type,
        status: params?.status,
        page: params?.page || 1,
        sort: params?.sort,
      });
      const lastFetchTime = searchFetchCache.get(cacheKey);
      const now = Date.now();

      // Skip if we fetched this exact query within the last 200ms (prevent rapid duplicate calls)
      if (lastFetchTime && now - lastFetchTime < 200) {
        return;
      }

      // Update cache
      searchFetchCache.set(cacheKey, now);

      this.loading = true;
      this.loadingMessage = `Searching for "${query}"...`;
      this.error = null;

      try {
        const queryParams = new URLSearchParams();
        queryParams.append('q', query);
        const pageToLoad = params?.page || 1;
        queryParams.append('page', pageToLoad.toString());
        // API max limit is 300, cap at that
        const apiLimit = Math.min(this.pageSize, 300);
        queryParams.append('limit', apiLimit.toString());

        if (params?.type) queryParams.append('type', params.type);
        if (params?.status) queryParams.append('status', params.status);
        if (params?.sort) queryParams.append('sort', params.sort);

        const url = `/api/v1/search?${queryParams.toString()}`;
        const response = await useNuxtApp().$civicApi(url);

        const data = validateApiResponse<
          RecordListResponse & { results?: RecordResponse[] }
        >(response);
        const apiResults = data.results || [];

        // Replace records with search results (not accumulating - paginated)
        this.replaceRecords(apiResults as unknown as CivicRecord[]);

        // Update pagination state from API response
        this.currentPage = data.currentPage || pageToLoad;
        this.totalCount = data.totalCount || 0;
        this.totalPages = data.totalPages || 0;

        // Update filters
        this.filters = {
          type: params?.type,
          status: params?.status,
          search: query,
        };

        this.summaryCounts = calculateCountsFromRecords(
          apiResults as unknown as CivicRecord[]
        );

        // Clear any previous errors on successful search
        this.error = null;
      } catch (error: unknown) {
        const { handleError } = useErrorHandler();
        const errorMessage = handleError(error, {
          title: translate('messages.searchFailed', 'Search failed'),
          showToast: true,
        });
        this.error = errorMessage;
        // Clear records on search error to avoid showing stale data
        this.replaceRecords([]);
        this.totalCount = 0;
        this.totalPages = 0;
        throw error;
      } finally {
        this.loading = false;
        this.loadingMessage = '';
      }
    },

    /**
     * Fetch a single record by ID
     */
    async fetchRecord(id: string): Promise<CivicRecord | null> {
      try {
        const response = await useNuxtApp().$civicApi(`/api/v1/records/${id}`);

        const apiRecord = validateApiResponse<RecordResponse>(response);

        // Transform API response to match CivicRecord interface. The API
        // returns broad `string` for type/status while CivicRecord uses
        // tight literal-union enums for in-store narrowing; cast at the
        // row → domain boundary since the API contract is the source
        // of truth at runtime.
        const civicRecord = {
          id: apiRecord.id,
          title: apiRecord.title,
          type: apiRecord.type as CivicRecord['type'],
          content: apiRecord.content || '',
          status: (apiRecord.status || 'draft') as CivicRecord['status'],
          path: apiRecord.path || '',
          author: apiRecord.author || 'unknown',
          authors: apiRecord.authors,
          created_at:
            apiRecord.created_at ||
            (apiRecord.created as string | undefined) ||
            '',
          updated_at:
            apiRecord.updated_at ||
            (apiRecord.updated as string | undefined) ||
            '',
          source: apiRecord.source,
          geography: apiRecord.geography as CivicRecord['geography'],
          attachedFiles:
            apiRecord.attachedFiles as CivicRecord['attachedFiles'],
          linkedRecords:
            apiRecord.linkedRecords as CivicRecord['linkedRecords'],
          linkedGeographyFiles:
            apiRecord.linkedGeographyFiles as CivicRecord['linkedGeographyFiles'],
          metadata: (apiRecord.metadata || {}) as CivicRecord['metadata'],
        } satisfies CivicRecord;

        return civicRecord;
      } catch (error: unknown) {
        const { handleError } = useErrorHandler();
        const errorMessage = handleError(error, {
          title: translate(
            'messages.recordLoadFailed',
            'Failed to load the record'
          ),
          showToast: true,
        });
        this.error = errorMessage;
        throw error;
      }
    },

    /**
     * Set loading state with message
     */
    setLoading(loading: boolean, message: string = '') {
      this.loading = loading;
      this.loadingMessage = message;
    },

    /**
     * Set filters
     */
    setFilters(filters: Partial<RecordsState['filters']>) {
      this.filters = { ...this.filters, ...filters };
    },

    /**
     * Clear all filters
     */
    clearFilters() {
      this.filters = {};
    },

    /**
     * Clear all records from the store
     */
    clearRecords() {
      this.records = [];
      this.filters = {};
      this.currentPage = 1;
      this.totalCount = 0;
      this.totalPages = 0;
    },

    /**
     * Set error
     */
    setError(error: string) {
      this.error = error;
    },

    /**
     * Clear error
     */
    clearError() {
      this.error = null;
    },

    /**
     * Update page size for pagination
     */
    setPageSize(size: number) {
      this.pageSize = size;
    },

    /**
     * Get current page size
     */
    getPageSize() {
      return this.pageSize;
    },
  },
});
