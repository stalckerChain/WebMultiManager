<template>
  <div class="h-full min-h-0 flex items-center justify-center">
    <a-result status="info" :title="t('common.notAvailableYet')" :sub-title="t('common.notAvailableHint')">
      <template #extra>
        <a-button type="primary" @click="$router.replace('/profiles')">
          {{ t('nav.profiles') }}
        </a-button>
      </template>
    </a-result>
  </div>
</template>

<script setup>
import { useTranslation } from 'i18next-vue';

const { t } = useTranslation();
</script>
