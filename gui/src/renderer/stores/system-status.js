import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// System status / metrics snapshot (WMM-20261216-01, TS §23.3 + §25.9).
// Thin client over GET /api/v1/system/status (admin-only): numbers and
// state enums only — the store never persists the snapshot, it lives for
// the current Settings view and is refetched on demand (no polling).
export const useSystemStatusStore = defineStore('systemStatus', () => {
  const status = ref(null);
  const loading = ref(false);
  const error = ref(null);

  async function fetchStatus() {
    loading.value = true;
    error.value = null;
    try {
      const { data } = await client.get('/api/v1/system/status');
      status.value = data;
      return data;
    } catch (err) {
      // 401/403 (not admin / session gone) leave the previous snapshot in
      // place; the caller surfaces the message.
      error.value = err;
      throw err;
    } finally {
      loading.value = false;
    }
  }

  function $reset() {
    status.value = null;
    error.value = null;
    loading.value = false;
  }

  return { status, loading, error, fetchStatus, $reset };
});
