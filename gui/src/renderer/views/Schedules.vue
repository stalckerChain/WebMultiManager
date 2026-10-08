<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('schedules.title') }}</h1>
      <div class="flex items-center gap-2">
        <a-button @click="load" :loading="store.loading">{{ t('common.refresh') }}</a-button>
        <a-button type="primary" @click="showCreate = true" :disabled="!canCreate">{{ t('schedules.create') }}</a-button>
      </div>
    </div>
    <a-alert v-if="!canCreate" type="info" show-icon :message="t('schedules.emptyRefs')" class="mb-4" />
    <a-alert
      v-if="runnerText"
      :type="dispatchPaused ? 'warning' : 'info'"
      show-icon
      :message="runnerText"
      class="mb-4"
    />
    <a-table :data-source="store.schedules" :loading="store.loading" :pagination="false" row-key="id" bordered size="small">
      <a-table-column key="project" :title="t('schedules.project')">
        <template #default="{ record }">{{ projectLabel(record.projectName) }}</template>
      </a-table-column>
      <a-table-column key="profile" :title="t('schedules.profile')">
        <template #default="{ record }">{{ profileLabel(record.profileId) }}</template>
      </a-table-column>
      <a-table-column key="time" :title="t('schedules.time')">
        <template #default="{ record }">{{ record.timeOfDay }}</template>
      </a-table-column>
      <a-table-column key="days" :title="t('schedules.days')">
        <template #default="{ record }">{{ (record.daysOfWeek || []).join(', ') }}</template>
      </a-table-column>
      <a-table-column key="next" :title="t('schedules.nextFire')">
        <template #default="{ record }">{{ record.nextFireAt || '—' }}</template>
      </a-table-column>
      <a-table-column key="queue" :title="t('schedules.queue')">
        <template #default="{ record }">{{ queueText(record.id) }}</template>
      </a-table-column>
      <a-table-column key="active" :title="t('schedules.active')">
        <template #default="{ record }">
          <a-switch :checked="record.isActive" @change="(v) => toggleActive(record, v)" />
        </template>
      </a-table-column>
      <a-table-column key="actions" :title="t('schedules.actions')">
        <template #default="{ record }">
          <div class="flex gap-2">
            <a-button size="small" @click="openOccurrences(record)">{{ t('schedules.occurrences') }}</a-button>
            <a-button size="small" @click="openEdit(record)">{{ t('schedules.edit') }}</a-button>
            <a-popconfirm :title="t('schedules.confirmDelete')" @confirm="doDelete(record)">
              <a-button size="small" danger>{{ t('common.delete') }}</a-button>
            </a-popconfirm>
          </div>
        </template>
      </a-table-column>
    </a-table>

    <a-modal v-model:open="showCreate" :title="t('schedules.create')" @ok="doCreate" :confirm-loading="saving">
      <a-form layout="vertical">
        <a-form-item :label="t('schedules.project')">
          <a-select v-model:value="form.projectName" :placeholder="t('schedules.pickProject')">
            <a-select-option v-for="p in catalogue.projects" :key="p.projectId" :value="p.projectId">
              {{ p.displayName || p.projectId }}
            </a-select-option>
          </a-select>
        </a-form-item>
        <a-form-item :label="t('schedules.profile')">
          <a-select v-model:value="form.profileId" :placeholder="t('schedules.pickProfile')">
            <a-select-option v-for="p in profilesStore.profiles" :key="p.id" :value="p.id">{{ p.name }}</a-select-option>
          </a-select>
        </a-form-item>
        <a-form-item :label="t('schedules.time')"><a-input v-model:value="form.timeOfDay" placeholder="HH:MM" /></a-form-item>
        <a-form-item :label="t('schedules.days')">
          <a-checkbox-group v-model:value="form.daysOfWeek" :options="daysOptions" />
        </a-form-item>
        <a-form-item :label="t('schedules.timezone')"><a-input v-model:value="form.timezone" /></a-form-item>
        <a-form-item :label="t('schedules.missedPolicy')">
          <a-select v-model:value="form.missedPolicy">
            <a-select-option value="skip">{{ t('schedules.missedSkip') }}</a-select-option>
            <a-select-option value="run_once">{{ t('schedules.missedRunOnce') }}</a-select-option>
          </a-select>
        </a-form-item>
      </a-form>
    </a-modal>

    <a-modal v-model:open="showEdit" :title="t('schedules.edit')" @ok="doSave" :confirm-loading="saving">
      <a-form layout="vertical" v-if="editing">
        <a-form-item :label="t('schedules.time')"><a-input v-model:value="editForm.timeOfDay" placeholder="HH:MM" /></a-form-item>
        <a-form-item :label="t('schedules.days')">
          <a-checkbox-group v-model:value="editForm.daysOfWeek" :options="daysOptions" />
        </a-form-item>
        <a-form-item :label="t('schedules.timezone')"><a-input v-model:value="editForm.timezone" /></a-form-item>
        <a-form-item :label="t('schedules.active')"><a-switch v-model:checked="editForm.isActive" /></a-form-item>
      </a-form>
    </a-modal>

    <a-drawer v-model:open="showOcc" :title="t('schedules.occurrences')" width="520" @close="closeOccurrences">
      <div class="flex justify-end mb-2">
        <a-button size="small" type="primary" @click="doRunNow" :loading="occSaving">{{ t('schedules.runNow') }}</a-button>
      </div>
      <a-list :data-source="store.occurrences" bordered>
        <template #renderItem="{ item }">
          <a-list-item>
            <a-list-item-meta :description="item.scheduledFor">
              <template #title>
                <a-tag :color="occStatusMeta(item.status).color">{{ t(occStatusMeta(item.status).label) }}</a-tag>
              </template>
            </a-list-item-meta>
            <div class="text-xs text-gray-500">
              {{ t('schedules.grant') }}: {{ item.grantId ? shortId(item.grantId) : '—' }} ·
              {{ item.grantedAt || '—' }} · {{ t('schedules.run') }}: {{ item.runId ? shortId(item.runId) : '—' }} ·
              {{ t('schedules.attempts') }}: {{ item.attemptCount || 0 }}
              <span v-if="holdText(item)"> · {{ t('dispatch.hold') }}: {{ holdText(item) }}</span>
              <a-tag v-if="item.errorCode" color="error" class="ml-1">{{ item.errorCode }}</a-tag>
            </div>
            <template #actions>
              <a-button v-if="item.status === 'pending' || item.status === 'offered'" size="small" @click="doCancelOcc(item)">
                {{ t('schedules.cancelOcc') }}
              </a-button>
            </template>
          </a-list-item>
        </template>
      </a-list>
    </a-drawer>
  </div>
