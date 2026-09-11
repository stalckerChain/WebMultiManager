<template>
  <div>
    <h1 class="text-xl font-bold mb-6">{{ t('settings.title') }}</h1>

    <a-card :title="t('settings.server')" class="mb-4 max-w-lg">
      <a-descriptions :column="1" bordered size="small">
        <a-descriptions-item :label="t('settings.port')">
          <span class="font-mono">{{ appStore.port }}</span>
        </a-descriptions-item>
        <a-descriptions-item :label="t('settings.token')">
          <div class="flex items-center gap-2">
            <span class="font-mono select-all">{{ showToken ? appStore.token : '••••••••' }}</span>
            <a-button size="small" type="text" @click="showToken = !showToken">
              <EyeInvisibleOutlined v-if="showToken" />
              <EyeOutlined v-else />
            </a-button>
            <a-button size="small" type="text" @click="copyToken">Copy</a-button>
            <a-button size="small" type="primary" danger :loading="regeneratingToken" @click="confirmRegenerateToken">
              {{ t('settings.regenerateToken') }}
            </a-button>
          </div>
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

    <a-card :title="t('settings.automation')" class="mb-4 max-w-lg">
      <a-form layout="vertical">
        <a-form-item :label="t('settings.stAuto0Path')">
          <div class="flex gap-2">
            <a-input v-model:value="automation.stAuto0Path" :placeholder="t('settings.stAuto0PathPlaceholder')" class="flex-1" />
          </div>
        </a-form-item>
        <a-form-item :label="t('settings.pythonPath')">
          <div class="flex gap-2">
            <a-input v-model:value="automation.pythonPath" :placeholder="t('settings.pythonPathPlaceholder')" class="flex-1" />
          </div>
        </a-form-item>
        <a-form-item :label="t('settings.parallelLimit')" :help="t('settings.parallelLimitHelp')">
          <a-input-number v-model:value="automation.parallelLimit" :min="1" :max="20" class="w-full" />
        </a-form-item>
        <a-form-item v-if="automation.availableProjects && automation.availableProjects.length > 0" :label="t('settings.availableProjects')">
          <div class="flex flex-wrap gap-1 mb-2">
            <a-tag v-for="proj in automation.availableProjects" :key="proj">{{ proj }}</a-tag>
          </div>
        </a-form-item>
        <a-form-item v-if="projectList.length > 0" :label="t('settings.projectList')">
          <div class="border rounded max-h-64 overflow-y-auto">
            <div
              v-for="proj in projectList"
              :key="proj.name"
              class="flex items-center justify-between px-3 py-2 border-b last:border-b-0 hover:bg-gray-50 dark:hover:bg-gray-800"
            >
              <div class="flex items-center gap-2">
                <a-checkbox :checked="proj.is_active === 1" @change="toggleProjectActive(proj)">
                  {{ proj.display_name || proj.name }}
                </a-checkbox>
                <a-tag v-if="proj.is_active === 1" color="green" size="small">active</a-tag>
                <a-tag v-else color="default" size="small">inactive</a-tag>
              </div>
              <a-button type="text" danger size="small" @click="confirmDeleteProject(proj)">
                <DeleteOutlined />
              </a-button>
            </div>
          </div>
        </a-form-item>
        <div class="flex gap-2">
          <a-button type="primary" :loading="savingAutomation" @click="saveAutomationSettings">
            {{ t('settings.saveAutomation') }}
          </a-button>
          <a-button :loading="syncingProjects" @click="handleSyncProjects">
            {{ t('settings.syncProjects') }}
          </a-button>
        </div>
      </a-form>
    </a-card>

    <a-modal v-model:open="deleteProjectOpen" :title="t('settings.deleteProjectConfirmTitle')"
      :message="t('confirmDelete.warning')" :loading="deleteProjectLoading"
      @confirm="handleConfirmDeleteProject" />
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue';
import { EyeOutlined, EyeInvisibleOutlined, DeleteOutlined } from '@ant-design/icons-vue';
import { useTranslation } from 'i18next-vue';
import { useAppStore } from '../stores/app.js';
import { useAutomationStore } from '../stores/automation.js';
import client from '../api/client.js';
import { message, Modal } from 'ant-design-vue';
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.vue';

