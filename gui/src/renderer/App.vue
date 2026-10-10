<template>
  <a-config-provider :theme="antTheme">
    <div class="h-screen flex flex-col">
      <Layout>
        <router-view />
      </Layout>
    </div>
  </a-config-provider>
</template>

<script setup>
import { computed, onMounted } from 'vue';
import { theme } from 'ant-design-vue';
import { useTranslation } from 'i18next-vue';
import Layout from './components/Layout.vue';
import { useAppStore } from './stores/app.js';
import { useTheme } from './composables/useTheme.js';

const { t } = useTranslation();
const appStore = useAppStore();
const { initTheme } = useTheme();

const antTheme = computed(() => ({
  algorithm: appStore.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
}));

onMounted(async () => {
  initTheme();
});
</script>
