<template>
  <ModalTransition @after-leave="onClosed">
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-4"
      @click.self="!saving && requestClose()"
    >
      <div
        class="modal-content mx-auto flex max-h-[90vh] w-full max-w-md flex-col p-4 dark:bg-gray-800"
      >
        <div class="mb-3 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div
              class="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-amber-500 to-orange-600"
            >
              <i class="i-lucide-zap text-white" />
            </div>
            <h3 class="text-xl font-bold text-gray-900 dark:text-gray-100">快捷调整</h3>
          </div>
          <button
            class="text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-200"
            :disabled="saving"
            @click="requestClose"
          >
            <i class="i-lucide-x text-xl" />
          </button>
        </div>

        <div class="modal-scroll-content custom-scrollbar flex-1 space-y-3" :inert="saving">
          <p v-if="presetsLoading" class="text-sm text-gray-500 dark:text-gray-400" role="status">正在加载快捷选项...</p>
          <div v-if="presetsError" class="text-sm text-red-600 dark:text-red-400" role="alert">
            {{ presetsError }}，可手动输入。
            <button class="underline" :disabled="presetsLoading" type="button" @click="loadPresets">重新加载</button>
          </div>
          <!-- API Key 信息 -->
          <div
            class="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-900/40 dark:bg-blue-900/20"
          >
            <h4 class="mb-2 font-semibold text-gray-800 dark:text-gray-200">{{ apiKey.name }}</h4>
            <p class="text-sm text-gray-600 dark:text-gray-400">
              当前总额度：{{ currentTotalCostLimitText }}
            </p>
            <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
              当前过期时间：{{ currentExpiresAtText }}
            </p>
          </div>

          <!-- 增加总额度 -->
          <div>
            <label class="mb-3 block text-sm font-semibold text-gray-700 dark:text-gray-300">
              增加总额度 (美元)
            </label>
            <div
              v-if="isPrepaid"
              class="rounded-lg bg-gray-50 p-3 text-sm text-gray-500 dark:bg-gray-700/50 dark:text-gray-400"
            >
              此 API Key 为预付费模式，请通过充值调整余额，无法在此修改额度上限
            </div>
            <div v-else class="space-y-3">
              <div class="flex flex-wrap gap-2">
                <button
                  v-for="amount in costPresets"
                  :key="amount"
                  class="rounded-lg bg-gray-100 px-3 py-1 text-sm font-medium hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                  type="button"
                  @click="form.addCostLimit = String(amount)"
                >
                  +${{ amount }}
                </button>
                <button
                  class="rounded-lg bg-gray-100 px-3 py-1 text-sm font-medium hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                  type="button"
                  @click="form.addCostLimit = ''"
                >
                  清空
                </button>
              </div>
              <input
                v-model="form.addCostLimit"
                class="form-input w-full border-transparent dark:border-transparent dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-400"
                min="0"
                placeholder="留空表示不调整额度"
                step="0.01"
                type="number"
              />
              <p v-if="newTotalCostLimitText" class="text-sm text-green-600 dark:text-green-400">
                调整后总额度：{{ newTotalCostLimitText }}
              </p>
            </div>
          </div>

          <!-- 延长有效期 -->
          <div>
            <label class="mb-3 block text-sm font-semibold text-gray-700 dark:text-gray-300">
              延长有效期
            </label>
            <div class="space-y-3">
              <div class="flex flex-wrap gap-2">
                <button
                  v-for="preset in extendPresets"
                  :key="preset"
                  class="rounded-lg bg-gray-100 px-3 py-1 text-sm font-medium hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                  type="button"
                  @click="applyExtendPreset(preset)"
                >
                  {{ preset }} 天
                </button>
                <button
                  class="rounded-lg bg-gray-100 px-3 py-1 text-sm font-medium hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                  type="button"
                  @click="form.extendAmount = ''"
                >
                  清空
                </button>
              </div>
              <div class="flex gap-2">
                <input
                  v-model="form.extendAmount"
                  class="form-input flex-1 border-transparent dark:border-transparent dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-400"
                  min="0"
                  placeholder="数量"
                  step="1"
                  type="number"
                />
                <div class="w-28">
                  <CustomDropdown
                    v-model="form.extendUnit"
                    accent="blue"
                    :options="extendUnitOptions"
                    placeholder="单位"
                  />
                </div>
              </div>
              <p v-if="newExpiresAtText" class="text-sm text-green-600 dark:text-green-400">
                延长后过期时间：{{ newExpiresAtText }}
              </p>
            </div>
          </div>

          <div
            v-if="!currentIsActive"
            class="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-200"
          >
            <p class="font-medium">
              <i class="i-lucide-triangle-alert mr-1" />
              当前 Key 处于手动禁用状态，仅调整额度或有效期不会自动恢复启用。
            </p>
            <label class="mt-2 flex cursor-pointer items-center gap-2">
              <input
                v-model="form.enableKey"
                class="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700"
                type="checkbox"
              />
              <span>保存时同时恢复启用此 Key</span>
            </label>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-2 border-t border-gray-200 pt-3 dark:border-gray-700">
          <DialogSaveActions
            class="w-full"
            :disabled="!canSaveCost && !canSaveExpiry"
            :loading="saving"
            @cancel="requestClose"
            @save="save"
          />
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'

