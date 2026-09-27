<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('projects.title') }}</h1>
      <a-button @click="load" :loading="store.loading">{{ t('common.refresh') }}</a-button>
    </div>
    <a-spin v-if="store.loading && store.projects.length === 0" />
    <div v-else-if="store.projects.length === 0" class="text-slate-500 py-12">{{ t('projects.empty') }}</div>
    <a-list v-else :data-source="store.projects" bordered>
      <template #renderItem="{ item }">
        <a-list-item>
          <a-list-item-meta :title="item.displayName" :description="`${item.projectId} · v${item.version}`" />
          <a-tag>{{ t('projects.timeout', { seconds: item.timeoutSeconds }) }}</a-tag>
        </a-list-item>
      </template>
    </a-list>
  </div>
</template>
<script setup>
import { watch } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useCatalogueStore } from '../stores/catalogue.js';
import { useAppStore } from '../stores/app.js';

const { t } = useTranslation();
const store = useCatalogueStore();
const appStore = useAppStore();

async function load() {
  try { await store.fetchPublic(); } catch { /* empty state stays */ }
}

watch(() => appStore.initialized, (ready) => { if (ready) load(); }, { immediate: true });
</script>
