<template>
  <div
    class="api-stats-layout h-full min-h-0 overflow-y-auto"
    :class="[
      isDarkMode ? 'gradient-bg-dark' : 'gradient-bg',
      { 'is-query-page': isQueryContext, 'is-pricing-page': currentTab === 'pricing' }
    ]"
  >
    <!-- 顶栏 + Tab 吸顶：教程等内容较长时保持可切换 -->
    <div class="api-stats-sticky-header sticky top-0 z-40 p-2 sm:p-3 md:p-4">
      <div class="api-stats-header-inner">
        <!-- 顶部导航 -->
        <div
          class="api-stats-topbar glass-strong mb-2 rounded-2xl p-2.5 shadow-xl sm:mb-3 sm:rounded-2xl sm:p-3 md:p-4"
        >
          <div class="flex flex-col items-center justify-between gap-2 sm:gap-3 md:flex-row">
            <LogoTitle
              class="api-stats-brand"
              :loading="oemLoading"
              :logo-src="oemSettings.siteIconData || oemSettings.siteIcon"
              preview-title
              :title="oemSettings.siteName"
            />
            <div class="api-stats-actions flex items-center gap-2">
              <div class="flex items-center">
                <ThemeToggle mode="dropdown" />
              </div>

              <div
                v-if="oemSettings.ldapEnabled || oemSettings.showAdminButton !== false"
                class="h-8 w-px bg-gradient-to-b from-transparent via-gray-300 to-transparent opacity-50 dark:via-gray-600"
              />

              <router-link
                v-if="oemSettings.ldapEnabled"
                class="user-login-button flex items-center gap-2 whitespace-nowrap rounded-xl px-3 py-1.5 text-white transition-all duration-300"
                to="/user-login"
              >
                <i class="i-lucide-user text-sm md:text-base" />
                <span class="text-sm font-semibold tracking-wide md:text-sm">用户登录</span>
              </router-link>
              <router-link
                v-if="oemSettings.showAdminButton !== false"
                class="admin-button-refined flex items-center gap-2 whitespace-nowrap rounded-xl px-3 py-1.5 transition-all duration-300"
                to="/dashboard"
              >
                <i class="i-lucide-shield text-sm md:text-base" />
                <span class="text-sm font-semibold tracking-wide md:text-sm">管理后台</span>
              </router-link>
            </div>
          </div>
        </div>

        <!-- Tab 切换（路由） -->
        <div class="api-stats-navigation flex justify-center">
          <div
            class="inline-flex w-full max-w-2xl flex-wrap justify-center gap-1 rounded-full border border-white/20 bg-white/10 p-1 shadow-lg backdrop-blur-xl sm:w-auto sm:flex-nowrap"
          >
            <router-link
              v-for="tab in tabs"
              :key="tab.key"
              :aria-haspopup="tab.key === 'quota' || tab.key === 'recharge' ? 'dialog' : undefined"
              :class="['tab-pill-button', { active: currentTab === tab.key }]"
              :to="{ name: tab.name, query: route.query }"
            >
              <i :class="[tab.icon, 'mr-1 md:mr-2']" />
              <span class="text-sm md:text-base">{{ tab.label }}</span>
            </router-link>
          </div>
        </div>
      </div>
    </div>

    <!-- 子路由内容 -->
    <div class="api-stats-page-content relative z-[1] px-2 pb-2 sm:px-3 sm:pb-3 md:px-4 md:pb-4">
      <StatsTab v-if="isQueryContext" />
      <router-view v-else />
    </div>

    <AppDialog
      :closable="!transactionBusy"
      :close-on-mask="!transactionBusy"
      :icon="transactionDialog === 'quota' ? 'i-lucide-ticket' : 'i-lucide-wallet'"
      :model-value="!!transactionDialog"
      :size="transactionDialog === 'quota' ? 'lg' : 'xl'"
      :title="transactionDialog === 'quota' ? '额度卡兑换' : '充值'"
      @update:model-value="onTransactionVisibility"
    >
      <div ref="transactionContent" class="transaction-dialog-content">
        <p v-if="multiKeyMode" class="transaction-key-required">
          兑换和充值需要先查询单个 API Key，请返回统计切换为单 Key 查询。
        </p>
        <p
          v-else-if="transactionDialog === 'recharge' && statsData?.isExpired"
          class="transaction-key-required"
        >
          {{
            statsData?.selfRenewal?.enabled
              ? '当前 API Key 已过期。余额充值仅增加预付费额度、不会延长有效期；请先在统计页或用户中心自助续期、切换至“额度卡”兑换时间卡，或联系管理员延期。'
              : '当前 API Key 已过期。余额充值仅增加预付费额度、不会延长有效期；请切换至“额度卡”兑换时间卡，或联系管理员延期。'
          }}
        </p>
        <router-view v-else v-slot="{ Component }">
          <component :is="Component" :embedded="true" @busy-change="setTransactionBusy" />
        </router-view>
      </div>
      <template #footer>
        <span v-if="transactionBusy" aria-live="polite" class="transaction-status"
          >正在提交，请稍候...</span
        >
        <button
          class="btn btn-secondary ml-auto"
          :disabled="transactionBusy"
          type="button"
          @click="closeTransactionDialog"
        >
          返回统计
        </button>
      </template>
    </AppDialog>

    <!-- API Stats 通知弹框 -->
    <ModalTransition>
      <div
        v-if="showNotice"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
        @click.self="dismissNotice"
      >
        <div
          class="modal-panel w-full max-w-md rounded-2xl bg-white p-4 shadow-2xl dark:bg-gray-800"
          @click.stop
        >
          <div class="mb-3 flex items-center gap-2">
            <div
              class="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 text-white"
            >
              <i class="i-lucide-bell" />
            </div>
            <h3 class="text-lg font-semibold text-gray-900 dark:text-gray-100">
              {{ oemSettings.apiStatsNotice?.title || '通知' }}
            </h3>
          </div>
          <p
            class="mb-3 whitespace-pre-wrap text-sm leading-relaxed text-gray-600 dark:text-gray-300"
          >
            {{ oemSettings.apiStatsNotice?.content }}
          </p>
          <label class="mb-3 flex cursor-pointer items-center gap-2">
            <input
              v-model="dontShowAgain"
              class="h-4 w-4 rounded border-gray-300 text-blue-500 focus:ring-blue-500"
              type="checkbox"
            />
            <span class="text-sm text-gray-600 dark:text-gray-400">本次会话不再显示</span>
          </label>
          <button
            class="w-full rounded-xl bg-gradient-to-r from-blue-500 to-cyan-500 px-4 py-2.5 font-medium text-white transition-all hover:from-blue-600 hover:to-cyan-600"
            @click="dismissNotice"
          >
            知道了
          </button>
        </div>
      </div>
    </ModalTransition>
  </div>
