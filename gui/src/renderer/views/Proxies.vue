<template>
  <div class="proxies-root h-full min-h-0 flex flex-col overflow-hidden">
    <div class="flex-none">
      <div class="flex items-center justify-between mb-4">
        <h1 class="text-xl font-bold">{{ t('proxies.title') }}</h1>
        <div class="flex items-center gap-2">
          <a-button @click="handleRefresh" :loading="proxiesStore.loading">{{ t('common.refresh') }}</a-button>
          <a-dropdown>
            <a-button>{{ t('proxies.export') }}</a-button>
            <template #overlay>
              <a-menu @click="onExportMenu">
                <a-menu-item key="text">{{ t('proxies.exportText') }}</a-menu-item>
                <a-menu-item key="json">{{ t('proxies.exportJson') }}</a-menu-item>
              </a-menu>
            </template>
          </a-dropdown>
          <a-button v-if="canDistribute" @click="importModalOpen = true">{{ t('proxies.bulkImport') }}</a-button>
          <span class="text-xs text-slate-400">{{ t('proxies.selectedCount', { count: selectedRowKeys.length }) }}</span>
          <a-button :disabled="selectedRowKeys.length === 0" :loading="checkSelectedLoading"
            @click="handleCheckSelected">{{ t('proxies.checkSelected') }}</a-button>
          <a-button v-if="canDistribute" type="primary" @click="showAddModal">{{ t('proxies.add') }}</a-button>
          <a-dropdown v-if="canDistribute">
            <a-button type="primary">{{ t('proxies.distribute') }}</a-button>
            <template #overlay>
              <a-menu @click="onDistributeMenu">
                <a-menu-item key="used">{{ t('proxies.distributeUsed') }}</a-menu-item>
                <a-menu-item key="all">{{ t('proxies.distributeAll') }}</a-menu-item>
              </a-menu>
            </template>
          </a-dropdown>
          <a-button v-else type="primary" @click="showAddModal">{{ t('proxies.add') }}</a-button>
        </div>
      </div>
    </div>

    <div ref="tableContainer" class="flex-1 min-h-0 flex flex-col">
      <a-table :columns="columns" :data-source="proxiesStore.proxies" :loading="proxiesStore.loading"
        row-key="id" size="small" :scroll="{ x: 'max-content', y: scrollY }"
        :pagination="pagination" :row-selection="rowSelection" @change="handleTableChange">
        <template #bodyCell="{ column, record, index }">
          <template v-if="column.key === 'number'">
            {{ (current - 1) * pageSize + index + 1 }}
          </template>
          <template v-if="column.key === 'status'">
            <a-badge :status="record.is_active ? 'success' : 'error'"
              :text="record.is_active ? t('proxies.active') : t('proxies.inactive')" />
          </template>
          <template v-if="column.key === 'type'">
            <a-tag :color="typeColor(record.type)">{{ String(record.type || '').toUpperCase() }}</a-tag>
          </template>
          <template v-if="column.key === 'connection'">
            <div class="text-xs font-mono">{{ record.host }}:{{ record.port }}</div>
          </template>
          <template v-if="column.key === 'auth'">
            <a-tag v-if="record.has_auth" color="blue">{{ t('proxies.hasAuth') }}</a-tag>
            <span v-else class="text-slate-500">—</span>
          </template>
          <template v-if="column.key === 'actions'">
            <a-space>
              <a-button size="small" :loading="checkingId === record.id"
                @click="handleCheck(record)">{{ t('proxies.check') }}</a-button>
              <a-button size="small" @click="showEditModal(record)">{{ t('common.edit') }}</a-button>
              <a-button size="small" danger @click="openSingleDelete(record)">{{ t('common.delete') }}</a-button>
            </a-space>
          </template>
        </template>
      </a-table>
    </div>

    <ProxyModal v-model:open="proxyModalOpen" :proxy="editingProxy" @save="onProxySaved" />

    <DistributeProgressModal
      v-model:open="distributeModalOpen"
      :mode="distributeMode"
      :operation-id="distributeOperationId"
      @applied="onDistributeApplied"
      @error="onDistributeError"
    />

    <ConfirmDeleteModal v-model:open="singleDeleteOpen" :title="t('proxies.deleteConfirmTitle')"
      :message="t('confirmDelete.warning')" :loading="singleDeleteLoading" @confirm="confirmSingleDelete" />

    <ProxyBulkImportModal v-model:open="importModalOpen" @imported="onProxiesImported" />
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useProxiesStore } from '../stores/proxies.js';
import { useProfilesStore } from '../stores/profiles.js';
import { useAppStore } from '../stores/app.js';
import { useTableScroll } from '../composables/useTableScroll.js';
import ProxyModal from './ProxyModal.vue';
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.vue';
import ProxyBulkImportModal from '../components/ProxyBulkImportModal.vue';
import DistributeProgressModal from './DistributeProgressModal.vue';
import { createPageSizeStore } from '../utils/page-size.js';

