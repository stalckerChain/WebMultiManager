<template>
  <div>
    <h1 class="text-xl font-bold mb-6">{{ t('settings.title') }}</h1>

    <a-card :title="t('settings.server')" class="mb-4 max-w-lg">
      <a-descriptions :column="1" bordered size="small">
        <a-descriptions-item :label="t('settings.port')">
          <span class="font-mono">{{ appStore.port }}</span>
        </a-descriptions-item>
      </a-descriptions>
    </a-card>

    <a-card :title="t('settings.theme')" class="mb-4 max-w-lg">
      <a-radio-group v-model:value="theme" button-style="solid" @change="handleThemeChange">
        <a-radio-button value="dark">{{ t('settings.themes.dark') }}</a-radio-button>
        <a-radio-button value="light">{{ t('settings.themes.light') }}</a-radio-button>
        <a-radio-button value="system">{{ t('settings.themes.system') }}</a-radio-button>
      </a-radio-group>
    </a-card>

    <a-card :title="t('settings.language')" class="mb-4 max-w-lg">
      <a-radio-group v-model:value="language" button-style="solid" @change="handleLanguageChange">
        <a-radio-button value="en">English</a-radio-button>
        <a-radio-button value="ru">Русский</a-radio-button>
        <a-radio-button value="zh">中文</a-radio-button>
      </a-radio-group>
    </a-card>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useAppStore } from '../stores/app.js';

const { t } = useTranslation();
const appStore = useAppStore();

const theme = ref(appStore.theme);
const language = ref(appStore.language);

function handleThemeChange() {
  appStore.setTheme(theme.value);
}

function handleLanguageChange() {
  appStore.setLanguage(language.value);
}
</script>