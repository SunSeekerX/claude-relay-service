<template>
  <div class="stats-query-page tab-content">
    <ApiKeyInput />
    <div class="flex flex-wrap items-center gap-2">
      <button
        v-if="apiStatsStore.testApiKey"
        class="btn btn-secondary rounded-lg border border-solid px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        :disabled="Boolean(rotateDisabledReason)"
        :title="rotateDisabledReason"
        type="button"
        @click="credentialHistory.open()"
      >
        换 Key 记录
      </button>
      <button
        v-if="apiStatsStore.testApiKey"
        class="btn btn-secondary rounded-lg border border-solid px-3 py-2 text-sm"
        type="button"
        @click="quotaHistory.open({ name: statsData?.name || '' })"
      >
        额度变动记录
      </button>
      <RotateKeyModal
        :api-key="apiStatsStore.testApiKey"
        :disabled="Boolean(rotateDisabledReason)"
        :disabled-title="rotateDisabledReason"
        mode="key"
        @rotated="onKeyRotated"
      />
    </div>
    <CustomerCredentialHistoryModal ref="credentialHistory" :api-key="apiStatsStore.testApiKey" />
    <CustomerQuotaHistoryModal ref="quotaHistory" :api-key="apiStatsStore.testApiKey" />

    <div v-if="error" class="mb-3 sm:mb-4">
      <div
        class="rounded-xl border border-red-500/30 bg-red-500/20 p-3 text-sm text-red-800 backdrop-blur-sm dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-200 md:p-4 md:text-base"
      >
        <i class="i-lucide-triangle-alert mr-2" />
        <template v-if="errorKeyMatch">
          API Key "<span
            class="cursor-pointer font-semibold hover:underline"
            title="点击复制"
            @click="copyText(errorKeyMatch.name)"
            >{{ errorKeyMatch.name }}<i class="i-lucide-copy ml-1 text-sm opacity-70" /></span
          >" {{ errorKeyMatch.suffix }}
        </template>
        <template v-else>{{ error }}</template>
      </div>
    </div>

    <div v-if="statsData" class="fade-in">
      <div class="query-results space-y-3">
        <div class="query-results-toolbar">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <i class="i-lucide-clock text-sm text-blue-500" />
              <span class="text-sm font-medium text-gray-700 dark:text-gray-200">统计时间范围</span>
            </div>
            <div class="query-period-actions">
              <button
                class="flex flex-1 items-center justify-center gap-1 whitespace-nowrap px-3 py-1.5 text-sm font-medium md:flex-none"
                :class="['period-btn', { active: statsPeriod === 'daily' }]"
                :disabled="loading || modelStatsLoading"
                @click="switchPeriod('daily')"
              >
                <i class="i-lucide-calendar-days text-sm md:text-sm" />
                今日
              </button>
              <button
                class="flex flex-1 items-center justify-center gap-1 whitespace-nowrap px-3 py-1.5 text-sm font-medium md:flex-none"
                :class="['period-btn', { active: statsPeriod === 'monthly' }]"
                :disabled="loading || modelStatsLoading"
                @click="switchPeriod('monthly')"
              >
                <i class="i-lucide-calendar-days text-sm md:text-sm" />
                本月
              </button>
              <button
                class="flex flex-1 items-center justify-center gap-1 whitespace-nowrap px-3 py-1.5 text-sm font-medium md:flex-none"
                :class="['period-btn', { active: statsPeriod === 'alltime' }]"
                :disabled="loading || modelStatsLoading"
                @click="switchPeriod('alltime')"
              >
                <i class="i-lucide-infinity text-sm md:text-sm" />
                全部
              </button>
              <div v-if="!multiKeyMode" ref="testMenuRef" class="relative">
                <button
                  :class="[
                    'test-btn flex items-center justify-center gap-1 whitespace-nowrap px-3 py-1.5 text-sm font-medium',
                    !hasAnyTestPermission || isCurrentKeyExpired
                      ? 'cursor-not-allowed opacity-50'
                      : ''
                  ]"
                  :disabled="loading || !hasAnyTestPermission || isCurrentKeyExpired"
                  :title="
                    isCurrentKeyExpired
                      ? 'API Key 已过期，请先续期或兑换时间卡后再测试'
                      : hasAnyTestPermission
                        ? '测试 API'
                        : `当前 Key 可用服务: ${availableServicesText}`
                  "
                  @click="toggleTestMenu"
                >
                  <i class="i-lucide-flask-conical text-sm md:text-sm" />
                  测试
                  <i class="i-lucide-chevron-down ml-1 text-sm" />
                </button>
                <div
                  v-if="showTestMenu"
                  class="absolute right-0 top-full z-50 mt-1 min-w-[140px] overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg dark:border-gray-700 dark:bg-gray-800"
                >
                  <button
                    v-if="canTestClaude"
                    class="flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                    @click="openTestModal('claude')"
                  >
                    <i
                      aria-hidden="true"
                      class="shrink-0 text-base"
                      :class="PLATFORM_ICONS.claude"
                    />
                    Claude
                  </button>
                  <button
                    v-if="canTestGemini"
                    class="flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                    @click="openTestModal('gemini')"
                  >
                    <i
                      aria-hidden="true"
                      class="shrink-0 text-base"
                      :class="PLATFORM_ICONS.gemini"
                    />
                    Gemini
                  </button>
                  <button
                    v-if="canTestOpenAI"
                    class="flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                    @click="openTestModal('openai')"
                  >
                    <i
                      aria-hidden="true"
                      class="shrink-0 text-base"
                      :class="PLATFORM_ICONS.openai"
                    />
                    Codex
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <StatsOverview
          :show-timeline-button="true"
          :timeline-disabled="!apiId || multiKeyMode"
          @open-timeline="openUsageTimeline"
        />

        <div class="query-breakdown-grid">
          <TokenDistribution class="h-full" />
          <template v-if="multiKeyMode">
            <AggregatedStatsCard class="h-full" />
          </template>
          <template v-else>
            <LimitConfig class="h-full" />
          </template>
        </div>

        <ServiceCostCards class="mb-3 sm:mb-4" />

        <ModelUsageStats />

        <AvailableRoutesPanel
          v-if="!multiKeyMode"
          :key="statsData.id"
          :api-id="statsData.id"
          :api-key="testApiKey"
          :is-expired="isCurrentKeyExpired"
          :routing="statsData.routing"
        />
      </div>
    </div>

    <UnifiedTestModal
      :api-key-name="statsData?.name || ''"
      :api-key-value="testApiKey"
      :base-path="defaultTestRoute?.basePath ?? ''"
      :expected-api-key-id="statsData?.id ?? ''"
      mode="apikey"
      :model-details="defaultTestModelDetails"
      :route-code="defaultTestRoute?.code ?? ''"
      :route-models="defaultTestModels"
      :service-type="testServiceType"
      :show="showTestModal"
      @close="closeTestModal"
    />

    <ApiKeyUsageRecordsDialog
      v-if="apiId"
      :api-key-name="statsData?.name || ''"
      :fetch-api="getPublicApiKeyUsageRecordsApi"
      :key-id="apiId"
      :show="showUsageTimelineDialog"
      :show-account-column="false"
      :show-account-filter="false"
      title="API Key 请求日志"
      @close="showUsageTimelineDialog = false"
    />
  </div>
