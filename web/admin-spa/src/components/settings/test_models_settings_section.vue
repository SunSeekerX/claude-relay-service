<template>
  <section class="tm-panel max-w-5xl space-y-4 text-sm">
    <div class="tm-topbar">
      <div class="tm-topbar__left">
        <span class="t-text-secondary">
          账户连通性测试与 API Key 测试弹窗默认选用的模型，保存后立即生效。
        </span>
        <span v-if="dirty" class="tm-dirty-badge">未保存</span>
      </div>
      <div class="tm-topbar__right">
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="loading || saving"
          type="button"
          @click="loadTestModelConfig"
        >
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          刷新
        </button>
        <button
          class="btn btn-primary h-8 px-3 text-sm"
          :disabled="saving || !configReady || !dirty"
          type="button"
          @click="saveTestModelConfig"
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
      <span>{{ loadError || '获取测试默认模型配置失败' }}</span>
      <button
        class="btn btn-secondary h-7 px-2.5 text-sm"
        type="button"
        @click="loadTestModelConfig"
      >
        重试
      </button>
    </div>

    <template v-else>
      <div class="tm-card">
        <header class="tm-card__head">
          <div class="flex items-center gap-2">
            <h3 class="tm-card__title">账户连通性测试</h3>
            <span class="tm-count">{{ TEST_MODEL_ACCOUNT_PLATFORMS.length }} 个平台</span>
          </div>
          <span class="tm-card__hint">按平台维度配置账户测试默认模型</span>
        </header>
        <div class="tm-grid tm-grid--account">
          <div
            v-for="platform in TEST_MODEL_ACCOUNT_PLATFORMS"
            :key="`account-${platform.key}`"
            class="tm-item"
          >
            <div class="tm-item__head">
              <span class="tm-item__label">{{ platform.label }}</span>
              <code class="tm-item__code">{{ platform.key }}</code>
            </div>
            <ModelPicker
              v-model="testModelConfig.account[platform.key]"
              :catalog="pricingModelIds"
              :presets="accountOptions(platform.key)"
            />
          </div>
        </div>
      </div>

      <div class="tm-card">
        <header class="tm-card__head">
          <div class="flex items-center gap-2">
            <h3 class="tm-card__title">API Key 测试</h3>
            <span class="tm-count">{{ TEST_MODEL_APIKEY_SERVICES.length }} 个服务</span>
          </div>
          <span class="tm-card__hint">按服务维度配置 API Key 测试默认模型</span>
        </header>
        <div class="tm-grid tm-grid--apikey">
          <div
            v-for="service in TEST_MODEL_APIKEY_SERVICES"
            :key="`apikey-${service.key}`"
            class="tm-item"
          >
            <div class="tm-item__head">
              <span class="tm-item__label">{{ service.label }}</span>
              <code class="tm-item__code">{{ service.key }}</code>
            </div>
            <ModelPicker
              v-model="testModelConfig.apikey[service.key]"
              :catalog="pricingModelIds"
              :presets="apikeyOptions(service.key)"
            />
          </div>
        </div>
      </div>

      <div v-if="testModelConfig.updatedAt" class="t-text-secondary text-xs tabular-nums">
        最后更新：{{ formatDateTime(testModelConfig.updatedAt) }}
        <span v-if="testModelConfig.updatedBy">· {{ testModelConfig.updatedBy }}</span>
      </div>
    </template>
  </section>
</template>

<script setup>
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'

import { isOk, msgOf } from '@/libs/http_envelope'
import * as httpApis from '@/libs/http_apis'
import { showToast } from '@/libs/tools'
import { useSettingsStore } from '@/stores/settings'
import ModelPicker from '@/components/common/model_picker.vue'

const TEST_MODEL_ACCOUNT_PLATFORMS = [
  { key: 'claude', label: 'Claude OAuth' },
  { key: 'claude-console', label: 'Claude Console' },
  { key: 'bedrock', label: 'AWS Bedrock' },
  { key: 'gemini', label: 'Gemini' },
  { key: 'gemini-api', label: 'Gemini API' },
  { key: 'openai-responses', label: 'OpenAI Responses' },
  { key: 'grok', label: 'Grok' },
  { key: 'droid', label: 'Droid' },
  { key: 'ccr', label: 'CCR' }
]

const TEST_MODEL_APIKEY_SERVICES = [
  { key: 'claude', label: 'Claude' },
  { key: 'gemini', label: 'Gemini' },
  { key: 'openai', label: 'OpenAI (Codex)' }
]

const settingsStore = useSettingsStore()
const formatDateTime = settingsStore.formatDateTime

