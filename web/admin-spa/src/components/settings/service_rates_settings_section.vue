<template>
  <section class="sr-panel max-w-4xl space-y-4 text-sm">
    <div class="sr-topbar">
      <div class="sr-topbar__left">
        <span class="t-text-secondary">
          以 <strong class="t-text">{{ serviceRates.baseService || 'claude' }}</strong> 为基准（1.0×），其他服务按倍率换算扣费。
        </span>
        <span v-if="dirty" class="sr-dirty-badge">未保存</span>
      </div>
      <div class="sr-topbar__right">
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="saving || !configReady || !hasNonDefaultRate"
          type="button"
          @click="resetAllToOne"
        >
          <i class="i-lucide-rotate-ccw" />
          全部设为 1.0×
        </button>
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="loading || saving"
          type="button"
          @click="loadServiceRates"
        >
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          刷新
        </button>
        <button
          class="btn btn-primary h-8 px-3 text-sm"
          :disabled="saving || !configReady || !dirty"
          type="button"
          @click="saveServiceRates"
        >
          <i :class="saving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'" />
          {{ saving ? '保存中...' : '保存' }}
        </button>
      </div>
    </div>

    <div v-if="loading && !configReady" class="py-12 text-center">
      <div class="loading-spinner mx-auto mb-3"></div>
      <p class="t-text-secondary">正在加载配置...</p>
    </div>

    <div
      v-else-if="loadFailed"
      class="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300"
    >
      <span>{{ loadError || '加载服务倍率配置失败' }}</span>
      <button class="btn btn-secondary h-7 px-2.5 text-sm" type="button" @click="loadServiceRates">
        重试
      </button>
    </div>

    <div v-else class="sr-card">
      <div class="sr-list">
        <div v-for="(rate, service) in serviceRates.rates" :key="service" class="sr-row">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-semibold t-text">{{ getServiceName(service) }}</span>
              <code class="sr-code">{{ service }}</code>
              <span v-if="service === serviceRates.baseService" class="sr-pill sr-pill--base">
                基准
              </span>
              <span v-else-if="Number(rate) < 1" class="sr-pill sr-pill--discount">折价</span>
              <span v-else-if="Number(rate) > 1" class="sr-pill sr-pill--surcharge">加价</span>
            </div>
            <p class="sr-preview">
              上游消耗 $1.00 时，按此倍率折算扣费
              <strong>${{ formatConvertedCost(rate) }}</strong>
            </p>
          </div>

          <div class="flex shrink-0 items-center gap-2">
            <button
              v-if="Number(rate) !== 1"
              class="sr-reset-link"
              title="恢复为 1.0 倍"
              type="button"
              @click="serviceRates.rates[service] = 1.0"
            >
              1.0×
            </button>
            <div class="sr-input-group">
              <input
                v-model.number="serviceRates.rates[service]"
                :aria-label="`${getServiceName(service)} 倍率`"
                class="form-input sr-input"
                max="10"
                min="0.1"
                step="0.1"
                type="number"
              />
              <span class="sr-unit">倍</span>
            </div>
          </div>
        </div>
      </div>

      <div v-if="serviceRates.updatedAt" class="sr-card__foot">
        <span class="tabular-nums">
          最后更新：{{ formatDateTime(serviceRates.updatedAt) }}
          <span v-if="serviceRates.updatedBy">· {{ serviceRates.updatedBy }}</span>
        </span>
      </div>
    </div>
  </section>
</template>

<script setup>
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'

import { isOk, msgOf } from '@/libs/http_envelope'
import * as httpApis from '@/libs/http_apis'
import { showToast } from '@/libs/tools'
import { useSettingsStore } from '@/stores/settings'

const settingsStore = useSettingsStore()
const formatDateTime = settingsStore.formatDateTime

const isMounted = ref(true)
const abortController = ref(new AbortController())
const loading = ref(true)
const loadFailed = ref(false)
const loadError = ref('')
// 仅在成功拉到服务端配置后允许保存，避免失败时用本地默认倍率覆盖真实配置
const configReady = ref(false)
const saving = ref(false)
const baseline = ref('')
const serviceRates = ref({
  baseService: 'claude',
  rates: {
    claude: 1.0,
    codex: 1.0,
    gemini: 1.0,
    droid: 1.0,
    bedrock: 1.0,
    azure: 1.0,
    ccr: 1.0
  },
  updatedAt: null,
  updatedBy: null
})

const snapshot = () => JSON.stringify(serviceRates.value.rates)
const dirty = computed(() => configReady.value && snapshot() !== baseline.value)
const hasNonDefaultRate = computed(() =>
  Object.values(serviceRates.value.rates || {}).some((value) => Number(value) !== 1)
)

const formatConvertedCost = (rate) => {
  const num = Number(rate)
  return Number.isFinite(num) && num >= 0 ? num.toFixed(2) : '0.00'
}