import ModalTransition from '@/components/common/modal_transition.vue'
import { registerModalEscape } from '@/libs/modal_escape'
import { showToast, formatDateTime } from '@/libs/tools'
import * as httpApis from '@/libs/http_apis'
import { isOk, msgOf, dataOf } from '@/libs/http_envelope'

const props = defineProps({
  apiKey: {
    type: Object,
    required: true
  }
})

const emit = defineEmits(['close', 'success'])

// 弹窗动画：挂载后置 visible 触发进入，关闭时先播退出动画再通知父级卸载
const visible = ref(false)
const saving = ref(false)
const requestClose = () => {
  if (saving.value) return
  visible.value = false
}
const onClosed = () => emit('close')

let releaseEsc = null
onMounted(() => {
  visible.value = true
  releaseEsc = registerModalEscape(requestClose)
  loadPresets()
})

const costPresets = ref([])
const extendPresets = ref([])
const presetsLoading = ref(false)
const presetsError = ref('')
const presetsController = new AbortController()
const loadPresets = async () => {
  presetsLoading.value = true
  presetsError.value = ''
  try {
    const response = await httpApis.getApiKeyQuickAdjustSettingsApi({ signal: presetsController.signal })
    if (presetsController.signal.aborted) return
    if (!isOk(response)) throw new Error(msgOf(response, '加载快捷选项失败'))
    costPresets.value = response.data.costPresets
    extendPresets.value = response.data.extendPresets
  } catch (error) {
    if (!presetsController.signal.aborted) presetsError.value = error.message
  } finally {
    presetsLoading.value = false
  }
}
onBeforeUnmount(() => {
  presetsController.abort()
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})
const extendUnitOptions = [
  { value: 'hours', label: '小时' },
  { value: 'days', label: '天' },
  { value: 'months', label: '月' }
]

const form = reactive({
  addCostLimit: '',
  extendAmount: '',
  extendUnit: 'days',
  enableKey: false
})

// 当前值用本地 ref 跟踪，保存成功后就地更新（dialog 不关闭）
const currentTotalCostLimit = ref(parseFloat(props.apiKey.totalCostLimit || 0))
const currentExpiresAt = ref(props.apiKey.expiresAt || '')
const currentIsActive = ref(props.apiKey.isActive === true || props.apiKey.isActive === 'true')

// 预付费 key 不能改额度上限
const isPrepaid = computed(() => props.apiKey.billingMode === 'prepaid')

// 当前总额度文案
const currentTotalCostLimitText = computed(() =>
  currentTotalCostLimit.value > 0 ? `$${currentTotalCostLimit.value}` : '无限制'
)

// 当前过期时间文案
const currentExpiresAtText = computed(() =>
  currentExpiresAt.value ? formatExpireDate(currentExpiresAt.value) : '永不过期'
)

// 调整后总额度文案
const newTotalCostLimitText = computed(() => {
  const add = parseFloat(form.addCostLimit)
  if (isPrepaid.value || isNaN(add) || add <= 0) return ''
  return `$${currentTotalCostLimit.value + add}`
})

// 实际延长数量/单位
const extendResolved = computed(() => {
  const amount = parseFloat(form.extendAmount)
  if (isNaN(amount) || amount <= 0) return null
  return { amount, unit: form.extendUnit }
})

