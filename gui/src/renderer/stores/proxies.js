import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// WMM-20260926-02: server-compatible proxy catalogue over the versioned
// control-plane API only. No legacy /api/proxies, Electron, Node, storage
// or local filesystem access. Distribution (WMM-20261013-02), check/import
// (WMM-20261207-03) and export (WMM-20261214-01) go through their own
// versioned v1 endpoints; rotation URL setting stays out of scope.
export const useProxiesStore = defineStore('proxies', () => {
  const proxies = ref([]);
  const loading = ref(false);

  async function fetchAll() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/proxies');
      proxies.value = Array.isArray(data) ? data : [];
    } catch {
      proxies.value = [];
    } finally {
      loading.value = false;
    }
    return proxies.value;
  }

  async function getById(id) {
    const { data } = await client.get(`/api/v1/proxies/${id}`);
    return data;
  }

  async function create(proxy) {
    const { data } = await client.post('/api/v1/proxies', proxy);
    proxies.value.push(data);
    return data;
  }

  async function update(id, updates) {
    const { data } = await client.put(`/api/v1/proxies/${id}`, updates);
    const idx = proxies.value.findIndex((p) => p.id === id);
    if (idx !== -1) proxies.value[idx] = data;
    return data;
  }

  async function remove(id) {
    await client.delete(`/api/v1/proxies/${id}`);
    proxies.value = proxies.value.filter((p) => p.id !== id);
  }

  // WMM-20261013-02: фоновая операция распределения (порт MM P-1).
  // preview стартует 202, прогресс опрашивается; никаких credentials.
  async function startPreview(mode) {
    const { data } = await client.post('/api/v1/proxies/distribute/preview', { mode });
    return data;
  }

  async function getActivePreview() {
    const { data } = await client.get('/api/v1/proxies/distribute/preview/active');
    return data;
  }

  async function getPreview(operationId) {
    const { data } = await client.get(`/api/v1/proxies/distribute/preview/${operationId}`);
    return data;
  }

  async function stopPreview(operationId) {
    const { data } = await client.post(`/api/v1/proxies/distribute/preview/${operationId}/stop`);
    return data;
  }

  async function applyDistribute(mode, workingProxyIds) {
    const { data } = await client.post('/api/v1/proxies/distribute', { mode, working_proxy_ids: workingProxyIds });
    return data;
  }

  // WMM-20261207-03: единичная проверка. Серверный бюджет — 45с (rotate +
  // check + timezone), дефолтный axios-таймаут 30с слишком мал → per-request
  // 60с. Ответ — allowlist {ok, ip, timezone, error}; ok:false это 200.
  async function check(id) {
    const { data } = await client.post(`/api/v1/proxies/${id}/check`, undefined, { timeout: 60000 });
    return data;
  }

  // WMM-20261207-03: массовый импорт текстом. Ответ — только счётчики
  // {count, duplicate_count}; таблица обновляется вызывающим через fetchAll.
  async function importProxies(text) {
    const { data } = await client.post('/api/v1/proxies/import', { text });
    return data;
  }

  // WMM-20261215-01: массовый check выделенных строк. Один запрос к CP:
  // серверный пул параллелизма + дедлайн 120с → таймаут 180с покрывает
  // дедлайн и in-flight вызовы по 45с. Ответ — allowlist {results,
  // selected_count, checked_count, ok_count, failed_count, truncated};
  // таблица обновляется вызывающим через fetchAll (персист уже в runtime).
  async function checkSelected(ids) {
    const { data } = await client.post('/api/v1/proxies/check-selected', { proxy_ids: ids }, { timeout: 180000 });
    return data;
  }

  // WMM-20261214-01: экспорт списка. Сервер отдаёт attachment с именем
  // webmm-proxies-YYYY-MM-DD.* (браузер скачивает файл); здесь — GET blob →
  // anchor click по паттерну stores/backups.js download. Тело сразу уходит
  // в Blob: credentials не попадают в storage, URL или логи. Имя файла
  // берётся из Content-Disposition, fallback — та же UTC-дата на клиенте.
  async function exportProxies(format) {
    if (format !== 'text' && format !== 'json') throw new Error('Unsupported export format');
    const response = await client.get(`/api/v1/proxies/export/${format}`, { responseType: 'blob' });
    const disposition = response.headers ? response.headers['content-disposition'] : null;
    const match = typeof disposition === 'string' ? /filename="([^"]+)"/.exec(disposition) : null;
    const ext = format === 'text' ? 'txt' : 'json';
    const filename = match
      ? match[1]
      : `webmm-proxies-${new Date().toISOString().slice(0, 10)}.${ext}`;
    const blobUrl = URL.createObjectURL(response.data);
    try {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      // Revoke on the next tick so the click has been processed.
      setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
    }
    return response.data;
  }

  return {
    proxies,
    loading,
    fetchAll,
    getById,
    create,
    update,
    remove,
    check,
    checkSelected,
    importProxies,
    exportProxies,
    startPreview,
    getActivePreview,
    getPreview,
    stopPreview,
    applyDistribute,
  };
});
