<template>
  <div class="proxies-root h-full min-h-0 flex flex-col overflow-hidden">
    <div class="flex-none">
      <div class="flex items-center justify-between mb-4">
        <h1 class="text-xl font-bold">{{ t('proxies.title') }}</h1>
        <div class="flex items-center gap-2">
          <a-button @click="handleDistributeUsed" :loading="distributionLoading">{{ t('proxies.distributeUsed') }}</a-button>
          <a-button @click="handleDistributeAll" :loading="distributionLoading">{{ t('proxies.distributeAll') }}</a-button>
          <a-button type="primary" @click="showAddModal">{{ t('proxies.add') }}</a-button>
          <a-button @click="showImportModal">{{ t('proxies.bulkImport') }}</a-button>
          <a-button danger @click="deleteUnused">{{ t('proxies.deleteUnused') }}</a-button>
        </div>
      </div>

      <div class="mb-3 flex items-center gap-2">
        <a-space>
          <a-button size="small" :loading="bulkCheckLoading" :disabled="selectedRowKeys.length === 0" @click="bulkCheckSelected">{{ t('proxies.checkSelected') }}</a-button>
          <a-button size="small" danger :disabled="selectedRowKeys.length === 0" @click="openBulkDelete">{{ t('proxies.deleteSelected') }}</a-button>
        </a-space>
        <span class="text-xs text-slate-400">Selected: {{ selectedRowKeys.length }}</span>
      </div>
    </div>

    <div ref="tableContainer" class="flex-1 min-h-0 flex flex-col">
      <a-table :columns="columns" :data-source="proxiesStore.proxies" :loading="proxiesStore.loading"
        row-key="id" size="small" :scroll="{ x: 'max-content', y: scrollY }"
        :pagination="pagination" @change="handleTableChange"
        :row-class-name="rowClassName"
        :row-selection="rowSelection">
        <template #bodyCell="{ column, record, index }">
          <template v-if="column.key === 'number'">
            {{ (current - 1) * pageSize + index + 1 }}
          </template>
          <template v-if="column.key === 'status'">
            <a-badge :status="record.is_active ? 'success' : 'error'"
              :text="record.is_active ? 'Active' : 'Inactive'" />
          </template>
          <template v-if="column.key === 'type'">
            <a-tag :color="typeColor(record.type)">{{ record.type.toUpperCase() }}</a-tag>
          </template>
          <template v-if="column.key === 'connection'">
            <div class="text-xs font-mono">{{ record.host }}:{{ record.port }}</div>
          </template>
          <template v-if="column.key === 'accounts'">
            <div class="text-xs">
              <template v-if="getProfilesByProxyId(record.id).length">
                <div v-for="profile in getProfilesByProxyId(record.id)" :key="profile.id"
                  class="cursor-pointer text-blue-400 hover:text-blue-300" @click.stop="showProfileModal(profile)">
                  {{ profile.name }}
                </div>
              </template>
              <span v-else class="text-slate-500">—</span>
            </div>
          </template>
          <template v-if="column.key === 'actions'">
            <a-space>
              <a-button size="small" :loading="checkLoading === record.id" @click="handleCheckProxy(record.id)">Check</a-button>
              <a-button size="small" @click="showEditModal(record)">Edit</a-button>
              <a-button size="small" danger @click="openSingleDelete(record)">Delete</a-button>
            </a-space>
          </template>
        </template>
      </a-table>
    </div>

    <a-modal v-model:open="addModal" title="Add Proxy" @ok="handleAddProxy" :confirm-loading="addLoading">
      <a-form layout="vertical">
        <a-form-item label="Type">
          <a-select v-model:value="newProxy.type">
            <a-select-option value="socks5">SOCKS5</a-select-option>
            <a-select-option value="http">HTTP</a-select-option>
            <a-select-option value="https">HTTPS</a-select-option>
          </a-select>
        </a-form-item>
        <div class="grid grid-cols-2 gap-3">
          <a-form-item label="Host">
            <a-input v-model:value="newProxy.host" />
          </a-form-item>
          <a-form-item label="Port">
            <a-input-number v-model:value="newProxy.port" :min="1" :max="65535" style="width: 100%" />
          </a-form-item>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <a-form-item label="Username">
            <a-input v-model:value="newProxy.username" />
          </a-form-item>
          <a-form-item label="Password">
            <a-input-password v-model:value="newProxy.password" />
          </a-form-item>
        </div>
      </a-form>
    </a-modal>

    <a-modal v-model:open="importModal" title="Bulk Import" @ok="handleImport" :confirm-loading="importLoading">
      <a-textarea v-model:value="importText" :rows="8"
        placeholder="socks5://user:pass@host1:1080&#10;http://host2:8080&#10;IP:Port:User:Pass" />
    </a-modal>

    <ProxyModal v-model:open="proxyModalOpen" :proxy="editingProxy" @save="onProxySaved" />
    <ProfileModal v-model:open="profileModalOpen" :profile="editingProfile" @save="handleSaveProfile" />

    <ConfirmDeleteModal v-model:open="singleDeleteOpen" :title="t('proxies.deleteConfirmTitle')"
      :message="t('confirmDelete.warning')" :loading="singleDeleteLoading" @confirm="confirmSingleDelete" />

    <ConfirmDeleteModal v-model:open="bulkDeleteOpen" :title="t('proxies.deleteBulkConfirmTitle')"
      :message="t('confirmDelete.warning')" :count="bulkDeleteCount" :loading="bulkDeleteLoading"
      @confirm="confirmBulkDelete" />

    <ConfirmDeleteModal v-model:open="distributeOpen" :title="t('proxies.distributeConfirmTitle')"
      :message="distributeMessage" :loading="distributeConfirmLoading"
      :ok-text="t('common.confirm')" :checkbox-text="t('proxies.distributeCheckbox')" :danger="false"
      @confirm="confirmDistribution" @cancel="cancelDistribution">
      <div v-if="distributionPreview" class="space-y-1 text-sm">
        <div>{{ t('proxies.distributeChecked', { count: distributionPreview.checked_count }) }}</div>
        <div>{{ t('proxies.distributeWorking', { count: distributionPreview.working_count }) }}</div>
        <div>{{ t('proxies.distributeFailed', { count: distributionPreview.failed_count }) }}</div>
        <div class="pt-1 font-medium">{{ t('proxies.distributeProfiles', { count: distributionPreview.profiles_count }) }}</div>
      </div>
    </ConfirmDeleteModal>
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useProxiesStore } from '../stores/proxies.js';
import { useProfilesStore } from '../stores/profiles.js';
import { useAppStore } from '../stores/app.js';
import { useTableScroll } from '../composables/useTableScroll.js';
import ProxyModal from './ProxyModal.vue';
import ProfileModal from './ProfileModal.vue';
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.vue';
import { createPageSizeStore } from '../utils/page-size.js';