</template>

<script setup>
import { PLATFORM_ICONS } from '@/libs/platform_icons'
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { storeToRefs } from 'pinia'
import { useApiStatsStore } from '@/stores/api_stats'
import { getPublicApiKeyUsageRecordsApi } from '@/libs/http_apis'
import { copyText } from '@/libs/tools'
import ApiKeyUsageRecordsDialog from '@/components/api_keys/api_key_usage_records_dialog.vue'
import ApiKeyInput from '@/components/api_stats/api_key_input.vue'
import RotateKeyModal from '@/components/api_keys/rotate_key_modal.vue'
import CustomerCredentialHistoryModal from '@/components/api_keys/customer_credential_history_modal.vue'
import CustomerQuotaHistoryModal from '@/components/api_keys/customer_quota_history_modal.vue'
import AvailableRoutesPanel from '@/components/api_stats/available_routes_panel.vue'
import StatsOverview from '@/components/api_stats/stats_overview.vue'
import TokenDistribution from '@/components/api_stats/token_distribution.vue'
import LimitConfig from '@/components/api_stats/limit_config.vue'
import AggregatedStatsCard from '@/components/api_stats/aggregated_stats_card.vue'
import ModelUsageStats from '@/components/api_stats/model_usage_stats.vue'
import ServiceCostCards from '@/components/api_stats/service_cost_cards.vue'
import UnifiedTestModal from '@/components/common/unified_test_modal.vue'

