<template>
  <a-modal
    :open="open"
    :title="t('proxies.distributeTitle')"
    :confirm-loading="applying"
    :ok-text="t('proxies.distributeApplyButton')"
    :cancel-text="canApply ? t('common.cancel') : t('proxies.distributeStopButton')"
    :closable="canApply"
    :mask-closable="false"
    :ok-button-props="{ disabled: !canApply || stopped }"
    @ok="handleApply"
    @cancel="handleCancel"
  >
    <div v-if="status" class="space-y-3">
      <a-descriptions :column="1" size="small" bordered>
        <a-descriptions-item :label="t('proxies.distributeChecked')">
          {{ status.checked_count }} / {{ status.proxy_count }}
        </a-descriptions-item>
        <a-descriptions-item :label="t('proxies.distributeWorking')">
          {{ status.working_count }}
        </a-descriptions-item>
        <a-descriptions-item :label="t('proxies.distributeFailed')">
          {{ status.failed_count }}
        </a-descriptions-item>
        <a-descriptions-item :label="t('proxies.distributeParallel')">
          {{ status.parallel }}
        </a-descriptions-item>
      </a-descriptions>

      <a-alert
        v-if="status.state === 'running'"
        type="info"
        show-icon
        :message="t('proxies.distributeRunning')"
      />
      <a-alert
        v-else-if="status.truncated"
        type="warning"
        show-icon
        :message="t('proxies.distributeTruncated')"
      />
      <a-alert
        v-else-if="stopped"
        type="warning"
        show-icon
        :message="t('proxies.distributeStopped')"
      />
      <a-alert
        v-else
        type="success"
        show-icon
        :message="t('proxies.distributeCompleted')"
      />
    </div>
    <a-spin v-else />
  </a-modal>
</template>

<script setup>
import { ref, computed, watch, onUnmounted } from 'vue';
import { useTranslation } from 'i18next-vue';
import { message } from 'ant-design-vue';
import { useProxiesStore } from '../stores/proxies.js';

const POLL_INTERVAL_MS = 1500;

const props = defineProps({
  open: { type: Boolean, default: false },
  mode: { type: String, default: 'used' },
  operationId: { type: String, default: null },
});
const emit = defineEmits(['update:open', 'applied', 'error']);

const { t } = useTranslation();
const proxiesStore = useProxiesStore();

const status = ref(null);
const stopped = ref(false);
const applying = ref(false);
let pollTimer = null;

const canApply = computed(() => !!status.value && status.value.state !== 'running');

async function pollOnce() {
  if (!props.operationId) return;
  try {
    const next = await proxiesStore.getPreview(props.operationId);
    status.value = next;
    if (next.state !== 'running') {
      stopPolling();
    }
  } catch (err) {
    // 404 при poll: операция потеряна (рестарт runtime / реестр in-memory) —
    // закрываем модалку с ошибкой (документированное поведение).
    stopPolling();
    emit('update:open', false);
    emit('error', err);
    message.error(t('proxies.distributePreviewError'));
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(pollOnce, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function handleCancel() {
  if (canApply.value) {
    emit('update:open', false);
    return;
  }
  // running: cancel = стоп операции.
  if (props.operationId) {
    try {
      const stoppedOp = await proxiesStore.stopPreview(props.operationId);
      status.value = stoppedOp;
      stopped.value = true;
    } catch {
      message.error(t('proxies.distributeStopError'));
    }
  }
}

async function handleApply() {
  if (!status.value || status.value.state === 'running') return;
  applying.value = true;
  try {
    await proxiesStore.applyDistribute(props.mode, status.value.working_proxy_ids || []);
    message.success(t('proxies.distributeSuccess', { assigned: status.value.profiles_count }));
    emit('update:open', false);
    emit('applied');
  } catch {
    message.error(t('proxies.distributeError'));
  } finally {
    applying.value = false;
  }
}

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen && props.operationId) {
      status.value = null;
      stopped.value = false;
      await pollOnce();
      if (status.value && status.value.state === 'running') {
        startPolling();
      }
    } else {
      stopPolling();
    }
  },
  { immediate: true },
);

onUnmounted(() => {
  stopPolling();
});
</script>
