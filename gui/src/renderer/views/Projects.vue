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
          <a-select v-model:value="selectedProfiles[item.projectId]" class="w-48 ml-3" :disabled="profilesStore.runtimeNotReady" placeholder="Profile">
            <a-select-option v-for="profile in profilesStore.profiles" :key="profile.id" :value="profile.id">{{ profile.name }}</a-select-option>
          </a-select>
          <a-button class="ml-2" type="primary" :loading="starting === item.projectId" :disabled="!selectedProfiles[item.projectId] || profilesStore.runtimeNotReady" @click="start(item)">Run</a-button>
        </a-list-item>
      </template>
    </a-list>
    <a-card v-if="run" class="mt-4" title="Automation run">
      <p>{{ run.status }}</p>
      <a-button v-if="!terminal" @click="cancel">Cancel</a-button>
      <a-button class="ml-2" @click="loadLog">Log</a-button>
      <pre v-if="log" class="mt-3 whitespace-pre-wrap">{{ log }}</pre>
    </a-card>
  </div>
</template>
<script setup>
import { computed, ref, watch } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useCatalogueStore } from '../stores/catalogue.js';
import { useAppStore } from '../stores/app.js';
import { useProfilesStore } from '../stores/profiles.js';

const { t } = useTranslation();
const store = useCatalogueStore();
const appStore = useAppStore();
const profilesStore = useProfilesStore();
const selectedProfiles = ref({});
const starting = ref('');
const activeRunId = ref('');
const log = ref('');
const run = computed(() => store.runs[activeRunId.value] || null);
const terminal = computed(() => run.value && ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.value.status));

async function load() {
  try { await Promise.all([store.fetchPublic(), profilesStore.fetchAll()]); } catch { /* empty state stays */ }
}

async function start(project) {
  starting.value = project.projectId;
  try { const created = await store.startRun(project.projectId, selectedProfiles.value[project.projectId]); activeRunId.value = created.runId; log.value = ''; } finally { starting.value = ''; }
}
async function cancel() { if (run.value) await store.cancelRun(run.value.runId); }
async function loadLog() { if (run.value) log.value = await store.getRunLog(run.value.runId); }

watch(() => appStore.initialized, (ready) => { if (ready) load(); }, { immediate: true });
</script>