const apiStatsStore = useApiStatsStore()
const credentialHistory = ref(null)
const quotaHistory = ref(null)
const onKeyRotated = async ({ key }) => {
  apiStatsStore.apiKey = key
  await apiStatsStore.queryStats()
}
const {
  apiId,
  testApiKey,
  loading,
  error,
  statsPeriod,
  statsData,
  multiKeyMode,
  modelStatsLoading
} = storeToRefs(apiStatsStore)
const { switchPeriod } = apiStatsStore

const isCurrentKeyExpired = computed(() => Boolean(statsData.value?.isExpired))
const rotateDisabledReason = computed(() => {
  if (statsData.value?.selfRenewal?.requiresUserLogin) {
    return '此 Key 已绑定用户账号，请登录用户中心更换 Key'
  }
  if (isCurrentKeyExpired.value) {
    return '已过期 Key 不能自助更换，请先续期、兑换时间卡或联系管理员'
  }
  return ''
})

const errorKeyMatch = computed(() => {
  const text = error.value
  if (typeof text !== 'string' || !text.startsWith('API Key "')) {
    return null
  }
  // 先截取双语分隔符前的中文段，避免右侧英文 `API Key "xxx"` 干扰引号定位
  const zhPart = text.includes(' / ') ? text.slice(0, text.indexOf(' / ')) : text
  const enPart = text.includes(' / ') ? text.slice(text.indexOf(' / ')) : ''
  const rest = zhPart.slice('API Key "'.length)
  const splitAt = rest.lastIndexOf('" ')
  if (splitAt <= 0) {
    return null
  }
  const name = rest.slice(0, splitAt)
  const suffix = `${rest.slice(splitAt + 2)}${enPart}`
  if (!name || !suffix) {
    return null
  }
  return { name, suffix }
})

const showTestModal = ref(false)
const showTestMenu = ref(false)
const testMenuRef = ref(null)
const testServiceType = ref('claude')
const testRouteFormat = computed(
  () =>
    ({ claude: 'claude-messages', gemini: 'gemini-generate', openai: 'openai-responses' })[
      testServiceType.value
    ]
)
const defaultTestRoute = computed(() => {
  const code = statsData.value?.routing?.defaults[testRouteFormat.value]
  return statsData.value?.routing?.routes.find((route) => route.code === code) ?? null
})
const defaultTestModelDetails = computed(
  () => statsData.value?.routing?.defaultModelDetailsByFormat?.[testRouteFormat.value] ?? []
)
const defaultTestModels = computed(() => defaultTestModelDetails.value.map((model) => model.id))
const showUsageTimelineDialog = ref(false)

const parsePermissions = (permissions) => {
  if (!permissions) return []
  if (Array.isArray(permissions)) return permissions
  if (typeof permissions === 'string') {
    if (permissions === 'all') return []
    try {
      const parsed = JSON.parse(permissions)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

const canTestClaude = computed(() => {
  if (statsData.value?.routing?.defaults['claude-messages']) return true
  const permissions = parsePermissions(statsData.value?.permissions)
  if (permissions.length === 0) return true
  return permissions.includes('claude')
})

const canTestGemini = computed(() => {
  if (statsData.value?.routing?.defaults['gemini-generate']) return true
  const permissions = parsePermissions(statsData.value?.permissions)
  if (permissions.length === 0) return true
  return permissions.includes('gemini')
})

const canTestOpenAI = computed(() => {
  if (statsData.value?.routing?.defaults['openai-responses']) return true
  const permissions = parsePermissions(statsData.value?.permissions)
  if (permissions.length === 0) return true
  return permissions.includes('openai')
})

const hasAnyTestPermission = computed(
  () => canTestClaude.value || canTestGemini.value || canTestOpenAI.value
)

const availableServicesText = computed(() => {
  const permissions = parsePermissions(statsData.value?.permissions)
  if (permissions.length === 0) return '全部服务'
  const serviceNames = {
    claude: 'Claude',
    gemini: 'Gemini',
    openai: 'OpenAI',
    droid: 'Droid'
  }
  return permissions.map((service) => serviceNames[service] || service).join(', ')
})

const toggleTestMenu = () => {
  showTestMenu.value = !showTestMenu.value
}

const openTestModal = (serviceType = 'claude') => {
  testServiceType.value = serviceType
  showTestMenu.value = false
  showTestModal.value = true
}

const closeTestModal = () => {
  showTestModal.value = false
}

const openUsageTimeline = () => {
  if (!apiId.value || multiKeyMode.value) return
  showUsageTimelineDialog.value = true
}

const handleClickOutside = (event) => {
  if (showTestMenu.value && !testMenuRef.value?.contains(event.target)) {
    showTestMenu.value = false
  }
}

const handleEscapeKey = (event) => {
  if (event.key === 'Escape' && showTestMenu.value) {
    event.preventDefault()
    event.stopPropagation()
    showTestMenu.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside)
  document.addEventListener('keydown', handleEscapeKey)
})

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside)
  document.removeEventListener('keydown', handleEscapeKey)
})
</script>

