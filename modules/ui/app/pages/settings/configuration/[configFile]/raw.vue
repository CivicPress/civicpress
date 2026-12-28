<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar>
        <template #title>
          <h1 class="text-2xl font-semibold">
            {{
              t('settings.configuration.rawPage.title', { file: configFile })
            }}
          </h1>
        </template>
        <template #description>
          {{ t('settings.configuration.rawPage.description') }}
        </template>
        <template #right>
          <div class="flex gap-2">
            <UButton
              color="neutral"
              variant="outline"
              @click="resetToDefaults"
              :loading="resetting"
              >{{ t('settings.configuration.rawPage.resetDefaults') }}
            </UButton>
            <UButton
              color="neutral"
              variant="outline"
              @click="validate"
              :loading="validating"
              >{{ t('settings.configuration.rawPage.validate') }}
            </UButton>
            <UButton
              color="primary"
              @click="save"
              :loading="saving"
              :disabled="!hasChanges"
              >{{ t('common.save') }}</UButton
            >
          </div>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <UBreadcrumb :items="breadcrumbItems" />

      <div class="mt-6 grid gap-4">
        <UAlert v-if="error" color="error" variant="soft">{{ error }}</UAlert>

        <UCard>
          <template #header>
            <div class="flex items-center justify-between">
              <div>
                <h3 class="font-medium">
                  {{ t('settings.configuration.rawPage.content') }}
                </h3>
                <p class="text-sm text-gray-600 dark:text-gray-400">
                  {{ t('settings.configuration.rawPage.path')
                  }}{{ t('common.colon') }} {{ filePath }}
                </p>
              </div>
              <UBadge :color="statusColor" variant="soft">{{
                statusLabel
              }}</UBadge>
            </div>
          </template>

          <div>
            <textarea
              class="w-full font-mono text-sm border rounded p-3 min-h-[720px] bg-white dark:bg-gray-900"
              v-model="yaml"
              spellcheck="false"
            />
          </div>
        </UCard>
      </div>

      <!-- Footer -->
      <SystemFooter />
    </template>
  </UDashboardPanel>
</template>

<script setup lang="ts">
import SystemFooter from '~/components/SystemFooter.vue';
import type { ApiResponse } from '~/utils/api-response';
import { errorMessage } from '~/utils/errors';

definePageMeta({
  requiresAuth: true,
  layout: 'default',
  middleware: ['require-auth', 'require-config-manage'],
});

const route = useRoute();
const configFile = computed(() => route.params.configFile as string);

const { t } = useI18n();

const breadcrumbItems = computed(() => [
  { label: t('common.home'), to: '/' },
  { label: t('settings.title'), to: '/settings' },
  { label: t('settings.configuration.title'), to: '/settings/configuration' },
  { label: t('settings.configuration.rawPage.breadcrumb') },
]);

const yaml = ref('');
const original = ref('');
const loading = ref(false);
const saving = ref(false);
const resetting = ref(false);
const validating = ref(false);
const error = ref<string | null>(null);
const validation = ref<{ valid: boolean; errors: string[] } | null>(null);

const hasChanges = computed(() => yaml.value !== original.value);

const statusLabel = computed(() =>
  hasChanges.value
    ? t('settings.configuration.rawPage.unsaved')
    : t('settings.configuration.rawPage.saved')
);
const statusColor = computed(
  () =>
    (hasChanges.value ? 'primary' : 'primary') as
      | 'primary'
      | 'error'
      | 'neutral'
);

const filePath = computed(() => {
  // Approximate path display only
  return configFile.value === 'notifications'
    ? `.system-data/${configFile.value}.yml`
    : `data/.civic/${configFile.value}.yml`;
});

const load = async () => {
  loading.value = true;
  error.value = null;
  validation.value = null;
  try {
    const res = (await useNuxtApp().$civicApi(
      `/api/v1/config/raw/${configFile.value}`
    )) as ApiResponse;
    if (typeof res === 'string') {
      yaml.value = res;
      original.value = res;
    } else if (res?.success && typeof res?.data === 'string') {
      yaml.value = res.data;
      original.value = res.data;
    } else {
      throw new Error(t('settings.configuration.rawPage.unexpected'));
    }
  } catch (e: unknown) {
    error.value = errorMessage(
      e,
      t('settings.configuration.rawPage.loadFailed')
    );
  } finally {
    loading.value = false;
  }
};

const save = async () => {
  if (!hasChanges.value) return;
  saving.value = true;
  error.value = null;
  try {
    await useNuxtApp().$civicApi(`/api/v1/config/raw/${configFile.value}`, {
      method: 'PUT',
      body: yaml.value,
      headers: { 'Content-Type': 'text/yaml' },
    });
    original.value = yaml.value;
    useToast().add({
      title: t('settings.configuration.rawPage.saved'),
      description: t('settings.configuration.rawPage.savedDesc'),
      color: 'primary',
    });
  } catch (e: unknown) {
    error.value = errorMessage(
      e,
      t('settings.configuration.rawPage.saveFailed')
    );
  } finally {
    saving.value = false;
  }
};

const resetToDefaults = async () => {
  resetting.value = true;
  error.value = null;
  try {
    await useNuxtApp().$civicApi(`/api/v1/config/${configFile.value}/reset`, {
      method: 'POST',
    });
    await load();
  } catch (e: unknown) {
    error.value = errorMessage(
      e,
      t('settings.configuration.rawPage.resetFailed')
    );
  } finally {
    resetting.value = false;
  }
};

const validate = async () => {
  validating.value = true;
  error.value = null;
  validation.value = null;
  try {
    // Send current editor content for validation (validates what user is editing, not saved file)
    const res = (await useNuxtApp().$civicApi(
      `/api/v1/config/${configFile.value}/validate`,
      {
        method: 'POST',
        body: yaml.value,
        headers: { 'Content-Type': 'text/yaml' },
      }
    )) as ApiResponse<{ valid: boolean; errors: string[] }>;
    validation.value = res?.data || null;
    if (validation.value) {
      const isValid = !!validation.value.valid;
      useToast().add({
        title: isValid
          ? t('settings.configuration.rawPage.valid')
          : t('settings.configuration.rawPage.validationFailed'),
        description: isValid
          ? t('settings.configuration.rawPage.passed', {
              file: configFile.value,
            })
          : Array.isArray(validation.value.errors) &&
              validation.value.errors.length
            ? String(validation.value.errors[0])
            : t('settings.configuration.rawPage.issues'),
        color: isValid ? 'primary' : 'neutral',
      });
    } else {
      useToast().add({
        title: t('settings.configuration.rawPage.validationError'),
        description: t('settings.configuration.rawPage.unexpected'),
        color: 'error',
      });
    }
  } catch (e: unknown) {
    error.value = errorMessage(
      e,
      t('settings.configuration.rawPage.validateFailed')
    );
    // Extract validation errors from response if available. The api-error
    // body sits under `.data.data.errors` (api-side `data` wraps validation
    // result, ofetch's `.data` wraps the response body).
    const apiData = (e as { data?: { data?: { errors?: unknown[] } } })?.data
      ?.data;
    if (apiData?.errors && Array.isArray(apiData.errors)) {
      validation.value = apiData as { valid: boolean; errors: string[] };
      useToast().add({
        title: t('settings.configuration.rawPage.validationFailed'),
        description: String(apiData.errors[0] || error.value),
        color: 'error',
      });
    } else {
      useToast().add({
        title: t('settings.configuration.rawPage.validationFailed'),
        description: error.value || t('common.error'),
        color: 'error',
      });
    }
  } finally {
    validating.value = false;
  }
};

onMounted(load);
</script>
