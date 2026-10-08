<template>
  <div>
    <div class="flex items-center justify-between mb-4">
      <h1 class="text-xl font-bold">{{ t('adminUsers.title') }}</h1>
      <div class="flex items-center gap-2">
        <a-button @click="load" :loading="store.loading">{{ t('common.refresh') }}</a-button>
        <a-button type="primary" @click="showCreate = true">{{ t('adminUsers.create') }}</a-button>
      </div>
    </div>
    <a-table :data-source="store.users" :loading="store.loading" :pagination="false" row-key="userId" bordered size="small">
      <a-table-column key="login" :title="t('adminUsers.login')">
        <template #default="{ record }">{{ record.login }}</template>
      </a-table-column>
      <a-table-column key="role" :title="t('adminUsers.role')">
        <template #default="{ record }"><a-tag :color="record.role === 'admin' ? 'purple' : 'blue'">{{ record.role }}</a-tag></template>
      </a-table-column>
      <a-table-column key="quota" :title="t('adminUsers.quota')">
        <template #default="{ record }">{{ record.maxProfiles === null ? t('adminUsers.unlimited') : record.maxProfiles }}</template>
      </a-table-column>
      <a-table-column key="manualLimit" :title="t('adminUsers.manualLimit')">
        <template #default="{ record }">{{ record.manualLimit ?? 1 }}</template>
      </a-table-column>
      <a-table-column key="scheduledLimit" :title="t('adminUsers.scheduledLimit')">
        <template #default="{ record }">{{ record.scheduledLimit ?? 1 }}</template>
      </a-table-column>
      <a-table-column key="status" :title="t('adminUsers.status')">
        <template #default="{ record }">
          <a-tag :color="record.disabledAt ? 'red' : 'green'">{{ record.disabledAt ? t('adminUsers.disabled') : t('adminUsers.active') }}</a-tag>
        </template>
      </a-table-column>
      <a-table-column key="actions" :title="t('adminUsers.actions')">
        <template #default="{ record }">
          <div class="flex gap-2">
            <a-button size="small" @click="openEdit(record)">{{ t('adminUsers.edit') }}</a-button>
            <a-button size="small" :danger="!record.disabledAt" @click="toggle(record)">
              {{ record.disabledAt ? t('adminUsers.enable') : t('adminUsers.disable') }}
            </a-button>
          </div>
        </template>
      </a-table-column>
    </a-table>

    <a-modal v-model:open="showCreate" :title="t('adminUsers.create')" @ok="doCreate" :confirm-loading="saving">
      <a-form layout="vertical">
        <a-form-item :label="t('adminUsers.login')"><a-input v-model:value="form.login" /></a-form-item>
        <a-form-item :label="t('adminUsers.password')"><a-input-password v-model:value="form.password" /></a-form-item>
        <a-form-item :label="t('adminUsers.role')">
          <a-select v-model:value="form.role"><a-select-option value="user">user</a-select-option><a-select-option value="admin">admin</a-select-option></a-select>
        </a-form-item>
        <a-form-item :label="t('adminUsers.quota')">
          <a-input-number v-model:value="form.maxProfiles" :min="1" :max="1000" :disabled="form.unlimited" />
          <a-checkbox v-model:checked="form.unlimited" :disabled="form.role !== 'admin'">{{ t('adminUsers.unlimited') }}</a-checkbox>
        </a-form-item>
        <a-form-item :label="t('adminUsers.manualLimit')"><a-input-number v-model:value="form.manualLimit" :min="1" :max="1000" /></a-form-item>
        <a-form-item :label="t('adminUsers.scheduledLimit')"><a-input-number v-model:value="form.scheduledLimit" :min="1" :max="1000" /></a-form-item>
      </a-form>
    </a-modal>

    <a-modal v-model:open="showEdit" :title="t('adminUsers.edit')" @ok="doSave" :confirm-loading="saving">
      <a-form layout="vertical" v-if="editing">
        <a-form-item :label="t('adminUsers.login')"><a-input v-model:value="editForm.loginDisplay" /></a-form-item>
        <a-form-item :label="t('adminUsers.newPassword')"><a-input-password v-model:value="editForm.password" :placeholder="t('adminUsers.leaveBlank')" /></a-form-item>
        <a-form-item :label="t('adminUsers.quota')">
          <a-input-number v-model:value="editForm.maxProfiles" :min="1" :max="1000" :disabled="editForm.unlimited" />
          <a-checkbox v-model:checked="editForm.unlimited" :disabled="editing.role !== 'admin'">{{ t('adminUsers.unlimited') }}</a-checkbox>
        </a-form-item>
        <a-form-item :label="t('adminUsers.manualLimit')"><a-input-number v-model:value="editForm.manualLimit" :min="1" :max="1000" /></a-form-item>
        <a-form-item :label="t('adminUsers.scheduledLimit')"><a-input-number v-model:value="editForm.scheduledLimit" :min="1" :max="1000" /></a-form-item>
      </a-form>
    </a-modal>

    <a-card :title="t('adminUsers.dispatchTitle')" size="small" class="mt-4">
      <div class="flex items-center gap-2">
        <a-input-number v-model:value="dispatchN" :min="1" :max="1000" />
        <a-button type="primary" @click="doSaveDispatch" :loading="dispatchSaving">{{ t('adminUsers.saveDispatch') }}</a-button>
      </div>
      <a-table
        v-if="store.dispatch && store.dispatch.runners && store.dispatch.runners.length"
        :data-source="store.dispatch.runners"
        :pagination="false"
        row-key="login"
        bordered
        size="small"
        class="mt-3"
      >
        <a-table-column key="login" :title="t('adminUsers.login')">
          <template #default="{ record }">{{ record.login }}</template>
        </a-table-column>
        <a-table-column key="state" :title="t('dispatch.runner')">
          <template #default="{ record }">
            <a-tag :color="record.alive ? 'success' : 'warning'">{{ record.state }}</a-tag>
          </template>
        </a-table-column>
        <a-table-column key="updated" :title="t('dispatch.lastSeen')">
          <template #default="{ record }">{{ record.updatedAt || '—' }}</template>
        </a-table-column>
        <a-table-column key="grants" :title="t('dispatch.activeGrants')">
          <template #default="{ record }">{{ record.activeGrants }}</template>
        </a-table-column>
      </a-table>
    </a-card>
  </div>