</template>

<script setup>
import { ref, onMounted, onUnmounted, watch, computed, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useApiStatsStore } from '@/stores/api_stats'
import { useThemeStore } from '@/stores/theme'
import LogoTitle from '@/components/common/logo_title.vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import ThemeToggle from '@/components/common/theme_toggle.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import StatsTab from './api_stats/stats_tab.vue'

const route = useRoute()
const router = useRouter()
const apiStatsStore = useApiStatsStore()
const themeStore = useThemeStore()

const tabs = [
  { key: 'stats', name: 'ApiStatsQuery', label: '统计查询', icon: 'i-lucide-chart-line' },
  { key: 'quota', name: 'ApiStatsQuota', label: '额度卡', icon: 'i-lucide-ticket' },
  { key: 'recharge', name: 'ApiStatsRecharge', label: '充值', icon: 'i-lucide-wallet' },
  { key: 'pricing', name: 'ApiStatsPricing', label: '模型价格', icon: 'i-lucide-tags' },
  { key: 'tutorial', name: 'ApiStatsTutorial', label: '使用教程', icon: 'i-lucide-graduation-cap' }
]

const currentTab = computed(() => route.meta.tab || 'stats')
const transactionDialog = computed(() =>
  ['quota', 'recharge'].includes(currentTab.value) ? currentTab.value : null
)
const isQueryContext = computed(() => currentTab.value === 'stats' || !!transactionDialog.value)
const transactionBusy = ref(false)
const transactionContent = ref(null)
let transactionReturnFocus
let transactionOriginPosition = null
const setTransactionBusy = (busy) => {
  transactionBusy.value = busy
}
const closeTransactionDialog = () => {
  if (transactionBusy.value) return
  const query = { ...route.query }
  if (apiId.value) query.apiId = apiId.value
  const position = window.history.state?.position
  if (
    transactionOriginPosition !== null &&
    Number.isFinite(position) &&
    position > transactionOriginPosition
  ) {
    router.go(transactionOriginPosition - position)
  } else {
    router.replace({ name: 'ApiStatsQuery', query })
  }
}
const onTransactionVisibility = (visible) => {
  if (!visible) closeTransactionDialog()
}
watch(
  transactionDialog,
  async (dialog, previousDialog) => {
    transactionBusy.value = false
    if (dialog) {
      if (!previousDialog) {
        const state = window.history.state
        transactionOriginPosition =
          typeof state?.back === 'string' &&
          state.back.startsWith('/api-stats/stats') &&
          Number.isFinite(state.position)
            ? state.position - 1
            : null
      }
      transactionReturnFocus = document.activeElement
      await nextTick()
      transactionContent.value?.closest('[role="dialog"]').querySelector('button')?.focus()
    } else {
      transactionOriginPosition = null
      transactionReturnFocus?.focus()
    }
  },
  { immediate: true }
)
const isDarkMode = computed(() => themeStore.isDarkMode)

