export default defineNuxtRouteMiddleware((_to, _from) => {
  const authStore = useAuthStore();
  if (!authStore.hasPermission('broadcast-box:sessions:view')) {
    return denyAccess('noAccess', '/settings');
  }
});
