<template>
  <a-form layout="vertical">
    <a-form-item :label="t('profiles.modal.walletEvmAddress')">
      <a-input v-model:value="model.wallet_evm_address">
        <template #suffix>
          <a-tooltip title="Copy">
            <copy-outlined @click="copy(model.wallet_evm_address)" />
          </a-tooltip>
        </template>
      </a-input>
    </a-form-item>
    <a-form-item :label="t('profiles.modal.walletSolAddress')">
      <a-input v-model:value="model.wallet_sol_address">
        <template #suffix>
          <a-tooltip title="Copy">
            <copy-outlined @click="copy(model.wallet_sol_address)" />
          </a-tooltip>
        </template>
      </a-input>
    </a-form-item>
    <a-form-item :label="t('profiles.modal.walletPassword')">
      <a-input-password v-model:value="model.wallet_password" :visibilityToggle="true" placeholder="••••••" />
      <div class="mt-1 flex items-center gap-2 text-xs">
        <a-tag v-if="presence.has_wallet_password && !cleared.wallet_password" color="blue">set</a-tag>
        <a-tag v-if="cleared.wallet_password" color="orange">will be cleared</a-tag>
        <a-button v-if="presence.has_wallet_password && !cleared.wallet_password" size="small" type="link" @click="$emit('clear-secret', 'wallet_password')">Clear</a-button>
        <a-button v-if="cleared.wallet_password" size="small" type="link" @click="$emit('undo-clear-secret', 'wallet_password')">Undo</a-button>
      </div>
    </a-form-item>
  </a-form>
</template>

<script setup>
import { CopyOutlined } from '@ant-design/icons-vue';
import { message } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';

const { t } = useTranslation();

const props = defineProps({
  model: { type: Object, required: true },
  presence: { type: Object, default: () => ({}) },
  cleared: { type: Object, default: () => ({}) },
});

defineEmits(['clear-secret', 'undo-clear-secret']);

function copy(text) {
  if (text) {
    navigator.clipboard.writeText(text);
    message.success('Copied');
  }
}
</script>
