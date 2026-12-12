import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// WMM-20260929-01: trusted automation catalogue over the versioned
// control-plane API only. Public list is enabled+valid DTOs; operator list
// is admin-only. No legacy /api/projects, Electron, Node or filesystem.
export const useCatalogueStore = defineStore('catalogue', () => {
  const projects = ref([]);
  const operatorRecords = ref([]);
  const enabled = ref([]);
  const revision = ref('');
  const malformed = ref(false);
  const loading = ref(false);
  const runs = ref({});
  // WMM-20261212-01: runs history (server-side page + total, no tasks).
  const history = ref([]);
  const historyTotal = ref(0);
  const historyLoading = ref(false);

  async function fetchPublic() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/projects');
      projects.value = Array.isArray(data) ? data : [];
    } catch {
      projects.value = [];
    } finally {
      loading.value = false;
    }
    return projects.value;
  }

  async function fetchOperator() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/operator/projects');
      operatorRecords.value = Array.isArray(data.projects) ? data.projects : [];
      enabled.value = Array.isArray(data.enabled) ? data.enabled : [];
      revision.value = typeof data.revision === 'string' ? data.revision : '';
      malformed.value = !!data.malformed;
    } catch {
      operatorRecords.value = [];
      enabled.value = [];
      revision.value = '';
      malformed.value = false;
    } finally {
      loading.value = false;
    }
    return operatorRecords.value;
  }

  async function saveEnabled(projectIds) {
    const headers = revision.value ? { 'If-Match': revision.value } : {};
    const { data } = await client.put('/api/v1/operator/projects/enabled', { projectIds }, { headers });
    enabled.value = Array.isArray(data.enabled) ? data.enabled : [];
    revision.value = typeof data.revision === 'string' ? data.revision : '';
    return data;
  }

  async function startRun(projectId, profileId) {
    const { data } = await client.post('/api/v1/runs', { projectId, profileId });
    runs.value = { ...runs.value, [data.runId]: data };
    return data;
  }

  async function refreshRun(runId) {
    const { data } = await client.get(`/api/v1/runs/${runId}`);
    runs.value = { ...runs.value, [runId]: data };
    return data;
  }

  async function cancelRun(runId) {
    const { data } = await client.post(`/api/v1/runs/${runId}/cancel`, {});
    runs.value = { ...runs.value, [runId]: data };
    return data;
  }

  // WMM-20261015-01: retry of a terminal run's failed/timed_out tasks.
  // proxyRun pattern on CP; returns the NEW run DTO. Non-idempotent —
  // repeat call creates another run (documented, tested).
  async function retryRun(runId) {
    const { data } = await client.post(`/api/v1/runs/${runId}/retry`, {});
    runs.value = { ...runs.value, [data.runId]: data };
    return data;
  }

  async function getRunLog(runId) {
    const { data } = await client.get(`/api/v1/runs/${runId}/log`, { responseType: 'text' });
    return String(data || '');
  }

  // WMM-20261212-01: one bounded history page. The server owns ordering and
  // the total; rows carry no tasks (task counters in the row are out of
  // scope). A failed refresh keeps the last snapshot instead of blanking
  // the table (same policy as the active-run polling).
  async function fetchRunsHistory({ limit = 20, offset = 0 } = {}) {
    historyLoading.value = true;
    try {
      const { data } = await client.get('/api/v1/runs', { params: { limit, offset } });
      history.value = Array.isArray(data && data.runs) ? data.runs : [];
      historyTotal.value = data && Number.isInteger(data.total) ? data.total : 0;
      return data;
    } catch {
      return null;
    } finally {
      historyLoading.value = false;
    }
  }

  return {
    projects,
    operatorRecords,
    enabled,
    revision,
    malformed,
    loading,
    runs,
    history,
    historyTotal,
    historyLoading,
    fetchPublic,
    fetchOperator,
    saveEnabled,
    startRun,
    refreshRun,
    cancelRun,
    retryRun,
    getRunLog,
    fetchRunsHistory,
  };
});
