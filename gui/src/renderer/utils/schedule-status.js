// Dispatch-stage presentation for scheduler occurrences (WMM-20261009-01).
// Pure mapping, no Vue/store imports — unit-testable as a matrix.
// Source of truth for values: occDto statuses in src/api/automation-runtime.js
// (pending|offered|granted|executing|completed|failed|cancelled).
export const OCC_STATUSES = ['pending', 'offered', 'granted', 'executing', 'completed', 'failed', 'cancelled'];

export const OCC_COUNT_KEYS = ['pending', 'offered', 'granted', 'executing', 'completed', 'failed', 'cancelled'];

export function emptyOccCounts() {
  return { pending: 0, offered: 0, granted: 0, executing: 0, completed: 0, failed: 0, cancelled: 0 };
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
    default: return { color: 'default', label: 'schedules.stUnknown' };
  }
}

export function shortId(id) {
  if (typeof id !== 'string' || !id) return '—';
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}
