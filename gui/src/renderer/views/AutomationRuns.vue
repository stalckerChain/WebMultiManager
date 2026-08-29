<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('automation.runsTitle') }}</h1>
      <a-button @click="refresh">
        <ReloadOutlined />
      </a-button>
    </div>

    <div v-if="store.runs.length === 0 && !store.loading" class="text-center py-16 text-slate-400">
      {{ t('automation.runsEmpty') }}
    </div>

    <div v-else class="space-y-3">
      <div
        v-for="run in store.runs"
        :key="run.id"
        class="bg-slate-800 rounded-lg border border-slate-700 overflow-hidden"
      >
        <div
          class="flex items-center gap-4 px-4 py-3 cursor-pointer hover:bg-slate-750 transition-colors"
          @click="toggleExpand(run.id)"
        >
          <div class="flex-1 min-w-0">
            <div class="font-medium truncate">{{ run.name || run.id }}</div>
            <div class="text-xs text-slate-400 mt-0.5">
              {{ formatDate(run.created_at) }}
              <template v-if="durationText(run)">
                <span class="ml-2 text-slate-500">·</span>
                <span>{{ t('automation.duration') }}: {{ durationText(run) }}</span>
              </template>
            </div>
          </div>
          <div class="flex items-center gap-3">
            <a-tag :color="statusColor(run.status)">
              {{ t(`automation.status.${run.status}`) }}
            </a-tag>
            <div class="text-sm text-slate-300 whitespace-nowrap">
              {{ run.completed_tasks || 0 }}/{{ run.total_tasks || 0 }}
            </div>
            <a-progress
              type="circle"
              :percent="progressPercent(run)"
              :size="32"
              :stroke-color="progressColor(run)"
              :show-info="false"
            />
          </div>
          <div class="flex items-center gap-2 ml-2">
            <a-button
              size="small"
              @click.stop="openCloneModal(run, 'retry')"
            >
              {{ t('automation.retry') }}
            </a-button>
            <a-button
              size="small"
              @click.stop="openCloneModal(run, 'duplicate')"
            >
              {{ t('automation.duplicate') }}
            </a-button>
            <a-button
              v-if="run.status === 'pending'"
              size="small"
              type="primary"
              @click.stop="handleStart(run)"
            >
              {{ t('automation.start') }}
            </a-button>
            <a-button
              v-if="run.status === 'running'"
              size="small"
              danger
              @click.stop="handleCancel(run)"
            >
              {{ t('automation.stop') }}
            </a-button>
          </div>
        </div>

        <div v-if="expandedId === run.id" class="border-t border-slate-700 p-4">
          <div v-if="runTasks[run.id]">
            <div class="flex items-center gap-4 mb-3 text-xs text-slate-400">
              <span class="flex items-center gap-1"><span class="w-3 h-3 rounded bg-slate-600 inline-block"></span> {{ t('automation.status.pending') }}</span>
              <span class="flex items-center gap-1"><span class="w-3 h-3 rounded bg-blue-500 inline-block"></span> {{ t('automation.status.running') }}</span>
              <span class="flex items-center gap-1"><span class="w-3 h-3 rounded bg-green-500 inline-block"></span> {{ t('automation.status.success') }}</span>
              <span class="flex items-center gap-1"><span class="w-3 h-3 rounded bg-red-500 inline-block"></span> {{ t('automation.status.failed') }}</span>
              <span class="flex items-center gap-1"><span class="w-3 h-3 rounded bg-yellow-500 inline-block"></span> {{ t('automation.status.cancelled') }}</span>
            </div>
            <div class="max-h-[calc(100vh-300px)] overflow-auto">
              <table class="w-full text-xs border-collapse">
                <thead>
                  <tr>
                    <th class="text-left p-2 border border-slate-600 bg-slate-700 whitespace-nowrap sticky top-0 z-10">{{ t('automation.columns.profile') }}</th>
                    <th class="text-left p-2 border border-slate-600 bg-slate-700 whitespace-nowrap sticky top-0 z-10">{{ t('automation.columns.profileId') }}</th>
                    <th
                      v-for="proj in runProjects[run.id]"
                      :key="proj"
                      class="text-center p-2 border border-slate-600 bg-slate-700 whitespace-nowrap sticky top-0 z-10"
                    >
                      {{ proj }}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                      v-for="(group, profileKey, index) in groupedTasks(run.id)"
                      :key="profileKey"
                      :class="index % 5 === 0 ? 'striped-row' : ''"
                    >
                    <td class="p-2 border border-slate-600 font-medium whitespace-nowrap">{{ group.profileName }}</td>
                    <td class="p-2 border border-slate-600 text-xs text-slate-400 whitespace-nowrap">{{ group.profileId }}</td>
                    <td
                      v-for="proj in runProjects[run.id]"
                      :key="proj"
                      class="p-1 border border-slate-600 text-center"
                    >
                      <div
                        v-if="getTaskStatus(run.id, proj, profileKey)"
                        class="w-full h-full min-h-[24px] flex items-center justify-center"
                      >
                        <a-tooltip v-if="getTaskError(run.id, proj, profileKey)">
                          <template #title>
                            <span class="text-red-400">{{ getTaskError(run.id, proj, profileKey) }}</span>
                          </template>
                          <div
                            class="w-4 h-4 rounded cursor-pointer relative"
                            :class="cellColorClass(getTaskStatus(run.id, proj, profileKey))"
                            @click="openLog(getTaskLog(run.id, proj, profileKey))"
                          >
                            <span class="absolute -top-1 -right-1 text-[8px] text-red-400 font-bold">!</span>
                          </div>
                        </a-tooltip>
                        <div
                          v-else
                          class="w-4 h-4 rounded cursor-pointer"
                          :class="cellColorClass(getTaskStatus(run.id, proj, profileKey))"
                          :title="getTaskStatus(run.id, proj, profileKey)"
                          @click="openLog(getTaskLog(run.id, proj, profileKey))"
                        />
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div v-else class="text-center text-slate-500 py-4">
            <a-spin size="small" />
          </div>
        </div>
      </div>
    </div>

    <a-modal
      v-model:open="showCloneModal"
      :title="cloneMode === 'retry' ? t('automation.retryTitle') : t('automation.duplicateTitle')"
      :confirm-loading="cloning"
      :ok-text="t('automation.create')"
      :cancel-text="t('automation.cancel')"
      @ok="handleCloneConfirm"
    >
      <a-form layout="vertical">
        <a-form-item :label="t('automation.runName')">
          <a-input v-model:value="cloneName" :placeholder="t('automation.runNamePlaceholder')" :maxlength="200" />
        </a-form-item>
        <a-form-item :label="t('automation.parallelLimit')">
          <a-input-number v-model:value="cloneLimit" :min="1" :max="50" class="w-full" />
        </a-form-item>
      </a-form>
    </a-modal>
  </div>
