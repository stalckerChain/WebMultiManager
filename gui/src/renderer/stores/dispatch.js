import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// Self dispatch status (WMM-20261009-02): own arbiter grants (hold windows),
// own runner heartbeat and global slots. Thin client over
// GET /api/v1/dispatch/status; safe DTO only — ids/times/states, never
// secrets, paths, ports or container names.
export const useDispatchStore = defineStore('dispatch', () => {
  const status = ref(null);
  const loading = ref(false);

  async function fetchStatus() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/dispatch/status');
      status.value = data;
      return data;
    } finally {
      loading.value = false;
    }
  }

  function grantFor(grantId) {
    const grants = (status.value && status.value.grants) || [];
    return grants.find((g) => g.grantId === grantId) || null;
  }

  return { status, loading, fetchStatus, grantFor };
});
