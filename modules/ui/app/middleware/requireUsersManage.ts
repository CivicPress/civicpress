export default defineNuxtRouteMiddleware((_to, _from) => {
  const authStore = useAuthStore();
  if (!authStore.hasPermission('users:manage')) {
    return denyAccess('noAccess', '/settings');
  }
});
