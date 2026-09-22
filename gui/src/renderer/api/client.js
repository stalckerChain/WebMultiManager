import axios from 'axios';
import { getHttpBase } from './endpoint-resolver.js';

let authToken = '';

export function setAuthToken(token) {
  authToken = token;
}

export function getAuthToken() {
  return authToken;
}

// Control-plane cookie session (WMM-20260922-02): the web UI authenticates
// through the server-side session cookie. Mutations additionally attach the
// CSRF token issued at login. Tokens/secrets are never placed in
// localStorage, URLs, logs or runtime config.
let csrfToken = '';

export function setCsrfToken(token) {
  csrfToken = token || '';
}

export function getCsrfToken() {
  return csrfToken;
}

const client = axios.create({
  timeout: 30000,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

client.interceptors.request.use((config) => {
  config.baseURL = getHttpBase();
  if (authToken) {
    config.headers.Authorization = `Bearer ${authToken}`;
  }
  const method = String(config.method || 'get').toLowerCase();
  if (csrfToken && ['post', 'put', 'patch', 'delete'].includes(method)) {
    config.headers['X-CSRF-Token'] = csrfToken;
  }
  return config;
});

function extractError(payload, fallbackMessage) {
  const nested = payload?.error;
  if (typeof nested === 'string') {
    return { message: nested, code: payload?.code || 'ERR_UNKNOWN' };
  }
  if (nested && typeof nested === 'object') {
    return {
      message: nested.message || fallbackMessage,
      code: nested.code || payload?.code || 'ERR_UNKNOWN',
    };
  }
  return { message: fallbackMessage, code: payload?.code || 'ERR_UNKNOWN' };
}

client.interceptors.response.use(
  (response) => response,
  (error) => {
    const { message, code } = extractError(error.response?.data, error.message);
    const status = error.response?.status;
    const err = new Error(message);
    err.code = code;
    err.status = status;
    return Promise.reject(err);
  }
);

export default client;