<style scoped>
.stats-query-page {
  --usage-input: #167047;
  --usage-output: #1d5faf;
  --usage-thinking: #5546a8;
  --usage-cache: #7d3daa;
  --usage-hit: #0b6d83;
  --usage-original: #865909;
  --usage-charge: #14694b;
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
html.dark .stats-query-page {
  --usage-input: #86d3a7;
  --usage-output: #93c5fd;
  --usage-thinking: #b8b0fb;
  --usage-cache: #d5b1f5;
  --usage-hit: #8bdae7;
  --usage-original: #f0ce83;
  --usage-charge: #8ddbb8;
}
.stats-query-page :deep(.usage-input) {
  color: var(--usage-input);
}
.stats-query-page :deep(.usage-output) {
  color: var(--usage-output);
}
.stats-query-page :deep(.usage-thinking) {
  color: var(--usage-thinking);
}
.stats-query-page :deep(.usage-cache) {
  color: var(--usage-cache);
}
.stats-query-page :deep(.usage-hit) {
  color: var(--usage-hit);
}
.stats-query-page :deep(.usage-original) {
  color: var(--usage-original);
}
.stats-query-page :deep(.usage-charge) {
  color: var(--usage-charge);
}
.query-results-toolbar {
  display: flex;
  align-items: center;
  padding: 0 2px;
}
.query-results-toolbar > div {
  width: 100%;
}
.query-period-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.query-period-actions > .period-btn {
  flex: none;
  min-width: 76px;
}
@media (max-width: 639px) {
  .query-period-actions {
    width: 100%;
  }
  .query-period-actions > .period-btn {
    flex: 1;
  }
}
.query-breakdown-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
@media (max-width: 767px) {
  .query-breakdown-grid {
    grid-template-columns: 1fr;
  }
}

.period-btn {
  position: relative;
  overflow: hidden;
  border-radius: 12px;
  font-weight: 500;
  letter-spacing: 0.025em;
  transition: all 0.3s ease;
  border: none;
  cursor: pointer;
  white-space: nowrap;
}

.period-btn.active {
  background: var(--action-bg);
  color: var(--text-on-primary);
  box-shadow: var(--shadow-sm);
  transform: none;
}

.period-btn:not(.active) {
  color: var(--text-secondary);
  background: var(--surface-color);
  border: 1px solid var(--border-color);
}

html.dark .period-btn:not(.active) {
  color: #e5e7eb;
  background: rgba(55, 65, 81, 0.4);
  border: 1px solid rgba(75, 85, 99, 0.5);
}

.period-btn:not(.active):hover {
  background: rgba(255, 255, 255, 0.8);
  color: #1f2937;
  border-color: rgba(209, 213, 219, 0.8);
}

html.dark .period-btn:not(.active):hover {
  background: rgba(75, 85, 99, 0.6);
  color: #ffffff;
  border-color: rgba(107, 114, 128, 0.8);
}

.test-btn {
  position: relative;
  overflow: hidden;
  border-radius: 12px;
  font-weight: 500;
  letter-spacing: 0.025em;
  transition: all 0.3s ease;
  border: none;
  cursor: pointer;
  white-space: nowrap;
  background: linear-gradient(135deg, #06b6d4 0%, #0891b2 100%);
  color: white;
  box-shadow:
    0 4px 10px -2px rgba(6, 182, 212, 0.3),
    0 2px 4px -1px rgba(6, 182, 212, 0.1);
}

.test-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow:
    0 8px 15px -3px rgba(6, 182, 212, 0.4),
    0 4px 6px -2px rgba(6, 182, 212, 0.15);
}

.test-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  transform: none;
}

.tab-content {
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

.fade-in {
  animation: fadeIn 0.6s ease-out;
}

@keyframes fadeIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

.glass-strong {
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

.dark .glass-strong {
  box-shadow:
    0 25px 50px -12px rgba(0, 0, 0, 0.7),
    0 0 0 1px rgba(55, 65, 81, 0.3),
    inset 0 1px 0 rgba(75, 85, 99, 0.2);
}
</style>
