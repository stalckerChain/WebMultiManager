<template>
  <section class="h-full flex flex-col gap-3 p-4">
    <div class="flex items-center justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold">{{ t('stream.title') }}</h1>
        <p class="text-sm text-slate-500">{{ statusText }}</p>
      </div>
      <a-space>
        <a-button :loading="connecting" @click="reconnect">{{ t('stream.reconnect') }}</a-button>
        <a-popconfirm :title="t('stream.stopConfirm')" @confirm="stopBrowser">
          <a-button danger :loading="stopping">{{ t('common.stop') }}</a-button>
        </a-popconfirm>
      </a-space>
    </div>
    <a-alert type="info" :message="t('stream.clipboardNotice')" show-icon />
    <div ref="screen" class="flex-1 min-h-0 overflow-hidden rounded border bg-black" />
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
// @novnc/novnc exports its RFB entrypoint at the package root. Keeping this
// root import avoids a non-exported deep import in Vite production builds.
import RFB from '@novnc/novnc';
import { useBrowserStore } from '../stores/browser.js';
import { useTranslation } from 'i18next-vue';

const route = useRoute();
const router = useRouter();
const browserStore = useBrowserStore();
const { t } = useTranslation();
const screen = ref(null);
const state = ref('connecting');
const connecting = ref(false);
const stopping = ref(false);
let rfb = null;
let reconnectTimer = null;
// Bounded automatic retries with a fresh ticket each: transient transport
// stalls (proxy/pool contention) must not strand the viewer, but retries
// must also not spin forever.
const MAX_AUTO_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 2000;
let autoAttempts = 0;

const profileId = computed(() => String(route.params.profileId || ''));
const statusText = computed(() => t(`stream.${state.value}`));

function isLocalDevHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) return true;
  // Same trusted-LAN allowance as the control-plane dev origin policy
  // (RFC 1918 only): the dev server opened by LAN IP over plain HTTP.
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function wsUrl(wsPath) {
  // wsPath is an allowlisted server DTO. Do not accept absolute URL/query:
  // the browser must always use the same public origin gateway.
  if (wsPath !== '/api/v1/browser-stream') throw new Error('invalid stream path');
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Plain ws is allowed only on explicitly local development origins
  // (loopback or same trusted LAN over HTTP).
  if (scheme === 'ws:' && !isLocalDevHost(window.location.hostname)) {
    throw new Error('insecure stream origin');
  }
  return `${scheme}//${window.location.host}${wsPath}`;
}

function disconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (rfb) {
    try { rfb.disconnect(); } catch { /* ignore */ }
    rfb = null;
  }
}

async function connect({ automatic = false } = {}) {
  disconnect();
  // The auto-reconnect timer may fire after navigation away (profileId gone):
  // never open a ticketed stream without a target profile.
  if (!profileId.value) {
    connecting.value = false;
    return;
  }
  connecting.value = true;
  state.value = automatic ? 'reconnecting' : 'connecting';
  // Compact one-line diagnostics per attempt (timestamps only, never tokens):
  // paste these lines when reporting stream issues.
  const attemptAt = Date.now();
  const attemptNo = automatic ? `auto#${autoAttempts}` : 'manual';
  try {
    const ticket = await browserStore.createStreamTicket(profileId.value);
    const ticketAgeMs = ticket && ticket.expiresAt ? Math.max(0, Date.now() - (Date.parse(ticket.expiresAt) - 60000)) : -1;
    const protocol = typeof ticket.protocol === 'string' ? ticket.protocol : '';
    if (!/^webmm\.stream\.[A-Za-z0-9_-]{43}$/.test(protocol)) throw new Error('invalid stream ticket');
    const url = wsUrl(ticket.wsPath);
    console.log(`[Stream] attempt=${attemptNo} ticketAge=${ticketAgeMs}ms secure=${window.isSecureContext}`);
    // noVNC 1.5 accepts wsProtocols and sends exactly this one protocol;
    // the token never appears in the URL, Pinia state, storage or logs.
    rfb = new RFB(screen.value, url, { wsProtocols: [protocol], shared: true });
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.addEventListener('connect', () => {
      connecting.value = false;
      autoAttempts = 0;
      state.value = 'connected';
      console.log(`[Stream] attempt=${attemptNo} connected in ${Date.now() - attemptAt}ms`);
    });
    rfb.addEventListener('disconnect', (e) => {
      connecting.value = false;
      if (stopping.value) return;
      state.value = 'disconnected';
      console.log(`[Stream] attempt=${attemptNo} disconnected clean=${e && e.detail ? e.detail.clean : '?'} after ${Date.now() - attemptAt}ms`);
      // Bounded automatic reconnects, each with a fresh ticket. Stale
      // single-use tickets must never be redialled.
      if (autoAttempts < MAX_AUTO_ATTEMPTS) {
        autoAttempts += 1;
        reconnectTimer = setTimeout(() => connect({ automatic: true }), RECONNECT_DELAY_MS);
      }
    });
    rfb.addEventListener('securityfailure', () => {
      connecting.value = false;
      state.value = 'accessDenied';
      console.log(`[Stream] attempt=${attemptNo} securityfailure after ${Date.now() - attemptAt}ms`);
    });
  } catch (err) {
    connecting.value = false;
    state.value = err && err.code === 'BROWSER_NOT_RUNNING' ? 'browserStopped' : 'unavailable';
    console.log(`[Stream] attempt=${attemptNo} failed: ${((err && (err.code || err.message)) || 'unknown').toString().slice(0, 120)}`);
  }
}

function reconnect() {
  autoAttempts = 0;
  connect();
}

async function stopBrowser() {
  stopping.value = true;
  try {
    await browserStore.stop(profileId.value);
  } finally {
    disconnect();
    stopping.value = false;
    router.replace({ name: 'profiles' });
  }
}

onMounted(() => connect());
onBeforeUnmount(disconnect);
</script>