const resetAllToOne = () => {
  for (const key of Object.keys(serviceRates.value.rates || {})) {
    serviceRates.value.rates[key] = 1.0
  }
}

const getServiceName = (service) => {
  const names = {
    claude: 'Claude',
    codex: 'Codex (OpenAI)',
    gemini: 'Gemini',
    droid: 'Droid',
    bedrock: 'AWS Bedrock',
    azure: 'Azure OpenAI',
    ccr: 'CCR'
  }
  return names[service] || service
}

const loadServiceRates = async () => {
  if (!isMounted.value) return
  loading.value = true
  loadFailed.value = false
  loadError.value = ''
  try {
    const response = await httpApis.getAdminServiceRatesApi({
      signal: abortController.value.signal
    })
    if (!isMounted.value) return
    if (isOk(response)) {
      serviceRates.value = {
        baseService: response.data?.baseService || 'claude',
        rates: response.data?.rates || serviceRates.value.rates,
        updatedAt: response.data?.updatedAt,
        updatedBy: response.data?.updatedBy
      }
      baseline.value = snapshot()
      configReady.value = true
      loadFailed.value = false
    } else {
      configReady.value = false
      loadFailed.value = true
      loadError.value = msgOf(response, '加载服务倍率配置失败')
      showToast(loadError.value, 'error')
    }
  } catch (error) {
    if (error.name === 'AbortError') return
    if (!isMounted.value) return
    configReady.value = false
    loadFailed.value = true
    loadError.value = error.message || '加载服务倍率配置失败'
    console.error(error)
    showToast(loadError.value, 'error')
  } finally {
    if (isMounted.value) loading.value = false
  }
}

const saveServiceRates = async () => {
  if (!isMounted.value) return
  if (!configReady.value || loadFailed.value) {
    showToast('配置未加载成功，请先重新加载后再保存', 'error')
    return
  }
  saving.value = true
  const submittedRates = { ...serviceRates.value.rates }
  const submittedSnapshot = JSON.stringify(submittedRates)
  try {
    const response = await httpApis.updateAdminServiceRatesApi(
      {
        rates: submittedRates,
        baseService: serviceRates.value.baseService
      },
      { signal: abortController.value.signal }
    )
    if (!isMounted.value) return
    if (isOk(response)) {
      const savedRates = response.data?.rates ?? submittedRates
      if (snapshot() === submittedSnapshot) {
        serviceRates.value.rates = { ...savedRates }
      }
      serviceRates.value.updatedAt = response.data?.updatedAt || new Date().toISOString()
      serviceRates.value.updatedBy = response.data?.updatedBy
      baseline.value = JSON.stringify(savedRates)
      showToast('服务倍率配置已保存', 'success')
    } else {
      showToast(msgOf(response, '保存服务倍率配置失败'), 'error')
    }
  } catch (error) {
    if (error.name === 'AbortError') return
    if (!isMounted.value) return
    showToast('保存服务倍率配置失败', 'error')
    console.error(error)
  } finally {
    if (isMounted.value) saving.value = false
  }
}

onMounted(() => {
  loadServiceRates()
})

onBeforeUnmount(() => {
  isMounted.value = false
  abortController.value.abort()
})
</script>

<style scoped>
.sr-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--divider-color);
}
.sr-topbar__left,
.sr-topbar__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.sr-dirty-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-size: 13px;
  font-weight: 500;
}
html.dark .sr-dirty-badge {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.sr-card {
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.sr-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--divider-color);
  transition: background-color 0.15s ease;
}
.sr-row:last-child {
  border-bottom: 0;
}
.sr-row:hover {
  background: var(--nav-item-hover);
}
.sr-code {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-family: var(--font-code, monospace);
  font-size: 12px;
}
.sr-pill {
  padding: 1px 7px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 600;
}
.sr-pill--base {
  background: color-mix(in srgb, var(--primary-color) 14%, transparent);
  color: var(--primary-color);
}
.sr-pill--discount {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}
html.dark .sr-pill--discount {
  background: rgba(16, 185, 129, 0.2);
  color: #34d399;
}
.sr-pill--surcharge {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}
html.dark .sr-pill--surcharge {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.sr-preview {
  margin: 3px 0 0;
  font-size: 13px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.sr-preview strong {
  color: var(--text-primary);
  font-weight: 600;
}
.sr-reset-link {
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}
.sr-reset-link:hover {
  border-color: var(--primary-color);
  color: var(--primary-color);
}
.sr-input-group {
  display: inline-flex;
  align-items: center;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  overflow: hidden;
}
.sr-input {
  width: 86px;
  height: 32px;
  border: 0 !important;
  box-shadow: none !important;
  background: transparent;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.sr-unit {
  padding: 0 10px;
  border-left: 1px solid var(--divider-color);
  color: var(--text-secondary);
  font-size: 13px;
}
.sr-card__foot {
  padding: 10px 16px;
  border-top: 1px solid var(--divider-color);
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 13px;
}
</style>
