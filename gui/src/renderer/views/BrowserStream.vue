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
let autoReconnectUsed = false;

const profileId = computed(() => String(route.params.profileId || ''));
const statusText = computed(() => t(`stream.${state.value}`));

function wsUrl(wsPath) {
  // wsPath is an allowlisted server DTO. Do not accept absolute URL/query:
  // the browser must always use the same public origin gateway.
  if (wsPath !== '/api/v1/browser-stream') throw new Error('invalid stream path');
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Plain ws is allowed only on explicitly local development origins.
  if (scheme === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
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
  connecting.value = true;
  state.value = automatic ? 'reconnecting' : 'connecting';
  try {
    const ticket = await browserStore.createStreamTicket(profileId.value);
    const protocol = typeof ticket.protocol === 'string' ? ticket.protocol : '';
    if (!/^webmm\.stream\.[A-Za-z0-9_-]{43}$/.test(protocol)) throw new Error('invalid stream ticket');
    // noVNC 1.5 accepts wsProtocols and sends exactly this one protocol;
    // the token never appears in the URL, Pinia state, storage or logs.
    rfb = new RFB(screen.value, wsUrl(ticket.wsPath), { wsProtocols: [protocol], shared: true });
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.addEventListener('connect', () => {
      connecting.value = false;
      state.value = 'connected';
    });
    rfb.addEventListener('disconnect', () => {
      connecting.value = false;
      if (stopping.value) return;
      state.value = 'disconnected';
      // One bounded automatic reconnect always requests a fresh ticket.
      if (!autoReconnectUsed) {
        autoReconnectUsed = true;
        reconnectTimer = setTimeout(() => connect({ automatic: true }), 1000);
      }
    });
    rfb.addEventListener('securityfailure', () => {
      connecting.value = false;
      state.value = 'accessDenied';
    });
  } catch (err) {
    connecting.value = false;
    state.value = err && err.code === 'BROWSER_NOT_RUNNING' ? 'browserStopped' : 'unavailable';
  }
}

function reconnect() {
  autoReconnectUsed = false;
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
