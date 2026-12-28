export default defineNuxtRouteMiddleware((_to, _from) => {
  const authStore = useAuthStore();
  if (!authStore.hasPermission('system:admin')) {
    return denyAccess('noAccess', '/settings');
  }
});
