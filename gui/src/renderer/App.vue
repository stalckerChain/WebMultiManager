<template>
  <a-config-provider :theme="antTheme">
    <div class="h-screen flex flex-col">
      <Layout>
        <router-view />
      </Layout>
    </div>
    <BrowserDownload />
    <a-modal v-model:open="showMissed" :title="t('automation.missedRunsTitle')" :footer="null" width="700px">
      <div class="mb-2 text-sm">{{ t('automation.totalMissed', { count: store.missedRuns.length }) }}</div>
      <a-list :data-source="displayedMissed" bordered>
        <template #renderItem="{ item }">
          <a-list-item>
            <a-list-item-meta :title="formatMissedTime(item.planned_start_at)" :description="item.last_error || ''" />
            <template #actions>
              <a-button size="small" type="primary" @click="handleExecute(item)">{{ t('automation.executeNow') }}</a-button>
              <a-button size="small" @click="handleDismiss(item)">{{ t('automation.dismiss') }}</a-button>
            </template>
          </a-list-item>
        </template>
      </a-list>
      <div v-if="store.missedRuns.length > pageSize" class="mt-2 flex justify-between items-center">
        <span>{{ t('automation.totalMissed', { count: store.missedRuns.length }) }}</span>
        <a-pagination :current="page" :page-size="pageSize" :total="store.missedRuns.length" @change="onPageChange" size="small" />
      </div>
      <div class="mt-4 flex justify-end">
        <a-button @click="showMissed = false">{{ t('automation.close') }}</a-button>
      </div>
    </a-modal>
  </a-config-provider>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { theme } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { message } from 'ant-design-vue';
import Layout from './components/Layout.vue';
import BrowserDownload from './components/BrowserDownload.vue';
import { useAppStore } from './stores/app.js';
import { useTheme } from './composables/useTheme.js';
import { useAutomationStore } from './stores/automation.js';
import { formatLocalDateTime } from './utils/dateTime.js';

const { t } = useTranslation();
const appStore = useAppStore();
const store = useAutomationStore();
const { initTheme } = useTheme();

const antTheme = computed(() => ({
  algorithm: appStore.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
}));

const showMissed = ref(false);
const page = ref(1);
const pageSize = 5;
const displayedMissed = computed(() => {
  const start = (page.value - 1) * pageSize;
  return store.missedRuns.slice(start, start + pageSize);
});

function onPageChange(p) { page.value = p; }

function formatMissedTime(value) {
  return formatLocalDateTime(value, '-');
}

async function handleExecute(item) {
  try {
    await store.executeMissed(item.schedule_id, item.id);
    message.success(t('common.success'));
  } catch (e) { message.error(e.response?.data?.error || e.message); }
}

async function handleDismiss(item) {
  try {
    await store.dismissMissed(item.schedule_id, item.id);
    message.success(t('common.success'));
  } catch (e) { message.error(e.message); }
}

watch(() => store.missedRuns.length, (len) => {
  if (len > 0 && !showMissed.value) showMissed.value = true;
});

onMounted(async () => {
  initTheme();
  try {
    await store.fetchMissed();
    if (store.missedRuns.length > 0) showMissed.value = true;
  } catch {}
});
</script>
