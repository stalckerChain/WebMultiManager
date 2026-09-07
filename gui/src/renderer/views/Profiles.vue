<template>
  <div class="profiles-root h-full min-h-0 flex flex-col overflow-hidden">
    <div class="flex-none">
      <div class="flex items-center justify-between mb-4">
        <h1 class="text-xl font-bold">{{ t('profiles.title') }}</h1>
        <div class="flex items-center gap-2">
          <a-input-search v-model:value="search" :placeholder="t('profiles.search')" style="width: 250px" />
          <a-button type="primary" @click="showCreateModal">
            {{ t('profiles.create') }}
          </a-button>
          <a-button @click="handleOneClick">
            {{ t('profiles.createOneClick') }}
          </a-button>
          <a-button @click="openAccountSetup('create')">{{ t('profiles.setup.open') }}</a-button>
          <a-button @click="openAccountSetup('distribute')">{{ t('profiles.setup.distributeOpen') }}</a-button>
        </div>
      </div>

      <div class="mb-3 flex items-center gap-2">
        <a-space>
          <a-button size="small" :disabled="selectedRowKeys.length === 0" @click="bulkStart">{{ t('profiles.bulkStart') }}</a-button>
          <a-button size="small" :disabled="selectedRowKeys.length === 0" @click="bulkStop">{{ t('profiles.bulkStop') }}</a-button>
          <a-button size="small" danger :disabled="selectedRowKeys.length === 0" @click="openBulkDelete">{{ t('profiles.bulkDelete') }}</a-button>
          <a-button size="small" :disabled="selectedRowKeys.length === 0" @click="bulkClean">{{ t('profiles.bulkClean') }}</a-button>
        </a-space>
        <span class="text-xs text-slate-400">Selected: {{ selectedRowKeys.length }}</span>
      </div>
    </div>

    <div ref="tableContainer" class="flex-1 min-h-0 flex flex-col">
      <a-table :columns="columns" :data-source="filteredProfiles" :loading="profilesStore.loading"
        row-key="id" :pagination="pagination" @change="handleTableChange" :row-selection="rowSelection"
        :row-class-name="rowClassName"
        size="small" :scroll="{ x: 'max-content', y: scrollY }">
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <div>
              <span class="font-medium">{{ record.name }}</span>
              <div class="flex gap-1 mt-1">
                <a-tag v-for="tag in parseTags(record.tags)" :key="tag" size="small" color="blue">{{ tag }}</a-tag>
              </div>
            </div>
          </template>

          <template v-if="column.key === 'data'">
            <div class="text-xs space-y-1">
              <div class="flex items-center gap-1 min-w-0">
                <span class="text-slate-500 whitespace-nowrap">{{ t('profiles.data.evm') }}:</span>
                <button
                  v-if="record.wallet_evm_address"
                  class="cursor-pointer text-blue-400 hover:text-blue-300 font-mono truncate"
                  :title="t('profiles.data.copy')"
                  @click.stop="copyToClipboard(record.wallet_evm_address)"
                >
                  {{ record.wallet_evm_address }}
                </button>
                <span v-else class="text-slate-500">—</span>
              </div>
              <div class="flex items-center gap-1 min-w-0">
                <span class="text-slate-500 whitespace-nowrap">{{ t('profiles.data.email') }}:</span>
                <button
                  v-if="record.email"
                  class="cursor-pointer text-blue-400 hover:text-blue-300 truncate"
                  :title="t('profiles.data.copy')"
                  @click.stop="copyToClipboard(record.email)"
                >
                  {{ record.email }}
                </button>
                <span v-else class="text-slate-500">—</span>
              </div>
            </div>
          </template>

          <template v-if="column.key === 'proxy'">
            <div v-if="record.proxy_id && getProxyById(record.proxy_id)" class="cursor-pointer" @click.stop="showEditProxyModal(record.proxy_id)">
              <div class="text-xs font-mono">{{ getProxyById(record.proxy_id).host }}:{{ getProxyById(record.proxy_id).port }}</div>
              <div v-if="getProxyById(record.proxy_id).location" class="text-xs text-slate-500">{{ getProxyById(record.proxy_id).location }}</div>
            </div>
            <span v-else class="text-slate-500">—</span>
          </template>

          <template v-if="column.key === 'proxy_status'">
            <div v-if="record.proxy_id && getProxyById(record.proxy_id)" class="flex items-center gap-1">
              <a-badge :status="getProxyById(record.proxy_id).is_active ? 'success' : 'error'" />
              <a-button size="small" :loading="checkLoading === record.proxy_id" @click.stop="handleCheckProxy(record.proxy_id)">
                Check
              </a-button>
            </div>
            <span v-else class="text-slate-500">—</span>
          </template>

          <template v-if="column.key === 'fingerprint'">
            <div class="text-xs">
              <div>{{ record.platform }} · {{ record.hardware_cores }}C / {{ record.hardware_memory }}GB</div>
              <div class="text-slate-500">{{ record.screen_resolution }}</div>
            </div>
          </template>

          <template v-if="column.key === 'status'">
            <a-badge :status="statusBadge(record.status)" :text="t(`profiles.status.${record.status}`)" />
            <span v-if="record.pid" class="text-xs text-slate-500 ml-1">PID: {{ record.pid }}</span>
          </template>

          <template v-if="column.key === 'actions'">
            <a-space>
              <a-button v-if="record.status === 'stopped'" size="small" type="primary" @click="startProfile(record.id)">
                {{ t('common.start') }}
              </a-button>
              <a-button v-else size="small" danger @click="stopProfile(record.id)">
                {{ t('common.stop') }}
              </a-button>
              <a-button size="small" @click="showEditModal(record)">
                {{ t('profiles.edit') }}
              </a-button>
              <a-dropdown>
                <a-button size="small">...</a-button>
                <template #overlay>
                  <a-menu @click="handleContext($event, record)">
                    <a-menu-item key="regenerate">Regenerate</a-menu-item>
                    <a-menu-item key="clean">Clean Cache</a-menu-item>
                    <a-menu-item key="importCookies">Import Cookies</a-menu-item>
                    <a-menu-item key="exportCookies">Export Cookies</a-menu-item>
                    <a-menu-item key="delete" danger>Delete</a-menu-item>
                  </a-menu>
                </template>
              </a-dropdown>
            </a-space>
          </template>
        </template>
      </a-table>
    </div>

    <ProfileModal v-model:open="modalOpen" :profile="editingProfile" @save="handleSave" />
    <AccountSetupModal v-model:open="accountSetupOpen" :mode="accountSetupMode" :profile-ids="accountSetupMode === 'distribute' ? selectedRowKeys : []" @finished="profilesStore.fetchAll()" />
    <CookieImportModal v-model:open="cookieImportOpen" :profile-id="cookieImportProfileId"
      @imported="profilesStore.fetchAll()" />
    <ProxyModal v-model:open="proxyModalOpen" :proxy="editingProxy" @save="profilesStore.fetchAll()" />

    <ConfirmDeleteModal v-model:open="singleDeleteOpen" :title="t('profiles.deleteConfirmTitle')"
      :message="t('confirmDelete.warning')" :loading="singleDeleteLoading" @confirm="confirmSingleDelete" />

    <ConfirmDeleteModal v-model:open="bulkDeleteOpen" :title="t('profiles.deleteBulkConfirmTitle')"
      :message="t('confirmDelete.warning')" :count="bulkDeleteCount" :loading="bulkDeleteLoading"
      @confirm="confirmBulkDelete">
      <div v-if="bulkRunningProfiles.length">
        <p class="text-sm font-medium mt-3">{{ t('confirmDelete.runningProfilesTitle') }}</p>
        <ul class="text-sm text-slate-400 mt-1 space-y-0.5">
          <li v-for="p in bulkRunningProfiles" :key="p.id">{{ p.name }}</li>
        </ul>
        <p class="text-sm text-orange-400 mt-1">{{ t('confirmDelete.runningProfilesReason') }}</p>
      </div>
    </ConfirmDeleteModal>
  </div>
