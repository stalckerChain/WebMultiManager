<template>
  <footer class="h-8 border-t border-slate-700 flex items-center px-4 justify-between text-xs text-slate-400">
    <div class="flex items-center gap-3">
      <span :class="statusColor">{{ statusText }}</span>
      <span>Port: {{ appStore.port }}</span>
    </div>
    <div class="flex items-center gap-2">
      <span v-if="appStore.user">{{ appStore.user.login }}</span>
    </div>
  </footer>
</template>

<script setup>
import { computed } from 'vue';
import { useAppStore } from '../stores/app.js';

const appStore = useAppStore();

const statusColor = computed(() =>
  appStore.serverStatus === 'connected' ? 'text-green-400' : 'text-red-400'
);

const statusText = computed(() =>
  appStore.serverStatus === 'connected' ? '● Connected' : '● Disconnected'
);
</script>