// 延长后过期时间预览
const newExpiresAtText = computed(() => {
  const resolved = extendResolved.value
  if (!resolved) return ''
  const now = new Date()
  const base =
    currentExpiresAt.value && new Date(currentExpiresAt.value) > now
      ? new Date(currentExpiresAt.value)
      : now
  // 与后端 extendExpiry 保持一致：月固定按 30 天换算（非自然月），否则预览与实际写入会不一致
  let ms
  if (resolved.unit === 'hours') ms = resolved.amount * 60 * 60 * 1000
  else if (resolved.unit === 'months') ms = resolved.amount * 30 * 24 * 60 * 60 * 1000
  else ms = resolved.amount * 24 * 60 * 60 * 1000
  return formatExpireDate(new Date(base.getTime() + ms).toISOString())
})

// 额度/有效期各自的可保存条件
const canSaveCost = computed(() => !isPrepaid.value && parseFloat(form.addCostLimit) > 0)
const canSaveExpiry = computed(() => extendResolved.value !== null)

const applyExtendPreset = (days) => {
  form.extendAmount = String(days)
  form.extendUnit = 'days'
}

const formatExpireDate = (dateString) => formatDateTime(dateString) || ''

// 保存额度：成功后就地更新当前值、清空输入，不关闭 dialog；只回传本条变更给父级就地 patch
const saveCost = async (enableKey = false) => {
  if (!canSaveCost.value) return
  try {
    const body = {
      addCostLimit: parseFloat(form.addCostLimit)
    }
    if (enableKey) {
      body.enableKey = true
    }
    const result = await httpApis.quickAdjustApiKeyApi(props.apiKey.id, body)
    if (isOk(result)) {
      // 管理信封 data 在 result.data，禁止读顶层 newXxx
      const payload = dataOf(result, {}) || {}
      currentTotalCostLimit.value = payload.newTotalCostLimit
      form.addCostLimit = ''
      if (payload.isActive === true) {
        currentIsActive.value = true
        form.enableKey = false
      }
      showToast('额度已增加', 'success')
      emit('success', {
        keyId: props.apiKey.id,
        totalCostLimit: payload.newTotalCostLimit,
        isActive: payload.isActive
      })
      return true
    } else {
      showToast(msgOf(result, '保存失败'), 'error')
    }
  } catch (error) {
    showToast('保存失败', 'error')
  }
  return false
}

// 保存有效期：成功后就地更新当前值、重置选择，不关闭 dialog；只回传本条变更给父级就地 patch
const saveExpiry = async (enableKey = false) => {
  if (!canSaveExpiry.value) return
  try {
    const body = {
      extendAmount: extendResolved.value.amount,
      extendUnit: extendResolved.value.unit
    }
    if (enableKey) {
      body.enableKey = true
    }
    const result = await httpApis.quickAdjustApiKeyApi(props.apiKey.id, body)
    if (isOk(result)) {
      const payload = dataOf(result, {}) || {}
      currentExpiresAt.value = payload.newExpiresAt
      form.extendAmount = ''
      if (payload.isActive === true) {
        currentIsActive.value = true
        form.enableKey = false
      }
      showToast('有效期已延长', 'success')
      emit('success', {
        keyId: props.apiKey.id,
        expiresAt: payload.newExpiresAt,
        isActive: payload.isActive,
        isActivated: payload.isActivated,
        activatedAt: payload.activatedAt
      })
      return true
    } else {
      showToast(msgOf(result, '保存失败'), 'error')
    }
  } catch (error) {
    showToast('保存失败', 'error')
  }
  return false
}

const save = async (closeAfter = false) => {
  if (!canSaveCost.value && !canSaveExpiry.value) {
    showToast('请先输入要调整的额度或有效期', 'warning')
    return
  }
  saving.value = true
  try {
    const shouldEnable = !currentIsActive.value && form.enableKey
    if (canSaveCost.value && !(await saveCost(shouldEnable && !canSaveExpiry.value))) return
    if (canSaveExpiry.value && !(await saveExpiry(shouldEnable))) return
    if (closeAfter) visible.value = false
  } finally {
    saving.value = false
  }
}
</script>
