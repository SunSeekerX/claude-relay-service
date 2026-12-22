<template>
  <div class="admin-settings max-w-4xl space-y-4 text-sm">
    <!-- 卡片 1：管理员登录有效期 -->
    <section
      class="as-card"
      :class="{
        'is-config-error': Boolean(loginError),
        'is-config-pending': !loginError && loginDirty,
        'is-config-active': !loginError && !loginDirty && loginMode === 'custom'
      }"
    >
      <header class="as-card__head">
        <div class="min-w-0">
          <h3 class="as-card__title">管理员登录有效期</h3>
          <p class="as-card__desc">
            仅影响后续新登录，已有会话保持原有效期；每次管理操作按该时长自动续期。
          </p>
        </div>
        <div class="as-card__actions">
          <button
            v-if="loginDirty"
            class="config-revert-pill"
            :disabled="loginSaving || loginLoading"
            type="button"
            @click="revertLogin"
          >
            待保存 · 还原 ↺
          </button>
          <button
            class="btn btn-secondary h-8 px-3 text-sm"
            :disabled="loginLoading || loginSaving"
            type="button"
            @click="loadLogin"
          >
            <i
              :class="loginLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'"
            />
            刷新
          </button>
          <button
            class="btn btn-primary h-8 px-3 text-sm"
            :disabled="!loginReady || loginLoading || loginSaving || !loginDirty"
            type="button"
            @click="saveLogin"
          >
            <i :class="loginSaving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'" />
            {{ loginSaving ? '保存中...' : '保存' }}
          </button>
        </div>
      </header>

      <div class="as-card__body">
        <p v-if="loginLoading && !loginReady" class="t-text-secondary" role="status">
          正在加载登录设置...
        </p>
        <p v-if="loginError" class="mb-3 text-red-600 dark:text-red-400" role="alert">
          {{ loginError }}
        </p>

        <form @submit.prevent="saveLogin">
          <fieldset
            class="space-y-4 border-0 p-0"
            :disabled="!loginReady || loginLoading || loginSaving"
          >
            <div class="flex flex-wrap items-center gap-3">
              <SegmentedTabs
                v-model="loginMode"
                :disabled="!loginReady || loginLoading || loginSaving"
                :tabs="loginModeTabs"
              />
              <span v-if="loginMode === 'default'" class="t-text-secondary">
                沿用系统环境变量配置的默认会话时长
              </span>
            </div>

            <div v-if="loginMode === 'custom'" class="as-custom-box">
              <div class="flex flex-wrap items-center gap-3">
                <label class="flex items-center gap-2">
                  <span class="font-medium t-text">有效期</span>
                  <div class="as-input-group">
                    <input
                      v-model.number="loginHours"
                      aria-label="登录有效期（小时）"
                      class="form-input as-hours-input"
                      max="8760"
                      min="1"
                      required
                      step="1"
                      type="number"
                    />
                    <span class="as-input-unit">小时</span>
                  </div>
                </label>
                <span class="t-text-secondary tabular-nums">{{ loginDurationHint }}</span>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <span class="t-text-secondary">常用档位：</span>
                <button
                  v-for="days in [1, 7, 30, 90]"
                  :key="days"
                  class="as-preset-pill"
                  :class="{ 'is-active': loginHours === days * 24 }"
                  type="button"
                  @click="applyLoginPreset(days)"
                >
                  {{ days }} 天
                </button>
              </div>
            </div>
          </fieldset>
        </form>
      </div>
    </section>

    <!-- 卡片 2：API Key 快捷调整预设 -->
    <section
      class="as-card"
      :class="{
        'is-config-error': Boolean(presetsError),
        'is-config-pending': !presetsError && presetsDirty
      }"
    >
      <header class="as-card__head">
        <div class="min-w-0">
          <h3 class="as-card__title">API Key 快捷调整预设</h3>
          <p class="as-card__desc">
            配置“快捷调整”弹窗中的额度与天数按钮，按列表顺序展示；每组最多 20 项，下次打开弹窗生效。
          </p>
        </div>
        <div class="as-card__actions">
          <button
            v-if="presetsDirty"
            class="config-revert-pill"
            :disabled="presetsSaving || presetsLoading"
            type="button"
            @click="revertPresets"
          >
            待保存 · 还原 ↺
          </button>
          <button
            class="btn btn-secondary h-8 px-3 text-sm"
            :disabled="presetsLoading || presetsSaving"
            type="button"
            @click="loadPresets"
          >
            <i
              :class="
                presetsLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'
              "
            />
            刷新
          </button>
          <button
            class="btn btn-primary h-8 px-3 text-sm"
            :disabled="!presetsReady || presetsLoading || presetsSaving || !presetsDirty"
            type="button"
            @click="savePresets"
          >
            <i :class="presetsSaving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'" />
            {{ presetsSaving ? '保存中...' : '保存' }}
          </button>
        </div>
      </header>

      <div class="as-card__body">
        <p v-if="presetsLoading && !presetsReady" class="t-text-secondary" role="status">
          正在加载快捷设置...
        </p>
        <p v-if="presetsError" class="mb-3 text-red-600 dark:text-red-400" role="alert">
          {{ presetsError }}
        </p>

        <fieldset
          class="grid grid-cols-1 gap-4 border-0 p-0 lg:grid-cols-2"
          :disabled="!presetsReady || presetsLoading || presetsSaving"
        >
          <QuickAdjustPresetsEditor
            v-model="presets.costPresets"
            label="额度（美元）"
            :maximum="Number.MAX_SAFE_INTEGER / 100"
            placeholder="例如：10、50、100"
            prefix="$"
            :step="0.01"
          />
          <QuickAdjustPresetsEditor
            v-model="presets.extendPresets"
            label="有效期（天）"
            :maximum="36500"
            placeholder="例如：7、30、90"
            :step="1"
            suffix=" 天"
          />
        </fieldset>
      </div>
    </section>

    <!-- 卡片 3：API Key 自助续期 -->
    <section
      class="as-card"
      :class="{
        'is-config-error': Boolean(selfRenewalError),
        'is-config-pending': !selfRenewalError && selfRenewalDirty,
        'is-config-active': !selfRenewalError && !selfRenewalDirty && selfRenewal.enabled
      }"
    >
      <header class="as-card__head">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <h3 class="as-card__title">API Key 自助续期</h3>
          <span
            class="rounded-full px-2.5 py-0.5 text-sm font-medium"
            :class="
              selfRenewal.enabled
                ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                : 'bg-gray-200/70 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
            "
          >
            {{ selfRenewal.enabled ? `已开启 · +${selfRenewal.renewalDays} 天` : '已关闭（默认）' }}
          </span>
        </div>
        <div class="as-card__actions">
          <button
            v-if="selfRenewalDirty"
            class="config-revert-pill"
            :disabled="selfRenewalSaving || selfRenewalLoading"
            type="button"
            @click="revertSelfRenewal"
          >
            待保存 · 还原 ↺
          </button>
          <button
            class="btn btn-secondary h-8 px-3 text-sm"
            :disabled="selfRenewalLoading || selfRenewalSaving"
            type="button"
            @click="loadSelfRenewal"
          >
            <i
              :class="
                selfRenewalLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'
              "
            />
            刷新
          </button>
          <button
            class="btn btn-primary h-8 px-3 text-sm"
            :disabled="
              !selfRenewalReady || selfRenewalLoading || selfRenewalSaving || !selfRenewalDirty
            "
            type="button"
            @click="saveSelfRenewal"
          >
            <i
              :class="selfRenewalSaving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'"
            />
            {{ selfRenewalSaving ? '保存中...' : '保存' }}
          </button>
        </div>
      </header>

      <div class="as-card__body">
        <p v-if="selfRenewalLoading && !selfRenewalReady" class="t-text-secondary" role="status">
          正在加载自助续期设置...
        </p>
        <p v-if="selfRenewalError" class="mb-3 text-red-600 dark:text-red-400" role="alert">
          {{ selfRenewalError }}
        </p>

        <form @submit.prevent="saveSelfRenewal">
          <fieldset
            class="space-y-4 border-0 p-0"
            :disabled="!selfRenewalReady || selfRenewalLoading || selfRenewalSaving"
          >
            <div class="flex flex-wrap items-center gap-3">
              <SegmentedTabs
                :disabled="!selfRenewalReady || selfRenewalLoading || selfRenewalSaving"
                :model-value="selfRenewal.enabled ? 'enabled' : 'disabled'"
                :tabs="selfRenewalModeTabs"
                @update:model-value="(mode) => (selfRenewal.enabled = mode === 'enabled')"
              />
            </div>

            <div class="as-custom-box">
              <div class="flex flex-wrap items-center gap-3">
                <label class="flex items-center gap-2">
                  <span class="font-medium t-text">单次续期</span>
                  <div class="as-input-group">
                    <input
                      v-model.number="selfRenewal.renewalDays"
                      aria-label="单次续期天数"
                      class="form-input as-hours-input text-sm"
                      max="3650"
                      min="1"
                      required
                      step="1"
                      type="number"
                    />
                    <span class="as-input-unit text-sm">天</span>
                  </div>
                </label>
                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    v-for="days in [7, 15, 30, 60, 90]"
                    :key="`renew-${days}`"
                    class="as-preset-pill text-sm"
                    :class="{ 'is-active': selfRenewal.renewalDays === days }"
                    type="button"
                    @click="selfRenewal.renewalDays = days"
                  >
                    +{{ days }} 天
                  </button>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-3">
                <label class="flex items-center gap-2">
                  <span class="font-medium t-text">冷却间隔</span>
                  <div class="as-input-group">
                    <input
                      v-model.number="selfRenewal.cooldownDays"
                      aria-label="续期冷却天数"
                      class="form-input as-hours-input text-sm"
                      max="365"
                      min="0"
                      required
                      step="1"
                      type="number"
                    />
                    <span class="as-input-unit text-sm">天</span>
                  </div>
                </label>
                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    v-for="days in [0, 1, 7, 14, 30]"
                    :key="`cool-${days}`"
                    class="as-preset-pill text-sm"
                    :class="{ 'is-active': selfRenewal.cooldownDays === days }"
                    type="button"
                    @click="selfRenewal.cooldownDays = days"
                  >
                    {{ days === 0 ? '无冷却' : `${days} 天` }}
                  </button>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-3">
                <label class="flex items-center gap-2">
                  <span class="font-medium t-text">有效期上限</span>
                  <div class="as-input-group">
                    <input
                      v-model.number="selfRenewal.maxExpiryDays"
                      aria-label="最大剩余有效期天数"
                      class="form-input as-hours-input text-sm"
                      max="36500"
                      min="0"
                      required
                      step="1"
                      type="number"
                    />
                    <span class="as-input-unit text-sm">天</span>
                  </div>
                </label>
                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    v-for="days in [0, 30, 90, 180, 365]"
                    :key="`cap-${days}`"
                    class="as-preset-pill text-sm"
                    :class="{ 'is-active': selfRenewal.maxExpiryDays === days }"
                    type="button"
                    @click="selfRenewal.maxExpiryDays = days"
                  >
                    {{ days === 0 ? '不限上限' : `最多 ${days} 天` }}
                  </button>
                </div>
              </div>
            </div>
          </fieldset>
        </form>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'
