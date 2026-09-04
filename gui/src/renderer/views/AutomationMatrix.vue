<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('automation.matrix') }}</h1>
      <div class="flex items-center gap-3">
        <a-button :disabled="allAllowedKeys.length === 0" @click="toggleSelectAll">
          {{ t('automation.selectAll') }}
        </a-button>
        <a-button :loading="syncing" @click="handleSyncProjects">
          <ReloadOutlined /> {{ t('settings.syncProjects') }}
        </a-button>
        <a-input
          v-model:value="searchQuery"
          :placeholder="t('automation.searchProfile')"
          class="w-64"
          allow-clear
        />
        <a-badge :count="selectedCount" :overflow-count="999">
          <a-button type="primary" :disabled="selectedCount === 0" @click="openCreateModal">
            {{ t('automation.createRun') }}
          </a-button>
        </a-badge>
        <a-button :disabled="selectedCount === 0" @click="openScheduleModal">
          {{ t('automation.saveAsSchedule') }}
        </a-button>
        <a-button :disabled="selectedCount === 0" @click="openUpdateScheduleModal">
          {{ t('automation.updateSchedule') }}
        </a-button>
      </div>
    </div>

    <div v-if="store.error" class="text-center py-8 text-red-400">
      <p class="mb-2">{{ t('common.error') }}: {{ store.error }}</p>
      <a-button @click="store.fetchMatrix()">{{ t('common.retry') }}</a-button>
    </div>

    <div v-else-if="store.profiles.length === 0 && !store.loading" class="text-center py-16 text-slate-400">
      <p class="mb-4">{{ t('automation.noProfiles') }}</p>
    </div>

    <div v-else-if="store.projects.length === 0 && !store.loading" class="text-center py-16 text-slate-400">
      <p class="mb-4">{{ t('automation.noProjects') }}</p>
    </div>

    <div v-else>
      <a-table
        :columns="columns"
        :data-source="filteredProfiles"
        :pagination="false"
        :scroll="{ x: 'max-content', y: 'calc(100vh - 300px)' }"
        size="small"
        row-key="id"
        :loading="store.loading"
        :row-class-name="rowClassName"
        bordered
      >
        <template #headerCell="{ column }">
          <span v-if="column.dataIndex === 'name'" class="font-semibold whitespace-nowrap">{{ column.title }}</span>
          <template v-else-if="column.projectName">
            <div class="flex flex-col items-center gap-1">
              <a-checkbox
                :checked="getProjectSelectedState(column.projectName).all"
                :indeterminate="getProjectSelectedState(column.projectName).indeterminate"
                @change="toggleSelectProject(column.projectName)"
              />
              <span class="text-xs font-semibold whitespace-nowrap">{{ column.title }}</span>
            </div>
          </template>
          <span v-else class="text-xs font-semibold whitespace-nowrap">{{ column.title }}</span>
        </template>
        <template #bodyCell="{ column, record }">
          <template v-if="column.dataIndex === 'name'">
            <span class="whitespace-nowrap">{{ record.name }}</span>
          </template>
          <template v-else-if="column.dataIndex.startsWith('proj_')">
            <div class="flex justify-center">
              <span @click="handleCellClick($event, record.id, column.projectName)">
                <a-checkbox
                  :checked="isChecked(record.id, column.projectName)"
                  :disabled="!isCellSelectable(record.id, column.projectName)"
                />
              </span>
            </div>
          </template>
        </template>
      </a-table>
    </div>

    <a-modal
      v-model:open="showCreateModal"
      :title="t('automation.createRun')"
      @ok="handleCreateRun"
      :confirm-loading="creating"
      :ok-text="t('automation.create')"
      :cancel-text="t('automation.cancel')"
    >
      <a-form layout="vertical">
        <a-form-item :label="t('automation.runName')">
          <a-input v-model:value="newRunName" :placeholder="t('automation.runNamePlaceholder')" />
        </a-form-item>
        <a-form-item :label="t('automation.parallelLimit')">
          <a-input-number v-model:value="newRunParallelLimit" :min="1" :max="20" class="w-full" />
        </a-form-item>
      </a-form>
    </a-modal>

    <a-modal
      v-model:open="showScheduleModal"
      :title="t('automation.createSchedule')"
      @ok="handleCreateSchedule"
      :confirm-loading="creatingSchedule"
      :ok-text="t('automation.create')"
      :cancel-text="t('automation.cancel')"
    >
      <a-form layout="vertical">
        <a-form-item :label="t('automation.scheduleName')">
          <a-input v-model:value="scheduleName" :placeholder="t('automation.scheduleNamePlaceholder')" />
        </a-form-item>
        <a-form-item :label="t('automation.timeOfDay')">
          <a-input v-model:value="scheduleTime" placeholder="HH:MM" />
        </a-form-item>
        <a-form-item :label="t('automation.daysOfWeek')">
          <a-checkbox-group v-model:value="scheduleDays" :options="daysOptions" />
        </a-form-item>
        <a-form-item :label="t('automation.parallelLimit')">
          <a-input-number v-model:value="scheduleParallelLimit" :min="1" :max="20" class="w-full" />
        </a-form-item>
      </a-form>
    </a-modal>

    <a-modal
      v-model:open="showUpdateScheduleModal"
      :title="t('automation.updateScheduleTitle')"
      @ok="handleUpdateSchedule"
      :confirm-loading="updatingSchedule"
      :ok-text="t('automation.confirmReplace')"
      :cancel-text="t('automation.cancel')"
      :ok-button-props="{ disabled: !selectedScheduleId }"
    >
      <a-form layout="vertical">
        <a-form-item :label="t('automation.selectSchedule')">
          <a-select v-model:value="selectedScheduleId" :placeholder="t('automation.selectSchedulePlaceholder')" class="w-full">
            <a-select-option v-for="s in schedulesList" :key="s.id" :value="s.id">
              {{ s.name }} ({{ s.total_tasks ?? 0 }})
            </a-select-option>
          </a-select>
        </a-form-item>
        <div v-if="selectedScheduleId" class="text-xs text-slate-400">
          {{ t('automation.taskCount') }}: {{ selectedScheduleTasks }}
        </div>
      </a-form>
    </a-modal>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { message } from 'ant-design-vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { useAutomationStore } from '../stores/automation.js';
