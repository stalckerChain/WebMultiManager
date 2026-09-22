import { ref, watch, onUnmounted } from 'vue';
import { useAppStore } from '../stores/app.js';
import { useProfilesStore } from '../stores/profiles.js';
import { useAutomationStore } from '../stores/automation.js';
import { getWsBase } from '../api/endpoint-resolver.js';

export function useWebSocket() {
  const appStore = useAppStore();
  const profilesStore = useProfilesStore();
  const connected = ref(false);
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

  // Watch session changes - reconnect when the user logs in or out.
  watch(() => appStore.user, () => {
    disconnect();
    connect();
  });

  onUnmounted(() => disconnect());

  return { connected, send, connect, disconnect };
}
