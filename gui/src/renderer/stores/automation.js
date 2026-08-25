import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

export const useAutomationStore = defineStore('automation', () => {
  const matrix = ref([]);
  const projects = ref([]);
  const profiles = ref([]);
  const runs = ref([]);
  const currentRun = ref(null);
  const schedules = ref([]);
  const missedRuns = ref([]);
  const loading = ref(false);
  const error = ref(null);

  async function fetchMatrix() {
    loading.value = true;
    error.value = null;
    try {
      const { data } = await client.get('/api/matrix');
      projects.value = data.projects || [];
      profiles.value = data.profiles || [];
      matrix.value = data.matrix || [];
    } catch (err) {
      console.error('[Automation] fetchMatrix failed:', err.message || err);
      error.value = err.message || 'Unknown error';
      projects.value = [];
      profiles.value = [];
      matrix.value = [];
    } finally {
      loading.value = false;
    }
  }

  async function updateMatrix(entries) {
    const { data } = await client.put('/api/matrix', { entries });
    return data;
  }

  async function createRun(data) {
    const res = await client.post('/api/runs', data);
    return res.data;
  }

  async function fetchRuns(page = 1, limit = 20) {
    loading.value = true;
    try {
      const { data } = await client.get('/api/runs', { params: { page, limit } });
      if (page === 1) {
        runs.value = data.items || [];
      } else {
        runs.value.push(...(data.items || []));
      }
      return data;
    } catch (err) {
      console.error('[Automation] fetchRuns failed:', err.message || err);
      if (page === 1) runs.value = [];
      return { items: [], total: 0, page };
    } finally {
      loading.value = false;
    }
  }

  async function fetchRun(id) {
    const { data } = await client.get(`/api/runs/${id}`);
    currentRun.value = data;
    return data;
  }

  async function startRun(id) {
    const { data } = await client.post(`/api/runs/${id}/start`);
    return data;
  }

  async function cancelRun(id) {
    const { data } = await client.post(`/api/runs/${id}/cancel`);
    return data;
  }

  async function retryRun(id, data) {
    const { data: result } = await client.post(`/api/runs/${id}/retry`, data);
    return result;
  }

  async function duplicateRun(id, data) {
    const { data: result } = await client.post(`/api/runs/${id}/duplicate`, data);
    return result;
  }

  async function fetchProjects() {
    try {
      const { data } = await client.get('/api/projects');
      return data;
    } catch (err) {
      console.error('[Automation] fetchProjects failed:', err.message || err);
      return [];
    }
  }

  async function syncProjects() {
    const { data } = await client.post('/api/projects/sync');
    return data;
  }

  async function deleteProject(name) {
    await client.delete(`/api/projects/${encodeURIComponent(name)}`);
    await fetchMatrix();
  }

  async function updateProject(name, data) {
    const { data: result } = await client.put(`/api/projects/${encodeURIComponent(name)}`, data);
    return result;
  }

  async function fetchSchedules() {
    const { data } = await client.get('/api/schedules');
    schedules.value = data.items || [];
    return schedules.value;
  }

  async function createSchedule(payload) {
    const { data } = await client.post('/api/schedules', payload);
    await fetchSchedules();
    return data;
  }

  async function updateSchedule(id, payload) {
    const { data } = await client.put(`/api/schedules/${encodeURIComponent(id)}`, payload);
    await fetchSchedules();
    return data;
  }

  async function deleteSchedule(id) {
    await client.delete(`/api/schedules/${encodeURIComponent(id)}`);
    await fetchSchedules();
  }

  async function fetchMissed() {
    const { data } = await client.get('/api/schedules/missed');
    missedRuns.value = data.items || [];
    return missedRuns.value;
  }

  async function executeMissed(scheduleId, scheduledRunId) {
    const { data } = await client.post(`/api/schedules/${encodeURIComponent(scheduleId)}/runs/${encodeURIComponent(scheduledRunId)}/execute`);
    await fetchMissed();
    await fetchSchedules();
    return data;
  }

  async function dismissMissed(scheduleId, scheduledRunId) {
    const { data } = await client.post(`/api/schedules/${encodeURIComponent(scheduleId)}/runs/${encodeURIComponent(scheduledRunId)}/dismiss`);
    await fetchMissed();
    return data;
  }

  return {
    matrix, projects, profiles, runs, currentRun, schedules, missedRuns, loading, error,
    fetchMatrix, updateMatrix, createRun, fetchRuns, fetchRun,
    startRun, cancelRun, retryRun, duplicateRun, fetchProjects, syncProjects, deleteProject, updateProject,
    fetchSchedules, createSchedule, updateSchedule, deleteSchedule, fetchMissed, executeMissed, dismissMissed,
  };
});