import client from '../api/client.js';

const { t } = useTranslation();
const router = useRouter();
const store = useAutomationStore();

const searchQuery = ref('');
const showCreateModal = ref(false);
const creating = ref(false);
const newRunName = ref('');
const newRunParallelLimit = ref(2);
const syncing = ref(false);
const showScheduleModal = ref(false);
const creatingSchedule = ref(false);
const scheduleName = ref('');
const scheduleTime = ref('09:00');
const scheduleDays = ref([0, 1, 2, 3, 4, 5, 6]);
const scheduleParallelLimit = ref(2);
const showUpdateScheduleModal = ref(false);
const updatingSchedule = ref(false);
const selectedScheduleId = ref(null);
const schedulesList = ref([]);
const selectedScheduleTasks = computed(() => {
  const s = schedulesList.value.find(item => item.id === selectedScheduleId.value);
  return s ? (s.total_tasks ?? 0) : 0;
});
const daysOptions = computed(() => [0, 1, 2, 3, 4, 5, 6].map(d => ({ label: t(`automation.days.${d}`), value: d })));

const columns = computed(() => {
  const cols = [
    {
      title: t('automation.columns.profile'),
      dataIndex: 'name',
      key: 'name',
      fixed: 'left',
      width: 180,
    },
  ];
  // Only show active projects
  const activeProjects = store.projects.filter(p => p.is_active);
  for (const proj of activeProjects) {
    cols.push({
      title: proj.display_name || proj.name,
      dataIndex: `proj_${proj.name}`,
      key: `proj_${proj.name}`,
      projectName: proj.name,
      width: 100,
      align: 'center',
    });
  }
  return cols;
});

