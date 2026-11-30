<template>
  <section class="gm-panel max-w-5xl space-y-4 text-sm">
    <div class="gm-topbar">
      <div class="gm-topbar__left">
        <span class="t-text-secondary">
          Grok 图片、视频与服务端工具单价（上游实付另记真实成本）
        </span>
        <span v-if="overrideCount > 0" class="gm-override-pill">
          已覆盖 {{ overrideCount }} 项
        </span>
        <span v-if="dirty" class="gm-dirty-badge">未保存</span>
      </div>
      <div class="gm-topbar__right">
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="saving || loading || (overrideCount === 0 && !dirty)"
          type="button"
          @click="showResetAllConfirm = true"
        >
          <i class="i-lucide-rotate-ccw" />
          全部恢复内置
        </button>
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="loading || saving"
          type="button"
          @click="loadConfig"
        >
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          刷新
        </button>
        <button
          class="btn btn-primary h-8 px-3 text-sm"
          :disabled="saving || loading || !dirty"
          type="button"
          @click="saveConfig"
        >
          <i :class="saving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'" />
          {{ saving ? '保存中...' : '保存' }}
        </button>
      </div>
    </div>

    <div v-if="loading && !modelNames.length" class="py-12 text-center">
      <div class="loading-spinner mx-auto mb-3"></div>
      <p class="t-text-secondary">正在加载 Grok 计费配置...</p>
    </div>

    <div
      v-else-if="loadFailed"
      class="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300"
    >
      <span>{{ loadError || '加载 Grok 计费配置失败' }}</span>
      <button class="btn btn-secondary h-7 px-2.5 text-sm" type="button" @click="loadConfig">
        重试
      </button>
    </div>

    <template v-else>
      <div class="space-y-4">
        <div v-for="modelName in modelNames" :key="modelName" class="gm-card">
          <header class="gm-card__head">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="gm-card__title">
                {{ modelName === 'grok-server-tools' ? 'Grok 服务端工具（所有模型）' : modelName }}
              </h3>
              <span class="gm-mode-pill">
                {{
                  draft[modelName]?.mode === 'server_tools'
                    ? '按上游报告用量计费'
                    : modeLabel(draft[modelName]?.mode)
                }}
              </span>
              <span v-if="hasModelDiffFromBuiltin(modelName)" class="gm-override-pill">已覆盖</span>
            </div>
            <button
              class="btn btn-secondary h-7 px-2.5 text-xs"
              :disabled="saving || !hasModelDiffFromBuiltin(modelName)"
              type="button"
              @click="resetModel(modelName)"
            >
              恢复内置
            </button>
          </header>

          <div class="gm-card__body">
            <!-- 基础单价 -->
            <div v-if="flatFieldsFor(modelName).length" class="gm-group">
              <div class="gm-group__title">基础单价</div>
              <div class="gm-grid">
                <label
                  v-for="field in flatFieldsFor(modelName)"
                  :key="`${modelName}-${field.key}`"
                  class="gm-field"
                >
                  <span class="gm-field__head">
                    <span class="gm-field__label">{{ field.label }}</span>
                    <span
                      v-if="isFlatChanged(modelName, field.key)"
                      class="gm-field__base"
                      :title="`内置默认值：$${builtin[modelName]?.[field.key]}`"
                    >
                      内置 ${{ builtin[modelName]?.[field.key] }}
                    </span>
                  </span>
                  <div class="gm-input-group">
                    <span class="gm-prefix">$</span>
                    <input
                      v-model.number="draft[modelName][field.key]"
                      class="form-input gm-input"
                      min="0"
                      step="0.001"
                      type="number"
                    />
                    <span class="gm-suffix">{{ field.unit }}</span>
                  </div>
                </label>
              </div>
            </div>

            <!-- 服务端工具单价 -->
            <div v-if="draft[modelName].xai_tool_costs_per_unit" class="gm-group">
              <div class="gm-group__title">服务端工具调用单价</div>
              <div class="gm-grid">
                <label
                  v-for="(value, unit) in draft[modelName].xai_tool_costs_per_unit"
                  :key="unit"
                  class="gm-field"
                >
                  <span class="gm-field__head">
                    <span class="gm-field__label">{{ toolUnitLabels[unit] || unit }}</span>
                    <span
                      v-if="isTierChanged(modelName, 'xai_tool_costs_per_unit', unit)"
                      class="gm-field__base"
                    >
                      内置 ${{ builtin[modelName]?.xai_tool_costs_per_unit?.[unit] }}
                    </span>
                  </span>
                  <div class="gm-input-group">
                    <span class="gm-prefix">$</span>
                    <input
                      v-model.number="draft[modelName].xai_tool_costs_per_unit[unit]"
                      class="form-input gm-input"
                      min="0"
                      step="0.0001"
                      type="number"
                    />
                    <span class="gm-suffix">/单位</span>
                  </div>
                </label>
              </div>
            </div>

            <!-- 图片分档 -->
            <div v-if="draft[modelName].xai_image_output_tiers" class="gm-group">
              <div class="gm-group__title">图片输出分档</div>
              <div class="gm-grid">
                <label
                  v-for="(value, tier) in draft[modelName].xai_image_output_tiers"
                  :key="`${modelName}-img-${tier}`"
                  class="gm-field"
                >
                  <span class="gm-field__head">
                    <span class="gm-field__label">档位 {{ tier }}</span>
                    <span
                      v-if="isTierChanged(modelName, 'xai_image_output_tiers', tier)"
                      class="gm-field__base"
                    >
                      内置 ${{ builtin[modelName]?.xai_image_output_tiers?.[tier] }}
                    </span>
                  </span>
                  <div class="gm-input-group">
                    <span class="gm-prefix">$</span>
                    <input
                      v-model.number="draft[modelName].xai_image_output_tiers[tier]"
                      class="form-input gm-input"
                      min="0"
                      step="0.001"
                      type="number"
                    />
                    <span class="gm-suffix">/张</span>
                  </div>
                </label>
              </div>
            </div>

            <!-- 视频分档 -->
            <div v-if="draft[modelName].xai_video_output_tiers" class="gm-group">
              <div class="gm-group__title">视频输出分档</div>
              <div class="gm-grid">
                <label
                  v-for="(value, tier) in draft[modelName].xai_video_output_tiers"
                  :key="`${modelName}-vid-${tier}`"
                  class="gm-field"
                >
                  <span class="gm-field__head">
                    <span class="gm-field__label">档位 {{ tier }}</span>
                    <span
                      v-if="isTierChanged(modelName, 'xai_video_output_tiers', tier)"
                      class="gm-field__base"
                    >
                      内置 ${{ builtin[modelName]?.xai_video_output_tiers?.[tier] }}
                    </span>
                  </span>
                  <div class="gm-input-group">
                    <span class="gm-prefix">$</span>
                    <input
                      v-model.number="draft[modelName].xai_video_output_tiers[tier]"
                      class="form-input gm-input"
                      min="0"
                      step="0.001"
                      type="number"
                    />
                    <span class="gm-suffix">/秒</span>
                  </div>
                </label>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="updatedAt" class="t-text-secondary text-xs tabular-nums">
        最后更新：{{ formatDateTime(updatedAt) }}
        <span v-if="updatedBy">· {{ updatedBy }}</span>
      </div>
    </template>

    <ConfirmModal
      cancel-text="取消"
      confirm-text="确认恢复"
      message="确定将所有 Grok 媒体与工具单价覆盖全部恢复为内置默认值吗？此操作会立即保存生效。"
      :show="showResetAllConfirm"
      title="确认全部恢复内置单价"
      type="warning"
      @cancel="showResetAllConfirm = false"
      @confirm="confirmResetAll"
    />
  </section>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'