</template>

<script setup>
import { ref, computed, watch, onUnmounted } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useProfilesStore } from '../stores/profiles.js';
import { useBrowserStore } from '../stores/browser.js';
import { useAppStore } from '../stores/app.js';
import { useProxiesStore } from '../stores/proxies.js';
import { useWebSocket } from '../composables/useWebSocket.js';
import { useTableScroll } from '../composables/useTableScroll.js';
import client from '../api/client.js';
import ProfileModal from './ProfileModal.vue';
import ProxyModal from './ProxyModal.vue';
import CookieImportModal from './CookieImportModal.vue';
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.vue';
import AccountSetupModal from '../components/AccountSetupModal.vue';
import { createPageSizeStore } from '../utils/page-size.js';

const { t } = useTranslation();
const profilesStore = useProfilesStore();
const appStore = useAppStore();
const browserStore = useBrowserStore();
const proxiesStore = useProxiesStore();
const { connected } = useWebSocket();

const search = ref('');
const selectedRowKeys = ref([]);
const modalOpen = ref(false);
const editingProfile = ref(null);
const cookieImportOpen = ref(false);
const cookieImportProfileId = ref(null);
const accountSetupOpen = ref(false);
const accountSetupMode = ref('create');

const proxyModalOpen = ref(false);
const editingProxy = ref(null);
const checkLoading = ref(null);

