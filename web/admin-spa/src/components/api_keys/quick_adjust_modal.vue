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
            <div class="mb-2 flex items-center justify-between gap-2">
              <h4 class="font-semibold text-gray-800 dark:text-gray-200">{{ apiKey.name }}</h4>
              <span
                v-if="isPrepaid"
                class="rounded bg-teal-100 px-2 py-0.5 text-sm font-medium text-teal-700 dark:bg-teal-900/40 dark:text-teal-300"
              >
                预付费
              </span>
            </div>
            <p v-if="isPrepaid" class="text-sm text-gray-600 dark:text-gray-400">
              当前预付费余额：{{ currentPrepaidBalanceText }}
            </p>
            <p v-else class="text-sm text-gray-600 dark:text-gray-400">
              当前总额度：{{ currentTotalCostLimitText }}
            </p>
            <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
              当前过期时间：{{ currentExpiresAtText }}
            </p>
          </div>

          <!-- 预付费手工调账 -->
          <div v-if="isPrepaid" class="space-y-3">
            <div class="flex items-center justify-between gap-2">
              <label class="text-sm font-semibold text-gray-700 dark:text-gray-300">
                预付费余额调账 (美元)
              </label>
              <div class="inline-flex rounded-lg border border-gray-200 p-0.5 dark:border-gray-600">
                <button
                  class="rounded-md px-2.5 py-1 text-sm font-medium transition-colors"
                  :class="
                    adjustDirection === 'add'
                      ? 'bg-emerald-600 text-white'
                      : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'
                  "
                  type="button"
                  @click="setAdjustDirection('add')"
                >
                  增加余额 (+)
                </button>
                <button
                  class="rounded-md px-2.5 py-1 text-sm font-medium transition-colors"
                  :class="
                    adjustDirection === 'deduct'
                      ? 'bg-rose-600 text-white'
                      : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'
                  "
                  type="button"
                  @click="setAdjustDirection('deduct')"
                >
                  扣减余额 (-)
                </button>
              </div>
            </div>

            <div class="flex flex-wrap gap-2">
              <button
                v-for="amount in costPresets"
                :key="amount"
                class="rounded-lg px-3 py-1 text-sm font-medium transition-colors"
                :class="
                  adjustDirection === 'deduct'
                    ? 'bg-rose-50 text-rose-700 hover:bg-rose-100 dark:bg-rose-900/30 dark:text-rose-300 dark:hover:bg-rose-900/50'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
                "
                type="button"
                @click="applyBalancePreset(amount)"
              >
                {{ adjustDirection === 'deduct' ? `-$${amount}` : `+$${amount}` }}
              </button>
              <button
                class="rounded-lg bg-gray-100 px-3 py-1 text-sm font-medium hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                type="button"
                @click="form.adjustBalance = ''"
              >
                清空
              </button>
            </div>

            <input
              v-model="form.adjustBalance"
              class="form-input w-full border-transparent dark:border-transparent dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-400"
              :placeholder="
                adjustDirection === 'deduct'
                  ? '输入扣减金额（可直接输入负数如 -20）'
                  : '留空表示不调整余额（支持正负数）'
              "
              step="0.01"
              type="number"
            />

            <p v-if="prepaidPreviewText" class="text-sm" :class="prepaidPreviewClass">
              {{ prepaidPreviewText }}
            </p>

            <div>
              <label class="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300">
                调账原因
                <span class="text-red-500">*</span>
              </label>
              <input
                v-model="form.reason"
                class="form-input w-full border-transparent dark:border-transparent dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-400"
                maxlength="200"
                placeholder="请填写手工调账原因（必填，最多 200 字）"
                type="text"
              />
            </div>

            <p
              class="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:border-teal-800/60 dark:bg-teal-900/20 dark:text-teal-200"
            >
              <i class="i-lucide-info mr-1" />
              预付费模式暂不支持切回后付费，扣减下限为 0。
            </p>
          </div>

          <!-- 后付费调整总额度 -->
          <div v-else class="space-y-3">
            <div class="flex items-center justify-between gap-2">
              <label class="text-sm font-semibold text-gray-700 dark:text-gray-300">
                调整总额度 (美元)
              </label>
              <div class="inline-flex rounded-lg border border-gray-200 p-0.5 dark:border-gray-600">
                <button
                  class="rounded-md px-2.5 py-1 text-sm font-medium transition-colors"
                  :class="
                    adjustDirection === 'add'
                      ? 'bg-emerald-600 text-white'
                      : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'
                  "
                  type="button"
                  @click="setAdjustDirection('add')"
                >
                  增加 (+)
                </button>
                <button
                  class="rounded-md px-2.5 py-1 text-sm font-medium transition-colors"
                  :class="
                    adjustDirection === 'deduct'
                      ? 'bg-rose-600 text-white'
                      : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'
                  "
                  type="button"
                  @click="setAdjustDirection('deduct')"
                >
                  扣减 (-)
                </button>
              </div>
            </div>

            <div class="flex flex-wrap gap-2">
              <button
                v-for="amount in costPresets"
                :key="amount"
                class="rounded-lg px-3 py-1 text-sm font-medium transition-colors"
                :class="
                  adjustDirection === 'deduct'
                    ? 'bg-rose-50 text-rose-700 hover:bg-rose-100 dark:bg-rose-900/30 dark:text-rose-300 dark:hover:bg-rose-900/50'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
                "
                type="button"
                @click="applyCostPreset(amount)"
              >
                {{ adjustDirection === 'deduct' ? `-$${amount}` : `+$${amount}` }}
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
              :placeholder="
                adjustDirection === 'deduct'
                  ? '输入扣减金额（或直接输入负数如 -50）'
                  : '留空表示不调整额度（支持正负数）'
              "
              step="0.01"
              type="number"
            />
            <p v-if="costLimitPreviewText" class="text-sm" :class="costLimitPreviewClass">
              {{ costLimitPreviewText }}
            </p>
            <p
              v-if="adjustDirection === 'deduct' || (resolvedCostDelta !== null && resolvedCostDelta < 0)"
              class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-200"
            >
              <i class="i-lucide-triangle-alert mr-1" />
              未消费的 Key 不可扣减至 $0（0 代表无限制），如需停用请直接禁用该 Key；已消费 Key 最低扣至已用额度。
            </p>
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

          <!-- 后付费可选操作备注 -->
          <div v-if="!isPrepaid">
            <label class="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300">
              操作备注 (可选)
            </label>
            <input
              v-model="form.reason"
              class="form-input w-full border-transparent dark:border-transparent dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-400"
              maxlength="200"
              placeholder="可选，记录本次调整原因（最多 200 字）"
              type="text"
            />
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
            :disabled="!canSubmit"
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
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'

