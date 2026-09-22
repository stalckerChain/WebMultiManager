import { defineStore } from 'pinia';
import { ref } from 'vue';
import { setAuthToken, setCsrfToken as setClientCsrfToken } from '../api/client.js';
import { getHttpBase } from '../api/endpoint-resolver.js';
import i18next from '../i18n/index.js';

export const useAppStore = defineStore('app', () => {
  const port = ref(3000);
  const token = ref('');
  // Control-plane session CSRF token (WMM-20260922-02): issued at login via
  // /api/v1/auth/login, attached by the HTTP client to mutations. Never
  // persisted to localStorage or URLs.
  const csrfToken = ref('');
  const theme = ref('dark');
  const language = ref('en');
  const serverStatus = ref('disconnected');
  const initialized = ref(false);

  async function init() {
    // Token устанавливается явно через вызов applyToken
    // (после перехода на Web UI без Electron preload)
    // Проверяем соединение с сервером через endpoint resolver
    try {
      const base = getHttpBase();
      const healthUrl = `${base}/api/health`;
      const resp = await fetch(healthUrl, { method: 'GET' });
      if (resp.ok) {
        serverStatus.value = 'connected';
      } else {
        serverStatus.value = 'error';
      }
    } catch (e) {
      serverStatus.value = 'disconnected';
    }
    initialized.value = true;
  }

  function applyToken(newToken) {
    if (!newToken) return;
    token.value = newToken;
    setAuthToken(newToken);
  }

  function setCsrfToken(newToken) {
    csrfToken.value = newToken || '';
    setClientCsrfToken(newToken);
  }

  function setTheme(newTheme) {
    theme.value = newTheme;
    document.documentElement.classList.remove('light', 'dark');
    if (newTheme === 'system') {
      const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.classList.add(isDark ? 'dark' : 'light');
    } else {
      document.documentElement.classList.add(newTheme);
    }
  }

  function setLanguage(lang) {
    language.value = lang;
    i18next.changeLanguage(lang);
  }

  return { port, token, csrfToken, theme, language, serverStatus, initialized, init, applyToken, setCsrfToken, setTheme, setLanguage };
});