</template>

<script setup>
import { ref, onMounted, onUnmounted } from 'vue';
import { useTranslation } from 'i18next-vue';
import { message } from 'ant-design-vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { useAutomationStore } from '../stores/automation.js';

const { t } = useTranslation();
const store = useAutomationStore();

const expandedId = ref(null);
const runTasks = ref({});
const runProjects = ref({});

const showCloneModal = ref(false);
const cloning = ref(false);
const cloneMode = ref('retry');
const cloneSourceRun = ref(null);
const cloneName = ref('');
const cloneLimit = ref(1);

function statusColor(status) {
  const map = {
    pending: 'default',
    running: 'processing',
    completed: 'success',
    partial: 'warning',
    cancelled: 'error',
  };
  return map[status] || 'default';
}

function progressPercent(run) {
  if (!run.total_tasks) return 0;
  return Math.round(((run.completed_tasks || 0) / run.total_tasks) * 100);
}

function progressColor(run) {
  if (run.status === 'running') return '#3b82f6';
  if (run.status === 'completed' && run.failed_tasks === 0) return '#22c55e';
  if (run.status === 'completed' || run.status === 'partial') return '#eab308';
  if (run.status === 'cancelled') return '#ef4444';
  return '#64748b';
}

function formatDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  return d.toLocaleString();
}

const nowMs = ref(Date.now());

