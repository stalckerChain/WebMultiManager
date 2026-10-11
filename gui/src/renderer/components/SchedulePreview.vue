<template>
  <div class="mt-2">
    <div class="text-xs text-gray-500 mb-1">{{ t('schedules.preview') }}</div>
    <div v-if="loading" class="text-xs text-gray-400">{{ t('schedules.previewLoading') }}</div>
    <div v-else-if="error" class="text-xs text-red-500">{{ error }}</div>
    <div v-else-if="!preview || !preview.length" class="text-xs text-gray-400">{{ t('schedules.previewEmpty') }}</div>
    <ul v-else class="text-xs list-disc pl-4">
      <li v-for="iso in preview" :key="iso">{{ formatFire(iso) }}</li>
    </ul>
  </div>
</template>
<script setup>
import { useTranslation } from 'i18next-vue';

const { t } = useTranslation();
defineProps({
  preview: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
});

// Local wall-clock rendering of the fire instant: the user thinks in their
// schedule timezone, so the preview list shows local time + zone offset.
function formatFire(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return iso;
  }
}
</script>
