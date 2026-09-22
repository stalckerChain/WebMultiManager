<template>
  <a-form layout="vertical">
    <a-form-item :label="t('profiles.modal.email')">
      <a-input v-model:value="model.email" />
    </a-form-item>
    <a-form-item :label="t('profiles.modal.emailPassword')">
      <a-input-password v-model:value="model.email_password" :visibilityToggle="true" placeholder="••••••" />
      <div class="mt-1 flex items-center gap-2 text-xs">
        <a-tag v-if="presence.has_email_password && !cleared.email_password" color="blue">set</a-tag>
        <a-tag v-if="cleared.email_password" color="orange">will be cleared</a-tag>
        <a-button v-if="presence.has_email_password && !cleared.email_password" size="small" type="link" @click="$emit('clear-secret', 'email_password')">Clear</a-button>
        <a-button v-if="cleared.email_password" size="small" type="link" @click="$emit('undo-clear-secret', 'email_password')">Undo</a-button>
      </div>
    </a-form-item>

    <a-divider>{{ t('profiles.modal.twitterUsername') }}</a-divider>
    <div class="grid grid-cols-2 gap-3">
      <a-form-item :label="t('profiles.modal.twitterUsername')">
        <a-input v-model:value="model.twitter_username" />
      </a-form-item>
      <a-form-item :label="t('profiles.modal.twitterEmail')">
        <a-input v-model:value="model.twitter_email" />
      </a-form-item>
    </div>
    <div class="grid grid-cols-2 gap-3">
      <a-form-item :label="t('profiles.modal.twitterPassword')">
        <a-input-password v-model:value="model.twitter_password" :visibilityToggle="true" placeholder="••••••" />
        <div class="mt-1 flex items-center gap-2 text-xs">
          <a-tag v-if="presence.has_twitter_password && !cleared.twitter_password" color="blue">set</a-tag>
          <a-tag v-if="cleared.twitter_password" color="orange">will be cleared</a-tag>
          <a-button v-if="presence.has_twitter_password && !cleared.twitter_password" size="small" type="link" @click="$emit('clear-secret', 'twitter_password')">Clear</a-button>
          <a-button v-if="cleared.twitter_password" size="small" type="link" @click="$emit('undo-clear-secret', 'twitter_password')">Undo</a-button>
        </div>
      </a-form-item>
      <a-form-item :label="t('profiles.modal.twitterAuthToken')">
        <a-input-password v-model:value="model.twitter_auth_token" :visibilityToggle="true" placeholder="••••••" />
        <div class="mt-1 flex items-center gap-2 text-xs">
          <a-tag v-if="presence.has_twitter_auth_token && !cleared.twitter_auth_token" color="blue">set</a-tag>
          <a-tag v-if="cleared.twitter_auth_token" color="orange">will be cleared</a-tag>
          <a-button v-if="presence.has_twitter_auth_token && !cleared.twitter_auth_token" size="small" type="link" @click="$emit('clear-secret', 'twitter_auth_token')">Clear</a-button>
          <a-button v-if="cleared.twitter_auth_token" size="small" type="link" @click="$emit('undo-clear-secret', 'twitter_auth_token')">Undo</a-button>
        </div>
      </a-form-item>
    </div>

    <a-divider>Discord</a-divider>
    <div class="grid grid-cols-2 gap-3">
      <a-form-item :label="t('profiles.modal.discordUsername')">
        <a-input v-model:value="model.discord_username" />
      </a-form-item>
      <a-form-item :label="t('profiles.modal.discordEmail')">
        <a-input v-model:value="model.discord_email" />
      </a-form-item>
    </div>
    <div class="grid grid-cols-2 gap-3">
      <a-form-item :label="t('profiles.modal.discordPassword')">
        <a-input-password v-model:value="model.discord_password" :visibilityToggle="true" placeholder="••••••" />
        <div class="mt-1 flex items-center gap-2 text-xs">
          <a-tag v-if="presence.has_discord_password && !cleared.discord_password" color="blue">set</a-tag>
          <a-tag v-if="cleared.discord_password" color="orange">will be cleared</a-tag>
          <a-button v-if="presence.has_discord_password && !cleared.discord_password" size="small" type="link" @click="$emit('clear-secret', 'discord_password')">Clear</a-button>
          <a-button v-if="cleared.discord_password" size="small" type="link" @click="$emit('undo-clear-secret', 'discord_password')">Undo</a-button>
        </div>
      </a-form-item>
      <a-form-item :label="t('profiles.modal.discordToken')">
        <a-input-password v-model:value="model.discord_token" :visibilityToggle="true" placeholder="••••••" />
        <div class="mt-1 flex items-center gap-2 text-xs">
          <a-tag v-if="presence.has_discord_token && !cleared.discord_token" color="blue">set</a-tag>
          <a-tag v-if="cleared.discord_token" color="orange">will be cleared</a-tag>
          <a-button v-if="presence.has_discord_token && !cleared.discord_token" size="small" type="link" @click="$emit('clear-secret', 'discord_token')">Clear</a-button>
          <a-button v-if="cleared.discord_token" size="small" type="link" @click="$emit('undo-clear-secret', 'discord_token')">Undo</a-button>
        </div>
      </a-form-item>
    </div>
  </a-form>
</template>

<script setup>
import { useTranslation } from 'i18next-vue';

const { t } = useTranslation();

const props = defineProps({
  model: { type: Object, required: true },
  // Presence flags from the public DTO (has_* booleans). Secret inputs stay
  // blank on edit: saving a blank input retains the stored value, an
  // explicit clear sends null.
  presence: { type: Object, default: () => ({}) },
  cleared: { type: Object, default: () => ({}) },
});

defineEmits(['clear-secret', 'undo-clear-secret']);
</script>
