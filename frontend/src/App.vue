<template>
  <div v-if="isPublicRoute" class="full-page">
    <router-view />
  </div>
  <div v-else class="layout" :data-interface="interfaceMode">
    <header class="mobile-header">
      <button class="hamburger-btn" @click="sidebarOpen = !sidebarOpen" :aria-expanded="sidebarOpen">
        <i class="fa-solid fa-bars"></i>
      </button>
      <div class="mobile-header-right">
        <button class="lang-btn" @click="setLocale(locale === 'zh' ? 'en' : 'zh')">
          {{ locale === 'zh' ? 'EN' : '中文' }}
        </button>
        <div class="mobile-header-brand">
          <img src="/logo.png" alt="Bemby" class="mobile-logo-img" />
          <span class="mobile-brand-name">BEMBY</span>
          <span class="mobile-version">v{{ APP_VERSION }}</span>
        </div>
      </div>
    </header>

    <div v-if="sidebarOpen" class="sidebar-backdrop" @click="sidebarOpen = false" />

    <nav class="sidebar" :class="{ 'is-open': sidebarOpen }">
      <div class="sidebar-title">
        <div class="sidebar-brand">
          <img src="/logo.png" alt="Bemby" class="sidebar-logo" />
          <div class="sidebar-brand-text">
            <span class="sidebar-name">BEMBY</span>
            <span class="sidebar-version">v{{ runningVersion ?? APP_VERSION }}</span>
            <span
              v-if="updateAvailable"
              class="update-dot"
              :title="t('nav.updateAvailable')"
            ></span>
          </div>
        </div>
      </div>
      <a class="nav-link" href="#" :class="{ active: currentView === 'accounts' }" @click.prevent="setView('accounts')"><i class="fa-solid fa-users"></i>{{ t('nav.accounts') }}</a>
      <a class="nav-link" href="#" :class="{ active: currentView === 'messenger' }" @click.prevent="setView('messenger')"><i class="fa-brands fa-telegram"></i>{{ t('nav.messenger') }}</a>
      <a class="nav-link" href="#" :class="{ active: currentView === 'jobs' }" @click.prevent="setView('jobs')"><i class="fa-solid fa-robot"></i>{{ t('nav.jobs') }}</a>
      <a v-if="scheduleSeparatePage" class="nav-link" href="#" :class="{ active: currentView === 'schedule' }" @click.prevent="setView('schedule')"><i class="fa-solid fa-calendar-days"></i>{{ t('nav.schedule') }}</a>
      <div class="nav-section">{{ t('nav.sectionAdvanced') }}</div>
      <a class="nav-link" href="#" :class="{ active: currentView === 'templates' }" @click.prevent="setView('templates')"><i class="fa-solid fa-layer-group"></i>{{ t('nav.templates') }}</a>
      <a class="nav-link" href="#" :class="{ active: currentView === 'warehouse' }" @click.prevent="setView('warehouse')"><i class="fa-solid fa-database"></i>{{ t('nav.warehouse') }}</a>
      <a class="nav-link" href="#" :class="{ active: currentView === 'logs' }" @click.prevent="setView('logs')"><i class="fa-solid fa-scroll"></i>{{ t('nav.logs') }}</a>
      <a class="nav-link" href="#" :class="{ active: currentView === 'settings' }" @click.prevent="setView('settings')"><i class="fa-solid fa-gear"></i>{{ t('nav.settings') }}</a>
      <a class="nav-link" href="#" :class="{ active: currentView === 'help' }" @click.prevent="setView('help')"><i class="fa-solid fa-circle-question"></i>{{ t('nav.help') }}</a>
      <div class="sidebar-footer">
        <div class="interface-switcher" role="group" :aria-label="t('jobs.modeLabel')">
          <button
            class="interface-btn" :class="{ 'is-active': interfaceMode === 'classic' }"
            :aria-pressed="interfaceMode === 'classic'" @click="setInterfaceMode('classic')"
          >{{ t('jobs.modeClassic') }}</button>
          <button
            class="interface-btn" :class="{ 'is-active': interfaceMode === 'workbench' }"
            :aria-pressed="interfaceMode === 'workbench'" @click="setInterfaceMode('workbench')"
          >{{ t('jobs.modeWorkbench') }}</button>
        </div>
        <div class="lang-switcher">
          <button class="lang-btn" @click="setLocale(locale === 'zh' ? 'en' : 'zh')">
            {{ locale === 'zh' ? 'EN' : '中文' }}
          </button>
        </div>
        <button class="logout-btn" @click="logout"><i class="fa-solid fa-right-from-bracket"></i> {{ t('nav.logout') }}</button>
      </div>
    </nav>

    <main class="main" :class="{ 'main-flush': currentView === 'messenger' }">
      <component :is="currentComponent" />
    </main>
  </div>

  <!-- Forced password change when default password is detected -->
  <div v-if="showForceChangePassword" class="force-pwd-overlay">
    <div class="force-pwd-card">
      <h2 class="force-pwd-title">{{ t('forcePwd.title') }}</h2>
      <p class="force-pwd-subtitle">{{ t('forcePwd.subtitle') }}</p>
      <div v-if="forcePwdError" class="error-msg">{{ forcePwdError }}</div>
      <div class="form-group">
        <label class="form-label">{{ t('forcePwd.newPassword') }}</label>
        <input v-model="forcePwdNew" type="password" class="form-input" autocomplete="new-password" />
      </div>
      <div class="form-group">
        <label class="form-label">{{ t('forcePwd.confirmPassword') }}</label>
        <input v-model="forcePwdConfirm" type="password" class="form-input" autocomplete="new-password" @keyup.enter="submitForcePwdChange" />
      </div>
      <button class="btn btn-primary" style="width:100%;justify-content:center" :disabled="forcePwdSaving" @click="submitForcePwdChange">
        {{ forcePwdSaving ? t('common.saving') : t('forcePwd.submit') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, h, onMounted, onUnmounted, ref, watch, type Component } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { version } from '../package.json';
const APP_VERSION = version + (import.meta.env.DEV ? '-dev' : '');
import { t, locale, setLocale } from './i18n';
import { authApi, requirePasswordChangeSignal, updatesApi } from './api/client';
import { useInterfaceMode, syncInterfaceMode } from './composables/useInterfaceMode';
import {
  loadSchedulePageSetting,
  scheduleSeparatePage,
} from './composables/schedulePage';

type ViewName = 'accounts' | 'messenger' | 'jobs' | 'schedule' | 'templates' | 'warehouse' | 'settings' | 'logs' | 'help';

const LAST_VIEW_KEY = 'bemby:lastView';
const VALID_VIEWS: ViewName[] = ['accounts', 'messenger', 'jobs', 'schedule', 'templates', 'warehouse', 'settings', 'logs', 'help'];

function lazyView(loader: () => Promise<{ default: Component }>) {
  return defineAsyncComponent({
    loader,
    errorComponent: {
      render: () => h('div', { class: 'error-msg', role: 'alert' }, [
        h('span', t('common.loadFailed')),
        h('button', {
          class: 'btn btn-ghost btn-icon',
          title: t('accountWorkflow.refresh'),
          onClick: () => window.location.reload(),
        }, [h('i', { class: 'fa-solid fa-arrows-rotate' })]),
      ]),
    },
    onError(error, _retry, fail) {
      const chunkFailure = /fetch dynamically imported module|importing a module script failed|loading chunk|error loading dynamically imported/i.test(error.message);
      if (chunkFailure) {
        try {
          const key = 'bemby:chunkReloadAt';
          if (Date.now() - Number(sessionStorage.getItem(key) || '0') > 60_000) {
            sessionStorage.setItem(key, String(Date.now()));
            window.location.reload();
            return;
          }
        } catch { /* Storage may be unavailable; show the explicit reload control. */ }
      }
      fail();
    },
  });
}

const viewComponents: Record<ViewName, Component> = {
  accounts: lazyView(() => import('./views/AccountsView.vue')),
  messenger: lazyView(() => import('./views/MessengerView.vue')),
  jobs: lazyView(() => import('./views/JobsView.vue')),
  schedule: lazyView(() => import('./views/ScheduleView.vue')),
  templates: lazyView(() => import('./views/TemplatesView.vue')),
  warehouse: lazyView(() => import('./views/DataWarehouseView.vue')),
  settings: lazyView(() => import('./views/SettingsView.vue')),
  logs: lazyView(() => import('./views/LogsView.vue')),
  help: lazyView(() => import('./views/HelpView.vue')),
};

const savedView = localStorage.getItem(LAST_VIEW_KEY) as ViewName;
const currentView = ref<ViewName>(VALID_VIEWS.includes(savedView) ? savedView : 'accounts');
const currentComponent = computed(() =>
  viewComponents[
    currentView.value === 'schedule' && !scheduleSeparatePage.value ? 'jobs' : currentView.value
  ],
);
loadSchedulePageSetting();

function setView(view: ViewName) {
  currentView.value = view;
  localStorage.setItem(LAST_VIEW_KEY, view);
  sidebarOpen.value = false;
}

const route = useRoute();
const router = useRouter();

const isPublicRoute = computed(() => route.meta.public === true);
const sidebarOpen = ref(false);

// The running build, straight from the backend, so the sidebar reports the image
// that is actually up rather than the version this bundle was compiled from.
const runningVersion = ref<string | null>(null);
const updateAvailable = ref(false);

onMounted(async () => {
  try {
    const status = await updatesApi.get();
    runningVersion.value = status.version;
    updateAvailable.value = status.updateAvailable;
  } catch {
    // Signed out, or the API is not reachable yet -- keep the compiled-in version
  }
});

const { interfaceMode, setInterfaceMode } = useInterfaceMode();
onMounted(() => window.addEventListener('storage', syncInterfaceMode));
onUnmounted(() => window.removeEventListener('storage', syncInterfaceMode));

function logout() {
  localStorage.removeItem('token');
  localStorage.removeItem('bemby:requirePasswordChange');
  router.push('/login');
}

const FORCE_PWD_KEY = 'bemby:requirePasswordChange';
const showForceChangePassword = ref(
  localStorage.getItem(FORCE_PWD_KEY) === '1' || requirePasswordChangeSignal.value,
);

// Show modal whenever the signal fires (e.g. fresh login or 403 from backend)
watch(requirePasswordChangeSignal, (val) => {
  if (val) showForceChangePassword.value = true;
});
const forcePwdNew = ref('');
const forcePwdConfirm = ref('');
const forcePwdError = ref('');
const forcePwdSaving = ref(false);

async function submitForcePwdChange() {
  forcePwdError.value = '';
  if (!forcePwdNew.value) {
    forcePwdError.value = t('forcePwd.required');
    return;
  }
  if (forcePwdNew.value !== forcePwdConfirm.value) {
    forcePwdError.value = t('forcePwd.mismatch');
    return;
  }
  if (forcePwdNew.value === 'changeme') {
    forcePwdError.value = t('forcePwd.sameAsDefault');
    return;
  }
  forcePwdSaving.value = true;
  try {
    const { token } = await authApi.changeCredentials('changeme', undefined, forcePwdNew.value);
    if (token) localStorage.setItem('token', token);
    localStorage.removeItem(FORCE_PWD_KEY);
    requirePasswordChangeSignal.value = false;
    showForceChangePassword.value = false;
  } catch (err: any) {
    forcePwdError.value = err.response?.data?.error ?? t('forcePwd.failed');
  } finally {
    forcePwdSaving.value = false;
  }
}
</script>

<style scoped>
.force-pwd-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.8);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}

.force-pwd-card {
  background: var(--bg-card, #1e1e2e);
  border-radius: 8px;
  padding: 2rem;
  width: 100%;
  max-width: 400px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}

.force-pwd-title {
  margin: 0 0 0.5rem;
  color: var(--text-primary, #fff);
  font-size: 1.25rem;
}

.force-pwd-subtitle {
  color: var(--text-secondary, #aaa);
  margin: 0 0 1.5rem;
  font-size: 0.9rem;
}

/* A newer build is published. A dot rather than a word: it has to sit inside the
   brand block without pushing the version around. */
.interface-switcher {
  display: flex;
  gap: 2px;
  margin-bottom: 8px;
  padding: 2px;
  border: 1px solid var(--border, #2c2c3e);
  border-radius: 6px;
}

.interface-btn {
  flex: 1;
  min-width: 0;
  padding: 4px 6px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary, #aaa);
  font-size: 12px;
  cursor: pointer;
}

.interface-btn.is-active {
  background: var(--bg-hover, rgba(255, 255, 255, 0.08));
  color: var(--text-primary, #fff);
}

.update-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-left: 5px;
  border-radius: 50%;
  background: #e63946;
  vertical-align: middle;
}
</style>
