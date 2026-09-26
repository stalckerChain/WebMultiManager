<template>
  <div class="proxies-root h-full min-h-0 flex flex-col overflow-hidden">
    <div class="flex-none">
      <div class="flex items-center justify-between mb-4">
        <h1 class="text-xl font-bold">{{ t('proxies.title') }}</h1>
        <div class="flex items-center gap-2">
          <a-button @click="handleRefresh" :loading="proxiesStore.loading">{{ t('common.refresh') }}</a-button>
          <a-button type="primary" @click="showAddModal">{{ t('proxies.add') }}</a-button>
        </div>
      </div>
    </div>

    <div ref="tableContainer" class="flex-1 min-h-0 flex flex-col">
      <a-table :columns="columns" :data-source="proxiesStore.proxies" :loading="proxiesStore.loading"
        row-key="id" size="small" :scroll="{ x: 'max-content', y: scrollY }"
        :pagination="pagination" @change="handleTableChange">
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
              <a-button size="small" @click="showEditModal(record)">{{ t('common.edit') }}</a-button>
              <a-button size="small" danger @click="openSingleDelete(record)">{{ t('common.delete') }}</a-button>
            </a-space>
          </template>
        </template>
      </a-table>
    </div>

    <ProxyModal v-model:open="proxyModalOpen" :proxy="editingProxy" @save="onProxySaved" />

    <ConfirmDeleteModal v-model:open="singleDeleteOpen" :title="t('proxies.deleteConfirmTitle')"
      :message="t('confirmDelete.warning')" :loading="singleDeleteLoading" @confirm="confirmSingleDelete" />
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useProxiesStore } from '../stores/proxies.js';
import { useProfilesStore } from '../stores/profiles.js';
import { useAppStore } from '../stores/app.js';
import { useTableScroll } from '../composables/useTableScroll.js';
import ProxyModal from './ProxyModal.vue';
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.vue';
import { createPageSizeStore } from '../utils/page-size.js';

const { t } = useTranslation();
const proxiesStore = useProxiesStore();
const profilesStore = useProfilesStore();
const appStore = useAppStore();

const proxyModalOpen = ref(false);
const editingProxy = ref(null);

const singleDeleteOpen = ref(false);
const pendingDeleteProxy = ref(null);
const singleDeleteLoading = ref(false);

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
  { title: t('common.actions'), key: 'actions', width: 180 },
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

function openSingleDelete(record) {
  pendingDeleteProxy.value = record;
  singleDeleteOpen.value = true;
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
</script>

<style scoped>
.proxies-root :deep(.ant-table-body) {
  overscroll-behavior-y: contain;
}
</style>
