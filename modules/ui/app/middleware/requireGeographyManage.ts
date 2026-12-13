export default defineNuxtRouteMiddleware((_to, _from) => {
  const authStore = useAuthStore();
  if (!authStore.hasPermission('geography:manage')) {
    return denyAccess('noAccess', '/geography');
  }
});