</template>
<script setup>
import { ref, reactive, computed, onUnmounted } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useSchedulesStore } from '../stores/schedules.js';
import { useDispatchStore } from '../stores/dispatch.js';
import { occStatusMeta, shortId, formatHold } from '../utils/schedule-status.js';
import { useCatalogueStore } from '../stores/catalogue.js';
import { useProfilesStore } from '../stores/profiles.js';

const { t } = useTranslation();
const store = useSchedulesStore();
const dispatchStore = useDispatchStore();
const catalogue = useCatalogueStore();
const profilesStore = useProfilesStore();

const showCreate = ref(false);
const showEdit = ref(false);
const showOcc = ref(false);
const saving = ref(false);
const occSaving = ref(false);
const editing = ref(null);
const occSchedule = ref(null);

const form = reactive({ projectName: '', profileId: '', timeOfDay: '', daysOfWeek: [], timezone: 'UTC', missedPolicy: 'skip' });
const editForm = reactive({ timeOfDay: '', daysOfWeek: [], timezone: 'UTC', isActive: true });
const daysOptions = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ label: String(d), value: d }));

const canCreate = computed(() => catalogue.projects.length > 0 && profilesStore.profiles.length > 0);

// Runner strip (WMM-20261009-02): own heartbeat + global slots from the
// read-only dispatch status. Missing data degrades to hidden strip.
const nowTick = ref(0);
let tickTimer = null;
const dispatchPaused = computed(() => !!(dispatchStore.status && dispatchStore.status.paused));
const runnerText = computed(() => {
  const st = dispatchStore.status;
  if (!st) return '';
  const hb = st.heartbeat;
  const hbText = hb
    ? `${hb.state} · ${hb.alive ? t('dispatch.alive') : t('dispatch.stale')}`
    : t('dispatch.noRunner');
  const slots = st.slots ? `${st.slots.used}/${st.slots.max}` : '—';
  return `${t('dispatch.runner')}: ${hbText} · ${t('dispatch.slots')}: ${slots}` +
    (st.paused ? ` · ${t('dispatch.paused')}` : '');
});

