import axios from 'axios';
import { getHttpBase } from './endpoint-resolver.js';

let authToken = '';

export function setAuthToken(token) {
  authToken = token;
}

export function getAuthToken() {
  return authToken;
}

const client = axios.create({
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

client.interceptors.request.use((config) => {
  config.baseURL = getHttpBase();
  if (authToken) {
    config.headers.Authorization = `Bearer ${authToken}`;
  }
  return config;
});

client.interceptors.response.use(
  (response) => response,
  (error) => {
    const message = error.response?.data?.error || error.message;
    const code = error.response?.data?.code || 'ERR_UNKNOWN';
    const status = error.response?.status;
    const err = new Error(message);
    err.code = code;
    err.status = status;
    return Promise.reject(err);
  }
);

export default client;