const { t } = useTranslation();
const proxiesStore = useProxiesStore();
const profilesStore = useProfilesStore();
const appStore = useAppStore();

// WMM-20261013-02: кнопка «Распределить» показывается только при наличии
// прокси в каталоге (used/all режимы). «Добавить» остаётся рядом.
const canDistribute = computed(() => proxiesStore.proxies.length > 0);
const distributeModalOpen = ref(false);
const distributeMode = ref('used');
const distributeOperationId = ref(null);

const proxyModalOpen = ref(false);
const editingProxy = ref(null);

const singleDeleteOpen = ref(false);
const pendingDeleteProxy = ref(null);
const singleDeleteLoading = ref(false);

// WMM-20261207-03: единичная проверка (loading по одной строке) + модалка
// массового импорта.
const checkingId = ref(null);
const importModalOpen = ref(false);

// WMM-20261215-01: выделение строк (паттерн Profiles.vue:351) и массовая
// проверка выделенных. Выделение переживает страницы (client-side
// pagination, row-key=id) и не очищается после проверки — позволяет
// повторить хвост при truncated.
const selectedRowKeys = ref([]);
const checkSelectedLoading = ref(false);
const rowSelection = {
  selectedRowKeys,
  onChange: (keys) => { selectedRowKeys.value = keys; },
};

const tableContainer = ref(null);
const { scrollY } = useTableScroll(tableContainer);

const proxiesPageSize = createPageSizeStore('multimanager.proxies.pageSize');
const current = ref(1);
const pageSize = ref(proxiesPageSize.get());
const pagination = computed(() => ({
  current: current.value,
  pageSize: pageSize.value,
  showSizeChanger: true,
  pageSizeOptions: ['10', '20', '50', '100'],
}));

function handleTableChange(p) {
  if (p.pageSize !== pageSize.value) {
    pageSize.value = p.pageSize;
    proxiesPageSize.set(p.pageSize);
    current.value = 1;
  } else {
    current.value = p.current;
  }
}

const columns = [
  { title: '#', key: 'number', width: 60 },
  { title: t('proxies.columns.status'), key: 'status', width: 110 },
  { title: t('proxies.columns.type'), key: 'type', width: 90 },
  { title: t('proxies.columns.connection'), key: 'connection', width: 220 },
  { title: t('proxies.columns.auth'), key: 'auth', width: 110 },
  { title: t('common.actions'), key: 'actions', width: 260 },
];

function typeColor(type) {
  return { socks5: 'green', http: 'blue', https: 'purple' }[type] || 'default';
}

function showAddModal() {
  editingProxy.value = null;
  proxyModalOpen.value = true;
}

function showEditModal(record) {
  editingProxy.value = record;
  proxyModalOpen.value = true;
}

function onProxySaved() {
  proxiesStore.fetchAll();
}

async function handleRefresh() {
  await proxiesStore.fetchAll();
}

// WMM-20261013-02: старт фоновой операции. 409 ALREADY_RUNNING — берём
// активную операцию через /active (operation_id приходит деталями, но
// интерсептор их отбрасывает) и возобновляем модалку.
async function onDistributeMenu(key) {
  distributeMode.value = key === 'all' ? 'all' : 'used';
  try {
    const started = await proxiesStore.startPreview(distributeMode.value);
    distributeOperationId.value = started.operation_id;
    distributeModalOpen.value = true;
  } catch (err) {
    if (err && err.code === 'DISTRIBUTE_ALREADY_RUNNING') {
      try {
        const active = await proxiesStore.getActivePreview();
        if (active) {
          distributeMode.value = active.mode;
          distributeOperationId.value = active.operation_id;
          distributeModalOpen.value = true;
          return;
        }
      } catch { /* fallthrough */ }
      message.error(t('proxies.distributeAlreadyRunning'));
    } else {
      message.error(t('proxies.distributePreviewError'));
    }
  }
}

function onDistributeApplied() {
  proxiesStore.fetchAll();
  profilesStore.fetchAll();
}

function onDistributeError() {
  // Модалка уже закрыта обработчиком 404 внутри неё.
}

