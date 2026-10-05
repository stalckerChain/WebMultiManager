<template>
  <div class="h-full min-h-0 flex items-center justify-center">
    <a-card :title="t('auth.loginTitle')" class="w-full max-w-sm">
      <a-form layout="vertical" :model="form" @finish="handleLogin">
        <a-form-item :label="t('auth.login')" name="login" required>
          <a-input v-model:value="form.login" autocomplete="username" />
        </a-form-item>
        <a-form-item :label="t('auth.password')" name="password" required>
          <a-input-password v-model:value="form.password" autocomplete="current-password" />
        </a-form-item>
        <a-alert v-if="error" type="error" show-icon :message="error" class="mb-3" />
        <a-button type="primary" html-type="submit" block :loading="loading">
          {{ t('auth.loginButton') }}
        </a-button>
      </a-form>
    </a-card>
  </div>
</template>

<script setup>
import { reactive, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { useAppStore } from '../stores/app.js';

const { t } = useTranslation();
const router = useRouter();
const route = useRoute();
const appStore = useAppStore();

const form = reactive({ login: '', password: '' });
const loading = ref(false);
const error = ref('');

async function handleLogin() {
  if (!form.login || !form.password) {
    error.value = t('auth.required');
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    await appStore.login(form.login, form.password);
    const target = typeof route.query.redirect === 'string' ? route.query.redirect : '/profiles';
    await router.replace(target.startsWith('/') ? target : '/profiles');
  } catch (err) {
    error.value = err.message || t('auth.failed');
  } finally {
    loading.value = false;
  }
}
</script>
