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
    <a-card v-if="run" class="mt-4" :title="t('projects.runTitle')">
      <p>{{ t('projects.runStatus', { status: run.status }) }}</p>
      <p class="text-slate-500">{{ t('projects.runCreated', { value: run.createdAt || '—' }) }}</p>
      <p class="text-slate-500">{{ t('projects.runStarted', { value: run.startedAt || '—' }) }}</p>
      <p class="text-slate-500">{{ t('projects.runFinished', { value: run.completedAt || '—' }) }}</p>
      <p v-if="run.failure" class="text-red-600">{{ t('projects.runFailure', { code: run.failure.code }) }}</p>
      <a-button v-if="!terminal" @click="cancel">{{ t('common.cancel') }}</a-button>
      <a-button v-if="hasRetryable" class="ml-2" type="primary" :loading="retrying" @click="retryFailed">{{ t('projects.retryFailed') }}</a-button>
      <a-button class="ml-2" @click="loadLog">{{ t('automation.log') }}</a-button>
      <pre v-if="log" class="mt-3 whitespace-pre-wrap">{{ log }}</pre>
    </a-card>
    <!-- WMM-20261212-01: runs history — server-side page + total. -->
    <a-card class="mt-4" :title="t('projects.historyTitle')">
      <template #extra>
        <a-button size="small" :loading="store.historyLoading" @click="refreshHistory">{{ t('common.refresh') }}</a-button>
      </template>
      <a-table :columns="historyColumns" :data-source="store.history" :loading="store.historyLoading"
        row-key="runId" size="small" :pagination="historyPagination"
        :locale="{ emptyText: t('projects.historyEmpty') }" @change="handleHistoryTableChange">
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'runId'">
            <span class="font-mono text-xs">{{ record.runId }}</span>
          </template>
          <template v-if="column.key === 'projectId'">{{ record.projectId }}</template>
          <template v-if="column.key === 'status'">
            <a-tag :color="historyStatusColor(record.status)">{{ record.status }}</a-tag>
          </template>
          <template v-if="column.key === 'createdAt'">{{ record.createdAt || '—' }}</template>
          <template v-if="column.key === 'failure'">
            <span v-if="record.failure" class="text-red-600">{{ record.failure.code }}</span>
            <span v-else>—</span>
          </template>
        </template>
      </a-table>
    </a-card>
  </div>
</template>
<script setup>
import { computed, onUnmounted, ref, watch } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useCatalogueStore } from '../stores/catalogue.js';
import { useAppStore } from '../stores/app.js';
import { useProfilesStore } from '../stores/profiles.js';
import { createPageSizeStore } from '../utils/page-size.js';

const { t } = useTranslation();
const store = useCatalogueStore();
const appStore = useAppStore();
const profilesStore = useProfilesStore();
const selectedProfiles = ref({});
const starting = ref('');
const activeRunId = ref('');
const retrying = ref(false);
const log = ref('');
const run = computed(() => store.runs[activeRunId.value] || null);
const terminal = computed(() => run.value && ['completed', 'failed', 'cancelled', 'timed_out'].includes(run.value.status));
// WMM-20261015-01: retry is offered only for a terminal run that actually
// has failed/timed_out tasks. cancelled is terminal but a deliberate user
// action — never resurrect it. Counted from the task DTOs in the store.
const hasRetryable = computed(() => {
  if (!terminal.value || run.value.status === 'cancelled') return false;
  return (run.value.tasks || []).some((task) => ['failed', 'timed_out'].includes(task.status));
});

// WMM-20261212-01: history section — server-side pagination (the store page
// + total come from the API, the table never slices locally). pageSize is
// persisted per user like the other list views; default 20 per contract.
const projectsPageSize = createPageSizeStore('multimanager.projects.pageSize', { fallback: 20 });
const historyCurrent = ref(1);
const historyPageSize = ref(projectsPageSize.get());
const historyPagination = computed(() => ({
  current: historyCurrent.value,
  pageSize: historyPageSize.value,
  total: store.historyTotal,
  showSizeChanger: true,
  pageSizeOptions: ['10', '20', '50', '100'],
}));
const historyColumns = computed(() => [
  { title: t('projects.historyRunId'), key: 'runId', width: 300 },
  { title: t('projects.historyProject'), key: 'projectId' },
  { title: t('projects.historyStatus'), key: 'status', width: 130 },
  { title: t('projects.historyCreated'), key: 'createdAt', width: 220 },
  { title: t('projects.historyFailure'), key: 'failure', width: 170 },
]);

function historyStatusColor(status) {
  return {
    completed: 'green', partial: 'gold', running: 'blue', queued: 'default',
    cancelling: 'blue', cancelled: 'default', failed: 'red', timed_out: 'orange',
  }[status] || 'default';
}

// offset is bounded by the API contract (0..999999); clamp defensively so a
// deep page can never turn into a 400 that blanks the table.
function refreshHistory() {
  const offset = Math.min((historyCurrent.value - 1) * historyPageSize.value, 999999);
  return store.fetchRunsHistory({ limit: historyPageSize.value, offset });
}

function handleHistoryTableChange(p) {
  if (p.pageSize !== historyPageSize.value) {
    historyPageSize.value = p.pageSize;
    projectsPageSize.set(p.pageSize);
    historyCurrent.value = 1;
  } else {
    historyCurrent.value = p.current;
  }
  refreshHistory();
}

let pollTimer = null;

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    if (!activeRunId.value || terminal.value) { stopPolling(); return; }
    try { await store.refreshRun(activeRunId.value); } catch { /* status keeps last snapshot */ }
    if (terminal.value) stopPolling();
  }, 2000);
}

async function load() {
  try {
    await Promise.all([store.fetchPublic(), profilesStore.fetchAll(), refreshHistory()]);
  } catch { /* empty state stays */ }
}

async function start(project) {
  starting.value = project.projectId;
  try {
    const created = await store.startRun(project.projectId, selectedProfiles.value[project.projectId]);
    activeRunId.value = created.runId;
    log.value = '';
    startPolling();
  } finally { starting.value = ''; }
}
async function cancel() { if (run.value) await store.cancelRun(run.value.runId); }
// WMM-20261015-01: retry — create a NEW run from the failed tasks. Reuses
// the same store path as start (new run id + poll). Non-idempotent by
// design (like create); toast on success mirrors the create path.
async function retryFailed() {
  if (!run.value) return;
  retrying.value = true;
  try {
    const created = await store.retryRun(run.value.runId);
    activeRunId.value = created.runId;
    log.value = '';
    startPolling();
  } finally { retrying.value = false; }
}
async function loadLog() { if (run.value) log.value = await store.getRunLog(run.value.runId); }

watch(() => appStore.initialized, (ready) => { if (ready) load(); }, { immediate: true });
// The active run joins the history the moment it turns terminal — refresh
// the current page so the new row appears without a manual reload.
watch(terminal, (done) => { if (done) { stopPolling(); refreshHistory(); } });
onUnmounted(stopPolling);
</script>