import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import QuickAdjustPresetsEditor from './quick_adjust_presets_editor.vue'
import {
  getAdminLoginSettingsApi,
  saveAdminLoginSettingsApi,
  getApiKeyQuickAdjustSettingsApi,
  saveApiKeyQuickAdjustSettingsApi,
  getApiKeySelfRenewalSettingsApi,
  saveApiKeySelfRenewalSettingsApi
} from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'

const loginModeTabs = [
  { key: 'default', label: '沿用默认' },
  { key: 'custom', label: '自定义时长' }
]

const selfRenewalModeTabs = [
  { key: 'disabled', label: '关闭（默认）' },
  { key: 'enabled', label: '开启自助续期' }
]

const controller = new AbortController()
const loginLoading = ref(false)
const loginSaving = ref(false)
const loginReady = ref(false)
const loginError = ref('')
const loginMode = ref('default')
const loginHours = ref(24)
const loginBaseline = ref('')

const presetsLoading = ref(false)
const presetsSaving = ref(false)
const presetsReady = ref(false)
const presetsError = ref('')
const presets = ref({ costPresets: [], extendPresets: [] })
const presetsBaseline = ref('')

const selfRenewalLoading = ref(false)
const selfRenewalSaving = ref(false)
const selfRenewalReady = ref(false)
const selfRenewalError = ref('')
const selfRenewal = ref({
  enabled: false,
  renewalDays: 30,
  cooldownDays: 7,
  maxExpiryDays: 90
})
const selfRenewalBaseline = ref('')

