export default defineNuxtRouteMiddleware((_to, _from) => {
  const authStore = useAuthStore();
  if (!authStore.hasPermission('config:manage')) {
    return denyAccess('noAccess', '/settings');
  }
});