const isMounted = ref(true)
const abortController = ref(new AbortController())
const loading = ref(true)
const loadFailed = ref(false)
const loadError = ref('')
const configReady = ref(false)
const saving = ref(false)
const baseline = ref('')
const testModelOptions = ref({ claude: [], gemini: [], openai: [], platforms: {} })
const testModelConfig = ref({ account: {}, apikey: {}, updatedAt: null, updatedBy: null })
const pricingModelIds = ref([])

const snapshot = () =>
  JSON.stringify({
    account: testModelConfig.value.account,
    apikey: testModelConfig.value.apikey
  })
const dirty = computed(() => configReady.value && snapshot() !== baseline.value)

const accountOptions = (platform) => testModelOptions.value.platforms?.[platform] || []
const apikeyOptions = (service) => testModelOptions.value[service] || []

const loadTestModelConfig = async () => {
  if (!isMounted.value) return
  loading.value = true
  loadFailed.value = false
  loadError.value = ''
  try {
    const [optsRes, cfgRes, pricingRes] = await Promise.all([
      httpApis.getModelsApi(),
      httpApis.getTestModelConfigApi({ signal: abortController.value.signal }),
      httpApis.getModelPricingApi()
    ])
    if (!isMounted.value) return
    if (isOk(optsRes) && optsRes.data) {
      testModelOptions.value = optsRes.data
    }
    const cfg = cfgRes.data?.config || cfgRes.config
    if (isOk(cfgRes) && cfg) {
      testModelConfig.value = {
        account: { ...cfg.account },
        apikey: { ...cfg.apikey },
        updatedAt: cfg.updatedAt || null,
        updatedBy: cfg.updatedBy || null
      }
      baseline.value = snapshot()
      configReady.value = true
    } else {
      configReady.value = false
      loadFailed.value = true
      loadError.value = msgOf(cfgRes, '获取测试默认模型配置失败')
      showToast(loadError.value, 'error')
    }
    if (isOk(pricingRes) && pricingRes.data) {
      pricingModelIds.value = Object.keys(pricingRes.data).sort()
    }
  } catch (error) {
    if (error.name === 'AbortError') return
    if (!isMounted.value) return
    configReady.value = false
    loadFailed.value = true
    loadError.value = error?.message || '获取测试默认模型配置失败'
    showToast(loadError.value, 'error')
    console.error(error)
  } finally {
    if (isMounted.value) loading.value = false
  }
}

const saveTestModelConfig = async () => {
  if (!isMounted.value) return
  if (!configReady.value || loadFailed.value) {
    showToast('配置未加载成功，请先重新加载后再保存', 'error')
    return
  }
  saving.value = true
  try {
    const payload = {
      account: { ...testModelConfig.value.account },
      apikey: { ...testModelConfig.value.apikey }
    }
    const response = await httpApis.updateTestModelConfigApi(payload, {
      signal: abortController.value.signal
    })
    const savedCfg = response.data?.config || response.config
    if (isOk(response) && savedCfg && isMounted.value) {
      testModelConfig.value = {
        account: { ...savedCfg.account },
        apikey: { ...savedCfg.apikey },
        updatedAt: savedCfg.updatedAt || new Date().toISOString(),
        updatedBy: savedCfg.updatedBy || null
      }
      baseline.value = snapshot()
      showToast(msgOf(response, '测试默认模型配置已保存'), 'success')
    } else if (isMounted.value) {
      showToast(msgOf(response, '保存测试默认模型配置失败'), 'error')
    }
  } catch (error) {
    if (error.name === 'AbortError') return
    if (!isMounted.value) return
    showToast('保存测试默认模型配置失败', 'error')
    console.error(error)
  } finally {
    if (isMounted.value) saving.value = false
  }
}

onMounted(() => {
  loadTestModelConfig()
})

onBeforeUnmount(() => {
  isMounted.value = false
  abortController.value.abort()
})
</script>

<style scoped>
.tm-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--divider-color);
}
.tm-topbar__left,
.tm-topbar__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.tm-dirty-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-size: 13px;
  font-weight: 500;
}
html.dark .tm-dirty-badge {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.tm-card {
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.tm-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--divider-color);
  border-radius: 12px 12px 0 0;
  background: var(--surface-muted);
}
.tm-card__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}
.tm-count {
  padding: 1px 7px;
  border-radius: 9999px;
  background: var(--surface-color);
  border: 1px solid var(--border-color);
  font-size: 12px;
  color: var(--text-secondary);
}
.tm-card__hint {
  font-size: 13px;
  color: var(--text-secondary);
}
.tm-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  padding: 14px 16px;
}
@media (min-width: 768px) {
  .tm-grid--account {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .tm-grid--apikey {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
.tm-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
}
.tm-item__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tm-item__label {
  font-weight: 600;
  color: var(--text-primary);
}
.tm-item__code {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--surface-color);
  color: var(--text-secondary);
  font-family: var(--font-code, monospace);
  font-size: 12px;
}
</style>
