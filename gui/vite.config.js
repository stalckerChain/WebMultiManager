import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'path';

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

export default defineConfig({
  plugins: [vue(), stripCrossorigin()],
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: resolveControlPlaneTarget(),
        changeOrigin: false,
        ws: true,
      },
    },
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/renderer'),
    },
  },
});