const filteredProfiles = computed(() => {
  if (!searchQuery.value) return store.profiles;
  const q = searchQuery.value.toLowerCase();
  return store.profiles.filter(p =>
    p.name.toLowerCase().includes(q) || String(p.number).includes(q)
  );
});

const selectedCells = ref({});
const lastSelectedKey = ref(null);

function getCellKey(profileId, projectName) {
  return `${profileId}::${projectName}`;
}

function isChecked(profileId, projectName) {
  const key = getCellKey(profileId, projectName);
  if (selectedCells.value[key] !== undefined) return selectedCells.value[key];
  const entry = store.matrix.find(
    m => m.profile_id === profileId && m.project_name === projectName
  );
  return entry ? Boolean(entry.is_enabled) : false;
}

const selectedCount = computed(() => {
  let count = 0;
  const cells = selectedCells.value;
  const activeProjects = store.projects.filter(p => p.is_active);
  const activeProjectNames = new Set(activeProjects.map(p => p.name));
  const matrix = store.matrix;

  for (const key in cells) {
    if (!cells[key]) continue;
    const [profileId, projectName] = key.split('::');
    if (!activeProjectNames.has(projectName)) continue;
    const proj = activeProjects.find(p => p.name === projectName);
    const allowedIds = getResolvedAllowedIds(proj);
    if (!allowedIds.includes(profileId)) continue;
    count++;
  }

  for (const entry of matrix) {
    if (!entry.is_enabled) continue;
    if (!activeProjectNames.has(entry.project_name)) continue;
    const key = getCellKey(entry.profile_id, entry.project_name);
    if (key in cells) continue;
    const proj = activeProjects.find(p => p.name === entry.project_name);
    const allowedIds = getResolvedAllowedIds(proj);
    if (!allowedIds.includes(entry.profile_id)) continue;
    count++;
  }

  return count;
});

function toggleCell(profileId, projectName) {
  const key = getCellKey(profileId, projectName);
  selectedCells.value[key] = !isChecked(profileId, projectName);
}

function isProfileAllowed(profileId, allowedProfileIds) {
  if (allowedProfileIds == null) return true;
  return allowedProfileIds.includes(profileId);
}

function getResolvedAllowedIds(proj) {
  if (proj?.allowed_profile_ids == null) return store.profiles.map(p => p.id);
  return proj.allowed_profile_ids;
}

function getActiveProjects() {
  return store.projects.filter(p => p.is_active);
}

function isCellSelectable(profileId, projectName) {
  const proj = getActiveProjects().find(p => p.name === projectName);
  if (!proj) return false;
  return isProfileAllowed(profileId, proj.allowed_profile_ids);
}

function isCheckedByKey(key) {
  const [profileId, projectName] = key.split('::');
  return isChecked(profileId, projectName);
}

const allAllowedKeys = computed(() => {
  const keys = [];
  for (const proj of getActiveProjects()) {
    for (const prof of filteredProfiles.value) {
      if (!isCellSelectable(prof.id, proj.name)) continue;
      keys.push(getCellKey(prof.id, proj.name));
    }
  }
  return keys;
});

const allSelectedCount = computed(() =>
  allAllowedKeys.value.filter(k => isCheckedByKey(k)).length
);

const allSelected = computed(() =>
  allAllowedKeys.value.length > 0 && allSelectedCount.value === allAllowedKeys.value.length
);

const allIndeterminate = computed(() =>
  allSelectedCount.value > 0 && allSelectedCount.value < allAllowedKeys.value.length
);

function getProjectAllowedKeys(projectName) {
  return filteredProfiles.value
    .filter(p => isCellSelectable(p.id, projectName))
    .map(p => getCellKey(p.id, projectName));
}

function getProjectSelectedState(projectName) {
  const keys = getProjectAllowedKeys(projectName);
  const count = keys.filter(k => isCheckedByKey(k)).length;
  return {
    keys,
    all: keys.length > 0 && count === keys.length,
    indeterminate: count > 0 && count < keys.length,
  };
}

