import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';
import { emptyOccCounts } from '../utils/schedule-status.js';

// Scheduler CRUD over the public v1 API (WMM-20261007-02). Thin client:
// one HTTP call per method, server owns validation. Responses are safe
// DTOs only (ids/names/times/statuses) — never secrets, paths, ports or argv.
// WMM-20261009-01: per-schedule dispatch-stage counters (occCounts) built
// from the existing listOccurrences DTOs; one failing schedule never fails load.
export const useSchedulesStore = defineStore('schedules', () => {
  const schedules = ref([]);
  const occurrences = ref([]);
  const occCounts = ref({});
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

  async function createSchedule({ projectName, profileId, timeOfDay, daysOfWeek, timezone, isActive, missedPolicy, cronExpr }) {
    const body = { projectName, profileId };
    if (cronExpr !== undefined && cronExpr !== null) {
      // WMM-20261011-02: cron mode — weekly fields must be absent (server
      // enforces the single-mode contract; never send both).
      body.cronExpr = cronExpr;
    } else {
      body.timeOfDay = timeOfDay;
      body.daysOfWeek = daysOfWeek;
    }
    if (timezone !== undefined) body.timezone = timezone;
    if (isActive !== undefined) body.isActive = isActive;
    if (missedPolicy !== undefined) body.missedPolicy = missedPolicy;
    const { data } = await client.post('/api/v1/schedules', body);
    await fetchSchedules();
    return data;
  }

  async function previewSchedule(input) {
    const body = {};
    if (input.cronExpr !== undefined && input.cronExpr !== null) {
      body.cronExpr = input.cronExpr;
    } else {
      body.timeOfDay = input.timeOfDay;
      body.daysOfWeek = input.daysOfWeek;
    }
    if (input.timezone !== undefined) body.timezone = input.timezone;
    const { data } = await client.post('/api/v1/schedules/preview', body);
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

  async function fetchOccCounts() {
    const out = {};
    await Promise.all((schedules.value || []).map(async (s) => {
      try {
        const { data } = await client.get(`/api/v1/schedules/${encodeURIComponent(s.id)}/occurrences`);
        const counts = emptyOccCounts();
        for (const o of data.items || []) {
          if (o && Object.prototype.hasOwnProperty.call(counts, o.status)) counts[o.status] += 1;
        }
        out[s.id] = counts;
      } catch {
        // One failing schedule (e.g. RUNTIME_NOT_READY) leaves its cell as '—'.
      }
    }));
    occCounts.value = out;
    return occCounts.value;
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
    schedules, occurrences, occCounts, loading,
    fetchSchedules, createSchedule, patchSchedule, deleteSchedule,
    fetchOccurrences, fetchOccCounts, runNow, cancelOccurrence,
    previewSchedule,
  };
});
