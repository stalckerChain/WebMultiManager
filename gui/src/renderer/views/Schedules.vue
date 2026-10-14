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
        <template #default="{ record }">{{ scheduleText(record) }}</template>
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
        <a-form-item :label="t('schedules.time')">
          <a-radio-group v-model:value="form.mode">
            <a-radio-button value="week">{{ t('schedules.modeWeek') }}</a-radio-button>
            <a-radio-button value="cron">{{ t('schedules.modeCron') }}</a-radio-button>
          </a-radio-group>
        </a-form-item>
        <template v-if="form.mode === 'week'">
          <a-form-item :label="t('schedules.time')"><a-input v-model:value="form.timeOfDay" placeholder="HH:MM" /></a-form-item>
          <a-form-item :label="t('schedules.days')">
            <a-checkbox-group v-model:value="form.daysOfWeek" :options="daysOptions" />
          </a-form-item>
        </template>
        <template v-else>
          <a-form-item :label="t('schedules.cronExpr')" :extra="t('schedules.cronHint')">
            <a-input v-model:value="form.cronExpr" :placeholder="t('schedules.cronPlaceholder')" class="font-mono" @change="onCronInput" />
          </a-form-item>
          <preview-block :preview="preview" :loading="previewLoading" :error="previewError" />
        </template>
        <a-form-item :label="t('schedules.timezone')"><a-input v-model:value="form.timezone" @change="onCronInput" /></a-form-item>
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
        <a-form-item :label="t('schedules.time')">
          <a-radio-group v-model:value="editForm.mode">
            <a-radio-button value="week">{{ t('schedules.modeWeek') }}</a-radio-button>
            <a-radio-button value="cron">{{ t('schedules.modeCron') }}</a-radio-button>
          </a-radio-group>
        </a-form-item>
        <template v-if="editForm.mode === 'week'">
          <a-form-item :label="t('schedules.time')"><a-input v-model:value="editForm.timeOfDay" placeholder="HH:MM" /></a-form-item>
          <a-form-item :label="t('schedules.days')">
            <a-checkbox-group v-model:value="editForm.daysOfWeek" :options="daysOptions" />
          </a-form-item>
        </template>
        <template v-else>
          <a-form-item :label="t('schedules.cronExpr')" :extra="t('schedules.cronHint')">
            <a-input v-model:value="editForm.cronExpr" :placeholder="t('schedules.cronPlaceholder')" class="font-mono" @change="onEditCronInput" />
          </a-form-item>
          <preview-block :preview="preview" :loading="previewLoading" :error="previewError" />
        </template>
        <a-form-item :label="t('schedules.timezone')"><a-input v-model:value="editForm.timezone" @change="onEditCronInput" /></a-form-item>
        <a-form-item :label="t('schedules.active')"><a-switch v-model:checked="editForm.isActive" /></a-form-item>
        <a-form-item :label="t('schedules.missedPolicy')">
          <a-select v-model:value="editForm.missedPolicy">
            <a-select-option value="skip">{{ t('schedules.missedSkip') }}</a-select-option>
            <a-select-option value="run_once">{{ t('schedules.missedRunOnce') }}</a-select-option>
          </a-select>
        </a-form-item>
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
import { ref, reactive, computed, watch, onUnmounted } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useSchedulesStore } from '../stores/schedules.js';
import { useDispatchStore } from '../stores/dispatch.js';
import { occStatusMeta, shortId, formatHold } from '../utils/schedule-status.js';
import { useCatalogueStore } from '../stores/catalogue.js';
import { useProfilesStore } from '../stores/profiles.js';
import SchedulePreview from '../components/SchedulePreview.vue';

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

const form = reactive({ mode: 'week', projectName: '', profileId: '', timeOfDay: '', daysOfWeek: [], timezone: 'UTC', missedPolicy: 'skip', cronExpr: '' });
const editForm = reactive({ mode: 'week', timeOfDay: '', daysOfWeek: [], timezone: 'UTC', isActive: true, missedPolicy: 'skip', cronExpr: '' });
const daysOptions = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ label: String(d), value: d }));

