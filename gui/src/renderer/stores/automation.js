import { defineStore } from 'pinia';
import { ref } from 'vue';

// WMM-20261010-01 slice 1: legacy automation freeze. Every legacy store
// method throws LEGACY_GONE before touching the network — a frozen click
// must not reach the (now 410) API silently. The methods stay exported so
// views/components keep compiling; only the runtime guard is new.
function legacyGone(action) {
  const err = new Error(`LEGACY_GONE: legacy automation "${action}" is frozen (slice 1). Use Projects catalogue + Scheduler v1.`);
  err.code = 'LEGACY_GONE';
  console.warn('[Automation] LEGACY_GONE —', action);
  throw err;
}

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
    legacyGone('fetchMatrix');
  }

  async function updateMatrix(entries) {
    legacyGone('updateMatrix');
  }

  async function createRun(data) {
    legacyGone('createRun');
  }

  async function fetchRuns(page = 1, limit = 20) {
    legacyGone('fetchRuns');
  }

  async function fetchRun(id) {
    legacyGone('fetchRun');
  }

  async function startRun(id) {
    legacyGone('startRun');
  }

  async function cancelRun(id) {
    legacyGone('cancelRun');
  }

  async function retryRun(id, data) {
    legacyGone('retryRun');
  }

  async function duplicateRun(id, data) {
    legacyGone('duplicateRun');
  }

  async function fetchProjects() {
    legacyGone('fetchProjects');
  }

  async function syncProjects() {
    legacyGone('syncProjects');
  }

  async function deleteProject(name) {
    legacyGone('deleteProject');
  }

  async function updateProject(name, data) {
    legacyGone('updateProject');
  }

  async function fetchSchedules() {
    legacyGone('fetchSchedules');
  }

  async function createSchedule(payload) {
    legacyGone('createSchedule');
  }

  async function updateSchedule(id, payload) {
    legacyGone('updateSchedule');
  }

  async function deleteSchedule(id) {
    legacyGone('deleteSchedule');
  }

  async function fetchMissed() {
    legacyGone('fetchMissed');
  }

  async function executeMissed(scheduleId, scheduledRunId) {
    legacyGone('executeMissed');
  }

  async function dismissMissed(scheduleId, scheduledRunId) {
    legacyGone('dismissMissed');
  }

  return {
    matrix, projects, profiles, runs, currentRun, schedules, missedRuns, loading, error,
    fetchMatrix, updateMatrix, createRun, fetchRuns, fetchRun,
    startRun, cancelRun, retryRun, duplicateRun, fetchProjects, syncProjects, deleteProject, updateProject,
    fetchSchedules, createSchedule, updateSchedule, deleteSchedule, fetchMissed, executeMissed, dismissMissed,
  };
});