</template>
<script setup>
import { ref, reactive } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useAdminUsersStore } from '../stores/admin-users.js';

const { t } = useTranslation();
const store = useAdminUsersStore();
const showCreate = ref(false);
const showEdit = ref(false);
const saving = ref(false);
const editing = ref(null);
const form = reactive({ login: '', password: '', role: 'user', maxProfiles: 10, unlimited: false, manualLimit: 1, scheduledLimit: 1 });
const editForm = reactive({ loginDisplay: '', password: '', maxProfiles: 10, unlimited: false, manualLimit: 1, scheduledLimit: 1 });
const dispatchN = ref(2);
const dispatchSaving = ref(false);

async function load() {
  try {
    await store.fetchUsers();
    const dispatch = await store.fetchDispatch();
    if (dispatch && typeof dispatch.maxConcurrentRuntimes === 'number') dispatchN.value = dispatch.maxConcurrentRuntimes;
  } catch (e) {
    message.error(e.message);
  }
}
load();

function openEdit(record) {
  editing.value = record;
  editForm.loginDisplay = record.login;
  editForm.password = '';
  editForm.unlimited = record.maxProfiles === null;
  editForm.maxProfiles = record.maxProfiles === null ? 10 : record.maxProfiles;
  editForm.manualLimit = record.manualLimit ?? 1;
  editForm.scheduledLimit = record.scheduledLimit ?? 1;
  showEdit.value = true;
}

async function doSaveDispatch() {
  dispatchSaving.value = true;
  try {
    await store.saveDispatch(dispatchN.value);
    message.success(t('adminUsers.dispatchSaved'));
  } catch (e) {
    message.error(`[${e.code || 'ERR'}] ${e.message}`);
  } finally {
    dispatchSaving.value = false;
  }
}

async function doCreate() {
  saving.value = true;
  try {
    await store.createUser({
      login: form.login,
      password: form.password,
      role: form.role,
      maxProfiles: form.unlimited ? null : form.maxProfiles,
      manualLimit: form.manualLimit,
      scheduledLimit: form.scheduledLimit,
    });
    showCreate.value = false;
    form.login = '';
    form.password = '';
    await load();
  } catch (e) {
    message.error(`[${e.code || 'ERR'}] ${e.message}`);
  } finally {
    saving.value = false;
  }
}

async function doSave() {
  if (!editing.value) return;
  saving.value = true;
  try {
    const patch = { loginDisplay: editForm.loginDisplay, maxProfiles: editForm.unlimited ? null : editForm.maxProfiles, manualLimit: editForm.manualLimit, scheduledLimit: editForm.scheduledLimit };
    if (editForm.password) patch.password = editForm.password;
    await store.patchUser(editing.value.userId, patch);
    showEdit.value = false;
    await load();
  } catch (e) {
    message.error(`[${e.code || 'ERR'}] ${e.message}`);
  } finally {
    saving.value = false;
  }
}

async function toggle(record) {
  try {
    await store.setEnabled(record.userId, !!record.disabledAt);
    await load();
  } catch (e) {
    message.error(`[${e.code || 'ERR'}] ${e.message}`);
  }
}
</script>
