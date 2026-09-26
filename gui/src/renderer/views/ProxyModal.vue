<template>
  <a-modal :open="open" :title="proxy ? t('proxies.edit') : t('proxies.add')" @ok="handleOk" @cancel="handleCancel"
    :confirm-loading="loading" :width="480">
    <a-form layout="vertical" v-if="form">
      <div v-if="proxy" class="flex items-center gap-3 mb-4">
        <a-badge :status="form.is_active ? 'success' : 'error'"
          :text="form.is_active ? t('proxies.active') : t('proxies.inactive')" />
        <a-tag v-if="hasAuth" color="blue">{{ t('proxies.hasAuth') }}</a-tag>
      </div>
      <a-form-item :label="t('proxies.form.type')">
        <a-select v-model:value="form.type">
          <a-select-option value="socks5">SOCKS5</a-select-option>
          <a-select-option value="http">HTTP</a-select-option>
          <a-select-option value="https">HTTPS</a-select-option>
        </a-select>
      </a-form-item>
      <div class="grid grid-cols-2 gap-3">
        <a-form-item :label="t('proxies.form.host')">
          <a-input v-model:value="form.host" />
        </a-form-item>
        <a-form-item :label="t('proxies.form.port')">
          <a-input-number v-model:value="form.port" :min="1" :max="65535" style="width: 100%" />
        </a-form-item>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <a-form-item :label="t('proxies.form.username')">
          <a-input v-model:value="form.username" :placeholder="proxy && hasAuth ? t('proxies.form.keepPlaceholder') : ''" />
        </a-form-item>
        <a-form-item :label="t('proxies.form.password')">
          <a-input-password v-model:value="form.password" :placeholder="proxy && hasAuth ? t('proxies.form.keepPlaceholder') : ''" />
        </a-form-item>
      </div>
      <a-form-item v-if="proxy && hasAuth">
        <a-checkbox v-model:checked="clearCredentials">{{ t('proxies.form.clearCredentials') }}</a-checkbox>
      </a-form-item>
      <a-form-item>
        <a-checkbox v-model:checked="form.is_active">{{ t('proxies.form.active') }}</a-checkbox>
      </a-form-item>
    </a-form>
  </a-modal>
</template>

<script setup>
import { ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import { useProxiesStore } from '../stores/proxies.js';

const props = defineProps({
  open: Boolean,
  proxy: { type: Object, default: null },
});

const emit = defineEmits(['update:open', 'save']);

const { t } = useTranslation();
const proxiesStore = useProxiesStore();

const loading = ref(false);
const form = ref(null);
const hasAuth = ref(false);
const clearCredentials = ref(false);

watch(() => props.open, (val) => {
  if (val && props.proxy) {
    // Edit: credentials stay blank; stored values are never rendered.
    form.value = {
      id: props.proxy.id,
      type: props.proxy.type || 'socks5',
      host: props.proxy.host || '',
      port: props.proxy.port || 1080,
      username: '',
      password: '',
      is_active: props.proxy.is_active !== false,
    };
    hasAuth.value = props.proxy.has_auth === true;
    clearCredentials.value = false;
  } else if (val) {
    form.value = { id: null, type: 'socks5', host: '', port: 1080, username: '', password: '', is_active: true };
    hasAuth.value = false;
    clearCredentials.value = false;
  }
});

function handleCancel() {
  emit('update:open', false);
}

async function handleOk() {
  if (!form.value) return;
  const typedUser = form.value.username !== '';
  const typedPass = form.value.password !== '';
  if (typedUser !== typedPass) {
    message.error(t('proxies.form.authPairRequired'));
    return;
  }
  loading.value = true;
  try {
    if (form.value.id) {
      const payload = {
        type: form.value.type,
        host: form.value.host,
        port: form.value.port,
        is_active: form.value.is_active,
      };
      if (clearCredentials.value) {
        payload.username = null;
        payload.password = null;
      } else if (typedUser && typedPass) {
        payload.username = form.value.username;
        payload.password = form.value.password;
      }
      // Otherwise credentials are omitted and the server keeps them.
      const updated = await proxiesStore.update(form.value.id, payload);
      emit('save', updated);
    } else {
      const payload = {
        type: form.value.type,
        host: form.value.host,
        port: form.value.port,
        is_active: form.value.is_active,
      };
      if (typedUser && typedPass) {
        payload.username = form.value.username;
        payload.password = form.value.password;
      }
      const created = await proxiesStore.create(payload);
      emit('save', created);
    }
    emit('update:open', false);
  } catch (err) {
    message.error(err.message || t('proxies.saveError'));
  } finally {
    loading.value = false;
  }
}
</script>