import ConfirmModal from '@/components/common/confirm_modal.vue'
import { isOk, msgOf } from '@/libs/http_envelope'
import * as httpApis from '@/libs/http_apis'
import { showToast, formatDateTime } from '@/libs/tools'

defineOptions({
  name: 'GrokMediaPricingSection'
})

const loading = ref(true)
const loadFailed = ref(false)
const loadError = ref('')
const saving = ref(false)
const showResetAllConfirm = ref(false)
const draft = ref({})
const builtin = ref({})
const overlay = ref({})
const baseline = ref('')
const updatedAt = ref(null)
const updatedBy = ref(null)

const modeLabel = (mode) =>
  ({
    image_generation: '图片生成',
    image: '图片',
    video_generation: '视频生成',
    video: '视频',
    server_tools: '服务端工具'
  })[mode] ??
  mode ??
  '-'

const modelNames = computed(() => Object.keys(draft.value || {}))
const dirty = computed(() => baseline.value !== '' && JSON.stringify(draft.value) !== baseline.value)
const overrideCount = computed(() =>
  modelNames.value.filter((name) => hasModelDiffFromBuiltin(name)).length
)

const toolUnitLabels = {
  web_search_calls: '网页搜索 / 次',
  x_posts_fetched: 'X 帖子 / 篇',
  x_users_fetched: 'X 用户资料 / 份',
  code_interpreter_calls: '代码执行 / 次',
  file_search_calls: '集合搜索 / 次',
  document_search_calls: '文件附件搜索 / 次'
}

