<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('projects.operatorTitle') }}</h1>
      <div class="flex items-center gap-2">
        <a-button @click="load" :loading="store.loading">{{ t('common.refresh') }}</a-button>
        <a-button type="primary" @click="save" :loading="saving" :disabled="!dirty">{{ t('common.save') }}</a-button>
      </div>
    </div>
    <a-alert v-if="store.malformed" type="warning" show-icon :message="t('projects.policyMalformed')" class="mb-4" />
    <a-spin v-if="store.loading && store.operatorRecords.length === 0" />
    <div v-else-if="store.operatorRecords.length === 0" class="text-slate-500 py-12">{{ t('projects.empty') }}</div>
    <a-list v-else :data-source="store.operatorRecords" bordered>
      <template #renderItem="{ item }">
        <a-list-item>
          <a-list-item-meta :title="item.project?.displayName || item.projectId" :description="`${item.projectId} · ${item.valid ? 'v' + item.project.version : item.code}`" />
          <a-tag v-if="!item.valid" color="red">{{ item.code }}</a-tag>
          <a-switch :checked="checked.has(item.projectId)" :disabled="!item.valid" @change="(v) => toggle(item.projectId, v)" />
        </a-list-item>
      </template>
    </a-list>
  </div>
</template>
<script setup>
import { ref, computed, watch } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useCatalogueStore } from '../stores/catalogue.js';
import { useAppStore } from '../stores/app.js';

const { t } = useTranslation();
const store = useCatalogueStore();
const appStore = useAppStore();
const checked = ref(new Set());
const saving = ref(false);

const dirty = computed(() => {
  const a = [...checked.value].sort().join(',');
  const b = [...store.enabled].sort().join(',');
  return a !== b;
});

function toggle(id, v) {
  const next = new Set(checked.value);
  if (v) next.add(id);
  else next.delete(id);
  checked.value = next;
}

async function load() {
  try {
    await store.fetchOperator();
    checked.value = new Set(store.enabled);
  } catch { /* empty state stays */ }
}

async function save() {
  saving.value = true;
  try {
    // Complete replacement: every checked valid ID is sent as the new list.
    const ids = store.operatorRecords.filter((r) => r.valid && checked.value.has(r.projectId)).map((r) => r.projectId);
    await store.saveEnabled(ids);
    checked.value = new Set(store.enabled);
    message.success(t('common.success'));
  } catch (e) {
    message.error(e.message || t('common.error'));
    await load();
  } finally {
    saving.value = false;
  }
}

watch(() => appStore.initialized, (ready) => { if (ready) load(); }, { immediate: true });
</script>
