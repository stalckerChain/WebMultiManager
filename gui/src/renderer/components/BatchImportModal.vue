<template>
  <a-modal :open="open" :title="t('profiles.batchImportTitle')" width="640px"
    :confirm-loading="loading" @cancel="handleCancel" @ok="handleOk">
    <p class="text-xs text-slate-400 mb-2">{{ t('profiles.batchImportHint') }}</p>
    <a-textarea v-model:value="text" :rows="12" class="font-mono text-xs" />
    <a-alert v-if="error" type="error" show-icon :message="error" class="mt-2" />
    <div v-if="parsed" class="mt-2 text-xs text-slate-400">
      {{ t('profiles.batchImportCount', { count: parsed.length }) }}
    </div>
  </a-modal>
</template>

<script setup>
import { ref, watch, computed } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useProfilesStore } from '../stores/profiles.js';
import { parseBatchAccounts } from '../utils/batch-accounts.js';
import { formatProfileSaveError } from '../utils/profile-errors.js';

const { t } = useTranslation();
const profilesStore = useProfilesStore();

const props = defineProps({
  open: Boolean,
});

const emit = defineEmits(['update:open', 'imported']);

const EXAMPLE = [
  { name: 'Batch 1', platform: 'windows', timezone: 'UTC' },
  { name: 'Batch 2', platform: 'linux', timezone: 'UTC', tags: ['imported'] },
];

const text = ref('');
const loading = ref(false);
const error = ref('');

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    text.value = JSON.stringify(EXAMPLE, null, 2);
    error.value = '';
    loading.value = false;
  }
});

const parsed = computed(() => {
  try {
    const value = JSON.parse(text.value);
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
});

function handleCancel() {
  emit('update:open', false);
}

async function handleOk() {
  error.value = '';
  const result = parseBatchAccounts(text.value);
  if (result.error) {
    error.value = result.error === 'count' || result.error === 'invalid-json'
      ? t('profiles.batchImportInvalid')
      : result.error;
    return;
  }
  const accounts = result.accounts;
  loading.value = true;
  try {
    await profilesStore.batch(accounts);
    emit('imported');
    emit('update:open', false);
  } catch (err) {
    // WMM-20261013-03 (MM P-3): readable rule — duplicate email names the
    // owner inline (no toast; the modal already stays open).
    error.value = formatProfileSaveError(err, t);
  } finally {
    loading.value = false;
  }
}
</script>
