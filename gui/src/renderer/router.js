import { createRouter, createWebHashHistory } from 'vue-router';
import Profiles from './views/Profiles.vue';
import Settings from './views/Settings.vue';
import Login from './views/Login.vue';
import NotAvailable from './views/NotAvailable.vue';
import BrowserStream from './views/BrowserStream.vue';
import Proxies from './views/Proxies.vue';
import Extensions from './views/Extensions.vue';
import Projects from './views/Projects.vue';
import OperatorProjects from './views/OperatorProjects.vue';
import AdminUsers from './views/AdminUsers.vue';
import Schedules from './views/Schedules.vue';
import { useAppStore } from './stores/app.js';

// Deferred screens: extension catalogue management and automation are
// separate later tasks. The proxy catalogue (WMM-20260926-02) is served by
// the versioned control-plane API; legacy proxy views calling the old
// runtime endpoints stay unmounted.
const routes = [
  { path: '/', redirect: '/profiles' },
  { path: '/login', name: 'login', component: Login, meta: { public: true } },
  { path: '/profiles', name: 'profiles', component: Profiles },
  { path: '/profiles/:profileId/browser', name: 'browser-stream', component: BrowserStream, props: true },
  { path: '/proxies', name: 'proxies', component: Proxies },
  { path: '/extensions', name: 'extensions', component: Extensions },
  // Trusted automation catalogue (WMM-20260929-01): read-only public list
  // plus an admin-only allowlist manager. Legacy automation execution
  // screens below stay unavailable.
  { path: '/projects', name: 'projects', component: Projects },
  { path: '/operator/projects', name: 'operator-projects', component: OperatorProjects, meta: { admin: true } },
  { path: '/admin/users', name: 'admin-users', component: AdminUsers, meta: { admin: true } },
  { path: '/settings', name: 'settings', component: Settings },
  { path: '/automation/matrix', name: 'automation-matrix', component: NotAvailable, meta: { unavailable: true } },
  { path: '/automation/runs', name: 'automation-runs', component: NotAvailable, meta: { unavailable: true } },
  { path: '/automation/history', name: 'automation-history', component: NotAvailable, meta: { unavailable: true } },
  // WMM-20261007-02: scheduler CRUD UI on the public v1 API. Own schedules
  // for any authenticated user (API authorizes per-user); no admin meta.
  { path: '/automation/scheduler', name: 'automation-scheduler', component: Schedules },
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
  // Admin-only views rely on API authorization; navigation only hides them.
  if (to.meta.admin && appStore.user.role !== 'admin') {
    return '/projects';
  }
  return true;
});

export default router;
