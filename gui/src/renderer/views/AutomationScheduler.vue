<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('automation.schedulerTitle') }}</h1>
      <a-button @click="load">{{ t('common.retry') }}</a-button>
    </div>

    <a-table :columns="cols" :data-source="store.schedules" row-key="id" :pagination="false" bordered>
      <template #bodyCell="{ column, record }">
        <template v-if="column.dataIndex === 'name'">{{ record.name }}</template>
        <template v-else-if="column.dataIndex === 'time'">{{ record.time_of_day }}</template>
        <template v-else-if="column.dataIndex === 'days'">
          <span>{{ record.days_of_week.map(d => t(`automation.days.${d}`)).join(', ') }}</span>
        </template>
        <template v-else-if="column.dataIndex === 'next'">
          <span>{{ formatNextRun(record) }}</span>
        </template>
        <template v-else-if="column.dataIndex === 'tasks'">
          <span>{{ record.total_tasks ?? 0 }}</span>
        </template>
        <template v-else-if="column.dataIndex === 'active'">
          <a-switch :checked="record.is_active" @change="toggleActive(record, $event)" />
        </template>
        <template v-else-if="column.dataIndex === 'actions'">
          <a-space>
            <a-button size="small" @click="openEdit(record)">{{ t('common.save') }}</a-button>
            <a-popconfirm :title="t('automation.confirmDeleteSchedule')" @confirm="handleDelete(record.id)">
              <a-button size="small" danger>{{ t('common.delete') }}</a-button>
            </a-popconfirm>
          </a-space>
        </template>
      </template>
    </a-table>

    <div v-if="store.schedules.length === 0" class="text-center py-8 text-slate-400">
      {{ t('automation.noSchedules') }}
    </div>

    <a-modal v-model:open="showEdit" :title="t('automation.editSchedule')" @ok="handleEdit">
      <a-form layout="vertical">
        <a-form-item :label="t('automation.scheduleName')">
          <a-input v-model:value="editName" />
        </a-form-item>
        <a-form-item :label="t('automation.timeOfDay')">
          <a-input v-model:value="editTime" placeholder="HH:MM" />
        </a-form-item>
        <a-form-item :label="t('automation.daysOfWeek')">
          <a-checkbox-group v-model:value="editDays" :options="daysOptions" />
        </a-form-item>
        <a-form-item :label="t('automation.parallelLimit')">
          <a-input-number v-model:value="editLimit" :min="1" :max="20" class="w-full" />
        </a-form-item>
        <a-form-item :label="t('automation.taskCount')">
          <span>{{ editTotalTasks }}</span>
        </a-form-item>
      </a-form>
    </a-modal>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue';
import { useTranslation } from 'i18next-vue';
import { message } from 'ant-design-vue';
import { useAutomationStore } from '../stores/automation.js';
import client from '../api/client.js';
import { formatLocalDateTime } from '../utils/dateTime.js';

const { t } = useTranslation();
const store = useAutomationStore();

const showEdit = ref(false);
const editId = ref(null);
const editName = ref('');
const editTime = ref('');
const editDays = ref([]);
const editLimit = ref(2);
const editTotalTasks = ref(0);
const globalDefaultLimit = ref(2);

const daysOptions = computed(() => [0,1,2,3,4,5,6].map(d => ({ label: t(`automation.days.${d}`), value: d })));

const cols = computed(() => [
  { title: t('automation.scheduleName'), dataIndex: 'name' },
  { title: t('automation.timeOfDay'), dataIndex: 'time' },
  { title: t('automation.daysOfWeek'), dataIndex: 'days' },
  { title: t('automation.taskCount'), dataIndex: 'tasks' },
  { title: t('automation.nextRun'), dataIndex: 'next' },
  { title: t('automation.isActive'), dataIndex: 'active' },
  { title: t('automation.columns.actions'), dataIndex: 'actions' },
]);

async function load() {
  try { await store.fetchSchedules(); } catch (e) { message.error(e.message); }
  try {
    const { data } = await client.get('/api/settings/automation');
    const v = data.globalParallelLimit ?? data.parallelLimit;
    if (Number.isInteger(v) && v >= 1 && v <= 20) globalDefaultLimit.value = v;
  } catch (_e) { /* ignore */ }
}

async function openEdit(record) {
  editId.value = record.id;
  editName.value = record.name;
  editTime.value = record.time_of_day;
  editDays.value = [...record.days_of_week];
  editLimit.value = record.parallel_limit ?? globalDefaultLimit.value;
  editTotalTasks.value = record.total_tasks ?? 0;
  showEdit.value = true;
}

async function handleEdit() {
  try {
    await store.updateSchedule(editId.value, {
      name: editName.value,
      time_of_day: editTime.value,
      days_of_week: editDays.value,
      parallel_limit: editLimit.value,
    });
    message.success(t('automation.scheduleUpdated'));
    showEdit.value = false;
  } catch (e) { message.error(e.response?.data?.error || e.message); }
}

async function handleDelete(id) {
  try {
    await store.deleteSchedule(id);
    message.success(t('automation.scheduleDeleted'));
  } catch (e) { message.error(e.response?.data?.error || e.message); }
}

async function toggleActive(record, checked) {
  try {
    await store.updateSchedule(record.id, { is_active: checked });
  } catch (e) { message.error(e.message); }
}

function formatNextRun(record) {
  const v = record.next_scheduled_run ? record.next_scheduled_run.planned_start_at : null;
  return formatLocalDateTime(v, '-');
}

onMounted(load);
</script>
