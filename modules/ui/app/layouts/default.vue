<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui';
import { useAppStore } from '~/stores/app';

const toast = useToast();
const appStore = useAppStore();
const authStore = useAuthStore(); // ⬅️ add this
const { t } = useI18n();
const { unread, refreshUnread } = useOperatorNotifications();

const links = computed<NavigationMenuItem[][]>(() => {
  const primary: NavigationMenuItem[] = [
    {
      label: t('common.home'),
      icon: 'i-lucide-house',
      to: '/',
    },
    {
      label: t('common.records'),
      to: '/records',
      icon: 'i-lucide-scale',
      // Conditionally add children if user can edit
      ...(authStore.isLoggedIn && authStore.hasPermission('records:edit')
        ? {
            children: [
              {
                label: t('navigation.records.drafts'),
                icon: 'i-lucide-file-text',
                to: '/records/drafts',
              },
            ],
            // Make the submenu expanded by default if user has access
            defaultOpen: true,
          }
        : {}),
    },
    {
      label: t('geography.title'),
      to: '/geography',
      icon: 'i-lucide-map',
    },
  ];

  const secondary: NavigationMenuItem[] = [];

  // Operator notification center — admins only, with a live unread badge.
  if (authStore.isLoggedIn && authStore.hasPermission('system:admin')) {
    secondary.push({
      label: t('settings.alerts.title'),
      to: '/settings/alerts',
      icon: 'i-lucide-bell',
      badge: unread.value > 0 ? String(unread.value) : undefined,
    });
  }

  if (authStore.isLoggedIn) {
    secondary.push({
      label: t('common.settings'),
      to: '/settings',
      icon: 'i-lucide-settings',
    });
  }

  return [primary, secondary];
});

// Prime the unread badge for admins (the composable no-ops for others).
onMounted(() => {
  refreshUnread();
});

onMounted(async () => {
  const consent = useCookieConsent();
  // Answered already, either way: do not ask again.
  if (consent.answer() !== null) {
    return;
  }

  toast.add({
    title: t('cookies.consentTitle'),
    duration: 0,
    close: false,
    actions: [
      {
        label: t('cookies.accept'),
        color: 'neutral',
        variant: 'outline',
        onClick: () => consent.accept(),
      },
      {
        label: t('cookies.optOut'),
        color: 'neutral',
        variant: 'ghost',
        onClick: () => consent.decline(),
      },
    ],
  });
});
</script>

<template>
  <UDashboardGroup>
    <UDashboardSidebar
      id="default"
      v-model:open="appStore.sidebarOpen"
      v-model:collapsed="appStore.sidebarCollapsed"
      collapsible
      resizable
      :menu="{
        title: t('navigation.menuTitle'),
        description: t('navigation.menuDescription'),
      }"
      class="bg-elevated/25"
      :toggle="{
        color: 'primary',
        variant: 'subtle',
        class: 'hidden md:flex rounded-full',
      }"
      :ui="{ footer: 'lg:border-t lg:border-default' }"
    >
      <template #header="{ collapsed }">
        <div class="flex items-center gap-2 px-3 py-3">
          <Logo :size="collapsed ? 'sm' : 'md'" :show-text="!collapsed" />
        </div>
      </template>

      <template #default="{ collapsed }">
        <UNavigationMenu
          :collapsed="collapsed"
          :items="links[0]"
          orientation="vertical"
          tooltip
          popover
        />
        <UNavigationMenu
          :collapsed="collapsed"
          :items="links[1]"
          orientation="vertical"
          tooltip
          class="mt-auto"
        />
      </template>

      <template #footer="{ collapsed }">
        <!-- <UDashboardSidebarCollapse /> -->
        <UserMenu :collapsed="collapsed" />
      </template>
    </UDashboardSidebar>

    <slot />
  </UDashboardGroup>
</template>
