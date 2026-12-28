<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';

interface Props {
  collapsed?: boolean;
}

withDefaults(defineProps<Props>(), {
  collapsed: false,
});

const authStore = useAuthStore();
const colorMode = useColorMode();
const { locale, locales, setLocale, t } = useI18n();

// Load saved locale from localStorage on mount
onMounted(async () => {
  if (import.meta.client) {
    const savedLocale = localStorage.getItem('i18n_locale');
    if (savedLocale && (savedLocale === 'en' || savedLocale === 'fr')) {
      await setLocale(savedLocale);
    }
  }
});

// Watch for locale changes and persist to localStorage
watch(locale, (newLocale) => {
  if (import.meta.client) {
    localStorage.setItem('i18n_locale', newLocale);
  }
});

const displayName = computed(() =>
  userDisplayName(authStore.currentUser, t('common.guest'))
);

const generateAvatar = () => {
  if (authStore.currentUser?.avatar_url) {
    if (authStore.currentUser.avatar_url.includes('https://')) {
      return {
        src: authStore.currentUser.avatar_url,
        alt: displayName.value,
      };
    } else {
      return {
        src: authStore.currentUser.avatar_url,
        alt: displayName.value,
      };
    }
  } else {
    return {
      src: undefined,
      alt: displayName.value,
    };
  }
};

const items = computed<DropdownMenuItem[][]>(() => {
  const menuItems: DropdownMenuItem[][] = [];

  if (authStore.isLoggedIn && authStore.currentUser) {
    // User label

    // Direct profile + (optional) settings link
    menuItems.push([
      {
        label: t('common.profile'),
        icon: 'i-lucide-user',
        onClick: () => navigateTo('/settings/profile'),
      },
      {
        label: t('common.settings'),
        icon: 'i-lucide-settings',
        onClick: () => navigateTo('/settings'),
      },
    ]);
  }

  // Appearance (light/dark) – always available
  menuItems.push([
    {
      label: t('common.appearance'),
      icon: 'i-lucide-sun-moon',
      children: [
        {
          label: t('common.light'),
          icon: 'i-lucide-sun',
          type: 'checkbox',
          checked: colorMode.value === 'light',
          onSelect(e: Event) {
            e.preventDefault();
            colorMode.preference = 'light';
          },
        },
        {
          label: t('common.dark'),
          icon: 'i-lucide-moon',
          type: 'checkbox',
          checked: colorMode.value === 'dark',
          onSelect(e: Event) {
            e.preventDefault();
            colorMode.preference = 'dark';
            // or use onUpdateChecked if you prefer
          },
        },
      ],
    },
    {
      label: t('common.language'),
      icon: 'i-lucide-languages',
      children: (locales.value as Array<{ name: string; code: string }>).map(
        (loc) => ({
          label: loc.name,
          icon: loc.code === 'en' ? 'i-lucide-languages' : 'i-lucide-languages',
          type: 'checkbox',
          checked: locale.value === loc.code,
          async onSelect(e: Event) {
            e.preventDefault();
            // setLocale is typed against the configured Locale literal union;
            // loc.code originates from the same i18n locales list, so the cast
            // is safe at the type-narrowing boundary.
            await setLocale(loc.code as typeof locale.value);
          },
        })
      ),
    },
  ]);

  // Auth actions
  if (authStore.isLoggedIn) {
    menuItems.push([
      {
        label: t('common.logOut'),
        icon: 'i-lucide-log-out',
        onClick: () => navigateTo('/auth/logout'),
      },
    ]);
  } else {
    menuItems.push([
      {
        label: t('common.logIn'),
        icon: 'i-lucide-log-in',
        onClick: () => navigateTo('/auth/login'),
      },
    ]);
  }

  return menuItems;
});
</script>

<template>
  <UDropdownMenu
    :items="items"
    :content="{ align: 'center', collisionPadding: 12 }"
    :ui="{
      content: collapsed ? 'w-48' : 'w-(--reka-dropdown-menu-trigger-width)',
    }"
  >
    <UButton
      v-bind="{
        label: collapsed ? undefined : displayName,
        avatar: generateAvatar(),
        trailingIcon: collapsed ? undefined : 'i-lucide-chevrons-up-down',
      }"
      color="neutral"
      variant="ghost"
      block
      :square="collapsed"
      class="data-[state=open]:bg-elevated"
      :ui="{
        trailingIcon: 'text-dimmed',
      }"
    />
  </UDropdownMenu>
</template>