const flatFieldsFor = (modelName) => {
  const model = draft.value[modelName] || {}
  const fields = []
  if (model.input_cost_per_image !== undefined) {
    fields.push({ key: 'input_cost_per_image', label: '输入图片', unit: '/张' })
  }
  if (model.output_cost_per_image !== undefined) {
    fields.push({ key: 'output_cost_per_image', label: '默认输出图片', unit: '/张' })
  }
  if (model.input_cost_per_video_per_second !== undefined) {
    fields.push({ key: 'input_cost_per_video_per_second', label: '输入视频', unit: '/秒' })
  }
  if (model.output_cost_per_video_per_second !== undefined) {
    fields.push({ key: 'output_cost_per_video_per_second', label: '默认输出视频', unit: '/秒' })
  }
  return fields
}

const isFlatChanged = (modelName, key) => {
  const cur = draft.value[modelName]?.[key]
  const base = builtin.value[modelName]?.[key]
  return cur !== undefined && base !== undefined && Number(cur) !== Number(base)
}

const isTierChanged = (modelName, field, tier) => {
  const cur = draft.value[modelName]?.[field]?.[tier]
  const base = builtin.value[modelName]?.[field]?.[tier]
  return cur !== undefined && base !== undefined && Number(cur) !== Number(base)
}

const hasModelDiffFromBuiltin = (modelName) => {
  const current = draft.value[modelName]
  const base = builtin.value[modelName]
  if (!current || !base) return Boolean(overlay.value?.[modelName] && Object.keys(overlay.value[modelName]).length)
  for (const key of [
    'input_cost_per_image',
    'output_cost_per_image',
    'input_cost_per_video_per_second',
    'output_cost_per_video_per_second'
  ]) {
    if (current[key] !== undefined && Number(current[key]) !== Number(base[key])) return true
  }
  for (const field of ['xai_image_output_tiers', 'xai_video_output_tiers', 'xai_tool_costs_per_unit']) {
    if (!current[field]) continue
    for (const [tier, value] of Object.entries(current[field])) {
      if (Number(value) !== Number(base[field]?.[tier])) return true
    }
  }
  return false
}

const applyConfig = (data) => {
  draft.value = structuredClone(data.models || {})
  builtin.value = structuredClone(data.builtin || {})
  overlay.value = structuredClone(data.overlay || {})
  baseline.value = JSON.stringify(draft.value)
  updatedAt.value = data.updatedAt || null
  updatedBy.value = data.updatedBy || null
}

const loadConfig = async () => {
  loading.value = true
  loadFailed.value = false
  loadError.value = ''
  try {
    const result = await httpApis.getGrokMediaPricingApi()
    if (!isOk(result)) {
      throw new Error(msgOf(result) || '加载失败')
    }
    applyConfig(result.data || {})
  } catch (error) {
    loadFailed.value = true
    loadError.value = error?.message || '加载失败'
  } finally {
    loading.value = false
  }
}