function parseTimestamp(value) {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

function runDurationMs(run) {
  const start = parseTimestamp(run.started_at);
  if (start == null) return null;
  if (run.status === 'running') {
    return Math.max(0, nowMs.value - start);
  }
  if (run.status === 'completed' || run.status === 'partial' || run.status === 'cancelled') {
    const end = parseTimestamp(run.completed_at);
    if (end == null) return null;
    const d = end - start;
    return d >= 0 ? d : null;
  }
  return null;
}

function durationText(run) {
  const ms = runDurationMs(run);
  if (ms == null) return '';
  const totalSec = Math.floor(ms / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

async function toggleExpand(runId) {
  if (expandedId.value === runId) {
    expandedId.value = null;
    return;
  }
  expandedId.value = runId;
  if (!runTasks.value[runId]) {
    try {
      const data = await store.fetchRun(runId);
      runTasks.value[runId] = data.tasks || [];
      const projSet = new Set();
      for (const task of runTasks.value[runId]) {
        projSet.add(task.project_name);
      }
      runProjects.value[runId] = Array.from(projSet);
    } catch {
      runTasks.value[runId] = [];
      runProjects.value[runId] = [];
    }
  }
}

function groupedTasks(runId) {
  const tasks = runTasks.value[runId] || [];
  const groups = {};
  for (const task of tasks) {
    const profileKey = task.profile_id;
    if (!groups[profileKey]) {
      groups[profileKey] = {
        profileName: task.profile_name || task.profile_id,
        profileId: task.profile_id,
        tasks: [],
      };
    }
    groups[profileKey].tasks.push(task);
  }
  return groups;
}

function getTaskStatus(runId, projectName, profileKey) {
  const tasks = runTasks.value[runId] || [];
  const group = groupedTasks(runId)[profileKey];
  if (!group) return null;
  const task = group.tasks.find(t => t.project_name === projectName);
  return task ? task.status : null;
}

function getTaskLog(runId, projectName, profileKey) {
  const tasks = runTasks.value[runId] || [];
  const group = groupedTasks(runId)[profileKey];
  if (!group) return null;
  const task = group.tasks.find(t => t.project_name === projectName);
  return task ? task.log_file_path : null;
}

function getTaskError(runId, projectName, profileKey) {
  const tasks = runTasks.value[runId] || [];
  const group = groupedTasks(runId)[profileKey];
  if (!group) return null;
  const task = group.tasks.find(t => t.project_name === projectName);
  return task ? task.error_message : null;
}

function cellColorClass(status) {
  const map = {
    pending: 'bg-slate-600',
    queued: 'bg-slate-600',
    running: 'bg-blue-500',
    success: 'bg-green-500',
    failed: 'bg-red-500',
    cancelled: 'bg-yellow-500',
  };
  return map[status] || 'bg-slate-700';
}

function openLog(logPath) {
  if (logPath) {
    if (window.electronAPI?.openFile) {
      window.electronAPI.openFile(logPath);
    }
  }
}

async function handleStart(run) {
  try {
    await store.startRun(run.id);
    message.success(t('automation.runStarted'));
    run.status = 'running';
  } catch (err) {
    message.error(err.message);
  }
}

async function handleCancel(run) {
  try {
    await store.cancelRun(run.id);
    message.success(t('automation.runCancelled'));
    run.status = 'cancelled';
  } catch (err) {
    message.error(err.message);
  }
}

function buildDefaultRunName() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `Run ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function openCloneModal(run, mode) {
  cloneMode.value = mode;
  cloneSourceRun.value = run;
  cloneName.value = buildDefaultRunName();
  cloneLimit.value = 1;
  showCloneModal.value = true;
}

async function handleCloneConfirm() {
  const source = cloneSourceRun.value;
  if (!source) return;
  const trimmed = (cloneName.value || '').trim();
  const nameToSend = trimmed.length ? trimmed : buildDefaultRunName();
  const limitToSend = cloneLimit.value != null ? cloneLimit.value : 1;
  cloning.value = true;
  try {
    const payload = { name: nameToSend, parallel_limit: limitToSend };
    if (cloneMode.value === 'retry') {
      await store.retryRun(source.id, payload);
      message.success(t('automation.retrySuccess'));
    } else {
      await store.duplicateRun(source.id, payload);
      message.success(t('automation.duplicateSuccess'));
    }
    showCloneModal.value = false;
    await store.fetchRuns(1, 50);
  } catch (err) {
    const msg = err?.response?.data?.error || err.message || t('common.error');
    message.error(msg);
  } finally {
    cloning.value = false;
  }
}

async function refresh() {
  await store.fetchRuns(1, 50);
}

let refreshTimer = null;
let durationTimer = null;

function startAutoRefresh() {
  stopAutoRefresh();
  refreshTimer = setInterval(async () => {
    const hasRunning = store.runs.some(r => r.status === 'running');
    if (hasRunning) {
      await store.fetchRuns(1, 50);
      if (expandedId.value) {
        try {
          const data = await store.fetchRun(expandedId.value);
          runTasks.value[expandedId.value] = data.tasks || [];
          const projSet = new Set();
          for (const task of runTasks.value[expandedId.value]) {
            projSet.add(task.project_name);
          }
          runProjects.value[expandedId.value] = Array.from(projSet);
        } catch (_e) { /* ignore */ }
      }
    }
  }, 5000);
}

function stopAutoRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function handleRunTaskUpdate(e) {
  const msg = e.detail;
  if (msg && msg.run_id === expandedId.value) {
    store.fetchRun(expandedId.value).then(data => {
      runTasks.value[expandedId.value] = data.tasks || [];
      const projSet = new Set();
      for (const t of runTasks.value[expandedId.value]) projSet.add(t.project_name);
      runProjects.value[expandedId.value] = Array.from(projSet);
    }).catch(() => {});
  }
}

onMounted(() => {
  store.fetchRuns(1, 50);
  startAutoRefresh();
  durationTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
  window.addEventListener('run-task-update', handleRunTaskUpdate);
});

onUnmounted(() => {
  stopAutoRefresh();
  if (durationTimer) {
    clearInterval(durationTimer);
    durationTimer = null;
  }
  window.removeEventListener('run-task-update', handleRunTaskUpdate);
});
</script>