function openSingleDelete(record) {
  pendingDeleteProxy.value = record;
  singleDeleteOpen.value = true;
}

// WMM-20261207-03: проверка одной строки. ok:false — это успешный ответ
// (мёртвый прокси), показываем ip/timezone либо ошибку; 502 rotation —
// отдельное сообщение. Никаких credentials в тостах.
async function handleCheck(record) {
  if (checkingId.value !== null) return;
  checkingId.value = record.id;
  try {
    const result = await proxiesStore.check(record.id);
    if (result && result.ok) {
      message.success(t('proxies.checkOk', {
        ip: result.ip || '—',
        timezone: result.timezone || '—',
      }));
    } else if (result && result.error && /rotation/i.test(result.error)) {
      message.error(t('proxies.checkRotationFailed'));
    } else {
      message.warning(t('proxies.checkFailed'));
    }
    proxiesStore.fetchAll();
  } catch (err) {
    if (err && err.code === 'PROXY_CHECK_FAILED') {
      message.error(t('proxies.checkRotationFailed'));
    } else if (err && err.code === 'PROXY_NOT_FOUND') {
      message.error(t('proxies.notFound'));
    } else {
      message.error((err && err.message) || t('proxies.checkFailed'));
    }
  } finally {
    checkingId.value = null;
  }
}

function onProxiesImported(data) {
  importModalOpen.value = false;
  if (data) {
    message.success(t('proxies.importResult', {
      count: data.count,
      duplicates: data.duplicate_count,
    }));
  }
  proxiesStore.fetchAll();
}

// WMM-20261215-01: массовая проверка выделенных. Успех — итоговый тост
// со счётчиками; truncated — дополнительное предупреждение «повторите»
// (выделение сохраняется); ошибка — общий тост. Таблица обновляется через
// fetchAll: is_active/last_ip уже персистнуты runtime'ом. Никаких
// credentials/ip в тосты не попадают — только счётчики.
async function handleCheckSelected() {
  if (checkSelectedLoading.value || selectedRowKeys.value.length === 0) return;
  checkSelectedLoading.value = true;
  try {
    const result = await proxiesStore.checkSelected([...selectedRowKeys.value]);
    message.success(t('proxies.checkSelectedResult', {
      checked: result.checked_count,
      selected: result.selected_count,
      ok: result.ok_count,
      failed: result.failed_count,
    }));
    if (result.truncated) {
      message.warning(t('proxies.checkSelectedTruncated', {
        checked: result.checked_count,
        selected: result.selected_count,
      }));
    }
    await proxiesStore.fetchAll();
  } catch {
    message.error(t('proxies.checkSelectedError'));
  } finally {
    checkSelectedLoading.value = false;
  }
}

// WMM-20261214-01: экспорт text/json. Успех — молча скачанный файл
// (браузер сам показывает загрузку); ошибка — message.error по
// существующему паттерну. Ни тело, ни credentials в тосты не попадают.
async function onExportMenu({ key }) {
  try {
    await proxiesStore.exportProxies(key === 'json' ? 'json' : 'text');
  } catch {
    message.error(t('proxies.exportError'));
  }
}

async function confirmSingleDelete() {
  const target = pendingDeleteProxy.value;
  if (!target) return;
  singleDeleteLoading.value = true;
  try {
    await proxiesStore.remove(target.id);
    singleDeleteOpen.value = false;
  } catch (err) {
    if (err && err.code === 'PROXY_IN_USE') {
      message.error(t('proxies.inUse'));
    } else {
      message.error(err.message || t('proxies.deleteError'));
    }
    singleDeleteOpen.value = false;
  } finally {
    singleDeleteLoading.value = false;
    pendingDeleteProxy.value = null;
  }
}

watch(() => appStore.initialized, (ready) => {
  if (ready) {
    proxiesStore.fetchAll();
    profilesStore.fetchAll();
  }
}, { immediate: true });

// WMM-20261013-02: resume при mount — если в runtime уже есть активная
// операция (например, после перезагрузки страницы), показываем resume
// через общий механизм активного preview.
onMounted(async () => {
  if (!appStore.initialized) return;
  try {
    const active = await proxiesStore.getActivePreview();
    if (active && active.state === 'running') {
      distributeMode.value = active.mode;
      distributeOperationId.value = active.operation_id;
      distributeModalOpen.value = true;
    }
  } catch { /* нет активной операции — обычный режим */ }
});
</script>

<style scoped>
.proxies-root :deep(.ant-table-body) {
  overscroll-behavior-y: contain;
}
</style>
