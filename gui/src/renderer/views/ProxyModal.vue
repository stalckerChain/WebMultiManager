<template>
  <a-modal :open="open" :title="proxy ? t('proxies.edit') : t('proxies.add')" @ok="handleOk" @cancel="handleCancel"
    :confirm-loading="loading" :width="480">
    <a-form layout="vertical" v-if="form">
      <div v-if="proxy" class="flex items-center gap-3 mb-4">
        <a-badge :status="form.is_active ? 'success' : 'error'"
          :text="form.is_active ? t('proxies.active') : t('proxies.inactive')" />
        <a-tag v-if="form.hasAuth" color="blue">{{ t('proxies.hasAuth') }}</a-tag>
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
          <a-input v-model:value="form.username" :placeholder="proxy && form.hasAuth ? t('proxies.form.keepPlaceholder') : ''" />
        </a-form-item>
        <a-form-item :label="t('proxies.form.password')">
          <a-input-password v-model:value="form.password" :placeholder="proxy && form.hasAuth ? t('proxies.form.keepPlaceholder') : ''" />
        </a-form-item>
      </div>
      <a-form-item v-if="proxy && form.hasAuth">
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
import { blankEditForm, buildCreatePayload, buildUpdatePayload } from '../utils/proxy-form.js';

const props = defineProps({
  open: Boolean,
  proxy: { type: Object, default: null },
});

const emit = defineEmits(['update:open', 'save']);

const { t } = useTranslation();
const proxiesStore = useProxiesStore();

const loading = ref(false);
const form = ref(null);
const clearCredentials = ref(false);

watch(() => props.open, (val) => {
  // Prefilled only from the owner API response; stored credentials stay
  // blank in the inputs (see blankEditForm) and are never rendered.
  if (val) {
    form.value = blankEditForm(props.proxy);
    clearCredentials.value = false;
  }
});

function handleCancel() {
  emit('update:open', false);
}

async function handleOk() {
  if (!form.value) return;
  loading.value = true;
  try {
    if (form.value.id) {
      const updated = await proxiesStore.update(
        form.value.id,
        buildUpdatePayload(form.value, { clearCredentials: clearCredentials.value }),
      );
      emit('save', updated);
    } else {
      const created = await proxiesStore.create(buildCreatePayload(form.value));
      emit('save', created);
    }
    emit('update:open', false);
  } catch (err) {
    if (err && err.code === 'AUTH_PAIR_REQUIRED') {
      message.error(t('proxies.form.authPairRequired'));
    } else {
      message.error(err.message || t('proxies.saveError'));
    }
  } finally {
    loading.value = false;
  }
}
</script>