function toggleSelectAll() {
  const target = !allSelected.value;
  for (const k of allAllowedKeys.value) {
    selectedCells.value[k] = target;
  }
}

function toggleSelectProject(projectName) {
  const { keys, all } = getProjectSelectedState(projectName);
  const target = !all;
  for (const k of keys) {
    selectedCells.value[k] = target;
  }
}

function rowClassName(_record, index) {
  return index % 5 === 0 ? 'striped-row' : '';
}

function handleCellClick(event, profileId, projectName) {
  const activeProjects = store.projects.filter(p => p.is_active);
  const activeProjectNames = activeProjects.map(p => p.name);
  const targetProj = activeProjects.find(p => p.name === projectName);
  const targetAllowedIds = getResolvedAllowedIds(targetProj);
  if (!targetAllowedIds.includes(profileId)) return;

  const key = getCellKey(profileId, projectName);

  if (!event.shiftKey || !lastSelectedKey.value) {
    toggleCell(profileId, projectName);
    lastSelectedKey.value = key;
    return;
  }

  const [anchorProfileId, anchorProjectName] = lastSelectedKey.value.split('::');
  const anchorProfileExists = filteredProfiles.value.some(p => p.id === anchorProfileId);
  const anchorProjectExists = activeProjectNames.includes(anchorProjectName);
  const targetProfileExists = filteredProfiles.value.some(p => p.id === profileId);
  const targetProjectExists = activeProjectNames.includes(projectName);

  if (!anchorProfileExists || !anchorProjectExists || !targetProfileExists || !targetProjectExists) {
    toggleCell(profileId, projectName);
    lastSelectedKey.value = key;
    return;
  }

  const rowIds = filteredProfiles.value.map(p => p.id);
  const anchorRowIdx = rowIds.indexOf(anchorProfileId);
  const targetRowIdx = rowIds.indexOf(profileId);
  const anchorColIdx = activeProjectNames.indexOf(anchorProjectName);
  const targetColIdx = activeProjectNames.indexOf(projectName);

  const rowStart = Math.min(anchorRowIdx, targetRowIdx);
  const rowEnd = Math.max(anchorRowIdx, targetRowIdx);
  const colStart = Math.min(anchorColIdx, targetColIdx);
  const colEnd = Math.max(anchorColIdx, targetColIdx);

  const anchorEnabled = isChecked(anchorProfileId, anchorProjectName);

  for (let r = rowStart; r <= rowEnd; r++) {
    const pid = rowIds[r];
    for (let c = colStart; c <= colEnd; c++) {
      const pname = activeProjectNames[c];
      const proj = activeProjects.find(p => p.name === pname);
      const allowedIds = getResolvedAllowedIds(proj);
      if (!allowedIds.includes(pid)) continue;
      const cellKey = getCellKey(pid, pname);
      selectedCells.value[cellKey] = anchorEnabled;
    }
  }
}

async function handleSyncProjects() {
  syncing.value = true;
  try {
    await store.fetchMatrix();
    message.success(t('settings.syncProjectsSuccess'));
  } catch (err) {
    message.error(err.message || t('common.error'));
  } finally {
    syncing.value = false;
  }
}

function getEnabledEntries() {
  const entries = [];
  // Only include active projects
  const activeProjects = store.projects.filter(p => p.is_active);
  for (const proj of activeProjects) {
    const allowedIds = getResolvedAllowedIds(proj);
    for (const prof of store.profiles) {
      if (!allowedIds.includes(prof.id)) continue;
      const key = getCellKey(prof.id, proj.name);
      const enabled = selectedCells.value[key] !== undefined
        ? selectedCells.value[key]
        : (store.matrix.find(m => m.profile_id === prof.id && m.project_name === proj.name)?.is_enabled || false);
      entries.push({ project_name: proj.name, profile_id: prof.id, is_enabled: enabled ? 1 : 0 });
    }
  }
  return entries;
}

