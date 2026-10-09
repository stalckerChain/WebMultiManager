<template>
  <div class="h-full min-h-0 flex items-center justify-center">
    <a-result status="info" :title="t('legacyFreeze.banner')" :sub-title="t('legacyFreeze.hint')">
      <template #extra>
        <a-button type="primary" @click="$router.replace('/automation/scheduler')">
          {{ t('nav.scheduler') }}
        </a-button>
        <a-button @click="$router.replace('/projects')">
          {{ t('nav.projects') }}
        </a-button>
      </template>
    </a-result>
  </div>
</template>

<script setup>
import { useTranslation } from 'i18next-vue';

const { t } = useTranslation();
</script>
