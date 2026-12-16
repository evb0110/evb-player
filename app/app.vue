<template>
  <UApp>
    <PlayerShell />
  </UApp>
</template>

<script setup lang="ts">
// The app has a single screen, rendered directly so it ships in the entry chunk rather than a lazy route.
import PlayerShell from './components/PlayerShell.vue';
</script>
