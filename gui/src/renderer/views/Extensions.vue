<template>
  <div>
    <div class="flex items-center justify-between mb-4"><h1 class="text-xl font-bold">Extensions</h1><a-upload :show-upload-list="false" :before-upload="upload"><a-button type="primary" :loading="uploading">Upload ZIP</a-button></a-upload></div>
    <p class="text-sm text-slate-400 mb-4">Changes apply when a browser session is restarted.</p>
    <a-spin v-if="loading" />
    <div v-else-if="extensions.length === 0" class="text-slate-500 py-12">No extensions uploaded.</div>
    <a-list v-else :data-source="extensions" bordered><template #renderItem="ext"><a-list-item><a-list-item-meta :title="ext.name" :description="`${ext.description || ''} v${ext.version}`" /><a-tag v-if="ext.state !== 'valid'" color="red">Invalid</a-tag><a-switch :checked="ext.enabled" :disabled="ext.state !== 'valid'" @change="enabled => toggle(ext, enabled)" /><a-popconfirm title="Delete this extension?" @confirm="remove(ext)"><a-button danger type="text">Delete</a-button></a-popconfirm></a-list-item></template></a-list>
  </div>
</template>
<script setup>
import { ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import client from '../api/client.js';
import { useAppStore } from '../stores/app.js';
const appStore = useAppStore(); const extensions = ref([]); const loading = ref(false); const uploading = ref(false);
async function load() { loading.value = true; try { extensions.value = (await client.get('/api/v1/extensions')).data; } finally { loading.value = false; } }
async function upload(file) { if (file.type !== 'application/zip') { message.error('Select a ZIP archive'); return false; } uploading.value = true; try { const { data } = await client.post('/api/v1/extensions', file, { headers: { 'Content-Type': 'application/zip' } }); extensions.value.unshift(data); message.success('Extension uploaded'); } catch { message.error('Extension upload failed'); } finally { uploading.value = false; } return false; }
async function toggle(ext, enabled) { try { const { data } = await client.patch(`/api/v1/extensions/${ext.id}`, { enabled }); Object.assign(ext, data); } catch { message.error('Unable to update extension'); } }
async function remove(ext) { try { await client.delete(`/api/v1/extensions/${ext.id}`); extensions.value = extensions.value.filter(item => item.id !== ext.id); } catch { message.error('Extension is assigned to a profile or unavailable'); } }
watch(() => appStore.initialized, ready => { if (ready) load(); }, { immediate: true });
</script>
