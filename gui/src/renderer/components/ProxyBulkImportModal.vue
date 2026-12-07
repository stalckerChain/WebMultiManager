<template>
  <a-modal :open="open" :title="t('proxies.importTitle')" width="640px"
    :confirm-loading="loading" @cancel="handleCancel" @ok="handleOk">
    <p class="text-xs text-slate-400 mb-2">{{ t('proxies.importHint') }}</p>
    <p class="text-xs text-slate-500 mb-2 font-mono">http://host:port | socks5://user:pass@host:port | host:port:user:pass</p>
    <a-textarea v-model:value="text" :rows="12" class="font-mono text-xs"
      :placeholder="t('proxies.importPlaceholder')" />
    <a-alert v-if="error" type="error" show-icon :message="error" class="mt-2" />
    <div v-if="result" class="mt-2 text-xs text-slate-400">
      {{ t('proxies.importResult', { count: result.count, duplicates: result.duplicate_count }) }}
    </div>
  </a-modal>
</template>

<script setup>
import { ref, watch } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useProxiesStore } from '../stores/proxies.js';

// WMM-20261207-03: массовый импорт прокси текстом. Один вызов v1 import,
// ответ — только счётчики; таблицу обновляет родитель через imported → fetchAll.
// Никаких credentials в сообщениях об ошибках (только стабильные коды).
const { t } = useTranslation();
const proxiesStore = useProxiesStore();

const props = defineProps({
  open: Boolean,
});

const emit = defineEmits(['update:open', 'imported']);

const text = ref('');
const loading = ref(false);
const error = ref('');
const result = ref(null);

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    text.value = '';
    error.value = '';
    result.value = null;
    loading.value = false;
  }
});

function handleCancel() {
  emit('update:open', false);
}

async function handleOk() {
  error.value = '';
  result.value = null;
  if (!text.value.trim()) {
    error.value = t('proxies.importEmpty');
    return;
  }
  loading.value = true;
  try {
    const data = await proxiesStore.importProxies(text.value);
    result.value = data;
    emit('imported', data);
    emit('update:open', false);
  } catch (err) {
    const code = err && err.code;
    error.value = code === 'INVALID_PROXY_INPUT'
      ? t('proxies.importInvalid')
      : (err && err.message) || t('proxies.importError');
  } finally {
    loading.value = false;
  }
}
</script>