const { t } = useTranslation();
const proxiesStore = useProxiesStore();
const profilesStore = useProfilesStore();
const appStore = useAppStore();

const addModal = ref(false);
const importModal = ref(false);
const importText = ref('');
const addLoading = ref(false);
const importLoading = ref(false);
const newProxy = reactive({
  type: 'socks5', host: '', port: 1080, username: '', password: '',
});

const proxyModalOpen = ref(false);
const editingProxy = ref(null);
const checkLoading = ref(null);
const bulkCheckLoading = ref(false);

const singleDeleteOpen = ref(false);
const pendingDeleteProxy = ref(null);
const singleDeleteLoading = ref(false);

const bulkDeleteOpen = ref(false);
const bulkDeleteCount = ref(0);
const bulkDeleteLoading = ref(false);

const distributeOpen = ref(false);
const distributionLoading = ref(false);
const distributeConfirmLoading = ref(false);
const distributionMode = ref(null);
const distributionPreview = ref(null);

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

const selectedRowKeys = ref([]);
const rowSelection = {
  selectedRowKeys,
  onChange: (keys) => { selectedRowKeys.value = keys; },
};

const profileModalOpen = ref(false);
const editingProfile = ref(null);

function getProfilesByProxyId(proxyId) {
  return profilesStore.profiles.filter(p => p.proxy_id === proxyId);
}

function showProfileModal(profile) {
  editingProfile.value = profile;
  profileModalOpen.value = true;
}

async function handleSaveProfile(values) {
  if (editingProfile.value) {
    await profilesStore.update(editingProfile.value.id, values);
  }
  profileModalOpen.value = false;
}

const columns = [
  { title: '#', key: 'number', width: 60 },
  { title: t('proxies.columns.status'), key: 'status', width: 100 },
  { title: t('proxies.columns.type'), key: 'type', width: 80 },
  { title: t('proxies.columns.connection'), key: 'connection', width: 200 },
  { title: 'Location', dataIndex: 'location', width: 120 },
  { title: t('proxies.columns.rotation'), dataIndex: 'proxy_rotation_url', width: 150 },
  { title: t('proxies.columns.ping'), dataIndex: 'last_ip', width: 120 },
  { title: 'Accounts', key: 'accounts', width: 200 },
  { title: 'Actions', key: 'actions', width: 220 },
];

function typeColor(type) {
  return { socks5: 'green', http: 'blue', https: 'purple' }[type] || 'default';
}