const { apiKey, apiId, oemLoading, oemSettings, multiKeyMode, statsData } =
  storeToRefs(apiStatsStore)
const { queryStats, loadStatsWithApiId, loadOemSettings, loadServiceRates, loadApiKeyFromStorage } =
  apiStatsStore

const showNotice = ref(false)
const dontShowAgain = ref(false)
const NOTICE_STORAGE_KEY = 'apiStatsNoticeRead'

const dismissNotice = () => {
  showNotice.value = false
  if (dontShowAgain.value) {
    sessionStorage.setItem(NOTICE_STORAGE_KEY, '1')
  }
}

const checkNotice = () => {
  const notice = oemSettings.value?.apiStatsNotice
  if (notice?.enabled && notice?.content && !sessionStorage.getItem(NOTICE_STORAGE_KEY)) {
    showNotice.value = true
  }
}

const handleKeyDown = (event) => {
  if (event.defaultPrevented || themeStore.settingsOpen) return
  if (showNotice.value && event.key === 'Escape') {
    event.preventDefault()
    dismissNotice()
    return
  }
  if (transactionDialog.value) {
    if (event.key === 'Tab' && !event.target.closest('.cute-dropdown__panel')) {
      const controls = [
        ...transactionContent.value
          .closest('[role="dialog"]')
          .querySelectorAll(
            'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'
          )
      ].filter((element) => element.getClientRects().length)
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (event.shiftKey && event.target === first) {
        event.preventDefault()
        last.focus()
      }
      if (!event.shiftKey && event.target === last) {
        event.preventDefault()
        first.focus()
      }
    }
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    if (apiKey.value.trim()) {
      queryStats()
    }
    event.preventDefault()
  }
}

onMounted(async () => {
  themeStore.initTheme()

  await Promise.all([loadOemSettings(), loadServiceRates()])
  checkNotice()

  const urlApiId = route.query.apiId
  const urlApiKey = route.query.apiKey

  if (
    urlApiId &&
    urlApiId.match(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i)
  ) {
    apiId.value = urlApiId
    const savedApiKey = loadApiKeyFromStorage()
    if (savedApiKey) {
      apiKey.value = savedApiKey
    }
    loadStatsWithApiId()
  } else if (urlApiKey && urlApiKey.length > 10) {
    apiKey.value = urlApiKey
  } else {
    const savedApiKey = loadApiKeyFromStorage()
    if (savedApiKey && savedApiKey.length > 10) {
      apiKey.value = savedApiKey
      queryStats()
    }
  }

  document.addEventListener('keydown', handleKeyDown)
})

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeyDown)
})

