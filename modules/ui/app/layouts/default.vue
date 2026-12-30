<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui';
import { useAppStore } from '~/stores/app';

const toast = useToast();
const appStore = useAppStore();
const authStore = useAuthStore(); // ⬅️ add this
const { t } = useI18n();
const { unread, refreshUnread } = useOperatorNotifications();
const route = useRoute();
const { recordTypes, fetchRecordTypes, getRecordTypeLabel, getRecordTypeIcon } =
  useRecordTypes();

// The Records group's accordion value. The menu is controlled so that the
// user's open/closed choice is kept in the persisted app store.
const RECORDS_GROUP = 'records';
const openGroups = computed(() =>
  appStore.recordsNavOpen ? [RECORDS_GROUP] : []
);
const onOpenGroupsChange = (value: unknown) => {
  appStore.setRecordsNavOpen(
    Array.isArray(value) && value.includes(RECORDS_GROUP)
  );
};

// The Records row only opens and closes its group, so it is not a link and
// is never highlighted by the router. When its entries are hidden (group
// closed, or icon-only sidebar), highlight the row itself on any records page
// so the sidebar still shows where the visitor is.
const onRecordsPage = computed(
  () => route.path === '/records' || route.path.startsWith('/records/')
);

// The record-type entry to highlight. The router alone only highlights
// /records/<type> itself: a record's page (/records/<type>/<id>, its edit and
// raw pages, /records/<type>/new) is a sibling route, not a child. The
// generic create page tells the type in ?type=. drafts and new are pages of
// their own, never a type's.
const RECORDS_PAGES = new Set(['drafts', 'new']);
const currentRecordType = computed<string | null>(() => {
  const segment = route.path.split('/')[2];
  if (route.path.split('/')[1] !== 'records' || !segment) return null;
  if (segment === 'new') {
    const type = route.query?.type;
    return typeof type === 'string' && !RECORDS_PAGES.has(type) ? type : null;
  }
  return RECORDS_PAGES.has(segment) ? null : segment;
});

// Entries under Records: a little less padding than the default, so a name
// like "Proclamation" fits the default sidebar width, and the full name as a
// tooltip for whatever still does not (a narrowed sidebar, longer names).
const recordsChild = (item: NavigationMenuItem): NavigationMenuItem => ({
  ...item,
  title: item.label,
  ui: { link: 'px-1.5' },
});

const links = computed<NavigationMenuItem[][]>(() => {
  const primary: NavigationMenuItem[] = [
    {
      label: t('common.home'),
      icon: 'i-lucide-house',
      to: '/',
    },
    {
      label: t('common.records'),
      icon: 'i-lucide-scale',
      value: RECORDS_GROUP,
      active:
        onRecordsPage.value &&
        (appStore.sidebarCollapsed || !appStore.recordsNavOpen),
      // A narrower indent in the open group (default ms-5); the icon-only
      // sidebar's popover list keeps its own layout.
      ui: appStore.sidebarCollapsed ? undefined : { childList: 'ms-3' },
      children: [
        {
          label: t('records.allRecords'),
          icon: 'i-lucide-list',
          to: '/records',
          // Only on /records itself, not also on /records/<type>.
          exact: true,
        },
        // One entry per record type, in the instance's priority order.
        // Geography has its own map link below. While the types are loading,
        // or if they could not be fetched, this list is simply empty.
        ...recordTypes.value
          .filter((type) => type.key !== 'geography')
          .map((type) => ({
            label: getRecordTypeLabel(type.key),
            icon: getRecordTypeIcon(type.key),
            to: `/records/${type.key}`,
            active: currentRecordType.value === type.key,
          })),
        ...(authStore.isLoggedIn && authStore.hasPermission('records:edit')
          ? [
              {
                label: t('navigation.records.drafts'),
                icon: 'i-lucide-file-text',
                to: '/records/drafts',
              },
            ]
          : []),
      ].map(recordsChild),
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
  // Failures stay inside the composable (no toast): the group then shows
  // All records (and Drafts) only.
  fetchRecordTypes();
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
          :model-value="openGroups"
          orientation="vertical"
          tooltip
          popover
          @update:model-value="onOpenGroupsChange"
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
