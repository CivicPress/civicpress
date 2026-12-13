export default defineNuxtRouteMiddleware((_to, _from) => {
  const authStore = useAuthStore();

  if (!authStore.isLoggedIn) {
    return denyAccess('signInRequired', '/auth/login');
  }
});
