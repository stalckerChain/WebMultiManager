import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'path';
import { existsSync, readFileSync } from 'fs';

const defaultControlPlaneTarget = 'http://127.0.0.1:3101';

export function resolveControlPlaneTarget(value = process.env.WEBMM_DEV_CONTROL_PLANE_URL) {
  const target = value || defaultControlPlaneTarget;
  let url;
  try {
    url = new URL(target);
  } catch {
    return defaultControlPlaneTarget;
  }

  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  if (url.protocol !== 'http:' || !loopbackHosts.has(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return defaultControlPlaneTarget;
  }
  return url.origin;
}

function stripCrossorigin() {
  return {
    name: 'strip-crossorigin',
    transformIndexHtml(html) {
      return html.replace(/ crossorigin/g, '');
    },
  };
}

function resolveDevHttps() {
  // Self-signed dev TLS (LAN-IP https so the page is a secure context for
  // noVNC). Enabled when gui/.dev-cert holds dev-cert.pem + dev-key.pem;
  // plain HTTP otherwise. Never used in production builds.
  try {
    const certPath = resolve(__dirname, '.dev-cert/dev-cert.pem');
    const keyPath = resolve(__dirname, '.dev-cert/dev-key.pem');
    if (process.env.WEBMM_DEV_HTTPS === 'false') return undefined;
    if (existsSync(certPath) && existsSync(keyPath)) {
      return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
    }
  } catch {
    // Fall through to plain HTTP.
  }
  return undefined;
}

export default defineConfig({
  plugins: [vue(), stripCrossorigin()],
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
  },
  server: {
    // Bind IPv4 loopback explicitly: the host dev-stand health probe and the
    // browser both address 127.0.0.1, while Vite's default `localhost` may
    // resolve to ::1 only on some hosts (Omarchy/Arch included).
    host: process.env.WEBMM_VITE_HOST || '127.0.0.1',
    port: 5173,
    strictPort: true,
    https: resolveDevHttps(),
    // NOTE: never proxy bare '/api' — it shadows the frontend source dir
    // src/renderer/api/*.js (client.js, endpoint-resolver.js) and breaks
    // the dev page with a blank #app. Proxy only real backend prefixes.
    proxy: Object.fromEntries(
      [
        '/api/v1',
        '/api/settings',
        '/api/logs',
        '/api/matrix',
        '/api/runs',
        '/api/projects',
        '/api/schedules',
        '/api/profiles',
        '/api/extensions',
        '/api/account-setup',
      ].map((prefix) => [
        prefix,
        {
          target: resolveControlPlaneTarget(),
          changeOrigin: false,
          ws: true,
        },
      ]),
    ),
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/renderer'),
    },
  },
});
