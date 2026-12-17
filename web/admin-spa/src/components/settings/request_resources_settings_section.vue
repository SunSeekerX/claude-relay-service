<template>
  <section class="rr-panel max-w-4xl space-y-4 text-sm">
    <!-- 顶栏：说明 + 未保存 + 刷新/保存 -->
    <div class="rr-topbar">
      <div class="rr-topbar__left">
        <span class="t-text-secondary">
          单进程独立生效，0 表示不限制；超限时返回 503，在途请求不受影响。
        </span>
        <button v-if="dirty" :disabled="saving || loading" class="config-revert-pill" type="button" @click="revertAll">
          待保存 · 放弃 ↺
        </button>
      </div>
      <div class="rr-topbar__right">
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="loading || saving || dirty"
          type="button"
          @click="load"
        >
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          刷新
        </button>
        <button
          class="btn btn-primary h-8 px-3 text-sm"
          :disabled="!ready || loading || saving || !dirty"
          type="button"
          @click="save"
        >
          <i :class="saving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'" />
          {{ saving ? '保存中...' : '保存设置' }}
        </button>
      </div>
    </div>

    <div
      v-if="loadError"
      class="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300"
      role="alert"
    >
      <span>{{ loadError }}</span>
      <button class="btn btn-secondary h-7 px-2.5 text-sm" type="button" @click="load">重试</button>
    </div>

    <div v-if="loading && !ready" class="py-12 text-center" role="status">
      <div class="loading-spinner mx-auto mb-3"></div>
      <p class="t-text-secondary">正在加载配置...</p>
    </div>

    <template v-else-if="ready">
      <!-- 运行态实时指标 -->
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div class="rr-metric-card">
          <div class="rr-metric-head">
            <span class="rr-metric-label">
              <i class="i-lucide-activity text-blue-500" />
              当前在途请求
            </span>
            <span class="rr-metric-cap">
              {{ saved.maxRequests > 0 ? `上限 ${saved.maxRequests} 个` : '不限制' }}
            </span>
          </div>
          <div class="rr-metric-value">
            <strong>{{ runtime.activeRequests }}</strong>
            <span>个</span>
          </div>
          <div v-if="saved.maxRequests > 0" class="rr-bar">
            <div class="rr-bar__fill" :style="{ width: `${requestUsagePercent}%` }" />
          </div>
        </div>

        <div class="rr-metric-card">
          <div class="rr-metric-head">
            <span class="rr-metric-label">
              <i class="i-lucide-hard-drive text-indigo-500" />
              当前正文预留
            </span>
            <span class="rr-metric-cap">
              {{ saved.maxInflightBodyMiB > 0 ? `上限 ${saved.maxInflightBodyMiB} MiB` : '不限制' }}
            </span>
          </div>
          <div class="rr-metric-value">
            <strong>{{ bodyMiB }}</strong>
            <span>MiB</span>
          </div>
          <div v-if="saved.maxInflightBodyMiB > 0" class="rr-bar">
            <div class="rr-bar__fill" :style="{ width: `${bodyUsagePercent}%` }" />
          </div>
        </div>
      </div>

      <!-- 阈值配置卡片 -->
      <form class="rr-card" @submit.prevent="save">
        <p
          v-if="saveError"
          class="is-config-error mx-4 mt-4 rounded-lg border px-3 py-2 text-xs text-red-600 dark:text-red-400"
          role="alert"
        >
          {{ saveError }}
        </p>
        <fieldset
          class="grid grid-cols-1 gap-4 border-0 p-4 sm:grid-cols-2"
          :disabled="!ready || loading || saving"
        >
          <div
            class="rr-field-box"
            :class="{
              'is-config-error': maxRequestsInvalid || (Boolean(saveError) && maxRequestsPending),
              'is-config-pending': !maxRequestsInvalid && !saveError && maxRequestsPending,
              'is-config-active': !maxRequestsInvalid && !maxRequestsPending && saved.maxRequests > 0
            }"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="rr-field-title" for="rr-max-requests">最大在途请求数</label>
              <button
                v-if="maxRequestsPending"
                class="config-revert-pill"
                type="button"
                @click="revertField('maxRequests')"
              >
                待保存 ↺
              </button>
            </div>
            <p id="request-count-help" class="rr-field-desc">
              填写正整数启用上限，0 表示不限制；与 Key 及账户并发限制同时生效。
            </p>
            <div class="rr-input-group">
              <input
                id="rr-max-requests"
                v-model.number="form.maxRequests"
                aria-describedby="request-count-help"
                class="form-input rr-input"
                min="0"
                required
                step="1"
                type="number"
              />
              <span class="rr-unit">个</span>
            </div>
            <div class="rr-presets">
              <button
                v-for="val in [0, 100, 300, 500]"
                :key="`req-${val}`"
                class="rr-preset-pill"
                :class="{ 'is-active': form.maxRequests === val }"
                type="button"
                @click="form.maxRequests = val"
              >
                {{ val === 0 ? '不限制' : `${val}` }}
              </button>
            </div>
          </div>

          <div
            class="rr-field-box"
            :class="{
              'is-config-error': maxBodyInvalid || (Boolean(saveError) && maxBodyPending),
              'is-config-pending': !maxBodyInvalid && !saveError && maxBodyPending,
              'is-config-active':
                !maxBodyInvalid && !maxBodyPending && saved.maxInflightBodyMiB > 0
            }"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="rr-field-title" for="rr-max-body">在途请求体总预算</label>
              <button
                v-if="maxBodyPending"
                class="config-revert-pill"
                type="button"
                @click="revertField('maxInflightBodyMiB')"
              >
                待保存 ↺
              </button>
            </div>
            <p id="request-body-help" class="rr-field-desc">
              按解压后的请求正文大小累计，0 表示不限制；不等同于服务进程总内存。
            </p>
            <div class="rr-input-group">
              <input
                id="rr-max-body"
                v-model.number="form.maxInflightBodyMiB"
                aria-describedby="request-body-help"
                class="form-input rr-input"
                min="0"
                required
                step="1"
                type="number"
              />
              <span class="rr-unit">MiB</span>
            </div>
            <div class="rr-presets">
              <button
                v-for="val in [0, 128, 256, 512]"
                :key="`body-${val}`"
                class="rr-preset-pill"
                :class="{ 'is-active': form.maxInflightBodyMiB === val }"
                type="button"
                @click="form.maxInflightBodyMiB = val"
              >
                {{ val === 0 ? '不限制' : `${val} MiB` }}
              </button>
            </div>
          </div>
        </fieldset>

        <div class="rr-card__foot">
          <span>运行用量在点击「刷新」或保存时同步。</span>
          <span v-if="saved.updatedAt" class="tabular-nums">
            最后更新：{{ settingsStore.formatDateTime(saved.updatedAt) }}
            <span v-if="saved.updatedBy">· {{ saved.updatedBy }}</span>
          </span>
        </div>
      </form>
    </template>
  </section>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { getRequestResourcesApi, updateRequestResourcesApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import { useSettingsStore } from '@/stores/settings'

const settingsStore = useSettingsStore()
const controller = new AbortController()
const loading = ref(true)
const saving = ref(false)
const ready = ref(false)
const loadError = ref('')
const saveError = ref('')
const form = reactive({ maxRequests: 0, maxInflightBodyMiB: 0 })
const saved = ref({ maxRequests: 0, maxInflightBodyMiB: 0, updatedAt: null, updatedBy: null })
const runtime = ref({ activeRequests: 0, activeBodyBytes: 0 })

const maxRequestsPending = computed(() => form.maxRequests !== saved.value.maxRequests)
const maxBodyPending = computed(() => form.maxInflightBodyMiB !== saved.value.maxInflightBodyMiB)
const maxRequestsInvalid = computed(
  () => !Number.isSafeInteger(form.maxRequests) || form.maxRequests < 0
)
const maxBodyInvalid = computed(
  () => !Number.isSafeInteger(form.maxInflightBodyMiB) || form.maxInflightBodyMiB < 0
)

const dirty = computed(() => maxRequestsPending.value || maxBodyPending.value)

const revertField = (field) => {
  if (saving.value || loading.value) return
  form[field] = saved.value[field]
  if (!dirty.value) saveError.value = ''
}

const revertAll = () => {
  if (saving.value || loading.value) return
  form.maxRequests = saved.value.maxRequests
  form.maxInflightBodyMiB = saved.value.maxInflightBodyMiB
  saveError.value = ''
}

const activeBodyMiBNum = computed(() => runtime.value.activeBodyBytes / 1024 / 1024)
const bodyMiB = computed(() =>
  activeBodyMiBNum.value.toLocaleString(undefined, { maximumFractionDigits: 1 })
)

const requestUsagePercent = computed(() => {
  if (!saved.value.maxRequests) return 0
  return Math.min(100, Math.round((runtime.value.activeRequests / saved.value.maxRequests) * 100))
})

const bodyUsagePercent = computed(() => {
  if (!saved.value.maxInflightBodyMiB) return 0
  return Math.min(100, Math.round((activeBodyMiBNum.value / saved.value.maxInflightBodyMiB) * 100))
})

const apply = (data) => {
  saved.value = data.config
  form.maxRequests = data.config.maxRequests
  form.maxInflightBodyMiB = data.config.maxInflightBodyMiB
  runtime.value = data.status
}

const load = async () => {
  loading.value = true
  loadError.value = ''
  try {
    const response = await getRequestResourcesApi({ signal: controller.signal })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '加载配置失败，请重新加载'))
    apply(response.data)
    ready.value = true
  } catch (error) {
    if (controller.signal.aborted) return
    ready.value = false
    loadError.value = error.message
  } finally {
    loading.value = false
  }
}

