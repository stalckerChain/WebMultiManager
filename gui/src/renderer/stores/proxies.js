import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// WMM-20260926-02: server-compatible proxy catalogue over the versioned
// control-plane API only. No legacy /api/proxies, Electron, Node, storage
// or local filesystem access. Check/import/distribution/rotation are not
// part of this slice and have no store actions.
export const useProxiesStore = defineStore('proxies', () => {
  const proxies = ref([]);
  const loading = ref(false);

  async function fetchAll() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/proxies');
      proxies.value = Array.isArray(data) ? data : [];
    } catch {
      proxies.value = [];
    } finally {
      loading.value = false;
    }
    return proxies.value;
  }

  async function getById(id) {
    const { data } = await client.get(`/api/v1/proxies/${id}`);
    return data;
  }

  async function create(proxy) {
    const { data } = await client.post('/api/v1/proxies', proxy);
    proxies.value.push(data);
    return data;
  }

  async function update(id, updates) {
    const { data } = await client.put(`/api/v1/proxies/${id}`, updates);
    const idx = proxies.value.findIndex((p) => p.id === id);
    if (idx !== -1) proxies.value[idx] = data;
    return data;
  }

  async function remove(id) {
    await client.delete(`/api/v1/proxies/${id}`);
    proxies.value = proxies.value.filter((p) => p.id !== id);
  }

  return {
    proxies,
    loading,
    fetchAll,
    getById,
    create,
    update,
    remove,
  };
});