const singleDeleteOpen = ref(false);
const pendingDeleteProfile = ref(null);
const singleDeleteLoading = ref(false);

const bulkDeleteOpen = ref(false);
const bulkRunningProfiles = ref([]);
const bulkDeleteCount = ref(0);
const bulkDeleteLoading = ref(false);

const tableContainer = ref(null);
const { scrollY } = useTableScroll(tableContainer);

const profilesPageSize = createPageSizeStore('multimanager.profiles.pageSize');
const current = ref(1);
const pageSize = ref(profilesPageSize.get());
const pagination = computed(() => ({
  current: current.value,
  pageSize: pageSize.value,
  showSizeChanger: true,
  pageSizeOptions: ['10', '20', '50', '100'],
}));

function handleTableChange(p) {
  if (p.pageSize !== pageSize.value) {
    pageSize.value = p.pageSize;
    profilesPageSize.set(p.pageSize);
    current.value = 1;
  } else {
    current.value = p.current;
  }
}

const columns = [
  { title: '#', dataIndex: 'number', key: 'number', width: 60 },
  { title: t('profiles.columns.name'), key: 'name', width: 200 },
  { title: t('profiles.columns.data'), key: 'data', width: 200 },
  { title: t('profiles.columns.actions'), key: 'actions', width: 250 },
  { title: t('profiles.columns.proxy'), key: 'proxy', width: 150 },
  { title: 'Proxy Status', key: 'proxy_status', width: 130 },
  { title: t('profiles.columns.fingerprint'), key: 'fingerprint', width: 200 },
  { title: t('profiles.columns.status'), key: 'status', width: 150 },
];

const filteredProfiles = computed(() => {
  if (!search.value) return profilesStore.profiles;
  const q = search.value.toLowerCase();
  return profilesStore.profiles.filter(p =>
    p.name.toLowerCase().includes(q) || p.id.includes(q)
  );
});

const runningProfiles = computed(() =>
  profilesStore.profiles.filter(p => p.status === 'running')
);

const rowSelection = {
  selectedRowKeys,
  onChange: (keys) => { selectedRowKeys.value = keys; },
};

function openAccountSetup(mode) {
  accountSetupMode.value = mode;
  accountSetupOpen.value = true;
}

function parseTags(tags) {
  if (!tags) return [];
  try { return JSON.parse(tags); } catch { return []; }
}

function getProxyById(id) {
  return proxiesStore.proxies.find(p => p.id === id) || null;
}

function showEditProxyModal(proxyId) {
  const proxy = getProxyById(proxyId);
  if (!proxy) return;
  editingProxy.value = proxy;
  proxyModalOpen.value = true;
}