const save = async () => {
  if (!ready.value || saving.value || loading.value) return
  saveError.value = ''
  if (
    ![form.maxRequests, form.maxInflightBodyMiB].every(
      (value) => Number.isSafeInteger(value) && value >= 0
    )
  ) {
    const msg = '请填写大于或等于 0 的整数，0 表示不限制'
    saveError.value = msg
    showToast(msg, 'error')
    return
  }
  saving.value = true
  try {
    const response = await updateRequestResourcesApi({ ...form }, { signal: controller.signal })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '保存配置失败'))
    apply(response.data)
    saveError.value = ''
    showToast('实例资源保护配置已保存并生效', 'success')
  } catch (error) {
    if (!controller.signal.aborted) {
      saveError.value = error.message
      showToast(error.message, 'error')
    }
  } finally {
    saving.value = false
  }
}

onMounted(load)
onBeforeUnmount(() => controller.abort())
</script>

<style scoped>
.rr-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--divider-color);
}
.rr-topbar__left,
.rr-topbar__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.rr-dirty-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-size: 13px;
  font-weight: 500;
}
html.dark .rr-dirty-badge {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.rr-metric-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.rr-metric-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.rr-metric-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary);
  font-weight: 500;
}
.rr-metric-cap {
  padding: 1px 8px;
  border-radius: 9999px;
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.rr-metric-value {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-variant-numeric: tabular-nums;
}
.rr-metric-value strong {
  font-size: 24px;
  font-weight: 700;
  line-height: 1.1;
  color: var(--text-primary);
}
.rr-metric-value span {
  color: var(--text-secondary);
}
.rr-bar {
  height: 5px;
  border-radius: 9999px;
  background: var(--surface-muted);
  overflow: hidden;
}
.rr-bar__fill {
  height: 100%;
  border-radius: 9999px;
  background: var(--primary-color);
  transition: width 0.2s ease;
}
.rr-card {
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.rr-field-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
}
.rr-field-title {
  font-weight: 600;
  color: var(--text-primary);
}
.rr-field-desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--text-secondary);
}
.rr-input-group {
  display: flex;
  align-items: center;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  overflow: hidden;
}
.rr-input {
  min-width: 0;
  flex: 1;
  height: 34px;
  border: 0 !important;
  box-shadow: none !important;
  background: transparent;
}
.rr-unit {
  padding: 0 12px;
  border-left: 1px solid var(--divider-color);
  color: var(--text-secondary);
  font-size: 13px;
}
.rr-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.rr-preset-pill {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border-radius: 9999px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}
.rr-preset-pill:hover {
  color: var(--text-primary);
}
.rr-preset-pill.is-active {
  border-color: var(--primary-color);
  background: color-mix(in srgb, var(--primary-color) 12%, var(--surface-color));
  color: var(--primary-color);
}
.rr-card__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 10px 16px;
  border-top: 1px solid var(--divider-color);
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 13px;
}
</style>