import ModalTransition from '@/components/common/modal_transition.vue'
import { registerModalEscape } from '@/libs/modal_escape'
import { formatBalance, formatNumberTrimmed } from '@/libs/api_key_change_history'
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

const round6 = (value) => Math.round(value * 1e6) / 1e6
const generateAdjustRequestId = () => {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
}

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
    const response = await httpApis.getApiKeyQuickAdjustSettingsApi({
      signal: presetsController.signal
    })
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

const adjustDirection = ref('add') // 'add' | 'deduct'
const adjustRequestId = ref(generateAdjustRequestId())

const form = reactive({
  addCostLimit: '',
  adjustBalance: '',
  extendAmount: '',
  extendUnit: 'days',
  enableKey: false,
  reason: ''
})

// 修改预付费调账参数时生成新的幂等 requestId；提交失败时不改动表单从而复用同一个 requestId 安全重试
watch(
  [() => form.adjustBalance, () => form.reason, () => adjustDirection.value, () => props.apiKey.id],
  () => {
    adjustRequestId.value = generateAdjustRequestId()
  }
)

// 当前值用本地 ref 跟踪，保存成功后就地更新（dialog 不关闭）
const currentTotalCostLimit = ref(parseFloat(props.apiKey.totalCostLimit || 0))
const initialPrepaidBalance = Number(props.apiKey.prepaidBalance)
const currentPrepaidBalance = ref(
  props.apiKey.prepaidBalance !== undefined &&
    props.apiKey.prepaidBalance !== null &&
    props.apiKey.prepaidBalance !== '' &&
    Number.isFinite(initialPrepaidBalance)
    ? initialPrepaidBalance
    : null
)
const currentExpiresAt = ref(props.apiKey.expiresAt || '')
const currentIsActive = ref(props.apiKey.isActive === true || props.apiKey.isActive === 'true')

// DEC_20261205_163300 预付费支持管理员手工加减余额（必填原因、扣减下限 0），暂不允许切回后付费
const isPrepaid = computed(() => props.apiKey.billingMode === 'prepaid')

const currentTotalCostLimitText = computed(() =>
  currentTotalCostLimit.value > 0 ? `$${formatNumberTrimmed(currentTotalCostLimit.value)}` : '无限制'
)

const currentPrepaidBalanceText = computed(() =>
  currentPrepaidBalance.value !== null ? formatBalance(currentPrepaidBalance.value) : '调账后更新'
)

const currentExpiresAtText = computed(() =>
  currentExpiresAt.value ? formatExpireDate(currentExpiresAt.value) : '永不过期'
)

