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
          <p class="text-xs text-slate-500 mb-3">Fingerprint is generated server-side on create; changing the platform regenerates it on save.</p>
          <a-form-item :label="t('profiles.modal.timezone')" required>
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
              <a-select-option v-for="p in profilesStore.proxyRefs" :key="p.id" :value="p.id">
                {{ p.type }}://{{ p.host }}{{ p.location ? ` - ${p.location}` : '' }} ({{ getAccountsCount(p.id) }})
              </a-select-option>
            </a-select>
          </a-form-item>
        </a-form>
      </a-tab-pane>

      <a-tab-pane key="accounts" :tab="t('profiles.modal.accounts')">
        <AccountsTab :model="form" :presence="secretPresence" :cleared="secretCleared" @clear-secret="markSecretCleared" @undo-clear-secret="undoSecretCleared" />
      </a-tab-pane>

      <a-tab-pane key="wallets" :tab="t('profiles.modal.wallets')">
        <WalletsTab :model="form" :presence="secretPresence" :cleared="secretCleared" @clear-secret="markSecretCleared" @undo-clear-secret="undoSecretCleared" />
      </a-tab-pane>

      <a-tab-pane key="advanced" :tab="`${t('profiles.modal.advanced')}${form.extensions.length ? ' (' + form.extensions.length + ')' : ''}`">
        <a-form layout="vertical">
          <a-form-item :label="t('profiles.modal.extensions')">
            <template #extra>
              <span class="text-xs text-slate-400">Check extensions to load in this profile's browser</span>
            </template>
            <div v-if="extensionsLoading" class="text-sm text-slate-400">Loading...</div>
            <div v-else-if="allExtensions.length === 0" class="text-sm text-slate-400">No extensions available.</div>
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
import { useProfilesStore } from '../stores/profiles.js';
import AccountsTab from '../components/AccountsTab.vue';
import WalletsTab from '../components/WalletsTab.vue';

const { t } = useTranslation();
const profilesStore = useProfilesStore();

const props = defineProps({
  open: Boolean,
  profile: Object,
});

const emit = defineEmits(['update:open', 'save']);

const activeTab = ref('basic');
const allExtensions = ref([]);
const extensionsLoading = ref(false);

const SECRET_FIELDS = [
  'email_password',
  'twitter_password',
  'twitter_auth_token',
  'discord_password',
  'discord_token',
  'wallet_password',
];

// Presence flags come from the public DTO (has_* booleans, never values).
const secretPresence = computed(() => {
  const out = {};
  if (props.profile) {
    for (const field of SECRET_FIELDS) {
      const flag = `has_${field}`;
      if (props.profile[flag]) out[flag] = true;
    }
  }
  return out;
});

// Fields the user explicitly chose to clear: saved as null, never as ''.
const secretCleared = reactive({});

function markSecretCleared(field) {
  secretCleared[field] = true;
  form[field] = null;
}

function undoSecretCleared(field) {
  delete secretCleared[field];
  form[field] = '';
}

// Typing a new value cancels a pending clear for that field.
watch(
  () => SECRET_FIELDS.map((f) => form[f]),
  (values) => {
    values.forEach((value, idx) => {
      if (typeof value === 'string' && value.length > 0) {
        delete secretCleared[SECRET_FIELDS[idx]];
      }
    });
  }
);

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
});

async function fetchExtensions() {
  extensionsLoading.value = true;
  try {
    allExtensions.value = await profilesStore.fetchExtensions();
  } catch {
    allExtensions.value = [];
  } finally {
    extensionsLoading.value = false;
  }
}

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    fetchExtensions();
    if (profilesStore.proxyRefs.length === 0) {
      profilesStore.fetchProxies();
    }
    if (profilesStore.profiles.length === 0) {
      profilesStore.fetchAll();
    }
  }
});

watch(() => props.profile, (p) => {
  for (const key of Object.keys(secretCleared)) delete secretCleared[key];
  if (p) {
    Object.assign(form, {
      name: p.name,
      tags: tryParse(p.tags),
      platform: p.platform,
      proxy_id: p.proxy_id,
      extensions: tryParse(p.extensions),
      notes: p.notes || '',
      user_agent: p.user_agent || '',
      screen_resolution: p.screen_resolution || '',
      timezone: p.timezone || '',
      email: p.email || '',
      email_password: '',
      twitter_username: p.twitter_username || '',
      twitter_password: '',
      twitter_auth_token: '',
      twitter_email: p.twitter_email || '',
      discord_username: p.discord_username || '',
      discord_password: '',
      discord_token: '',
      discord_email: p.discord_email || '',
      wallet_evm_address: p.wallet_evm_address || '',
      wallet_sol_address: p.wallet_sol_address || '',
      wallet_password: '',
    });
  } else {
    Object.assign(form, {
      name: '', tags: [], platform: 'windows', proxy_id: null,
      extensions: [], notes: '', user_agent: '', screen_resolution: '',
      timezone: '',
      email: '', email_password: '',
      twitter_username: '', twitter_password: '', twitter_auth_token: '', twitter_email: '',
      discord_username: '', discord_password: '', discord_token: '', discord_email: '',
      wallet_evm_address: '', wallet_sol_address: '', wallet_password: '',
    });
  }
}, { immediate: true });

function tryParse(value) {
  if (Array.isArray(value)) return [...value];
  if (value === null || value === undefined) return [];
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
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
  // Read-only display fields: never sent. The server owns fingerprint and
  // profile paths; platform changes trigger server-side regeneration.
  delete payload.user_agent;
  delete payload.screen_resolution;
  // Secret semantics: blank retains (omit), explicit clear sends null.
  for (const field of SECRET_FIELDS) {
    if (secretCleared[field]) {
      payload[field] = null;
    } else if (payload[field] === '' || payload[field] === undefined) {
      delete payload[field];
    }
  }
  emit('save', payload);
}
</script>