const loginSnapshot = () =>
  JSON.stringify({
    mode: loginMode.value,
    hours: loginMode.value === 'custom' ? loginHours.value : null
  })

const loginDirty = computed(() => loginReady.value && loginSnapshot() !== loginBaseline.value)
const presetsDirty = computed(
  () => presetsReady.value && JSON.stringify(presets.value) !== presetsBaseline.value
)
const selfRenewalDirty = computed(
  () => selfRenewalReady.value && JSON.stringify(selfRenewal.value) !== selfRenewalBaseline.value
)

const loginDurationHint = computed(() => {
  const hours = Number(loginHours.value)
  if (!Number.isFinite(hours) || hours < 1) return '支持 1 至 8760 小时（最多 365 天）'
  if (hours < 24) return `约 ${hours} 小时（范围 1–8760 小时）`
  const days = Math.floor(hours / 24)
  const rem = hours % 24
  return rem > 0 ? `合 ${days} 天 ${rem} 小时（最多 365 天）` : `合 ${days} 天（最多 365 天）`
})

const applyLoginPreset = (days) => {
  loginMode.value = 'custom'
  loginHours.value = days * 24
}

const applyLogin = (data) => {
  loginMode.value = data.sessionTimeoutHours === null ? 'default' : 'custom'
  loginHours.value = data.sessionTimeoutHours ?? 24
  loginBaseline.value = loginSnapshot()
}

