<script setup lang="ts">
// There is nothing at /auth itself; it used to show a lone English "Login"
// button. Send people to the sign-in page.
await navigateTo('/auth/login', { replace: true });
</script>

<template>
  <div />
</template>
