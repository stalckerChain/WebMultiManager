import { ref, watch, onUnmounted } from 'vue';
import { useAppStore } from '../stores/app.js';
import { useProfilesStore } from '../stores/profiles.js';
import { useAutomationStore } from '../stores/automation.js';
import { getWsBase } from '../api/endpoint-resolver.js';

export function useWebSocket() {
  const appStore = useAppStore();
  const profilesStore = useProfilesStore();
  const connected = ref(false);
  // Bounded retries: the legacy monolith /ws endpoint does not exist in the
  // control-plane slice, so an unreachable socket must not spin forever and
  // clog the browser's per-host connection pool (which starves the real
  // browser-stream upgrades). Give up after a few consecutive failures.
  const MAX_CONSECUTIVE_FAILURES = 5;
  let consecutiveFailures = 0;
  let gaveUp = false;
  let ws = null;
  let reconnectDelay = 1000;
  let reconnectTimer = null;
  let manualDisconnect = false;

  function connect() {
    if (ws && ws.readyState === WebSocket.OPEN) return;
    manualDisconnect = false;

    const wsBase = getWsBase();
    if (!wsBase) {
      console.error('[WS] No WebSocket base URL resolved');
      return;
    }

    const url = `${wsBase}/ws`;
    console.log('[WS] Connecting to', url);
    ws = new WebSocket(url);

    ws.onopen = () => {
      connected.value = true;
      reconnectDelay = 1000;
      consecutiveFailures = 0;
      gaveUp = false;
      profilesStore.fetchAll();
      try {
        const automationStore = useAutomationStore();
        automationStore.fetchSchedules().catch(() => {});
        automationStore.fetchMissed().catch(() => {});
      } catch {}
      console.log('[WS] Connected');
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);

        switch (msg.type) {
          case 'status':
            profilesStore.updateStatus(msg.profileId, msg.status);
            if (msg.pid !== undefined) {
              const profile = profilesStore.profiles.find(p => p.id === msg.profileId);
              if (profile) profile.pid = msg.pid;
            }
            break;

          case 'log':
            console.log(`[Profile ${msg.profileId}] ${msg.level}: ${msg.message}`);
            break;

          case 'profiles_update':
            profilesStore.fetchAll();
            break;

          case 'scheduled_run_update': {
            try {
              const automationStore = useAutomationStore();
              const sr = msg.scheduled_run;
              const idx = automationStore.missedRuns.findIndex(r => r.id === sr.id);
              if (sr.status === 'missed') {
                if (idx === -1) automationStore.missedRuns.unshift(sr);
                else automationStore.missedRuns[idx] = sr;
              } else {
                if (idx !== -1) automationStore.missedRuns.splice(idx, 1);
              }
              automationStore.fetchSchedules().catch(() => {});
            } catch {}
            break;
          }
          case 'schedule_update': {
            try {
              const automationStore = useAutomationStore();
              if (msg.schedule && msg.schedule._deleted) {
                automationStore.schedules = automationStore.schedules.filter(s => s.id !== msg.schedule.id);
              } else if (msg.schedule) {
                const idx = automationStore.schedules.findIndex(s => s.id === msg.schedule.id);
                if (idx === -1) automationStore.schedules.push(msg.schedule);
                else automationStore.schedules[idx] = msg.schedule;
              }
            } catch {}
            break;
          }
          case 'run_task_update': {
            try {
              const automationStore = useAutomationStore();
              automationStore.fetchRuns(1, 50).catch(() => {});
              window.dispatchEvent(new CustomEvent('run-task-update', { detail: msg }));
            } catch {}
            break;
          }

          default:
            console.log('[WS] Unknown message type:', msg.type);
        }
      } catch (e) {
        console.error('[WS] Parse error:', e);
      }
    };

    ws.onclose = () => {
      connected.value = false;
      consecutiveFailures += 1;
      if (gaveUp) return;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        gaveUp = true;
        console.log('[WS] Giving up after', consecutiveFailures, 'consecutive failures');
        return;
      }
      console.log('[WS] Disconnected. Reconnecting in', reconnectDelay, 'ms');
      if (!manualDisconnect) {
        scheduleReconnect();
      }
    };

    ws.onerror = (err) => {
      console.error('[WS] Error:', err);
      ws.close();
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelay = Math.min(reconnectDelay * 2, 8000);
      connect();
    }, reconnectDelay);
  }

  function disconnect() {
    manualDisconnect = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      ws.close();
      ws = null;
    }
  }

  function send(data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  // NOTE (control-plane slice): the legacy monolith /ws endpoint does not
  // exist here — the dev proxy has no /ws route and such upgrades hang until
  // the browser times them out, each occupying a per-host connection slot
  // for a long time. Auto-connecting on every login therefore starves the
  // real browser-stream upgrades (single-use 60 s tickets expire while
  // queued) and spams reconnects forever. Auto-connect is disabled until a
  // backend actually serves /ws again; use connect() explicitly if needed.
  // Watch session changes only to drop a stale socket on logout.
  watch(() => appStore.user, (user) => {
    consecutiveFailures = 0;
    gaveUp = false;
    disconnect();
  });

  onUnmounted(() => disconnect());

  return { connected, send, connect, disconnect };
}
