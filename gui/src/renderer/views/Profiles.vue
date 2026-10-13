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
          <a-button @click="batchImportOpen = true">
            {{ t('profiles.batchImport') }}
          </a-button>
        </div>
      </div>

      <a-alert
        v-if="profilesStore.runtimeNotReady"
        type="warning"
        show-icon
        message="Runtime is not running"
        description="Start the runtime, then reload the list."
        class="mb-3"
      >
        <template #action>
          <a-button size="small" type="primary" :loading="ensuring" @click="handleEnsureRuntime">
            {{ ensuring ? t('profiles.ensuringRuntime') : t('profiles.ensureRuntime') }}
          </a-button>
        </template>
      </a-alert>

      <div class="mb-3 flex items-center gap-2">
        <a-space>
          <a-button size="small" danger :disabled="selectedRowKeys.length === 0" @click="openBulkDelete">{{ t('profiles.bulkDelete') }}</a-button>
          <a-button size="small" disabled title="Browser actions are not available yet">{{ t('profiles.bulkStart') }}</a-button>
          <a-button size="small" disabled title="Browser actions are not available yet">{{ t('profiles.bulkStop') }}</a-button>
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
            <div v-if="record.proxy_id && getProxyById(record.proxy_id)">
              <div class="text-xs font-mono">{{ getProxyById(record.proxy_id).host }}:{{ getProxyById(record.proxy_id).port }}</div>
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
            <a-badge :status="statusBadge(effectiveBrowserState(record))" :text="browserStatusText(record)" />
          </template>

          <template v-if="column.key === 'actions'">
            <a-space>
              <a-button
                v-if="!isBrowserActive(record)"
                size="small"
                :loading="browserPending[record.id]"
                @click="handleBrowserStart(record)"
              >
                {{ t('common.start') }}
              </a-button>
               <a-button
                 v-else
                size="small"
                :loading="browserPending[record.id]"
                @click="handleBrowserStop(record)"
              >
                {{ t('common.stop') }}
               </a-button>
              <a-button
                v-if="effectiveBrowserState(record) === 'running'"
                size="small"
                @click="openBrowser(record)"
              >
                {{ t('profiles.openBrowser') }}
              </a-button>
              <a-button size="small" @click="showEditModal(record)">
                {{ t('profiles.edit') }}
              </a-button>
              <a-dropdown>
                <a-button size="small">...</a-button>
                <template #overlay>
                  <a-menu @click="handleContext($event, record)">
                    <a-menu-item key="regenerate">Regenerate</a-menu-item>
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
    <BatchImportModal v-model:open="batchImportOpen" @imported="profilesStore.fetchAll()" />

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
import { ref, computed, watch, reactive } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useProfilesStore } from '../stores/profiles.js';
import { useBrowserStore } from '../stores/browser.js';
import { useRouter } from 'vue-router';
import { useAppStore } from '../stores/app.js';
import { useWebSocket } from '../composables/useWebSocket.js';
import { useTableScroll } from '../composables/useTableScroll.js';
import ProfileModal from './ProfileModal.vue';
import BatchImportModal from '../components/BatchImportModal.vue';
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.vue';
import { createPageSizeStore } from '../utils/page-size.js';
import { showProfileSaveError } from '../utils/profile-errors.js';

const { t } = useTranslation();
const profilesStore = useProfilesStore();
const browserStore = useBrowserStore();
const router = useRouter();
const appStore = useAppStore();
const { connected } = useWebSocket();

// Manual browser lifecycle state (WMM-20260922-03): compact status from the
// public v1 DTO only. No runtime URLs, tokens or stream actions here.
const browserPending = reactive({});

function browserDtoOf(record) {
  if (!record) return null;
  return browserStore.states.get(record.id) || null;
}

function effectiveBrowserState(record) {
  const dto = browserDtoOf(record);
  if (dto && dto.state) return dto.state;
  return record.status || 'stopped';
}

function isBrowserActive(record) {
  const state = effectiveBrowserState(record);
  return state === 'running' || state === 'starting' || state === 'stopping';
}

async function refreshBrowserStates() {
  // Best-effort compact status for visible profiles; failures stay silent
  // here (the table keeps the profile projection) and surface on action.
  const list = profilesStore.profiles || [];
  await Promise.allSettled(list.slice(0, 100).map((p) => browserStore.getStatus(p.id).catch(() => null)));
}

// WMM-20261007-04: self-service runtime ensure from the not-ready banner.
// The backend never auto-ensures inside browser/start — this explicit button
// is the only UI path that calls POST /api/v1/runtime/ensure.
const ensuring = ref(false);