async function openCreateModal() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  newRunName.value = `Run ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  newRunParallelLimit.value = 2;
  try {
    const { data } = await client.get('/api/settings/automation');
    const v = data.globalParallelLimit ?? data.parallelLimit;
    if (Number.isInteger(v) && v >= 1 && v <= 20) newRunParallelLimit.value = v;
  } catch (_e) { /* ignore */ }
  showCreateModal.value = true;
}

async function handleCreateRun() {
  const entries = getEnabledEntries();
  if (entries.length === 0) {
    message.warning(t('automation.noCellsSelected'));
    return;
  }
  creating.value = true;
  try {
    await store.updateMatrix(entries);
    const result = await store.createRun({
      name: newRunName.value || undefined,
      parallel_limit: newRunParallelLimit.value,
    });
    message.success(t('automation.runCreated'));
    showCreateModal.value = false;
    router.push('/automation/runs');
  } catch (err) {
    message.error(err.message);
  } finally {
    creating.value = false;
  }
}

function getSelectedPairs() {
  const entries = getEnabledEntries().filter(e => e.is_enabled === 1);
  return entries.map(e => ({ project_name: e.project_name, profile_id: e.profile_id }));
}

async function openScheduleModal() {
  if (selectedCount.value === 0) {
    message.warning(t('automation.noCellsSelected'));
    return;
  }
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  scheduleName.value = `Schedule ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  scheduleTime.value = '09:00';
  scheduleDays.value = [0, 1, 2, 3, 4, 5, 6];
  scheduleParallelLimit.value = 2;
  try {
    const { data } = await client.get('/api/settings/automation');
    const v = data.globalParallelLimit ?? data.parallelLimit;
    if (Number.isInteger(v) && v >= 1 && v <= 20) scheduleParallelLimit.value = v;
  } catch (_e) { /* ignore */ }
  showScheduleModal.value = true;
}

async function handleCreateSchedule() {
  const pairs = getSelectedPairs();
  if (pairs.length === 0) {
    message.warning(t('automation.noCellsSelected'));
    return;
  }
  if (!scheduleName.value || !scheduleTime.value || scheduleDays.value.length === 0) {
    message.warning(t('common.error'));
    return;
  }
  creatingSchedule.value = true;
  try {
    await store.createSchedule({
      name: scheduleName.value,
      time_of_day: scheduleTime.value,
      days_of_week: scheduleDays.value,
      parallel_limit: scheduleParallelLimit.value,
      pairs,
    });
    message.success(t('automation.scheduleCreated'));
    showScheduleModal.value = false;
  } catch (err) {
    message.error(err.response?.data?.error || err.message);
  } finally {
    creatingSchedule.value = false;
  }
}

async function openUpdateScheduleModal() {
  if (selectedCount.value === 0) {
    message.warning(t('automation.noCellsSelected'));
    return;
  }
  try {
    const items = await store.fetchSchedules();
    schedulesList.value = items || [];
  } catch (err) {
    message.error(err.response?.data?.error || err.message);
    return;
  }
  selectedScheduleId.value = null;
  showUpdateScheduleModal.value = true;
}

async function handleUpdateSchedule() {
  const pairs = getSelectedPairs();
  if (pairs.length === 0) {
    message.warning(t('automation.noCellsSelected'));
    return;
  }
  if (!selectedScheduleId.value) {
    message.warning(t('automation.selectSchedulePlaceholder'));
    return;
  }
  updatingSchedule.value = true;
  try {
    await store.updateSchedule(selectedScheduleId.value, { pairs });
    message.success(t('automation.scheduleUpdated'));
    showUpdateScheduleModal.value = false;
  } catch (err) {
    message.error(err.response?.data?.error || err.message);
  } finally {
    updatingSchedule.value = false;
  }
}

onMounted(async () => {
  await store.fetchMatrix();
  // Auto-sync if no projects found
  if (store.projects.length === 0 && !store.error) {
    await handleSyncProjects();
  }
});
</script>