const { t } = useTranslation();
const appStore = useAppStore();

const showToken = ref(false);
const theme = ref(appStore.theme);
const language = ref(appStore.language);

const automation = ref({
  stAuto0Path: '',
  pythonPath: '',
  parallelLimit: 2,
  availableProjects: [],
});
const savingAutomation = ref(false);
const syncingProjects = ref(false);
const projectList = ref([]);

const deleteProjectOpen = ref(false);
const pendingDeleteProject = ref(null);
const deleteProjectLoading = ref(false);

function handleThemeChange() {
  appStore.setTheme(theme.value);
}

function handleLanguageChange() {
  appStore.setLanguage(language.value);
}

function copyToken() {
  navigator.clipboard.writeText(appStore.token);
}

const regeneratingToken = ref(false);

function confirmRegenerateToken() {
  Modal.confirm({
    title: t('settings.regenerateTokenConfirmTitle'),
    content: t('settings.regenerateTokenConfirm'),
    okText: t('common.confirm'),
    cancelText: t('common.cancel'),
    okButtonProps: { danger: true },
    onOk: () => regenerateToken(),
  });
}

async function regenerateToken() {
  regeneratingToken.value = true;
  try {
    const { data } = await client.post('/api/settings/api-token/regenerate');
    appStore.applyToken(data.token);
    message.success(t('settings.regenerateTokenSuccess'));
  } catch (err) {
    message.error(err.message || t('common.error'));
  } finally {
    regeneratingToken.value = false;
  }
}

async function fetchAutomation() {
  try {
    const { data } = await client.get('/api/settings/automation');
    automation.value = data;
  } catch {
  }
}

async function saveAutomationSettings() {
  savingAutomation.value = true;
  try {
    await client.put('/api/settings/automation', {
      stAuto0Path: automation.value.stAuto0Path,
      pythonPath: automation.value.pythonPath,
      parallelLimit: automation.value.parallelLimit,
    });
    message.success(t('settings.automationSaved'));
  } catch (err) {
    message.error(err.message);
  } finally {
    savingAutomation.value = false;
  }
}

async function handleSyncProjects() {
  syncingProjects.value = true;
  try {
    const autoStore = useAutomationStore();
    const result = await autoStore.syncProjects();
    message.success(t('settings.syncProjectsResult', { added: result.added || 0, removed: result.removed || 0 }));
    await fetchAutomation();
    await fetchProjectList();
  } catch (err) {
    message.error(err.message || t('common.error'));
  } finally {
    syncingProjects.value = false;
  }
}

async function fetchProjectList() {
  try {
    const autoStore = useAutomationStore();
    projectList.value = await autoStore.fetchProjects();
  } catch {
    projectList.value = [];
  }
}

async function toggleProjectActive(proj) {
  try {
    const autoStore = useAutomationStore();
    const newActive = proj.is_active === 1 ? 0 : 1;
    await autoStore.updateProject(proj.name, { is_active: newActive });
    proj.is_active = newActive;
    message.success(t('settings.projectUpdated'));
  } catch (err) {
    message.error(err.message || t('common.error'));
  }
}

function confirmDeleteProject(proj) {
  pendingDeleteProject.value = proj;
  deleteProjectOpen.value = true;
}

async function handleConfirmDeleteProject() {
  const target = pendingDeleteProject.value;
  if (!target) return;
  deleteProjectLoading.value = true;
  try {
    const autoStore = useAutomationStore();
    await autoStore.deleteProject(target.name);
    await fetchProjectList();
    deleteProjectOpen.value = false;
    message.success(t('settings.projectDeleted'));
  } catch (err) {
    message.error(err.message || t('common.error'));
    deleteProjectOpen.value = false;
  } finally {
    deleteProjectLoading.value = false;
    pendingDeleteProject.value = null;
  }
}

onMounted(() => {
  fetchAutomation();
  fetchProjectList();
});
</script>