async function handleEnsureRuntime() {
  if (ensuring.value) return;
  ensuring.value = true;
  try {
    await profilesStore.ensureRuntime();
    // Ensure usually returns 'starting' (async container start); the banner
    // clears only after GET /api/v1/runtime syncs the registry to 'running'.
    const synced = await profilesStore.waitForRuntimeRunning().catch(() => null);
    if (synced && synced.state === 'running') {
      message.success(t('profiles.runtimeReady'));
    } else {
      message.error(`[TIMEOUT] ` + t('profiles.ensureFailed'));
    }
    await profilesStore.fetchAll().catch(() => {});
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_UNKNOWN';
    if (code === 'USER_DISABLED') {
      message.error(`[${code}] ` + t('profiles.ensureDisabled'));
    } else {
      message.error(`[${code}] ` + (err.message || t('profiles.ensureFailed')));
    }
  } finally {
    ensuring.value = false;
  }
}

async function handleBrowserStart(record) {
  if (!record || browserPending[record.id]) return;
  browserPending[record.id] = true;
  try {
    const dto = await browserStore.start(record.id);
    if (dto && (dto.state === 'starting' || dto.state === 'stopping')) {
      await browserStore.waitForSettled(record.id).catch(() => null);
    }
    await profilesStore.fetchAll().catch(() => {});
  } catch (err) {
    const code = err && err.code ? err.code : null;
    if (code === 'PROFILE_BUSY') {
      message.warning(t('profiles.browserBusy'));
    } else if (code === 'RUNTIME_NOT_READY') {
      message.warning(t('profiles.runtimeNotReady'));
    } else if (code === 'BROWSER_START_REJECTED' || code === 'BROWSER_START_FAILED') {
      message.error(t('profiles.browserStartFailed'));
    } else {
      message.error(t('profiles.browserStartFailed'));
    }
    await browserStore.getStatus(record.id).catch(() => null);
  } finally {
    browserPending[record.id] = false;
  }
}

async function handleBrowserStop(record) {
  if (!record || browserPending[record.id]) return;
  browserPending[record.id] = true;
  try {
    await browserStore.stop(record.id);
    await profilesStore.fetchAll().catch(() => {});
  } catch (err) {
    message.error(t('profiles.browserStopFailed'));
  } finally {
    browserPending[record.id] = false;
  }
}

function openBrowser(record) {
  if (!record || effectiveBrowserState(record) !== 'running') return;
  router.push({ name: 'browser-stream', params: { profileId: record.id } });
}

const search = ref('');
const selectedRowKeys = ref([]);
const modalOpen = ref(false);
const editingProfile = ref(null);
const batchImportOpen = ref(false);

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

const rowSelection = {
  selectedRowKeys,
  onChange: (keys) => { selectedRowKeys.value = keys; },
};

function parseTags(tags) {
  if (Array.isArray(tags)) return tags;
  if (!tags) return [];
  try { const parsed = JSON.parse(tags); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

function getProxyById(id) {
  return profilesStore.proxyRefs.find(p => p.id === id) || null;
}

function statusBadge(status) {
  return {
    stopped: 'default', starting: 'processing', running: 'success', stopping: 'processing', failed: 'error',
  }[status] || 'default';
}

function browserStatusText(record) {
  const state = effectiveBrowserState(record);
  try {
    return t(`profiles.status.${state}`);
  } catch {
    return state;
  }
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
  // WMM-20261013-03 (MM P-3): a failed create must surface a readable
  // message instead of an unhandled rejection.
  try {
    await profilesStore.create({
      name: `Profile ${Date.now()}`,
      platform: 'windows',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
  } catch (err) {
    showProfileSaveError(err, t);
  }
}

async function handleSave(values) {
  // WMM-20261013-03 (MM P-3): modal stays open and the entered data stays
  // in place on failure — modalOpen=false only after a successful await.
  try {
    if (editingProfile.value) {
      // WMM-20260926-02: proxy changes never auto-stop/start. When the running
      // profile's proxy assignment changes, the active browser keeps its
      // start-time snapshot; tell the user a restart is required.
      const prevProxy = editingProfile.value.proxy_id === undefined ? null : editingProfile.value.proxy_id;
      const nextProxy = values.proxy_id === undefined ? prevProxy : values.proxy_id;
      const wasRunning = editingProfile.value.status === 'running' || editingProfile.value.status === 'starting';
      await profilesStore.update(editingProfile.value.id, values);
      if (wasRunning && nextProxy !== prevProxy) {
        message.warning(t('profiles.modal.proxyRestartRequired'));
      }
    } else {
      await profilesStore.create(values);
    }
    modalOpen.value = false;
  } catch (err) {
    showProfileSaveError(err, t);
  }
}

function handleContext({ key }, record) {
  switch (key) {
    case 'regenerate': profilesStore.regenerate(record.id); break;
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

// Session gate: profiles load only after the control-plane session exists.
// Without a user the store would just receive 401; the router keeps
// logged-out users on /login anyway.
watch(() => [appStore.initialized, appStore.user], ([ready, user]) => {
  if (ready && user) {
    profilesStore.fetchAll().catch(() => {}).finally(() => {
      refreshBrowserStates().catch(() => {});
    });
    profilesStore.fetchProxies().catch(() => {});
  }
}, { immediate: true });
</script>

<style scoped>
.profiles-root :deep(.ant-table-body) {
  overscroll-behavior-y: contain;
}
</style>
