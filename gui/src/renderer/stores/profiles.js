import { defineStore } from 'pinia';
import { ref } from 'vue';
import { message } from 'ant-design-vue';
import client from '../api/client.js';

const SECRET_FIELDS = [
  'email_password',
  'twitter_password',
  'twitter_auth_token',
  'discord_password',
  'discord_token',
  'wallet_password',
];

// WMM-20260922-02 §6: blank secret inputs must not erase a stored secret.
// The store drops blank/undefined secrets from outgoing payloads (the server
// retains the stored value); it forwards explicit null only as a clear.
export function sanitizeSecrets(payload) {
  const out = { ...payload };
  for (const field of SECRET_FIELDS) {
    if (out[field] === '' || out[field] === undefined) {
      delete out[field];
    }
  }
  return out;
}

export const useProfilesStore = defineStore('profiles', () => {
  const profiles = ref([]);
  const loading = ref(false);
  // True when the control plane reports RUNTIME_NOT_READY: the session
  // owner's runtime is not running. The UI shows the normal runtime-not-ready
  // state and never targets a direct runtime or another user context.
  const runtimeNotReady = ref(false);
  const proxyRefs = ref([]);
  const extensionRefs = ref([]);

  function noteRuntimeNotReady(err) {
    if (err?.code === 'RUNTIME_NOT_READY' || err?.status === 409) {
      runtimeNotReady.value = true;
      return true;
    }
    return false;
  }

  async function fetchAll() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/profiles');
      profiles.value = Array.isArray(data) ? data : [];
      runtimeNotReady.value = false;
    } catch (err) {
      profiles.value = [];
      if (!noteRuntimeNotReady(err)) {
        console.error('[Profiles] fetchAll failed:', err.message || err);
      }
    } finally {
      loading.value = false;
    }
  }

  async function getById(id) {
    const { data } = await client.get(`/api/v1/profiles/${id}`);
    runtimeNotReady.value = false;
    return data;
  }

  async function create(profile) {
    const { data } = await client.post('/api/v1/profiles', sanitizeSecrets(profile));
    profiles.value.push(data);
    runtimeNotReady.value = false;
    return data;
  }

  async function batch(accounts) {
    const cleaned = accounts.map((item) => sanitizeSecrets(item));
    const { data } = await client.post('/api/v1/profiles/batch', { accounts: cleaned });
    if (Array.isArray(data)) profiles.value.push(...data);
    runtimeNotReady.value = false;
    return data;
  }

  async function update(id, updates) {
    const { data } = await client.put(`/api/v1/profiles/${id}`, sanitizeSecrets(updates));
    const idx = profiles.value.findIndex(p => p.id === id);
    if (idx !== -1) profiles.value[idx] = data;
    runtimeNotReady.value = false;
    return data;
  }

  async function remove(id) {
    try {
      await client.delete(`/api/v1/profiles/${id}`);
      profiles.value = profiles.value.filter(p => p.id !== id);
    } catch (err) {
      const msg = err.message || 'Ошибка удаления профиля';
      message.error(msg);
      throw err;
    }
  }

  async function regenerate(id) {
    const { data } = await client.post(`/api/v1/profiles/${id}/regenerate`);
    const idx = profiles.value.findIndex(p => p.id === id);
    if (idx !== -1) profiles.value[idx] = data;
    return data;
  }

  async function assignEmail(id, email) {
    const { data } = await client.post(`/api/v1/profiles/${id}/assign-email`, { email });
    const idx = profiles.value.findIndex(p => p.id === id);
    if (idx !== -1) profiles.value[idx] = data;
    return data;
  }

  async function fetchProxies() {
    try {
      const { data } = await client.get('/api/v1/proxies');
      proxyRefs.value = Array.isArray(data) ? data : [];
    } catch (err) {
      proxyRefs.value = [];
      noteRuntimeNotReady(err);
    }
    return proxyRefs.value;
  }

  async function fetchExtensions() {
    try {
      const { data } = await client.get('/api/v1/extensions');
      extensionRefs.value = Array.isArray(data) ? data : [];
    } catch (err) {
      extensionRefs.value = [];
      noteRuntimeNotReady(err);
    }
    return extensionRefs.value;
  }

  async function ensureRuntime() {
    // WMM-20261007-04: self-service POST /api/v1/runtime/ensure.
    // Session-scoped (userId from session), empty body. Server ensure takes
    // up to 45s (provisioner TIMEOUT_MS) — override the 30s client default.
    // The outcome is often 'starting' (async container start), so the flag
    // is cleared only once GET /api/v1/runtime reports 'running' (see below).
    const { data } = await client.post('/api/v1/runtime/ensure', {}, { timeout: 70000 });
    if (data && data.state === 'running') runtimeNotReady.value = false;
    return data;
  }

  async function getRuntimeState() {
    const { data } = await client.get('/api/v1/runtime');
    if (data && data.state === 'running') runtimeNotReady.value = false;
    return data;
  }

  // Bounded poll after ensure: resolves once the registry reports running
  // (GET /api/v1/runtime syncs it from the provisioner), or returns the last
  // state when the budget is exhausted. Mirrors browser.waitForSettled.
  async function waitForRuntimeRunning({ attempts = 36, intervalMs = 5000 } = {}) {
    let last = null;
    for (let i = 0; i < attempts; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = await getRuntimeState().catch(() => null);
      if (last && last.state === 'running') return last;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => { setTimeout(r, intervalMs); });
    }
    return last;
  }

  function updateStatus(id, status) {
    const profile = profiles.value.find(p => p.id === id);
    if (profile) {
      profile.status = status;
    }
  }

  return {
    profiles,
    loading,
    runtimeNotReady,
    proxyRefs,
    extensionRefs,
    fetchAll,
    getById,
    create,
    batch,
    update,
    remove,
    regenerate,
    assignEmail,
    fetchProxies,
    fetchExtensions,
    ensureRuntime,
    getRuntimeState,
    waitForRuntimeRunning,
    updateStatus,
  };
});
