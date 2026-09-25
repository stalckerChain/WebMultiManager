import { createRouter, createWebHashHistory } from 'vue-router';
import Profiles from './views/Profiles.vue';
import Settings from './views/Settings.vue';
import Login from './views/Login.vue';
import NotAvailable from './views/NotAvailable.vue';
import BrowserStream from './views/BrowserStream.vue';
import { useAppStore } from './stores/app.js';

// Deferred screens (WMM-20260922-02 P2): proxy catalogue management,
// extension catalogue management and automation are separate later tasks.
// Their legacy views are not mounted for the web user: the routes below
// render a neutral "not available yet" screen instead of calling legacy
// runtime endpoints that the control plane does not publish.
const routes = [
  { path: '/', redirect: '/profiles' },
  { path: '/login', name: 'login', component: Login, meta: { public: true } },
  { path: '/profiles', name: 'profiles', component: Profiles },
  { path: '/profiles/:profileId/browser', name: 'browser-stream', component: BrowserStream, props: true },
  { path: '/proxies', name: 'proxies', component: NotAvailable, meta: { unavailable: true } },
  { path: '/extensions', name: 'extensions', component: NotAvailable, meta: { unavailable: true } },
  { path: '/settings', name: 'settings', component: Settings },
  { path: '/automation/matrix', name: 'automation-matrix', component: NotAvailable, meta: { unavailable: true } },
  { path: '/automation/runs', name: 'automation-runs', component: NotAvailable, meta: { unavailable: true } },
  { path: '/automation/history', name: 'automation-history', component: NotAvailable, meta: { unavailable: true } },
  { path: '/automation/scheduler', name: 'automation-scheduler', component: NotAvailable, meta: { unavailable: true } },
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