async function handleCheckProxy(proxyId) {
  checkLoading.value = proxyId;
  try {
    const result = await proxiesStore.check(proxyId);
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

function statusBadge(status) {
  return { stopped: 'default', starting: 'processing', running: 'success' }[status] || 'default';
}

function rowClassName(_record, index) {
  return index % 5 === 0 ? 'striped-row' : '';
}

async function copyToClipboard(value) {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    message.success(t('profiles.clipboardSuccess', { value }));
  } catch (_e) {
    message.error(t('profiles.clipboardError'));
  }
}

function showCreateModal() {
  editingProfile.value = null;
  modalOpen.value = true;
}

function showEditModal(profile) {
  editingProfile.value = profile;
  modalOpen.value = true;
}

async function handleOneClick() {
  await profilesStore.create({
    name: `Profile ${Date.now()}`,
    platform: 'windows',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  });
}

async function handleSave(values) {
  if (editingProfile.value) {
    await profilesStore.update(editingProfile.value.id, values);
  } else {
    await profilesStore.create(values);
  }
  modalOpen.value = false;
}

async function startProfile(id) {
  const profile = profilesStore.profiles.find(p => p.id === id);
  const profileName = profile?.name || id;
  try {
    await browserStore.start(id);
  } catch (err) {
    console.error('[Profiles] start failed:', err.message || err);
    if (err.code === 'PRECONDITION_FAILED') {
      message.error(`Профиль «${profileName}» не запущен: прокси недоступен.`);
    } else {
      message.error(`Профиль «${profileName}» не запущен: ${err.message || err}`);
    }
  } finally {
    await profilesStore.fetchAll();
  }
}

async function stopProfile(id) {
  try {
    await browserStore.stop(id);
  } catch (err) {
    console.error('[Profiles] stop failed:', err.message || err);
  } finally {
    await profilesStore.fetchAll();
  }
}

function handleContext({ key }, record) {
  switch (key) {
    case 'regenerate': profilesStore.regenerate(record.id); break;
    case 'clean': browserStore.clean(record.id); break;
    case 'importCookies':
      cookieImportProfileId.value = record.id;
      cookieImportOpen.value = true;
      break;
    case 'exportCookies': exportCookies(record); break;
    case 'delete':
      pendingDeleteProfile.value = record;
      singleDeleteOpen.value = true;
      break;
  }
}

async function confirmSingleDelete() {
  const target = pendingDeleteProfile.value;
  if (!target) return;
  singleDeleteLoading.value = true;
  try {
    await profilesStore.remove(target.id);
    singleDeleteOpen.value = false;
  } catch {
    singleDeleteOpen.value = false;
  } finally {
    singleDeleteLoading.value = false;
    pendingDeleteProfile.value = null;
  }
}

function openBulkDelete() {
  const selected = profilesStore.profiles.filter(p => selectedRowKeys.value.includes(p.id));
  bulkRunningProfiles.value = selected.filter(p => p.status !== 'stopped');
  bulkDeleteCount.value = selected.filter(p => p.status === 'stopped').length;
  bulkDeleteOpen.value = true;
}

async function confirmBulkDelete() {
  if (bulkDeleteCount.value === 0) {
    bulkDeleteOpen.value = false;
    message.warning(t('confirmDelete.allRunning'));
    selectedRowKeys.value = [];
    return;
  }
  bulkDeleteLoading.value = true;
  let deleted = 0;
  let failed = 0;
  for (const id of selectedRowKeys.value) {
    const profile = profilesStore.profiles.find(p => p.id === id);
    if (!profile || profile.status !== 'stopped') continue;
    try {
      await profilesStore.remove(id);
      deleted++;
    } catch {
      failed++;
    }
  }
  bulkDeleteLoading.value = false;
  bulkDeleteOpen.value = false;
  const skipped = bulkRunningProfiles.value.length + failed;
  message.success(t('confirmDelete.bulkResult', { deleted, skipped }));
  selectedRowKeys.value = [];
}

async function exportCookies(record) {
  try {
    const { data } = await client.get(`/api/cookies/${record.id}/export`, {
      params: { format: 'json' },
    });
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cookies_${record.name || record.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  } catch {}
}

async function bulkStart() {
  for (const id of selectedRowKeys.value) {
    const profile = profilesStore.profiles.find(p => p.id === id);
    if (profile?.status === 'stopped') await startProfile(id);
  }
  selectedRowKeys.value = [];
}

async function bulkStop() {
  for (const id of selectedRowKeys.value) {
    await stopProfile(id);
  }
  selectedRowKeys.value = [];
}

async function bulkClean() {
  for (const id of selectedRowKeys.value) {
    await browserStore.clean(id);
  }
  selectedRowKeys.value = [];
}

watch(() => appStore.initialized, (ready) => {
  if (ready) {
    profilesStore.fetchAll().catch(() => {});
    proxiesStore.fetchAll().catch(() => {});
  }
}, { immediate: true });

let statusPollTimer = null;

onUnmounted(() => {
  if (statusPollTimer) clearInterval(statusPollTimer);
});

watch(runningProfiles, (profiles) => {
  if (profiles.length > 0 && !statusPollTimer) {
    statusPollTimer = setInterval(() => {
      profilesStore.fetchAll().catch(() => {});
    }, 10000);
  } else if (profiles.length === 0 && statusPollTimer) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
  }
}, { immediate: true });
</script>

<style scoped>
.profiles-root :deep(.ant-table-body) {
  overscroll-behavior-y: contain;
}
</style>
