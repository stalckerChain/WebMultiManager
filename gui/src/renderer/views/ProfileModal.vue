<template>
  <a-modal :open="open" :title="modalTitle" width="600px"
    @cancel="handleCancel" @ok="handleOk">
    <a-tabs v-model:activeKey="activeTab">
      <a-tab-pane key="basic" :tab="t('profiles.modal.basic')">
        <a-form layout="vertical">
          <a-form-item :label="t('profiles.modal.name')">
            <a-input v-model:value="form.name" />
          </a-form-item>
          <a-form-item :label="t('profiles.modal.tags')">
            <a-select v-model:value="form.tags" mode="tags" />
          </a-form-item>
          <a-form-item :label="t('profiles.modal.platform')">
            <a-radio-group v-model:value="form.platform">
              <a-radio-button value="windows">Windows</a-radio-button>
              <a-radio-button value="macos">macOS</a-radio-button>
              <a-radio-button value="linux">Linux</a-radio-button>
            </a-radio-group>
          </a-form-item>
          <a-button type="dashed" block @click="generateFingerprint">
            {{ t('profiles.modal.generate') }}
          </a-button>
          <a-form-item :label="t('profiles.modal.timezone')" required>
            <template #extra>
              <span v-if="!form.timezone && !profile" class="text-xs text-orange-400">
                Timezone is required. Select from proxy or enter manually.
              </span>
            </template>
            <div class="flex gap-2">
              <a-select
                v-model:value="form.timezone"
                show-search
                placeholder="Search timezone..."
                :filter-option="filterTimezone"
                style="flex: 1"
              >
                <a-select-option v-for="tz in timezones" :key="tz" :value="tz">
                  {{ tz }}
                </a-select-option>
              </a-select>
              <a-button
                v-if="form.proxy_id"
                :loading="timezoneLoading"
                @click="setTimezoneFromProxy"
                title="Set timezone based on proxy IP"
              >
                From Proxy
              </a-button>
            </div>
          </a-form-item>
          <a-form-item :label="t('profiles.modal.profilePath')">
            <a-input v-model:value="form.profile_path" :placeholder="t('profiles.modal.profilePathPlaceholder')" />
            <template #extra>
              <span class="text-xs text-gray-400">{{ t('profiles.modal.profilePathHint') }}</span>
            </template>
          </a-form-item>
          <a-divider />
          <div class="grid grid-cols-2 gap-3">
            <a-form-item label="User-Agent">
              <a-textarea v-model:value="form.user_agent" :rows="2" disabled />
            </a-form-item>
            <a-form-item :label="t('profiles.modal.platform')">
              <a-input v-model:value="form.screen_resolution" disabled />
            </a-form-item>
          </div>
        </a-form>
      </a-tab-pane>

      <a-tab-pane key="proxy" :tab="t('profiles.modal.proxy')">
        <a-form layout="vertical">
          <a-form-item :label="t('profiles.modal.selectProxy')">
            <a-select v-model:value="form.proxy_id" :placeholder="t('profiles.modal.noProxy')" allow-clear>
              <a-select-option v-for="p in proxiesStore.proxies" :key="p.id" :value="p.id">
                {{ p.type }}://{{ p.host }}{{ p.location ? ` - ${p.location}` : '' }} ({{ getAccountsCount(p.id) }})
              </a-select-option>
            </a-select>
          </a-form-item>
        </a-form>
      </a-tab-pane>

      <a-tab-pane key="accounts" :tab="t('profiles.modal.accounts')">
        <AccountsTab :model="form" />
      </a-tab-pane>

      <a-tab-pane key="wallets" :tab="t('profiles.modal.wallets')">
        <WalletsTab :model="form" />
      </a-tab-pane>

      <a-tab-pane key="advanced" :tab="`${t('profiles.modal.advanced')}${form.extensions.length ? ' (' + form.extensions.length + ')' : ''}`">
        <a-form layout="vertical">
          <a-form-item :label="t('profiles.modal.extensions')">
            <template #extra>
              <span class="text-xs text-slate-400">Check extensions to load in this profile's browser</span>
            </template>
            <div v-if="extensionsLoading" class="text-sm text-slate-400">Loading...</div>
            <div v-else-if="allExtensions.length === 0" class="text-sm text-slate-400">No extensions available. Add them in Extensions manager.</div>
            <a-checkbox-group v-else v-model:value="form.extensions">
              <div class="flex flex-col gap-2">
                <div v-for="ext in allExtensions" :key="ext.id" class="flex items-center gap-2">
                  <a-checkbox :value="ext.id" :disabled="!ext.enabled" />
                  <span class="text-sm" :class="{ 'text-slate-500': !ext.enabled }">
                    {{ ext.name }}
                    <span class="text-xs text-slate-500">v{{ ext.version }}</span>
                    <span v-if="!ext.enabled" class="text-xs text-yellow-500">(disabled)</span>
                  </span>
                </div>
              </div>
            </a-checkbox-group>
          </a-form-item>
          <a-form-item :label="t('profiles.modal.notes')">
            <a-textarea v-model:value="form.notes" :rows="4" />
          </a-form-item>
        </a-form>
      </a-tab-pane>
    </a-tabs>
  </a-modal>
