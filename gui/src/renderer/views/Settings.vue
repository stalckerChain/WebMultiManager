<template>
  <div>
    <h1 class="text-xl font-bold mb-6">{{ t('settings.title') }}</h1>

    <a-card :title="t('settings.server')" class="mb-4 max-w-lg">
      <a-descriptions :column="1" bordered size="small">
        <a-descriptions-item :label="t('settings.port')">
          <span class="font-mono">{{ appStore.port }}</span>
        </a-descriptions-item>
      </a-descriptions>
    </a-card>

    <a-card :title="t('settings.theme')" class="mb-4 max-w-lg">
      <a-radio-group v-model:value="theme" button-style="solid" @change="handleThemeChange">
        <a-radio-button value="dark">{{ t('settings.themes.dark') }}</a-radio-button>
        <a-radio-button value="light">{{ t('settings.themes.light') }}</a-radio-button>
        <a-radio-button value="system">{{ t('settings.themes.system') }}</a-radio-button>
      </a-radio-group>
    </a-card>

    <a-card :title="t('settings.language')" class="mb-4 max-w-lg">
      <a-radio-group v-model:value="language" button-style="solid" @change="handleLanguageChange">
        <a-radio-button value="en">English</a-radio-button>
        <a-radio-button value="ru">Русский</a-radio-button>
        <a-radio-button value="zh">中文</a-radio-button>
      </a-radio-group>
    </a-card>

    <!-- WMM-20261014-06: карточка «Бэкапы». Две секции по доступности:
         401/403/404 -> секция скрыта (не ошибка). Скачивание — blob-URL.
         WMM-20261014-07: восстановление — загрузка staged-файла +
         Стоп/Старт runtime; применяется при старте (pre-restore копия). -->
    <a-card :title="t('settings.backups.title')" class="mb-4 max-w-3xl">
      <div v-if="backupsStore.userSection" class="mb-4">
        <h2 class="text-base font-semibold mb-2">{{ t('settings.backups.mine') }}</h2>
        <a-spin :spinning="backupsStore.loading">
          <a-empty
            v-if="!backupsStore.loading && backupsStore.backups.length === 0"
            :description="t('settings.backups.empty')"
          />
          <a-table
            v-else
            :columns="columns"
            :data-source="backupsStore.backups"
            :pagination="false"
            row-key="filename"
            size="small"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'created_at'">
                {{ formatDate(record.created_at) }}
              </template>
              <template v-if="column.key === 'size'">
                {{ formatSize(record.size) }}
              </template>
              <template v-if="column.key === 'integrity'">
                <a-tag :color="record.integrity === 'ok' ? 'green' : 'orange'">{{ record.integrity }}</a-tag>
              </template>
              <template v-if="column.key === 'actions'">
                <a-button size="small" @click="onDownload(record.filename)">{{ t('settings.backups.download') }}</a-button>
              </template>
            </template>
          </a-table>
        </a-spin>
        <!-- WMM-20261014-07: восстановление. Статус pending показываем
             по последней записи list (restore_pending одинаков для всех). -->
        <div class="mt-3 flex items-center gap-2 flex-wrap">
          <a-upload :before-upload="onBeforeUpload" :show-upload-list="false" accept=".db">
            <a-button size="small" :loading="staging" type="primary">{{ t('settings.backups.restore.upload') }}</a-button>
          </a-upload>
          <a-button size="small" :loading="stopping" @click="onStop">{{ t('settings.backups.restore.stop') }}</a-button>
          <a-button size="small" :loading="starting" @click="onStart">{{ t('settings.backups.restore.start') }}</a-button>
          <a-tag v-if="restorePending" color="orange">{{ t('settings.backups.restore.pending') }}</a-tag>
        </div>
      </div>
      <div v-if="backupsStore.adminSection" class="mb-4">
        <h2 class="text-base font-semibold mb-2">{{ t('settings.backups.controlPlane') }}</h2>
        <a-spin :spinning="backupsStore.adminLoading">
          <a-empty
            v-if="!backupsStore.adminLoading && backupsStore.adminBackups.length === 0"
            :description="t('settings.backups.empty')"
          />
          <a-table
            v-else
            :columns="columns"
            :data-source="backupsStore.adminBackups"
            :pagination="false"
            row-key="filename"
            size="small"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'created_at'">
                {{ formatDate(record.created_at) }}
              </template>
              <template v-if="column.key === 'size'">
                {{ formatSize(record.size) }}
              </template>
              <template v-if="column.key === 'integrity'">
                <a-tag :color="record.integrity === 'ok' ? 'green' : 'orange'">{{ record.integrity }}</a-tag>
              </template>
              <template v-if="column.key === 'actions'">
                <a-button size="small" @click="onDownload(record.filename, true)">{{ t('settings.backups.download') }}</a-button>
              </template>
            </template>
          </a-table>
        </a-spin>
        <!-- WMM-20261014-07: admin upload (CP-local stage). Стоп/Старт
             runtime — только user-секция (свой рантайм). -->
        <div class="mt-3">
          <a-upload :before-upload="onBeforeAdminUpload" :show-upload-list="false" accept=".db">
            <a-button size="small" :loading="staging" type="primary">{{ t('settings.backups.restore.upload') }}</a-button>
          </a-upload>
        </div>
      </div>
      <a-empty v-if="!backupsStore.userSection && !backupsStore.adminSection" :description="t('settings.backups.empty')" />
      <p class="text-xs text-gray-400 mt-2">{{ t('settings.backups.hint') }}</p>
      <p class="text-xs text-gray-400">{{ t('settings.backups.restore.hint') }}</p>
    </a-card>

    <!-- WMM-20261216-01: System status / metrics (TS §23.3, §25.9). Admin-only
         (endpoint 403 для non-admin — секция скрыта по роли). Без авто-поллинга:
         снимок по кнопке Refresh; degraded → warning-стиль. -->
    <a-card
      v-if="isAdmin"
      :title="t('settings.system.title')"
      class="mb-4 max-w-3xl"
    >
      <template #extra>
        <a-button size="small" :loading="systemStore.loading" @click="refreshSystem">
          {{ t('settings.system.refresh') }}
        </a-button>
      </template>
      <a-alert
        v-if="systemStore.status && systemStore.status.degraded"
        type="warning"
        show-icon
        class="mb-3"
        :message="t('settings.system.degraded')"
      />
      <a-spin :spinning="systemStore.loading && !systemStore.status">
        <a-empty
          v-if="!systemStore.loading && !systemStore.status"
          :description="t('settings.system.empty')"
        />
        <template v-if="systemStore.status">
          <a-descriptions :column="2" bordered size="small" class="mb-3">
            <a-descriptions-item :label="t('settings.system.version')">
              <span class="font-mono">{{ systemStore.status.version || '—' }}</span>
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.runtimeStatus')">
              <a-tag :color="runtimeStatusColor">{{ systemStore.status.runtime_status }}</a-tag>
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.crashCount')">
              {{ fmtInt(cpBlock.runtime_crash_count) }}
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.slots')">
              {{ fmtInt(dispatchBlock.slots_used) }} / {{ fmtInt(dispatchBlock.slots_max) }}
              <a-tag v-if="dispatchBlock.paused" color="orange" class="ml-1">
                {{ t('settings.system.paused') }}
              </a-tag>
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.heartbeat')">
              {{ fmtAge(dispatchBlock.heartbeat_age_ms) }}
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.streamsCp')">
              {{ fmtInt(cpBlock.streams.active) }}
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.load')">
              {{ fmtNum(cpBlock.process && cpBlock.process.load_avg_1m) }}
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.memory')">
              {{ fmtBytes(cpBlock.process && cpBlock.process.rss_bytes) }}
            </a-descriptions-item>
            <a-descriptions-item :label="t('settings.system.diskCp')" :span="2">
              {{ fmtBytes(cpBlock.disk && cpBlock.disk.cp_total_bytes) }}
              ({{ t('settings.system.free') }} {{ fmtBytes(cpBlock.disk && cpBlock.disk.cp_free_bytes) }})
            </a-descriptions-item>
          </a-descriptions>

          <template v-if="runtimeBlock">
            <h3 class="text-sm font-semibold mb-2">{{ t('settings.system.runtimeMetrics') }}</h3>
            <a-descriptions :column="2" bordered size="small" class="mb-3">
              <a-descriptions-item :label="t('settings.system.instances')">
                {{ t('settings.system.running') }} {{ fmtInt(runtimeBlock.browser_instances.running) }},
                {{ t('settings.system.startingLower') }} {{ fmtInt(runtimeBlock.browser_instances.starting) }},
                {{ t('settings.system.failedLower') }} {{ fmtInt(runtimeBlock.browser_instances.failed) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.leases')">
                {{ t('settings.system.manual') }} {{ fmtInt(leaseActive('manual')) }},
                {{ t('settings.system.automation') }} {{ fmtInt(leaseActive('automation')) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.tasks')">
                {{ t('settings.system.queued') }} {{ fmtInt(runtimeBlock.tasks.queued) }},
                {{ t('settings.system.runningLower') }} {{ fmtInt(runtimeBlock.tasks.running) }},
                {{ t('settings.system.completedLower') }} {{ fmtInt(runtimeBlock.tasks.completed) }},
                {{ t('settings.system.failedLower') }} {{ fmtInt(runtimeBlock.tasks.failed) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.runs')">
                {{ t('settings.system.runningLower') }} {{ fmtInt(runtimeBlock.runs.running) }},
                {{ t('settings.system.completedLower') }} {{ fmtInt(runtimeBlock.runs.completed) }},
                {{ t('settings.system.failedLower') }} {{ fmtInt(runtimeBlock.runs.failed) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.tickAge')">
                {{ fmtAge(runtimeBlock.scheduler.tick_age_ms) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.occurrenceLag')">
                {{ fmtAge(runtimeBlock.scheduler.pending_occurrence_lag_ms) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.browserStart')">
                {{ fmtDuration(runtimeBlock.durations.browser_start_avg_ms) }}
                (n={{ fmtInt(runtimeBlock.durations.browser_start_samples) }})
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.taskDuration')">
                {{ fmtDuration(runtimeBlock.durations.task_avg_ms) }}
                (n={{ fmtInt(runtimeBlock.durations.task_samples) }})
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.bridgeStreams')">
                {{ fmtInt(runtimeBlock.streams.bridge_active) }}
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.diskData')">
                {{ fmtBytes(runtimeBlock.disk.data_total_bytes) }}
                ({{ t('settings.system.free') }} {{ fmtBytes(runtimeBlock.disk.data_free_bytes) }})
              </a-descriptions-item>
              <a-descriptions-item :label="t('settings.system.diskLogs')" :span="2">
                {{ fmtBytes(runtimeBlock.disk.logs_total_bytes) }}
                ({{ t('settings.system.free') }} {{ fmtBytes(runtimeBlock.disk.logs_free_bytes) }})
              </a-descriptions-item>
            </a-descriptions>
          </template>
          <a-alert
            v-else
            type="info"
            show-icon
            :message="t('settings.system.runtimeUnavailable')"
          />
        </template>
      </a-spin>
      <p v-if="systemStore.error" class="text-xs text-red-400 mt-2">
        {{ t('settings.system.loadError') }}
      </p>
    </a-card>

    <!-- WMM-20261216-02: Log retention (TS §23.4). Session-owner доступ
         (карточка видна всем ролям — эндпоинт не admin-only): дни/MiB,
         Save, Clean now, last_cleanup. Без авто-поллинга: снимок по
         действию пользователя; 409 CLEANUP_IN_PROGRESS → предупреждение. -->
    <a-card :title="t('settings.retention.title')" class="mb-4 max-w-lg">
      <template #extra>
        <a-button size="small" :loading="retentionStore.loading" @click="refreshRetention">
          {{ t('settings.retention.refresh') }}
        </a-button>
      </template>
      <a-spin :spinning="retentionStore.loading && !retentionStore.policy">
        <a-form layout="vertical" class="mb-3">
          <a-form-item :label="t('settings.retention.days')">
            <a-input-number
              v-model:value="retentionDays"
              :min="1"
              :max="3650"
              style="width: 100%"
            />
          </a-form-item>
          <a-form-item :label="t('settings.retention.maxBytes')">
            <a-input-number
              v-model:value="retentionMaxMiB"
              :min="10"
              :max="1048576"
              style="width: 100%"
            />
          </a-form-item>
          <div class="flex gap-2">
            <a-button
              type="primary"
              size="small"
              :loading="retentionStore.saving"
              @click="saveRetention"
            >
              {{ t('settings.retention.save') }}
            </a-button>
            <a-button size="small" :loading="retentionStore.running" @click="cleanNow">
              {{ t('settings.retention.cleanNow') }}
            </a-button>
          </div>
        </a-form>
        <a-descriptions :column="1" bordered size="small">
          <a-descriptions-item :label="t('settings.retention.lastCleanup')">
            <span class="font-mono">{{ lastCleanupLabel }}</span>
          </a-descriptions-item>
        </a-descriptions>
      </a-spin>
      <p v-if="retentionStore.error" class="text-xs text-red-400 mt-2">
        {{ t('settings.retention.loadError') }}
      </p>
    </a-card>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useAppStore } from '../stores/app.js';
import { useBackupsStore } from '../stores/backups.js';
import { useSystemStatusStore } from '../stores/system-status.js';
import { useLogRetentionStore } from '../stores/log-retention.js';

const { t } = useTranslation();
const appStore = useAppStore();
const backupsStore = useBackupsStore();
const systemStore = useSystemStatusStore();
const retentionStore = useLogRetentionStore();

// WMM-20261216-01: admin-only System section (endpoint answers 403 for
// regular users — don't even render the card for them).
const isAdmin = computed(() => appStore.user && appStore.user.role === 'admin');

const theme = ref(appStore.theme);
const language = ref(appStore.language);

function handleThemeChange() {
  appStore.setTheme(theme.value);
}

function handleLanguageChange() {
  appStore.setLanguage(language.value);
}

const columns = computed(() => [
  { title: t('settings.backups.column.filename'), dataIndex: 'filename', key: 'filename' },
  { title: t('settings.backups.column.size'), key: 'size' },
  { title: t('settings.backups.column.created'), key: 'created_at' },
  { title: t('settings.backups.column.integrity'), key: 'integrity' },
  { title: t('settings.backups.column.actions'), key: 'actions' },
]);

function formatSize(bytes) {
  if (typeof bytes !== 'number' || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

async function onDownload(filename, admin = false) {
  try {
    await backupsStore.download(filename, admin);
  } catch (err) {
    message.error(err?.message || t('settings.backups.downloadError'));
  }
}

// WMM-20261014-07: восстановление. before-upload возвращает false —
// файл уходит через store.stageRestore (axios, CSRF), не через
// встроенный upload ant-design. Проверка расширения .db.
const staging = ref(false);
const stopping = ref(false);
const starting = ref(false);

const restorePending = computed(() => {
  const list = backupsStore.backups;
  return list.length > 0 && list.some((b) => b.restore_pending === true);
});

async function stageRestoreFile(file, admin = false) {
  staging.value = true;
  try {
    await backupsStore.stageRestore(file, admin);
    message.success(t('settings.backups.restore.staged'));
    await backupsStore.fetchAll();
  } catch (err) {
    message.error(err?.message || t('settings.backups.restore.uploadError'));
  } finally {
    staging.value = false;
  }
}

function onBeforeUpload(file) {
  if (!String(file.name || '').endsWith('.db')) {
    message.error(t('settings.backups.restore.wrongType'));
    return false;
  }
  void stageRestoreFile(file, false);
  return false; // отменяем стандартный upload
}

function onBeforeAdminUpload(file) {
  if (!String(file.name || '').endsWith('.db')) {
    message.error(t('settings.backups.restore.wrongType'));
    return false;
  }
  void stageRestoreFile(file, true);
  return false;
}

async function onStop() {
  stopping.value = true;
  try {
    await backupsStore.stopRuntime();
    message.success(t('settings.backups.restore.stopped'));
  } catch (err) {
    message.error(err?.message || t('settings.backups.restore.stopError'));
  } finally {
    stopping.value = false;
  }
}

async function onStart() {
  starting.value = true;
  try {
    await backupsStore.startRuntime();
    message.success(t('settings.backups.restore.started'));
  } catch (err) {
    message.error(err?.message || t('settings.backups.restore.startError'));
  } finally {
    starting.value = false;
  }
}

onMounted(async () => {
  await backupsStore.fetchAll();
  await backupsStore.fetchAdminAll();
  // WMM-20261216-01: initial system snapshot for admins (best-effort —
  // a 403/race must not break the Settings view).
  if (isAdmin.value) {
    systemStore.fetchStatus().catch(() => {});
  }
  // WMM-20261216-02: initial retention snapshot (session-owner; best-effort —
  // 401/409 must not break the Settings view).
  retentionStore.fetch()
    .then(syncRetentionFields)
    .catch(() => {});
});

// --- WMM-20261216-01: system status formatting -----------------------------
const cpBlock = computed(() => {
  const s = systemStore.status;
  return (s && s.control_plane) || {};
});
const dispatchBlock = computed(() => cpBlock.value.dispatch || {});
const runtimeBlock = computed(() => {
  const s = systemStore.status;
  return (s && s.runtime) || null;
});

const runtimeStatusColor = computed(() => {
  const state = systemStore.status && systemStore.status.runtime_status;
  if (state === 'running') return 'green';
  if (state === 'failed') return 'red';
  if (state === 'starting' || state === 'stopping') return 'blue';
  return 'default';
});

function refreshSystem() {
  systemStore.fetchStatus().catch(() => {
    message.error(t('settings.system.loadError'));
  });
}

// --- WMM-20261216-02: log retention ---------------------------------------
// Дни/MiB — локальные ref'ы, синхронизируются со снимком policy; MiB —
// единица ввода (byte-значение уходит на PUT, диапазон 10 MiB..1 TiB).
const retentionDays = ref(30);
const retentionMaxMiB = ref(1024);

function syncRetentionFields() {
  const p = retentionStore.policy;
  if (!p) return;
  retentionDays.value = p.log_retention_days;
  retentionMaxMiB.value = Math.round(p.log_retention_max_bytes / (1024 * 1024));
}

function refreshRetention() {
  retentionStore.fetch()
    .then(syncRetentionFields)
    .catch(() => {
      message.error(t('settings.retention.loadError'));
    });
}

async function saveRetention() {
  try {
    await retentionStore.save({
      log_retention_days: retentionDays.value,
      log_retention_max_bytes: retentionMaxMiB.value * 1024 * 1024,
    });
    syncRetentionFields();
    message.success(t('settings.retention.saved'));
  } catch (err) {
    message.error(err?.response?.data?.error?.message || err?.message || t('settings.retention.saveError'));
  }
}

async function cleanNow() {
  try {
    const result = await retentionStore.clean();
    message.success(t('settings.retention.cleaned', {
      removed: result.removed,
      freed: formatSize(result.freed_bytes),
    }));
  } catch (err) {
    if (err?.response?.status === 409) {
      message.warning(t('settings.retention.inProgress'));
      return;
    }
    message.error(err?.response?.data?.error?.message || err?.message || t('settings.retention.cleanError'));
  }
}

const lastCleanupLabel = computed(() => {
  const p = retentionStore.policy;
  const lc = p && p.last_cleanup;
  if (!lc) return '—';
  return `${formatDate(lc.at)} · ${lc.removed} · ${formatSize(lc.freed_bytes)}`;
});

function fmtInt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
}

function fmtNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : '—';
}

function fmtBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function fmtAge(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 60000) return fmtDuration(ms);
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

function leaseActive(owner) {
  const leases = runtimeBlock.value && runtimeBlock.value.leases;
  const block = leases && leases[owner];
  return block ? block.active : 0;
}
</script>