const resolveSignedAmount = (rawValue) => {
  const raw = String(rawValue ?? '').trim()
  if (!raw) return null
  const num = Number(raw)
  if (!Number.isFinite(num) || num === 0) return null
  if (raw.startsWith('-')) return round6(num)
  return round6(adjustDirection.value === 'deduct' ? -Math.abs(num) : Math.abs(num))
}

const resolvedCostDelta = computed(() =>
  isPrepaid.value ? null : resolveSignedAmount(form.addCostLimit)
)

const resolvedBalanceDelta = computed(() =>
  isPrepaid.value ? resolveSignedAmount(form.adjustBalance) : null
)

const setAdjustDirection = (dir) => {
  adjustDirection.value = dir
  const field = isPrepaid.value ? 'adjustBalance' : 'addCostLimit'
  const raw = String(form[field] ?? '').trim()
  const num = Number(raw)
  if (raw && Number.isFinite(num) && num !== 0) {
    form[field] = dir === 'deduct' ? String(-Math.abs(num)) : String(Math.abs(num))
  }
}

const applyCostPreset = (amount) => {
  form.addCostLimit = adjustDirection.value === 'deduct' ? String(-amount) : String(amount)
}

const applyBalancePreset = (amount) => {
  form.adjustBalance = adjustDirection.value === 'deduct' ? String(-amount) : String(amount)
}

const isDeductUnlimitedBlocked = computed(
  () =>
    !isPrepaid.value &&
    resolvedCostDelta.value !== null &&
    resolvedCostDelta.value < 0 &&
    currentTotalCostLimit.value <= 0
)

const costLimitPreviewText = computed(() => {
  const delta = resolvedCostDelta.value
  if (delta === null) return ''
  if (delta > 0) {
    return `调整后总额度：$${formatNumberTrimmed(round6(currentTotalCostLimit.value + delta))}`
  }
  if (currentTotalCostLimit.value <= 0) {
    return '当前总额度为无限制，无法快捷扣减，请在编辑中设置具体额度'
  }
  const next = round6(currentTotalCostLimit.value + delta)
  if (next <= 0) {
    return '未消费的 Key 不可扣减至 $0（0 代表无限制），请保留大于 $0 的限额或直接禁用该 Key；已消费 Key 最低扣至已用额度'
  }
  return `预计调整后总额度：$${formatNumberTrimmed(next)}（受已用额度保护，未消费 Key 不可扣减至 $0）`
})

const costLimitPreviewClass = computed(() => {
  if (isDeductUnlimitedBlocked.value) return 'text-red-600 dark:text-red-400'
  if (resolvedCostDelta.value !== null && resolvedCostDelta.value < 0) {
    return 'text-amber-600 dark:text-amber-400'
  }
  return 'text-green-600 dark:text-green-400'
})

const prepaidPreviewText = computed(() => {
  const delta = resolvedBalanceDelta.value
  if (delta === null) return ''
  if (currentPrepaidBalance.value === null) {
    return delta > 0
      ? `将手工入账 +$${formatNumberTrimmed(delta)}`
      : `将尝试扣减 -$${formatNumberTrimmed(Math.abs(delta))}（扣减下限为 0）`
  }
  const next = round6(currentPrepaidBalance.value + delta)
  if (delta < 0 && next <= 0) {
    return '预计调账后余额：$0（扣减下限为 0，最多扣至当前可用余额）'
  }
  return `预计调账后余额：${formatBalance(next)}`
})

const prepaidPreviewClass = computed(() =>
  resolvedBalanceDelta.value !== null && resolvedBalanceDelta.value < 0
    ? 'text-amber-600 dark:text-amber-400'
    : 'text-green-600 dark:text-green-400'
)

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

// 额度 / 预付费余额 / 有效期各自的可保存条件
const canSaveCost = computed(
  () => !isPrepaid.value && resolvedCostDelta.value !== null && !isDeductUnlimitedBlocked.value
)
const canSavePrepaidBalance = computed(
  () => isPrepaid.value && resolvedBalanceDelta.value !== null && form.reason.trim().length > 0
)
const canSaveExpiry = computed(() => extendResolved.value !== null)
const canSubmit = computed(
  () => canSaveCost.value || canSavePrepaidBalance.value || canSaveExpiry.value
)

const applyExtendPreset = (days) => {
  form.extendAmount = String(days)
  form.extendUnit = 'days'
}

const formatExpireDate = (dateString) => formatDateTime(dateString) || ''

