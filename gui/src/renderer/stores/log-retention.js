import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// Log retention policy + manual cleanup (WMM-20261216-02, TS §23.4).
// Thin client over GET/PUT /api/v1/settings/retention и POST
// /api/v1/settings/retention/run (session-owner доступ, не admin): только
// числа — store ничего не персистит, снимок живёт для текущего Settings
// и обновляется по действию пользователя (без авто-поллинга).
export const useLogRetentionStore = defineStore('logRetention', () => {
  const policy = ref(null);
  const loading = ref(false);
  const saving = ref(false);
  const running = ref(false);
  const error = ref(null);

  async function fetch() {
    loading.value = true;
    error.value = null;
    try {
      const { data } = await client.get('/api/v1/settings/retention');
      policy.value = data;
      return data;
    } catch (err) {
      // 401/409 (runtime not ready) оставляют прежний снимок — caller
      // показывает сообщение.
      error.value = err;
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function save({ log_retention_days, log_retention_max_bytes }) {
    saving.value = true;
    error.value = null;
    try {
      const { data } = await client.put('/api/v1/settings/retention', {
        log_retention_days,
        log_retention_max_bytes,
      });
      policy.value = data;
      return data;
    } catch (err) {
      error.value = err;
      throw err;
    } finally {
      saving.value = false;
    }
  }

  async function clean() {
    running.value = true;
    error.value = null;
    try {
      const { data } = await client.post('/api/v1/settings/retention/run', {});
      // Ответ несёт свежий last_cleanup — обновляем снимок локально.
      if (policy.value) {
        policy.value = { ...policy.value, last_cleanup: data.last_cleanup || null };
      }
      return data;
    } catch (err) {
      // 409 CLEANUP_IN_PROGRESS — не ошибка стора: caller показывает
      // предупреждение и не трогает снимок.
      if (err?.response?.status !== 409) {
        error.value = err;
      }
      throw err;
    } finally {
      running.value = false;
    }
  }

  function $reset() {
    policy.value = null;
    loading.value = false;
    saving.value = false;
    running.value = false;
    error.value = null;
  }

  return { policy, loading, saving, running, error, fetch, save, clean, $reset };
});