const revertLogin = () => {
  if (loginSaving.value || loginLoading.value || !loginBaseline.value) return
  try {
    const parsed = JSON.parse(loginBaseline.value)
    loginMode.value = parsed.mode === 'custom' ? 'custom' : 'default'
    loginHours.value = parsed.hours ?? 24
    loginError.value = ''
  } catch {
    // ignore malformed snapshot
  }
}

const revertPresets = () => {
  if (presetsSaving.value || presetsLoading.value || !presetsBaseline.value) return
  try {
    presets.value = JSON.parse(presetsBaseline.value)
    presetsError.value = ''
  } catch {
    // ignore malformed snapshot
  }
}

const revertSelfRenewal = () => {
  if (selfRenewalSaving.value || selfRenewalLoading.value || !selfRenewalBaseline.value) return
  try {
    selfRenewal.value = JSON.parse(selfRenewalBaseline.value)
    selfRenewalError.value = ''
  } catch {
    // ignore malformed snapshot
  }
}

const loadLogin = async () => {
  loginLoading.value = true
  loginError.value = ''
  try {
    const response = await getAdminLoginSettingsApi({ signal: controller.signal })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '加载登录设置失败'))
    applyLogin(response.data)
    loginReady.value = true
  } catch (error) {
    if (controller.signal.aborted) return
    loginReady.value = false
    loginError.value = error.message
  } finally {
    loginLoading.value = false
  }
}

const loadPresets = async () => {
  presetsLoading.value = true
  presetsError.value = ''
  try {
    const response = await getApiKeyQuickAdjustSettingsApi({ signal: controller.signal })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '加载快捷设置失败'))
    presets.value = response.data
    presetsBaseline.value = JSON.stringify(presets.value)
    presetsReady.value = true
  } catch (error) {
    if (controller.signal.aborted) return
    presetsReady.value = false
    presetsError.value = error.message
  } finally {
    presetsLoading.value = false
  }
}

const loadSelfRenewal = async () => {
  selfRenewalLoading.value = true
  selfRenewalError.value = ''
  try {
    const response = await getApiKeySelfRenewalSettingsApi({ signal: controller.signal })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '加载自助续期设置失败'))
    selfRenewal.value = { ...response.data }
    selfRenewalBaseline.value = JSON.stringify(selfRenewal.value)
    selfRenewalReady.value = true
  } catch (error) {
    if (controller.signal.aborted) return
    selfRenewalReady.value = false
    selfRenewalError.value = error.message
  } finally {
    selfRenewalLoading.value = false
  }
}

