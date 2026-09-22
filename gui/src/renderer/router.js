import { createRouter, createWebHashHistory } from 'vue-router';
import Profiles from './views/Profiles.vue';
import Proxies from './views/Proxies.vue';
import Extensions from './views/Extensions.vue';
import Settings from './views/Settings.vue';
import Login from './views/Login.vue';
import AutomationMatrix from './views/AutomationMatrix.vue';
import AutomationRuns from './views/AutomationRuns.vue';
import AutomationHistory from './views/AutomationHistory.vue';
import AutomationScheduler from './views/AutomationScheduler.vue';
import { useAppStore } from './stores/app.js';

const routes = [
  { path: '/', redirect: '/profiles' },
  { path: '/login', name: 'login', component: Login, meta: { public: true } },
  { path: '/profiles', name: 'profiles', component: Profiles },
  { path: '/proxies', name: 'proxies', component: Proxies },
  { path: '/extensions', name: 'extensions', component: Extensions },
  { path: '/settings', name: 'settings', component: Settings },
  { path: '/automation/matrix', name: 'automation-matrix', component: AutomationMatrix },
  { path: '/automation/runs', name: 'automation-runs', component: AutomationRuns },
  { path: '/automation/history', name: 'automation-history', component: AutomationHistory },
  { path: '/automation/scheduler', name: 'automation-scheduler', component: AutomationScheduler },
];

const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

// Session gate (WMM-20260922-02 P1): profile and other session views render
// only after the control-plane session exists. The session is restored once
// via GET /api/v1/auth/me before the first protected navigation.
router.beforeEach(async (to) => {
  const appStore = useAppStore();
  if (!appStore.initialized) {
    try {
      await appStore.init();
    } catch {
      // init never rejects (restore swallows transport errors), but stay
      // fail-closed if that contract ever changes.
    }
  }
  if (to.meta.public) {
    if (to.path === '/login' && appStore.user) return '/profiles';
    return true;
  }
  if (!appStore.user) {
    return { path: '/login', query: { redirect: to.fullPath } };
  }
  return true;
});

export default router;
