import { defineStore } from 'pinia';
import { ref } from 'vue';
import client from '../api/client.js';

// WMM-20261014-06: user backup downloads through the control plane.
// Two sections are attempted and each is shown only while the server
// answers it: 401/403/404 hides the section (not an error state), other
// failures surface as a message. The store never touches a runtime
// directly — only /api/v1/*.
export const useBackupsStore = defineStore('backups', () => {
  const backups = ref([]);
  const adminBackups = ref([]);
  const loading = ref(false);
  const adminLoading = ref(false);
  // Section visibility by server answer: null = not probed yet,
  // true = available, false = hidden (401/403/404).
  const userSection = ref(null);
  const adminSection = ref(null);

  function isHidden(err) {
    return err && (err.status === 401 || err.status === 403 || err.status === 404);
  }

  async function fetchAll() {
    loading.value = true;
    try {
      const { data } = await client.get('/api/v1/backups');
      backups.value = Array.isArray(data) ? data : [];
      userSection.value = true;
    } catch (err) {
      backups.value = [];
      userSection.value = !isHidden(err);
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function fetchAdminAll() {
    adminLoading.value = true;
    try {
      const { data } = await client.get('/api/v1/operator/backups');
      adminBackups.value = Array.isArray(data) ? data : [];
      adminSection.value = true;
    } catch (err) {
      adminBackups.value = [];
      adminSection.value = !isHidden(err);
      throw err;
    } finally {
      adminLoading.value = false;
    }
  }

  // Download one backup as a blob and trigger an anchor download with the
  // server-provided filename. GET: no CSRF token needed (safe method).
  async function download(filename, admin = false) {
    const url = admin
      ? `/api/v1/operator/backups/${encodeURIComponent(filename)}`
      : `/api/v1/backups/${encodeURIComponent(filename)}`;
    const { data } = await client.get(url, { responseType: 'blob' });
    const blobUrl = URL.createObjectURL(data);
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
    return data;
  }

  return {
    backups,
    adminBackups,
    loading,
    adminLoading,
    userSection,
    adminSection,
    fetchAll,
    fetchAdminAll,
    download,
  };
});
