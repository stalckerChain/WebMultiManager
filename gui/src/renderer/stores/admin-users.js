import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// Admin user management (WMM-20261006-01): admin-only operator API.
// Passwords travel inbound only and are never stored here longer than the
// request; list entries carry quota + status, never secrets or host paths.
export const useAdminUsersStore = defineStore('admin-users', () => {
  const users = ref([]);
  const total = ref(0);
  const loading = ref(false);
  const dispatch = ref(null);

  async function fetchUsers({ limit = 50, offset = 0 } = {}) {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/operator/users', { params: { limit, offset } });
      users.value = data.users || [];
      total.value = data.total || 0;
      return data;
    } finally {
      loading.value = false;
    }
  }

  async function createUser({ login, password, role = 'user', maxProfiles, manualLimit, scheduledLimit }) {
    const body = { action: 'create', login, password, role };
    if (maxProfiles !== undefined) body.maxProfiles = maxProfiles;
    if (manualLimit !== undefined) body.manualLimit = manualLimit;
    if (scheduledLimit !== undefined) body.scheduledLimit = scheduledLimit;
    const { data } = await client.post('/api/v1/operator/users', body);
    return data.user;
  }

  async function setEnabled(userId, enabled) {
    if (enabled) {
      const { data } = await client.post('/api/v1/operator/users', { action: 'enable', userId });
      return data.user;
    }
    const target = users.value.find((u) => u.userId === userId);
    const { data } = await client.post('/api/v1/operator/users', {
      action: 'disable',
      userId,
      ...(target ? { login: target.login } : {}),
    });
    return data.user;
  }

  async function patchUser(userId, patch) {
    const { data } = await client.patch(`/api/v1/operator/users/${userId}`, patch);
    return data.user;
  }

  // WMM-20261007-01: host-arbiter dispatch config (admin only, no host paths).
  // WMM-20261009-02: fetchDispatch also carries runners liveness (server-side).
  async function fetchDispatch() {
    const { data } = await client.get('/api/v1/operator/dispatch');
    dispatch.value = data;
    return data;
  }

  async function saveDispatch(maxConcurrentRuntimes) {
    const { data } = await client.put('/api/v1/operator/dispatch', { maxConcurrentRuntimes });
    return data;
  }

  return { users, total, loading, dispatch, fetchUsers, createUser, setEnabled, patchUser, fetchDispatch, saveDispatch };
});
