<script setup lang="ts">
import type { User } from '~/types/user';
import { extractErrorMessage, type ApiResponse } from '~/utils/api-response';
import type { AuthUserResponse } from '~/types/api-responses';
import SystemFooter from '~/components/SystemFooter.vue';

// Page metadata
definePageMeta({
  title: 'View User',
  requiresAuth: true,
  layout: 'default',
  middleware: ['require-auth'],
});

// Route parameters
const route = useRoute();
const username = route.params.username as string;

// Reactive state
const user = ref<User | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);

// Auth store for permissions
const authStore = useAuthStore();
const { t } = useI18n();
const { formatDate } = useRecordUtils();

// Permissions
const isSelf = computed(() => authStore.currentUser?.username === username);
const canEditUsers = computed(() => authStore.hasPermission('users:manage'));
const canViewPage = computed(() => isSelf.value || canEditUsers.value);

// Computed properties
const pageTitle = computed(() => {
  return user.value
    ? t('settings.users.viewUserTitle', {
        name: user.value.name || user.value.username,
      })
    : t('settings.users.viewUser');
});

const breadcrumbItems = computed(() => [
  { label: t('common.home'), to: '/' },
  { label: t('settings.title'), to: '/settings' },
  // The user list is for people who manage users; on your own page the
  // crumb stays as a label but does not link to a page you cannot open.
  {
    label: t('settings.users.title'),
    ...(canEditUsers.value ? { to: '/settings/users' } : {}),
  },
  {
    label: user.value?.name || user.value?.username || t('settings.users.user'),
  },
]);

// Fetch user data
const fetchUser = async () => {
  loading.value = true;
  error.value = null;

  try {
    const response = (await useNuxtApp().$civicApi(
      `/api/v1/users/${username}`
    )) as ApiResponse<{ user: AuthUserResponse }>;

    if (response.success) {
      user.value = response.data.user as unknown as User;
    } else {
      error.value =
        extractErrorMessage(response) || t('settings.users.failedToFetchUser');
    }
  } catch (err: unknown) {
    console.error('Error fetching user:', err);
    error.value =
      (err instanceof Error ? err.message : '') ||
      t('settings.users.failedToFetchUser');
  } finally {
    loading.value = false;
  }
};

// Fetch user data on mount with guard
onMounted(() => {
  if (!canViewPage.value) {
    // Say why (this used to redirect without a word).
    denyAccess('noAccess', '/settings');
    return;
  }
  fetchUser();
});
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar :title="pageTitle">
        <template #right>
          <HeaderActions
            :actions="[
              {
                label: t('settings.users.backToUsers'),
                icon: 'i-lucide-arrow-left',
                to: '/settings/users',
                color: 'neutral',
                variant: 'outline',
                show: canEditUsers,
              },
              {
                label: t('settings.users.editUserAction'),
                icon: 'i-lucide-edit',
                to: `/settings/users/${username}/edit`,
                color: 'primary',
                show: canEditUsers,
              },
            ]"
          />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="space-y-6">
        <UBreadcrumb :items="breadcrumbItems" />

        <!-- Loading State -->
        <div v-if="loading" class="space-y-4">
          <UCard>
            <div class="flex items-center space-x-3">
              <UIcon
                name="i-lucide-loader-2"
                class="w-6 h-6 animate-spin text-primary-600"
              />
              <div>
                <h2 class="text-xl font-semibold">
                  {{ t('settings.users.loadingUser') }}
                </h2>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  {{ t('settings.users.fetchingUserInformation') }}
                </p>
              </div>
            </div>
          </UCard>
        </div>

        <!-- Error State -->
        <UAlert
          v-else-if="error"
          color="error"
          variant="soft"
          :title="error"
          icon="i-lucide-alert-circle"
        />

        <!-- User Details -->
        <UCard v-else>
          <template #header>
            <div class="flex items-center space-x-3">
              <UIcon name="i-lucide-user" class="w-6 h-6 text-primary-600" />
              <div>
                <h2 class="text-xl font-semibold">
                  {{ t('settings.users.userDetails') }}
                </h2>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  {{ t('settings.users.userDetailsDesc') }}
                </p>
              </div>
            </div>
          </template>

          <div class="space-y-6">
            <!-- User Avatar and Basic Info -->
            <div class="flex items-center space-x-4">
              <UserAvatar v-if="user" :user="user" size="lg" />
              <div>
                <h3 class="text-lg font-semibold">
                  {{ user?.name || user?.username }}
                </h3>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  @{{ user?.username }}
                </p>
                <UBadge
                  :color="
                    user?.role === 'admin'
                      ? 'error'
                      : user?.role === 'clerk'
                        ? 'primary'
                        : 'neutral'
                  "
                  variant="soft"
                >
                  {{ user?.role }}
                </UBadge>
              </div>
            </div>

            <!-- User Details Grid -->
            <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div class="space-y-4">
                <div>
                  <label
                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                    >{{ t('settings.users.emailAddress') }}</label
                  >
                  <p class="text-sm text-gray-900 dark:text-gray-100">
                    {{ user?.email || t('settings.users.noEmail') }}
                  </p>
                </div>
                <div>
                  <label
                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                    >{{ t('settings.users.fullName') }}</label
                  >
                  <p class="text-sm text-gray-900 dark:text-gray-100">
                    {{ user?.name || t('settings.users.noName') }}
                  </p>
                </div>
              </div>
              <div class="space-y-4">
                <div>
                  <label
                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                    >{{ t('settings.users.created') }}</label
                  >
                  <p class="text-sm text-gray-900 dark:text-gray-100">
                    {{
                      user?.created_at
                        ? formatDate(user.created_at)
                        : t('settings.users.unknown')
                    }}
                  </p>
                </div>
                <div>
                  <label
                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                    >{{ t('settings.users.lastUpdated') }}</label
                  >
                  <p class="text-sm text-gray-900 dark:text-gray-100">
                    {{
                      user?.updated_at
                        ? formatDate(user.updated_at)
                        : t('settings.users.unknown')
                    }}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </UCard>
      </div>

      <!-- Footer -->
      <SystemFooter />
    </template>
  </UDashboardPanel>
</template>