// Hold countdown for a drawer row, matched by grantId (09-02). Empty when
// the status has no live grant — the base grant line stays as-is.
function holdText(item) {
  if (!item || !item.grantId) return '';
  if (item.status !== 'granted' && item.status !== 'executing') return '';
  const g = dispatchStore.grantFor(item.grantId);
  if (!g || !g.holdUntil) return '';
  void nowTick.value;
  const h = formatHold(g.holdUntil);
  if (!h.ok) return '';
  return h.passed ? t('dispatch.holdPassed') : `${h.mm}:${h.ss} (${h.left}s)`;
}

function startTick() {
  if (tickTimer) return;
  tickTimer = setInterval(() => { nowTick.value += 1; }, 1000);
}

function stopTick() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}

onUnmounted(stopTick);

function errText(e) {
  return `[${e.code || e.error?.code || 'ERR'}] ${e.message || e.error?.message || String(e)}`;
}

function projectLabel(id) {
  const p = catalogue.projects.find((x) => x.projectId === id);
  return (p && (p.displayName || p.projectId)) || id;
}

function profileLabel(id) {
  const p = profilesStore.profiles.find((x) => x.id === id);
  return (p && p.name) || id;
}

function queueText(scheduleId) {
  const c = store.occCounts && store.occCounts[scheduleId];
  if (!c) return '—';
  return `${t('schedules.stPending')}: ${c.pending || 0} · ${t('schedules.stOffered')}: ${c.offered || 0} · ${t('schedules.stGranted')}/${t('schedules.stExecuting')}: ${(c.granted || 0) + (c.executing || 0)}`;
}

async function load() {
  try {
    await Promise.all([store.fetchSchedules(), catalogue.fetchPublic(), profilesStore.fetchAll()]);
    await store.fetchOccCounts().catch(() => {});
    await dispatchStore.fetchStatus().catch(() => {});
  } catch (e) {
    message.error(errText(e));
  }
}
load();

async function doCreate() {
  saving.value = true;
  try {
    await store.createSchedule({ ...form, isActive: true });
    showCreate.value = false;
    form.projectName = '';
    form.profileId = '';
    form.timeOfDay = '';
    form.daysOfWeek = [];
  } catch (e) {
    message.error(errText(e));
  } finally {
    saving.value = false;
  }
}

function openEdit(record) {
  editing.value = record;
  editForm.timeOfDay = record.timeOfDay;
  editForm.daysOfWeek = [...(record.daysOfWeek || [])];
  editForm.timezone = record.timezone || 'UTC';
  editForm.isActive = !!record.isActive;
  showEdit.value = true;
}

async function doSave() {
  if (!editing.value) return;
  saving.value = true;
  try {
    await store.patchSchedule(editing.value.id, { ...editForm });
    showEdit.value = false;
  } catch (e) {
    message.error(errText(e));
  } finally {
    saving.value = false;
  }
}

async function toggleActive(record, v) {
  try {
    await store.patchSchedule(record.id, { isActive: !!v });
  } catch (e) {
    message.error(errText(e));
  }
}

async function doDelete(record) {
  try {
    await store.deleteSchedule(record.id);
  } catch (e) {
    message.error(errText(e));
  }
}

async function openOccurrences(record) {
  occSchedule.value = record;
  showOcc.value = true;
  startTick();
  try {
    await store.fetchOccurrences(record.id);
    await dispatchStore.fetchStatus().catch(() => {});
  } catch (e) {
    message.error(errText(e));
  }
}

function closeOccurrences() {
  occSchedule.value = null;
  stopTick();
}

async function doRunNow() {
  if (!occSchedule.value) return;
  occSaving.value = true;
  try {
    await store.runNow(occSchedule.value.id);
    await dispatchStore.fetchStatus().catch(() => {});
  } catch (e) {
    message.error(errText(e));
  } finally {
    occSaving.value = false;
  }
}

async function doCancelOcc(item) {
  try {
    await store.cancelOccurrence(item.id);
    if (occSchedule.value) await store.fetchOccurrences(occSchedule.value.id);
    await dispatchStore.fetchStatus().catch(() => {});
  } catch (e) {
    message.error(errText(e));
  }
}
</script>