const buildOverlayPayload = () => {
  const models = {}
  for (const [name, current] of Object.entries(draft.value || {})) {
    const base = builtin.value[name] || {}
    const entry = {}
    for (const key of [
      'input_cost_per_image',
      'output_cost_per_image',
      'input_cost_per_video_per_second',
      'output_cost_per_video_per_second'
    ]) {
      if (current[key] !== undefined && Number(current[key]) !== Number(base[key])) {
        entry[key] = Number(current[key])
      }
    }
    for (const tierField of [
      'xai_image_output_tiers',
      'xai_video_output_tiers',
      'xai_tool_costs_per_unit'
    ]) {
      if (!current[tierField]) continue
      const tiers = {}
      for (const [tier, value] of Object.entries(current[tierField])) {
        const baseValue = base[tierField]?.[tier]
        if (Number(value) !== Number(baseValue)) {
          tiers[tier] = Number(value)
        }
      }
      if (Object.keys(tiers).length > 0) {
        entry[tierField] = tiers
      }
    }
    if (Object.keys(entry).length > 0) {
      models[name] = entry
    }
  }
  return models
}

const saveConfig = async () => {
  saving.value = true
  try {
    const result = await httpApis.updateGrokMediaPricingApi({
      models: buildOverlayPayload(),
      baseUpdatedAt: updatedAt.value
    })
    if (!isOk(result)) {
      if (result?.code === 409) {
        showToast(msgOf(result) || '配置已被其他人更新，已重新加载', 'error')
        await loadConfig()
        return
      }
      throw new Error(msgOf(result) || '保存失败')
    }
    applyConfig(result.data || {})
    showToast('Grok 媒体计费已保存', 'success')
  } catch (error) {
    showToast(error?.message || '保存失败', 'error')
  } finally {
    saving.value = false
  }
}

const resetModel = (modelName) => {
  if (!builtin.value[modelName]) return
  draft.value[modelName] = structuredClone(builtin.value[modelName])
}

const confirmResetAll = async () => {
  showResetAllConfirm.value = false
  await resetAll()
}

const resetAll = async () => {
  saving.value = true
  try {
    const result = await httpApis.resetGrokMediaPricingApi({
      baseUpdatedAt: updatedAt.value
    })
    if (!isOk(result)) {
      if (result?.code === 409) {
        showToast(msgOf(result) || '配置已被其他人更新，已重新加载', 'error')
        await loadConfig()
        return
      }
      throw new Error(msgOf(result) || '重置失败')
    }
    applyConfig(result.data || {})
    showToast('已恢复全部内置媒体价', 'success')
  } catch (error) {
    showToast(error?.message || '重置失败', 'error')
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  loadConfig()
})
</script>

<style scoped>
.gm-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--divider-color);
}
.gm-topbar__left,
.gm-topbar__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.gm-dirty-badge,
.gm-override-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-size: 12px;
  font-weight: 600;
}
html.dark .gm-dirty-badge,
html.dark .gm-override-pill {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.gm-card {
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.gm-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--divider-color);
  background: var(--surface-muted);
}
.gm-card__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}
.gm-mode-pill {
  padding: 1px 8px;
  border-radius: 9999px;
  background: var(--surface-color);
  border: 1px solid var(--border-color);
  font-size: 12px;
  color: var(--text-secondary);
}
.gm-card__body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px;
}
.gm-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.gm-group__title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-secondary);
}
.gm-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}
@media (min-width: 640px) {
  .gm-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (min-width: 1024px) {
  .gm-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
.gm-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
}
.gm-field__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.gm-field__label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
}
.gm-field__base {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: #b45309;
}
html.dark .gm-field__base {
  color: #fbbf24;
}
.gm-input-group {
  display: flex;
  align-items: center;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  overflow: hidden;
}
.gm-prefix {
  padding: 0 8px 0 10px;
  color: var(--text-muted);
  font-size: 13px;
}
.gm-input {
  min-width: 0;
  flex: 1;
  height: 32px;
  padding-left: 2px !important;
  border: 0 !important;
  box-shadow: none !important;
  background: transparent;
  font-variant-numeric: tabular-nums;
}
.gm-suffix {
  padding: 0 9px;
  border-left: 1px solid var(--divider-color);
  color: var(--text-secondary);
  font-size: 12px;
  white-space: nowrap;
}
</style>
