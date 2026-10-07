import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// Scheduler CRUD over the public v1 API (WMM-20261007-02). Thin client:
// one HTTP call per method, server owns validation. Responses are safe
// DTOs only (ids/names/times/statuses) — never secrets, paths, ports or argv.
export const useSchedulesStore = defineStore('schedules', () => {
  const schedules = ref([]);
  const occurrences = ref([]);
  const loading = ref(false);

  async function fetchSchedules() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/schedules');
      schedules.value = data.items || [];
      return schedules.value;
    } finally {
      loading.value = false;
    }
  }

  async function createSchedule({ projectName, profileId, timeOfDay, daysOfWeek, timezone, isActive, missedPolicy }) {
    const body = { projectName, profileId, timeOfDay, daysOfWeek };
    if (timezone !== undefined) body.timezone = timezone;
    if (isActive !== undefined) body.isActive = isActive;
    if (missedPolicy !== undefined) body.missedPolicy = missedPolicy;
    const { data } = await client.post('/api/v1/schedules', body);
    await fetchSchedules();
    return data;
  }

  async function patchSchedule(scheduleId, patch) {
    const { data } = await client.patch(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`, patch);
    await fetchSchedules();
    return data;
  }

  async function deleteSchedule(scheduleId) {
    await client.delete(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`);
    await fetchSchedules();
  }

  async function fetchOccurrences(scheduleId) {
    const { data } = await client.get(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/occurrences`);
    occurrences.value = data.items || [];
    return occurrences.value;
  }

  async function runNow(scheduleId) {
    const { data } = await client.post(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/run-now`, {});
    await fetchOccurrences(scheduleId);
    return data;
  }

  async function cancelOccurrence(occurrenceId) {
    const { data } = await client.post(`/api/v1/occurrences/${encodeURIComponent(occurrenceId)}/cancel`, {});
    return data;
  }

  return {
    schedules, occurrences, loading,
    fetchSchedules, createSchedule, patchSchedule, deleteSchedule,
    fetchOccurrences, runNow, cancelOccurrence,
  };
});