const saveLogin = async () => {
  if (!loginReady.value || loginLoading.value || loginSaving.value) return
  if (
    loginMode.value === 'custom' &&
    (!Number.isSafeInteger(loginHours.value) || loginHours.value < 1 || loginHours.value > 8760)
  ) {
    loginError.value = '登录有效期需为 1 至 8760 之间的整数小时'
    showToast(loginError.value, 'error')
    return
  }
  loginSaving.value = true
  loginError.value = ''
  try {
    const response = await saveAdminLoginSettingsApi(
      { sessionTimeoutHours: loginMode.value === 'default' ? null : loginHours.value },
      { signal: controller.signal }
    )
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '保存登录设置失败'))
    applyLogin(response.data)
    showToast('登录设置已保存，下次登录生效', 'success')
  } catch (error) {
    if (!controller.signal.aborted) loginError.value = error.message
  } finally {
    loginSaving.value = false
  }
}

const savePresets = async () => {
  if (!presetsReady.value || presetsLoading.value || presetsSaving.value) return
  presetsSaving.value = true
  presetsError.value = ''
  try {
    const response = await saveApiKeyQuickAdjustSettingsApi(presets.value, {
      signal: controller.signal
    })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '保存快捷设置失败'))
    presets.value = response.data
    presetsBaseline.value = JSON.stringify(presets.value)
    showToast('快捷设置已保存', 'success')
  } catch (error) {
    if (!controller.signal.aborted) presetsError.value = error.message
  } finally {
    presetsSaving.value = false
  }
}

const saveSelfRenewal = async () => {
  if (!selfRenewalReady.value || selfRenewalLoading.value || selfRenewalSaving.value) return
  const { renewalDays, cooldownDays, maxExpiryDays } = selfRenewal.value
  if (!Number.isSafeInteger(renewalDays) || renewalDays < 1 || renewalDays > 3650) {
    selfRenewalError.value = '单次续期天数须为 1 至 3650 之间的整数'
    showToast(selfRenewalError.value, 'error')
    return
  }
  if (!Number.isSafeInteger(cooldownDays) || cooldownDays < 0 || cooldownDays > 365) {
    selfRenewalError.value = '冷却间隔天数须为 0 至 365 之间的整数'
    showToast(selfRenewalError.value, 'error')
    return
  }
  if (!Number.isSafeInteger(maxExpiryDays) || maxExpiryDays < 0 || maxExpiryDays > 36500) {
    selfRenewalError.value = '有效期上限天数须为 0 至 36500 之间的整数'
    showToast(selfRenewalError.value, 'error')
    return
  }
  selfRenewalSaving.value = true
  selfRenewalError.value = ''
  try {
    const response = await saveApiKeySelfRenewalSettingsApi(selfRenewal.value, {
      signal: controller.signal
    })
    if (controller.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '保存自助续期设置失败'))
    selfRenewal.value = { ...response.data }
    selfRenewalBaseline.value = JSON.stringify(selfRenewal.value)
    showToast('自助续期设置已保存', 'success')
  } catch (error) {
    if (!controller.signal.aborted) selfRenewalError.value = error.message
  } finally {
    selfRenewalSaving.value = false
  }
}

onMounted(() => {
  loadLogin()
  loadPresets()
  loadSelfRenewal()
})
onBeforeUnmount(() => controller.abort())
</script>

<style scoped>
.as-card {
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.as-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--divider-color);
  background: var(--surface-muted);
}
.as-card__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}
.as-card__desc {
  margin: 2px 0 0;
  font-size: 13px;
  color: var(--text-secondary);
}
.as-card__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.as-card__body {
  padding: 16px;
}
.as-dirty-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-size: 13px;
  font-weight: 500;
}
html.dark .as-dirty-badge {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.as-custom-box {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
}
.as-input-group {
  display: inline-flex;
  align-items: center;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  overflow: hidden;
}
.as-hours-input {
  width: 108px;
  height: 32px;
  border: 0 !important;
  box-shadow: none !important;
  background: transparent;
}
.as-input-unit {
  padding: 0 10px;
  border-left: 1px solid var(--divider-color);
  color: var(--text-secondary);
  font-size: 13px;
}
.as-preset-pill {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 11px;
  border-radius: 9999px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    color 0.15s ease,
    background-color 0.15s ease;
}
.as-preset-pill:hover {
  color: var(--text-primary);
}
.as-preset-pill.is-active {
  border-color: var(--primary-color);
  background: color-mix(in srgb, var(--primary-color) 12%, var(--surface-color));
  color: var(--primary-color);
}
</style>