// WMM-20261011-02 §4.4: live preview (debounced 400ms) — one shared preview
// state for both create and edit modals; errors carry the server's stable
// code (INVALID_SCHEDULE_INPUT) so the user sees precise validation text.
const preview = ref([]);
const previewLoading = ref(false);
const previewError = ref('');
let previewTimer = null;

function scheduleText(record) {
  return record.cronExpr ? record.cronExpr : `${record.timeOfDay} · [${(record.daysOfWeek || []).join(', ')}]`;
}

function currentPreviewInput() {
  if (showEdit.value && editing.value) {
    return editForm.mode === 'cron'
      ? { cronExpr: editForm.cronExpr, timezone: editForm.timezone }
      : { timeOfDay: editForm.timeOfDay, daysOfWeek: editForm.daysOfWeek, timezone: editForm.timezone };
  }
  return form.mode === 'cron'
    ? { cronExpr: form.cronExpr, timezone: form.timezone }
    : { timeOfDay: form.timeOfDay, daysOfWeek: form.daysOfWeek, timezone: form.timezone };
}

async function runPreview() {
  const input = currentPreviewInput();
  // Nothing to preview yet (empty cron field or empty weekly selection)
  if (input.cronExpr !== undefined ? !String(input.cronExpr || '').trim() : !(input.timeOfDay && (input.daysOfWeek || []).length)) {
    preview.value = [];
    previewError.value = '';
    return;
  }
  previewLoading.value = true;
  previewError.value = '';
  try {
    const res = await store.previewSchedule(input);
    preview.value = res.fires || [];
  } catch (e) {
    preview.value = [];
    previewError.value = t('schedules.previewError');
  } finally {
    previewLoading.value = false;
  }
}

function schedulePreviewSoon() {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(runPreview, 400);
}

function onCronInput() { if (form.mode === 'cron') schedulePreviewSoon(); }
function onEditCronInput() { if (editForm.mode === 'cron') schedulePreviewSoon(); }

watch(() => [form.mode, form.timezone], () => { if (showCreate.value) schedulePreviewSoon(); });
watch(() => [editForm.mode, editForm.timezone], () => { if (showEdit.value) schedulePreviewSoon(); });

onUnmounted(() => { if (previewTimer) clearTimeout(previewTimer); });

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
    if (form.mode === 'cron') {
      await store.createSchedule({
        projectName: form.projectName,
        profileId: form.profileId,
        cronExpr: form.cronExpr,
        timezone: form.timezone,
        isActive: true,
        missedPolicy: form.missedPolicy,
      });
    } else {
      await store.createSchedule({ ...form, isActive: true });
    }
    showCreate.value = false;
    form.projectName = '';
    form.profileId = '';
    form.timeOfDay = '';
    form.daysOfWeek = [];
    form.cronExpr = '';
    preview.value = [];
    previewError.value = '';
  } catch (e) {
    message.error(errText(e));
  } finally {
    saving.value = false;
  }
}

function openEdit(record) {
  editing.value = record;
  editForm.mode = record.cronExpr ? 'cron' : 'week';
  editForm.timeOfDay = record.timeOfDay;
  editForm.daysOfWeek = [...(record.daysOfWeek || [])];
  editForm.timezone = record.timezone || 'UTC';
  editForm.isActive = !!record.isActive;
  editForm.missedPolicy = record.missedPolicy || 'skip';
  editForm.cronExpr = record.cronExpr || '';
  preview.value = [];
  previewError.value = '';
  showEdit.value = true;
}

async function doSave() {
  if (!editing.value) return;
  saving.value = true;
  try {
    const missed = { missedPolicy: editForm.missedPolicy };
    if (editForm.mode === 'cron') {
      await store.patchSchedule(editing.value.id, {
        cronExpr: editForm.cronExpr,
        timezone: editForm.timezone,
        isActive: editForm.isActive,
        ...missed,
      });
    } else {
      await store.patchSchedule(editing.value.id, {
        cronExpr: null,
        timeOfDay: editForm.timeOfDay,
        daysOfWeek: editForm.daysOfWeek,
        timezone: editForm.timezone,
        isActive: editForm.isActive,
        ...missed,
      });
    }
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