</template>

<script setup>
import { ref, watch, reactive, computed } from 'vue';
import { useTranslation } from 'i18next-vue';
import { message } from 'ant-design-vue';
import { useProxiesStore } from '../stores/proxies.js';
import { useProfilesStore } from '../stores/profiles.js';
import client from '../api/client.js';
import AccountsTab from '../components/AccountsTab.vue';
import WalletsTab from '../components/WalletsTab.vue';

const { t } = useTranslation();
const proxiesStore = useProxiesStore();
const profilesStore = useProfilesStore();

const props = defineProps({
  open: Boolean,
  profile: Object,
});

const emit = defineEmits(['update:open', 'save']);

const activeTab = ref('basic');
const allExtensions = ref([]);
const extensionsLoading = ref(false);
const timezoneLoading = ref(false);

const modalTitle = computed(() => {
  if (!props.profile) return t('profiles.create');
  const name = (form.name || '').trim();
  return name ? t('profiles.editProfileTitle', { name }) : t('profiles.editProfile');
});

const timezones = [
  'UTC',
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'America/Sao_Paulo', 'America/Argentina/Buenos_Aires',
  'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Moscow', 'Europe/Istanbul',
  'Asia/Dubai', 'Asia/Kolkata', 'Asia/Bangkok', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Seoul',
  'Asia/Bishkek', 'Asia/Almaty',
  'Australia/Sydney', 'Pacific/Auckland',
  'Africa/Cairo', 'Africa/Lagos', 'Africa/Johannesburg',
];

function filterTimezone(input, option) {
  return option.value.toLowerCase().includes(input.toLowerCase());
}

function getAccountsCount(proxyId) {
  return profilesStore.profiles.filter(p => p.proxy_id === proxyId).length;
}

const form = reactive({
  name: '',
  tags: [],
  platform: 'windows',
  proxy_id: null,
  extensions: [],
  notes: '',
  user_agent: '',
  screen_resolution: '',
  fingerprint_seed: '',
  hardware_cores: null,
  hardware_memory: null,
  fingerprint_platform: '',
  timezone: '',
  email: '',
  email_password: '',
  twitter_username: '',
  twitter_password: '',
  twitter_auth_token: '',
  twitter_email: '',
  discord_username: '',
  discord_password: '',
  discord_token: '',
  discord_email: '',
  wallet_evm_address: '',
  wallet_sol_address: '',
  wallet_password: '',
  profile_path: '',
});

async function fetchExtensions() {
  extensionsLoading.value = true;
  try {
    const { data } = await client.get('/api/extensions');
    allExtensions.value = data;
  } catch {
    allExtensions.value = [];
  } finally {
    extensionsLoading.value = false;
  }
}

