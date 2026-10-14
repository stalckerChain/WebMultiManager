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
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useAppStore } from '../stores/app.js';
import { useBackupsStore } from '../stores/backups.js';

const { t } = useTranslation();
const appStore = useAppStore();
const backupsStore = useBackupsStore();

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
});
</script>
