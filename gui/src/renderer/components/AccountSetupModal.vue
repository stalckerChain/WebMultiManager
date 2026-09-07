<template>
  <a-modal v-model:open="visible" :title="mode === 'distribute' ? t('profiles.setup.distributeTitle') : t('profiles.setup.title')" :confirm-loading="loading" @ok="start" :ok-text="t('profiles.setup.start')">
    <a-form v-if="mode === 'create'" layout="vertical">
      <a-form-item :label="t('profiles.setup.count')"><a-input-number v-model:value="form.count" :min="1" :max="500" class="w-full" /></a-form-item>
      <a-form-item :label="t('profiles.setup.startNumber')"><a-input-number v-model:value="form.start_number" :min="1" class="w-full" /></a-form-item>
      <a-form-item :label="t('profiles.setup.timezone')"><a-input v-model:value="form.timezone" /></a-form-item>
      <a-form-item :label="t('profiles.setup.extension')"><a-select v-model:value="form.extension_id" :options="extensions" :loading="extensionsLoading" :placeholder="t('profiles.setup.extensionPlaceholder')" /></a-form-item>
      <a-form-item :label="t('profiles.setup.password')"><a-input-password v-model:value="form.password" autocomplete="new-password" /></a-form-item>
      <a-form-item><a-checkbox v-model:checked="form.assign_emails">{{ t('profiles.setup.assignEmails') }}</a-checkbox></a-form-item>
    </a-form>
    <a-alert v-if="operation" :type="operation.status === 'failed' ? 'error' : operation.status === 'partial' ? 'warning' : 'info'" :message="`${t('profiles.setup.stage')}: ${operation.stage || operation.status}`" :description="operation.error || undefined" show-icon />
    <div v-if="operation?.accounts?.length" class="mt-3">
      <div class="font-medium mb-1">{{ t('profiles.setup.results') }}</div>
      <a-list size="small" bordered :data-source="operation.accounts"><template #renderItem="item"><a-list-item>{{ item.name }} — {{ item.stage }}<span v-if="item.email">: {{ item.email }}</span><span v-else-if="item.error">: {{ item.error }}</span></a-list-item></template></a-list>
    </div>
    <div v-if="operation?.skipped_emails?.length" class="mt-3">
      <div class="font-medium mb-1">{{ t('profiles.setup.skippedEmails') }}</div>
      <a-list size="small" bordered :data-source="operation.skipped_emails"><template #renderItem="item"><a-list-item>{{ item.email }} — {{ item.reason }}<span v-if="item.owner">: {{ item.owner }}</span></a-list-item></template></a-list>
    </div>
    <template v-if="operation?.status === 'running'" #footer><a-button @click="visible = false">{{ t('common.cancel') }}</a-button><a-button danger @click="stop">{{ t('profiles.setup.stop') }}</a-button></template>
  </a-modal>
</template>

<script setup>
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import client from '../api/client.js';
const props = defineProps({ open: Boolean, mode: { type: String, default: 'create' }, profileIds: { type: Array, default: () => [] } }); const emit = defineEmits(['update:open', 'finished']); const { t } = useTranslation();
const visible = computed({ get: () => props.open, set: value => emit('update:open', value) }); const loading = ref(false); const operation = ref(null); const extensions = ref([]); const extensionsLoading = ref(false); let poll = null;
const form = reactive({ count: 1, start_number: null, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', extension_id: '', password: '', assign_emails: true });
function stopPolling() { if (poll) { clearInterval(poll); poll = null; } }
function beginPolling() { stopPolling(); poll = setInterval(() => refresh().catch(() => {}), 1500); }
async function loadSuggestedStart() { try { const { data } = await client.get('/api/profiles'); const max = data.reduce((value, profile) => { const match = /^auto_(\d+)$/i.exec(profile.name || ''); return match ? Math.max(value, Number(match[1])) : value; }, 0); form.start_number = max + 1; } catch { /* The backend remains authoritative when the suggestion is unavailable. */ } }
async function loadExtensions() { extensionsLoading.value = true; try { const { data } = await client.get('/api/extensions'); extensions.value = data.filter(item => item.enabled && /zerion/i.test(`${item.name} ${item.id}`)).map(item => ({ value: item.id, label: item.name })); if (!form.extension_id && extensions.value.length === 1) form.extension_id = extensions.value[0].value; } catch (err) { message.error(err.response?.data?.error || err.message); } finally { extensionsLoading.value = false; } }
async function refresh() { if (!operation.value?.id) return; const { data } = await client.get(`/api/account-setup/${operation.value.id}`); operation.value = data; if (['completed', 'partial', 'failed', 'stopped'].includes(data.status)) { stopPolling(); form.password = ''; emit('finished'); } }
async function loadActiveOperation() { const { data } = await client.get('/api/account-setup'); const active = data.find(item => item.status === 'running' && item.mode === props.mode); if (active) { operation.value = active; beginPolling(); return true; } return false; }
async function start() { loading.value = true; try { const payload = props.mode === 'distribute' ? { mode: 'distribute', profile_ids: props.profileIds.length ? props.profileIds : undefined } : { mode: 'create', ...form, start_number: form.start_number || undefined }; const { data } = await client.post('/api/account-setup', payload); operation.value = data; beginPolling(); } catch (err) { message.error(err.response?.data?.error || err.message); } finally { loading.value = false; } }
async function stop() { try { await client.post(`/api/account-setup/${operation.value.id}/stop`); await refresh(); } catch (err) { message.error(err.response?.data?.error || err.message); } }
watch(() => props.open, async open => { if (open) { const restored = await loadActiveOperation().catch(() => false); if (!restored) operation.value = null; if (props.mode === 'create') { loadExtensions(); loadSuggestedStart(); } } });
onUnmounted(stopPolling);
</script>