watch(apiKey, (newValue) => {
  if (!newValue) {
    apiStatsStore.clearData()
  }
})
</script>

<style scoped>
@media (min-width: 768px) {
  .api-stats-layout.is-pricing-page {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .is-pricing-page .api-stats-sticky-header {
    flex-shrink: 0;
  }
  .is-pricing-page .api-stats-page-content {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }
}
.transaction-key-required {
  font-size: 14px;
  color: var(--text-secondary);
  padding: 20px 0;
}
.transaction-status {
  font-size: 14px;
  color: var(--text-secondary);
}
.transaction-dialog-content {
  min-width: 0;
}
.api-stats-header-inner {
  display: contents;
}
.api-stats-layout {
  --query-content-width: 1360px;
}
.api-stats-layout .api-stats-sticky-header {
  padding: 0;
  border-bottom: 1px solid var(--border-color);
  background: var(--glass-strong-color);
}
.api-stats-layout .api-stats-header-inner {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  grid-template-areas: 'brand nav actions';
  align-items: center;
  gap: 12px;
  width: 100%;
  max-width: var(--query-content-width);
  margin-inline: auto;
  padding: 9px 12px;
}
.api-stats-layout .api-stats-topbar,
.api-stats-layout .api-stats-topbar > div {
  display: contents;
}
.api-stats-layout .api-stats-brand {
  grid-area: brand;
  min-width: 0;
  gap: 9px;
}
.api-stats-layout .api-stats-brand :deep(> div:first-child) {
  width: 32px;
  height: 32px;
}
.api-stats-layout .api-stats-brand :deep(> div:first-child img) {
  width: 26px;
  height: 26px;
}
.api-stats-layout .api-stats-brand :deep(> div:nth-child(2)) {
  min-height: 32px;
  flex: 1;
}
.api-stats-layout .api-stats-brand :deep(.header-title) {
  max-width: 100%;
  font-size: 16px;
  margin: 0;
}
.api-stats-layout .api-stats-brand :deep(.title-preview-trigger) {
  white-space: nowrap;
}
.api-stats-layout .api-stats-actions {
  grid-area: actions;
}
.api-stats-layout .api-stats-navigation {
  grid-area: nav;
  min-width: 0;
}
.api-stats-layout .api-stats-navigation > div {
  box-shadow: none;
  border: 0;
  padding: 3px;
}
.api-stats-layout .tab-pill-button {
  padding: 6px 9px;
}
.api-stats-layout .api-stats-page-content {
  width: 100%;
  max-width: var(--query-content-width);
  margin-inline: auto;
  padding: 12px;
}
@media (max-width: 1099px) {
  .api-stats-layout .api-stats-header-inner {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: 'brand actions' 'nav nav';
    gap: 8px;
  }
  .api-stats-layout .api-stats-navigation {
    justify-content: flex-start;
  }
  .api-stats-layout .api-stats-navigation > div {
    width: 100%;
    max-width: none;
    justify-content: flex-start;
  }
}
@media (max-width: 639px) {
  .api-stats-layout .api-stats-header-inner {
    padding: 8px;
  }
  .api-stats-layout .api-stats-brand :deep(.header-title) {
    font-size: 14px;
  }
  .api-stats-layout .api-stats-brand :deep(> div:first-child) {
    width: 24px;
    height: 24px;
  }
  .api-stats-layout .api-stats-brand :deep(> div:first-child img) {
    width: 20px;
    height: 20px;
  }
  .api-stats-layout .api-stats-actions {
    gap: 5px;
  }
  .api-stats-layout .api-stats-actions > div.h-8 {
    display: none;
  }
  .api-stats-layout .api-stats-page-content {
    padding: 8px;
  }
  .api-stats-layout .tab-pill-button {
    padding: 5px 7px;
  }
}

/* 吸顶区域：毛玻璃底，避免正文滚过时透出；与页面渐变同色系 */
.api-stats-sticky-header {
  background: color-mix(in srgb, var(--bg-gradient-start) 82%, transparent);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
}

.gradient-bg {
  background: linear-gradient(
    135deg,
    var(--bg-gradient-start) 0%,
    var(--bg-gradient-mid) 50%,
    var(--bg-gradient-end) 100%
  );
  background-attachment: fixed;
  min-height: 100vh;
  position: relative;
}

.gradient-bg-dark {
  background: linear-gradient(
    135deg,
    var(--bg-gradient-start) 0%,
    var(--bg-gradient-mid) 50%,
    var(--bg-gradient-end) 100%
  );
  background-attachment: fixed;
  min-height: 100vh;
  position: relative;
}

.gradient-bg::before {
  content: '';
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background:
    radial-gradient(circle at 20% 80%, rgba(var(--accent-rgb), 0.2) 0%, transparent 50%),
    radial-gradient(circle at 80% 20%, rgba(var(--primary-rgb), 0.2) 0%, transparent 50%),
    radial-gradient(circle at 40% 40%, rgba(var(--secondary-rgb), 0.1) 0%, transparent 50%);
  pointer-events: none;
  z-index: 0;
}

.gradient-bg-dark::before {
  content: '';
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background:
    radial-gradient(circle at 20% 80%, rgba(var(--accent-rgb), 0.1) 0%, transparent 50%),
    radial-gradient(circle at 80% 20%, rgba(var(--primary-rgb), 0.1) 0%, transparent 50%),
    radial-gradient(circle at 40% 40%, rgba(var(--secondary-rgb), 0.1) 0%, transparent 50%);
  pointer-events: none;
  z-index: 0;
}

.glass-strong,
:deep(.glass-strong) {
  background: var(--glass-strong-color);
  backdrop-filter: blur(25px);
  border: 1px solid var(--border-color);
  box-shadow:
    0 25px 50px -12px rgba(0, 0, 0, 0.25),
    0 0 0 1px rgba(255, 255, 255, 0.05),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
  position: relative;
  z-index: 1;
}

.dark .glass-strong,
.dark :deep(.glass-strong) {
  box-shadow:
    0 25px 50px -12px rgba(0, 0, 0, 0.7),
    0 0 0 1px rgba(55, 65, 81, 0.3),
    inset 0 1px 0 rgba(75, 85, 99, 0.2);
}

:deep(.tab-content) {
  animation: tabFadeIn 0.4s ease-out;
}

@keyframes tabFadeIn {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

:deep(.is-embedded.tab-content) {
  animation: none;
}

:deep(.is-embedded > .glass-strong) {
  padding: 0;
  background: transparent;
  border: 0;
  box-shadow: none;
  backdrop-filter: none;
}

.user-login-button {
  background: linear-gradient(135deg, #34d399 0%, #10b981 100%);
  backdrop-filter: blur(20px);
  border: 1px solid rgba(255, 255, 255, 0.3);
  text-decoration: none;
  box-shadow:
    0 4px 12px rgba(52, 211, 153, 0.25),
    inset 0 1px 1px rgba(255, 255, 255, 0.2);
  position: relative;
  overflow: hidden;
  font-weight: 600;
}

.dark .user-login-button {
  background: linear-gradient(135deg, #34d399 0%, #10b981 100%);
  border: 1px solid rgba(52, 211, 153, 0.4);
  color: white;
  box-shadow:
    0 4px 12px rgba(52, 211, 153, 0.3),
    inset 0 1px 1px rgba(255, 255, 255, 0.1);
}

.user-login-button::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: linear-gradient(135deg, #10b981 0%, #34d399 100%);
  opacity: 0;
  transition: opacity 0.3s ease;
}

.user-login-button:hover {
  transform: translateY(-2px) scale(1.02);
  box-shadow:
    0 8px 20px rgba(52, 211, 153, 0.35),
    inset 0 1px 1px rgba(255, 255, 255, 0.3);
  border-color: rgba(255, 255, 255, 0.4);
}

.user-login-button:hover::before {
  opacity: 1;
}

.dark .user-login-button:hover {
  box-shadow:
    0 8px 20px rgba(52, 211, 153, 0.4),
    inset 0 1px 1px rgba(255, 255, 255, 0.2);
  border-color: rgba(52, 211, 153, 0.5);
}

.user-login-button:active {
  transform: translateY(-1px) scale(1);
}

.user-login-button i,
.user-login-button span {
  position: relative;
  z-index: 1;
}

.admin-button-refined {
  background: linear-gradient(135deg, var(--primary-color) 0%, var(--secondary-color) 100%);
  backdrop-filter: blur(20px);
  border: 1px solid rgba(255, 255, 255, 0.3);
  color: white;
  text-decoration: none;
  box-shadow:
    0 4px 12px rgba(var(--primary-rgb), 0.25),
    inset 0 1px 1px rgba(255, 255, 255, 0.2);
  position: relative;
  overflow: hidden;
  font-weight: 600;
}

.dark .admin-button-refined {
  background: rgba(55, 65, 81, 0.8);
  border: 1px solid rgba(107, 114, 128, 0.4);
  color: #f3f4f6;
  box-shadow:
    0 4px 12px rgba(0, 0, 0, 0.3),
    inset 0 1px 1px rgba(255, 255, 255, 0.05);
}

.admin-button-refined::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: linear-gradient(135deg, var(--secondary-color) 0%, var(--primary-color) 100%);
  opacity: 0;
  transition: opacity 0.3s ease;
}

.admin-button-refined:hover {
  transform: translateY(-2px) scale(1.02);
  background: linear-gradient(135deg, var(--secondary-color) 0%, var(--primary-color) 100%);
  box-shadow:
    0 8px 20px rgba(var(--secondary-rgb), 0.35),
    inset 0 1px 1px rgba(255, 255, 255, 0.3);
  border-color: rgba(255, 255, 255, 0.4);
  color: white;
}

.admin-button-refined:hover::before {
  opacity: 1;
}

.dark .admin-button-refined:hover {
  background: linear-gradient(135deg, var(--primary-color) 0%, var(--secondary-color) 100%);
  border-color: rgba(var(--secondary-rgb), 0.4);
  box-shadow:
    0 8px 20px rgba(var(--primary-rgb), 0.3),
    inset 0 1px 1px rgba(255, 255, 255, 0.1);
  color: white;
}

.admin-button-refined:active {
  transform: translateY(-1px) scale(1);
}

.admin-button-refined i,
.admin-button-refined span {
  position: relative;
  z-index: 1;
}

.tab-pill-button {
  padding: 0.375rem 0.75rem;
  border-radius: 9999px;
  font-weight: 500;
  font-size: var(--base-font-size, 14px);
  color: rgba(255, 255, 255, 0.8);
  background: transparent;
  border: none;
  cursor: pointer;
  transition: all 0.2s ease;
  position: relative;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  flex: 1;
  justify-content: center;
  text-decoration: none;
}

html.dark .tab-pill-button {
  color: rgba(209, 213, 219, 0.8);
}

@media (min-width: 768px) {
  .tab-pill-button {
    padding: 0.375rem 0.875rem;
    flex: none;
  }
}

.tab-pill-button:hover {
  color: white;
  background: rgba(255, 255, 255, 0.1);
}

html.dark .tab-pill-button:hover {
  color: #f3f4f6;
  background: rgba(100, 116, 139, 0.2);
}

.tab-pill-button.active {
  background: white;
  color: var(--secondary-color);
  box-shadow:
    0 4px 6px -1px rgba(0, 0, 0, 0.1),
    0 2px 4px -1px rgba(0, 0, 0, 0.06);
}

html.dark .tab-pill-button.active {
  background: rgba(71, 85, 105, 0.9);
  color: #f3f4f6;
  box-shadow:
    0 4px 6px -1px rgba(0, 0, 0, 0.3),
    0 2px 4px -1px rgba(0, 0, 0, 0.2);
}

.tab-pill-button i {
  font-size: var(--base-font-size, 14px);
}
</style>