async function setTimezoneFromProxy() {
  if (!form.proxy_id) return;
  timezoneLoading.value = true;
  try {
    const { data } = await client.get(`/api/proxies/${form.proxy_id}/timezone`);
    form.timezone = data.timezone;
  } catch (err) {
    console.warn('Failed to get timezone from proxy:', err.message || err);
  } finally {
    timezoneLoading.value = false;
  }
}

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    fetchExtensions();
    if (proxiesStore.proxies.length === 0) {
      proxiesStore.fetchAll();
    }
    if (profilesStore.profiles.length === 0) {
      profilesStore.fetchAll();
    }
  }
});

const fingerprintGenerated = ref(false);

watch(() => form.platform, () => {
  fingerprintGenerated.value = false;
});

watch(() => props.profile, (p) => {
  fingerprintGenerated.value = false;
  if (p) {
    Object.assign(form, {
      name: p.name,
      tags: tryParse(p.tags),
      platform: p.platform,
      proxy_id: p.proxy_id,
      extensions: tryParse(p.extensions),
      notes: p.notes || '',
      user_agent: p.user_agent,
      screen_resolution: p.screen_resolution,
      fingerprint_seed: p.fingerprint_seed,
      hardware_cores: p.hardware_cores,
      hardware_memory: p.hardware_memory,
      fingerprint_platform: p.platform,
      timezone: p.timezone || '',
      email: p.email || '',
      email_password: p.email_password || '',
      twitter_username: p.twitter_username || '',
      twitter_password: p.twitter_password || '',
      twitter_auth_token: p.twitter_auth_token || '',
      twitter_email: p.twitter_email || '',
      discord_username: p.discord_username || '',
      discord_password: p.discord_password || '',
      discord_token: p.discord_token || '',
      discord_email: p.discord_email || '',
      wallet_evm_address: p.wallet_evm_address || '',
      wallet_sol_address: p.wallet_sol_address || '',
      wallet_password: p.wallet_password || '',
      profile_path: p.profile_path || '',
    });
  } else {
    Object.assign(form, {
      name: '', tags: [], platform: 'windows', proxy_id: null,
      extensions: [], notes: '', user_agent: '', screen_resolution: '',
      fingerprint_seed: '', hardware_cores: null, hardware_memory: null, fingerprint_platform: '',
      timezone: '',
      email: '', email_password: '',
      twitter_username: '', twitter_password: '', twitter_auth_token: '', twitter_email: '',
      discord_username: '', discord_password: '', discord_token: '', discord_email: '',
      wallet_evm_address: '', wallet_sol_address: '', wallet_password: '',
      profile_path: '',
    });
  }
}, { immediate: true });

watch(() => form.proxy_id, async (newProxyId, oldProxyId) => {
  if (newProxyId && newProxyId !== oldProxyId) {
    await setTimezoneFromProxy();
  }
});

function tryParse(json) {
  try { return JSON.parse(json); } catch { return []; }
}

async function generateFingerprint() {
  const { data } = await client.post('/api/fingerprint/generate', {
    platform: form.platform,
  });
  form.fingerprint_seed = data.fingerprint_seed;
  form.user_agent = data.user_agent;
  form.screen_resolution = data.screen_resolution;
  form.hardware_cores = data.hardware_cores;
  form.hardware_memory = data.hardware_memory;
  form.fingerprint_platform = data.platform;
  fingerprintGenerated.value = true;
}

function handleCancel() {
  emit('update:open', false);
}

function handleOk() {
  if (!form.timezone) {
    message.error(t('profiles.modal.timezoneRequired'));
    return;
  }
  const payload = { ...form };
  if (!fingerprintGenerated.value) {
    delete payload.fingerprint_seed;
    delete payload.user_agent;
    delete payload.screen_resolution;
    delete payload.hardware_cores;
    delete payload.hardware_memory;
    delete payload.fingerprint_platform;
  }
  emit('save', payload);
}
</script>