// 保存后付费总额度增减：成功后就地更新当前值、清空输入，不关闭 dialog
const saveCost = async (enableKey = false) => {
  if (!canSaveCost.value) return false
  try {
    const delta = resolvedCostDelta.value
    const body = {
      addCostLimit: delta
    }
    const trimmedReason = form.reason.trim()
    if (trimmedReason) {
      body.reason = trimmedReason
    }
    if (enableKey) {
      body.enableKey = true
    }
    const result = await httpApis.quickAdjustApiKeyApi(props.apiKey.id, body)
    if (isOk(result)) {
      const payload = dataOf(result, {}) || {}
      currentTotalCostLimit.value = payload.newTotalCostLimit
      form.addCostLimit = ''
      if (!canSaveExpiry.value) {
        form.reason = ''
      }
      if (payload.isActive === true) {
        currentIsActive.value = true
        form.enableKey = false
      }
      if (delta > 0) {
        showToast(`额度已增加 $${formatNumberTrimmed(delta)}`, 'success')
      } else {
        const deducted = payload.actualDeducted ?? Math.abs(delta)
        showToast(`额度已扣减 $${formatNumberTrimmed(deducted)}`, 'success')
      }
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
    showToast(error?.message || '保存失败', 'error')
  }
  return false
}

// 保存预付费余额手工调账
const savePrepaidBalance = async (enableKey = false) => {
  if (!isPrepaid.value || resolvedBalanceDelta.value === null) return false
  const trimmedReason = form.reason.trim()
  if (!trimmedReason) {
    showToast('请填写预付费调账原因', 'warning')
    return false
  }
  try {
    const delta = resolvedBalanceDelta.value
    const body = {
      adjustBalance: delta,
      reason: trimmedReason,
      requestId: adjustRequestId.value
    }
    if (enableKey) {
      body.enableKey = true
    }
    const result = await httpApis.quickAdjustApiKeyApi(props.apiKey.id, body)
    if (isOk(result)) {
      const payload = dataOf(result, {}) || {}
      if (payload.newBalance !== undefined) {
        currentPrepaidBalance.value = payload.newBalance
      }
      form.adjustBalance = ''
      if (!canSaveExpiry.value) {
        form.reason = ''
      }
      adjustRequestId.value = generateAdjustRequestId()
      if (payload.isActive === true) {
        currentIsActive.value = true
        form.enableKey = false
      }
      const actual = Number(payload.actualAmount ?? delta)
      showToast(
        actual > 0
          ? `预付费余额已增加 $${formatNumberTrimmed(actual)}`
          : `预付费余额已扣减 $${formatNumberTrimmed(Math.abs(actual))}`,
        'success'
      )
      emit('success', {
        keyId: props.apiKey.id,
        prepaidBalance: payload.newBalance,
        isActive: payload.isActive
      })
      return true
    } else {
      showToast(msgOf(result, '保存失败'), 'error')
    }
  } catch (error) {
    showToast(error?.message || '保存失败', 'error')
  }
  return false
}

// 保存有效期：成功后就地更新当前值、重置选择，不关闭 dialog；只回传本条变更给父级就地 patch
const saveExpiry = async (enableKey = false) => {
  if (!canSaveExpiry.value) return false
  try {
    const body = {
      extendAmount: extendResolved.value.amount,
      extendUnit: extendResolved.value.unit
    }
    const trimmedReason = form.reason.trim()
    if (trimmedReason) {
      body.reason = trimmedReason
    }
    if (enableKey) {
      body.enableKey = true
    }
    const result = await httpApis.quickAdjustApiKeyApi(props.apiKey.id, body)
    if (isOk(result)) {
      const payload = dataOf(result, {}) || {}
      currentExpiresAt.value = payload.newExpiresAt
      form.extendAmount = ''
      form.reason = ''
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
    showToast(error?.message || '保存失败', 'error')
  }
  return false
}

const save = async (closeAfter = false) => {
  if (isPrepaid.value && resolvedBalanceDelta.value !== null && !form.reason.trim()) {
    showToast('预付费手工调账必须填写原因', 'warning')
    return
  }
  if (!canSubmit.value) {
    showToast('请先输入要调整的额度、余额或有效期', 'warning')
    return
  }
  saving.value = true
  try {
    const shouldEnable = !currentIsActive.value && form.enableKey
    if (canSaveCost.value && !(await saveCost(shouldEnable && !canSaveExpiry.value))) return
    if (
      canSavePrepaidBalance.value &&
      !(await savePrepaidBalance(shouldEnable && !canSaveExpiry.value))
    ) {
      return
    }
    if (canSaveExpiry.value && !(await saveExpiry(shouldEnable))) return
    if (closeAfter) visible.value = false
  } finally {
    saving.value = false
  }
}
</script>
