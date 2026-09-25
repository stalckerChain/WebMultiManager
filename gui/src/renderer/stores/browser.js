import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// Manual browser lifecycle through the authenticated control plane
// (WMM-20260922-03): the renderer never talks to a runtime directly, never
// retains a runtime token and never constructs runtime URLs. Mutations carry
// the session CSRF token via the shared client interceptor.
function browserPath(profileId, action) {
  return `/api/v1/profiles/${encodeURIComponent(profileId)}/browser/${action}`;
}

export const useBrowserStore = defineStore('browser', () => {
  const running = ref(new Map());
  const states = ref(new Map());

  async function start(profileId) {
    const { data } = await client.post(browserPath(profileId, 'start'), {});
    states.value.set(profileId, data);
    if (data && (data.state === 'running' || data.state === 'starting')) {
      running.value.set(profileId, data);
    }
    return data;
  }

  async function stop(profileId) {
    const { data } = await client.post(browserPath(profileId, 'stop'), {});
    states.value.set(profileId, data);
    running.value.delete(profileId);
    return data;
  }

  async function getStatus(profileId) {
    const { data } = await client.get(browserPath(profileId, 'status'));
    states.value.set(profileId, data);
    if (data && (data.state === 'running' || data.state === 'starting' || data.state === 'stopping')) {
      running.value.set(profileId, data);
    } else {
      running.value.delete(profileId);
    }
    return data;
  }

  // The opaque protocol is returned once and must stay in component-local
  // memory until socket creation. This store neither persists nor logs it.
  async function createStreamTicket(profileId) {
    const { data } = await client.post(browserPath(profileId, 'stream-ticket'), {});
    return data;
  }

  // Bounded status poll after Start: resolves once the DTO leaves starting,
  // or returns the last DTO when the budget is exhausted. No secrets, tokens
  // or runtime URLs are handled here.
  async function waitForSettled(profileId, { attempts = 20, intervalMs = 1500 } = {}) {
    let last = null;
    for (let i = 0; i < attempts; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = await getStatus(profileId);
      if (last && last.state !== 'starting' && last.state !== 'stopping') return last;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => { setTimeout(r, intervalMs); });
    }
    return last;
  }

  function stateOf(profileId) {
    return states.value.get(profileId) || null;
  }

  return { running, states, start, stop, getStatus, createStreamTicket, waitForSettled, stateOf };
});
