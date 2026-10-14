// Dispatch-stage presentation for scheduler occurrences (WMM-20261009-01).
// Pure mapping, no Vue/store imports — unit-testable as a matrix.
// Source of truth for values: occDto statuses in src/api/automation-runtime.js
// (pending|offered|granted|executing|completed|failed|cancelled|skipped).
export const OCC_STATUSES = ['pending', 'offered', 'granted', 'executing', 'completed', 'failed', 'cancelled', 'skipped'];

export const OCC_COUNT_KEYS = ['pending', 'offered', 'granted', 'executing', 'completed', 'failed', 'cancelled', 'skipped'];

export function emptyOccCounts() {
  return { pending: 0, offered: 0, granted: 0, executing: 0, completed: 0, failed: 0, cancelled: 0, skipped: 0 };
}

export function occStatusMeta(status) {
  switch (status) {
    case 'pending': return { color: 'default', label: 'schedules.stPending' };
    case 'offered': return { color: 'blue', label: 'schedules.stOffered' };
    case 'granted': return { color: 'cyan', label: 'schedules.stGranted' };
    case 'executing': return { color: 'processing', label: 'schedules.stExecuting' };
    case 'completed': return { color: 'success', label: 'schedules.stCompleted' };
    case 'failed': return { color: 'error', label: 'schedules.stFailed' };
    case 'cancelled': return { color: 'warning', label: 'schedules.stCancelled' };
    // WMM-20261014-03: missed occurrences classified by the tick — terminal,
    // never offered. Plain default color (a deliberate non-run, not an error).
    case 'skipped': return { color: 'default', label: 'schedules.stSkipped' };
    default: return { color: 'default', label: 'schedules.stUnknown' };
  }
}

export function shortId(id) {
  if (typeof id !== 'string' || !id) return '—';
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

// Hold-window countdown (WMM-20261009-02). Pure: server ISO holdUntil
// against client now. Past hold = reclaim pending on the arbiter loop
// (UI reports via t('dispatch.holdPassed'), never decides).
export function formatHold(holdUntilIso, nowMs = Date.now()) {
  const end = Date.parse(holdUntilIso);
  if (!Number.isFinite(end)) return { ok: false, passed: false, mm: '—', ss: '—', left: 0 };
  const left = Math.floor((end - nowMs) / 1000);
  if (left < 0) return { ok: true, passed: true, mm: '00', ss: '00', left: 0 };
  return {
    ok: true,
    passed: false,
    mm: String(Math.floor(left / 60)).padStart(2, '0'),
    ss: String(left % 60).padStart(2, '0'),
    left,
  };
}