function rowClassName(_record, index) {
  return index % 5 === 0 ? 'striped-row' : '';
}

function showAddModal() {
  Object.assign(newProxy, { type: 'socks5', host: '', port: 1080, username: '', password: '' });
  addModal.value = true;
}

function showImportModal() {
  importText.value = '';
  importModal.value = true;
}

async function handleAddProxy() {
  addLoading.value = true;
  try {
    await proxiesStore.create({ ...newProxy });
    addModal.value = false;
    message.success('Прокси добавлен');
  } catch (err) {
    message.error(err.message || 'Ошибка добавления прокси');
  } finally {
    addLoading.value = false;
  }
}

function showEditModal(record) {
  editingProxy.value = record;
  proxyModalOpen.value = true;
}

function onProxySaved() {
  proxiesStore.fetchAll();
}

async function handleImport() {
  importLoading.value = true;
  try {
    const result = await proxiesStore.importBulk(importText.value);
    importModal.value = false;
    message.success(`Импортировано прокси: ${result.count}`);
  } catch (err) {
    message.error(err.message || 'Ошибка импорта прокси');
  } finally {
    importLoading.value = false;
  }
}

async function handleCheckProxy(id) {
  checkLoading.value = id;
  try {
    const result = await proxiesStore.check(id);
    if (result.ok) {
      message.success(`Прокси работает. IP: ${result.ip}`);
    } else {
      message.warning(`Прокси недоступен: ${result.error}`);
    }
    await proxiesStore.fetchAll();
  } catch (err) {
    message.error(err.message || 'Ошибка проверки прокси');
  } finally {
    checkLoading.value = null;
  }
}

async function bulkCheckSelected() {
  bulkCheckLoading.value = true;
  try {
    for (const id of selectedRowKeys.value) {
      await handleCheckProxy(id);
    }
  } finally {
    bulkCheckLoading.value = false;
    selectedRowKeys.value = [];
  }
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
    message.error(err.message || 'Ошибка удаления прокси');
    singleDeleteOpen.value = false;
  } finally {
    singleDeleteLoading.value = false;
    pendingDeleteProxy.value = null;
  }
}

function openBulkDelete() {
  bulkDeleteCount.value = selectedRowKeys.value.length;
  bulkDeleteOpen.value = true;
}

async function confirmBulkDelete() {
  bulkDeleteLoading.value = true;
  let deleted = 0;
  let failed = 0;
  for (const id of selectedRowKeys.value) {
    try {
      await proxiesStore.remove(id);
      deleted++;
    } catch {
      failed++;
    }
  }
  bulkDeleteLoading.value = false;
  bulkDeleteOpen.value = false;
  selectedRowKeys.value = [];
  message.success(t('confirmDelete.bulkResult', { deleted, skipped: failed }));
}

function deleteUnused() {
  // TODO: implement delete unused proxies
}

const distributeMessage = computed(() => {
  if (!distributionPreview.value) return '';
  return t('proxies.distributeConfirmMessage', {
    profiles: distributionPreview.value.profiles_count,
  });
});

async function handleDistributeUsed() {
  await startDistribution('used');
}

async function handleDistributeAll() {
  await startDistribution('all');
}

async function startDistribution(mode) {
  if (distributionLoading.value) return;
  distributionLoading.value = true;
  distributionPreview.value = null;
  try {
    const preview = await proxiesStore.previewDistribution(mode);
    if (preview.working_count === 0) {
      message.error(t('proxies.distributeNoWorking'));
      return;
    }
    distributionMode.value = mode;
    distributionPreview.value = preview;
    distributeOpen.value = true;
  } catch (err) {
    message.error(err.message || t('proxies.distributePreviewError'));
  } finally {
    distributionLoading.value = false;
  }
}

function cancelDistribution() {
  distributionPreview.value = null;
  distributionMode.value = null;
}

async function confirmDistribution() {
  if (!distributionPreview.value) return;
  distributeConfirmLoading.value = true;
  try {
    const result = await proxiesStore.distributeProxies(
      distributionMode.value,
      distributionPreview.value.working_proxy_ids
    );
    distributeOpen.value = false;
    message.success(t('proxies.distributeSuccess', { assigned: result.assigned_profiles }));
    distributionPreview.value = null;
    distributionMode.value = null;
    await Promise.all([proxiesStore.fetchAll(), profilesStore.fetchAll()]);
  } catch (err) {
    message.error(err.message || t('proxies.distributeError'));
    distributeOpen.value = false;
    distributionPreview.value = null;
    distributionMode.value = null;
  } finally {
    distributeConfirmLoading.value = false;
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
