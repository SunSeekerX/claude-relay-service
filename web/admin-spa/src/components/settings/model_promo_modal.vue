<template>
  <ModalTransition>
    <div
      v-if="show"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-4"
      @click.self="close"
    >
      <div
        class="modal-content flex max-h-[min(88dvh,760px)] w-full max-w-2xl flex-col rounded-2xl bg-white shadow-xl dark:bg-gray-800"
      >
        <!-- 常驻头部 -->
        <div
          class="flex items-center justify-between gap-3 border-b border-gray-200 px-5 py-4 dark:border-gray-700"
        >
          <div class="min-w-0">
            <h3 class="truncate text-base font-bold text-gray-900 dark:text-white">
              模型限时优惠 · <span class="font-mono text-blue-600 dark:text-blue-400">{{ modelName }}</span>
            </h3>
            <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
              优惠变更只影响新请求，进行中的请求沿用开始时的优惠。
            </p>
          </div>
          <button
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            type="button"
            @click="close"
          >
            <i class="i-lucide-x" />
          </button>
        </div>

        <!-- 内部滚动正文 -->
        <div class="flex-1 space-y-4 overflow-auto px-5 py-4 text-sm">
          <!-- 启用开关与当前状态 -->
          <div
            class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-gray-50/70 px-3.5 py-2.5 dark:border-gray-700 dark:bg-gray-900/40"
          >
            <div class="flex items-center gap-2.5">
              <AppSwitch v-model="draft.enabled" />
              <span class="font-medium text-gray-800 dark:text-gray-100">启用该模型限时优惠</span>
              <span
                v-if="statusMeta.status !== 'none'"
                :class="['rounded px-2 py-0.5 text-xs font-medium', statusMeta.tone]"
              >
                {{ statusMeta.label }}
              </span>
            </div>
            <button
              v-if="hasExisting"
              class="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-600 transition hover:bg-red-100 disabled:opacity-50 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-400"
              :disabled="saving"
              type="button"
              @click="handleClear"
            >
              <i class="i-lucide-trash-2" />取消并清除优惠
            </button>
          </div>

          <!-- 折扣倍率 -->
          <div class="space-y-2">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">
              折扣倍率（0.68 = 6.8 折）
            </label>
            <div class="flex flex-wrap items-center gap-2">
              <input
                v-model="draft.factor"
                class="form-input w-28 font-num"
                max="1"
                min="0.0001"
                placeholder="0.68"
                step="0.000001"
                type="number"
              />
              <span
                v-if="discountPreviewText"
                class="rounded-md bg-orange-100 px-2 py-1 text-xs font-semibold text-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
              >
                {{ discountPreviewText }}
              </span>
              <div class="flex flex-wrap items-center gap-1">
                <button
                  v-for="preset in PROMO_FACTOR_PRESETS"
                  :key="preset.value"
                  :class="[
                    'rounded-lg border px-2.5 py-1 text-xs font-medium transition',
                    String(draft.factor).trim() === preset.value
                      ? 'border-blue-500 bg-blue-50 text-blue-600 dark:border-blue-400 dark:bg-blue-900/30 dark:text-blue-300'
                      : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
                  ]"
                  type="button"
                  @click="draft.factor = preset.value"
                >
                  {{ preset.label }}
                </button>
              </div>
            </div>
          </div>

          <!-- 适用档位 -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <label class="text-sm font-medium text-gray-700 dark:text-gray-200">适用档位</label>
              <span class="text-xs text-gray-500 dark:text-gray-400">全不勾 = 全部档位生效</span>
            </div>
            <div class="flex flex-wrap gap-3">
              <label
                v-for="opt in PROMO_TIER_OPTIONS"
                :key="opt.value"
                class="inline-flex cursor-pointer items-center gap-1.5 text-sm text-gray-700 dark:text-gray-300"
              >
                <input
                  v-model="draft.tiers"
                  class="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  type="checkbox"
                  :value="opt.value"
                />
                <span>{{ opt.label }}</span>
              </label>
            </div>
          </div>

          <!-- 作用范围 -->
          <div class="space-y-1.5">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">生效范围</label>
            <div class="flex flex-wrap gap-4">
              <label class="inline-flex cursor-pointer items-center gap-1.5 text-sm text-gray-700 dark:text-gray-300">
                <input
                  v-model="draft.applyTo"
                  class="h-4 w-4 text-blue-600 focus:ring-blue-500"
                  type="radio"
                  value="user_only"
                />
                <span>仅用户扣费打折（账号真实成本保留原价）</span>
              </label>
              <label class="inline-flex cursor-pointer items-center gap-1.5 text-sm text-gray-700 dark:text-gray-300">
                <input
                  v-model="draft.applyTo"
                  class="h-4 w-4 text-blue-600 focus:ring-blue-500"
                  type="radio"
                  value="base"
                />
                <span>基础成本与用户扣费同步打折</span>
              </label>
            </div>
          </div>

          <!-- 起止时间（北京时间 UTC+8） -->
          <div class="grid gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <div class="flex items-center justify-between">
                <label class="text-sm font-medium text-gray-700 dark:text-gray-200">
                  开始时间（北京时间）
                </label>
                <button
                  v-if="startInput"
                  class="text-xs text-blue-600 hover:underline dark:text-blue-400"
                  type="button"
                  @click="startInput = ''"
                >
                  清空（立即生效）
                </button>
              </div>
              <input v-model="startInput" class="form-input w-full font-num" type="datetime-local" />
            </div>

            <div class="space-y-1">
              <div class="flex items-center justify-between">
                <label class="text-sm font-medium text-gray-700 dark:text-gray-200">
                  结束时间（北京时间）
                </label>
                <button
                  v-if="endInput"
                  class="text-xs text-blue-600 hover:underline dark:text-blue-400"
                  type="button"
                  @click="endInput = ''"
                >
                  清空（长期有效）
                </button>
              </div>
              <input v-model="endInput" class="form-input w-full font-num" type="datetime-local" />
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <span class="text-gray-500 dark:text-gray-400">快捷截止：</span>
            <button
              v-for="d in [7, 15, 30, 90]"
              :key="d"
              class="rounded border border-gray-200 px-2 py-0.5 text-gray-600 transition hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-700"
              type="button"
              @click="endInput = buildBeijingEndAfterDays(d)"
            >
              +{{ d }}天
            </button>
            <button
              class="rounded border border-gray-200 px-2 py-0.5 text-gray-600 transition hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-700"
              type="button"
              @click="endInput = buildBeijingMonthEnd()"
            >
              本月底
            </button>
            <button
              class="rounded border border-gray-200 px-2 py-0.5 text-gray-600 transition hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-700"
              type="button"
              @click="endInput = ''"
            >
              长期有效
            </button>
          </div>

          <!-- 活动标签与用户端展示 -->
          <div class="grid gap-3 sm:grid-cols-2 sm:items-center">
            <div class="space-y-1">
              <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">
                活动标签（可选）
              </label>
              <input
                v-model="draft.label"
                class="form-input w-full"
                maxlength="80"
                placeholder="例如：限时特惠 / 新品大促"
                type="text"
              />
            </div>
            <div class="flex items-center gap-2 pt-2 sm:pt-5">
              <AppSwitch v-model="draft.showToClient" />
              <span class="text-sm text-gray-700 dark:text-gray-300">在用户价格表展示划线折后价</span>
            </div>
          </div>

          <!-- 折后单价实时预览 -->
          <div
            v-if="previewItems.length"
            class="rounded-xl border border-dashed border-emerald-300/80 bg-emerald-50/40 px-3.5 py-2.5 text-xs dark:border-emerald-800/60 dark:bg-emerald-950/20"
          >
            <div class="mb-1 font-medium text-gray-600 dark:text-gray-300">
              标准档折后价预览（$/百万 tokens）：
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 font-num">
              <span v-for="item in previewItems" :key="item.label">
                <span class="text-gray-500 dark:text-gray-400">{{ item.label }}: </span>
                <span v-if="item.changed" class="mr-1 text-gray-400 line-through">{{ item.baseText }}</span>
                <span class="font-semibold text-emerald-600 dark:text-emerald-400">{{
                  item.effectiveText
                }}</span>
              </span>
            </div>
          </div>

          <p v-if="errorMsg" class="text-sm text-red-500">{{ errorMsg }}</p>
        </div>

        <!-- 常驻底部 -->
        <div
          class="flex items-center justify-end gap-2 border-t border-gray-200 px-5 py-3.5 dark:border-gray-700"
        >
          <button
            class="rounded-lg border border-gray-200 px-3.5 py-1.5 text-sm font-medium text-gray-600 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
            :disabled="saving"
            type="button"
            @click="close"
          >
            取消
          </button>
          <button
            class="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-50"
            :disabled="saving"
            type="button"
            @click="handleSave"
          >
            <i :class="[saving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-check']" />
            保存优惠
          </button>
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import AppSwitch from '@/components/common/app_switch.vue'
import { formatPriceMoney } from '@/libs/model_pricing_detail_format'
import { usePromoClock } from '@/libs/use_promo_clock'
import { registerModalEscape } from '@/libs/modal_escape'
import { deleteModelPromoApi, saveModelPromoApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import {
  PROMO_APPLY_USER_ONLY,
  PROMO_FACTOR_PRESETS,
  PROMO_TIER_OPTIONS,
  beijingInputToUtcIso,
  buildBeijingEndAfterDays,
  buildBeijingMonthEnd,
  buildPromoPayload,
  computePromoPrice,
  formatPromoDiscount,
  promoStatusMeta,
  utcIsoToBeijingInput
} from '@/libs/model_promo'

const props = defineProps({
  show: { type: Boolean, default: false },
  modelName: { type: String, default: '' },
  initialPromo: { type: Object, default: null },
  basePrices: { type: Object, default: null }
})

const emit = defineEmits(['close', 'saved'])

const saving = ref(false)
const errorMsg = ref('')
const startInput = ref('')
const endInput = ref('')

const draft = reactive({
  enabled: true,
  factor: '0.68',
  tiers: [],
  applyTo: PROMO_APPLY_USER_ONLY,
  label: '',
  showToClient: true
})

const hasExisting = computed(() => Boolean(props.initialPromo && typeof props.initialPromo === 'object'))

const hydrate = () => {
  errorMsg.value = ''
  const p = props.initialPromo
  if (p && typeof p === 'object') {
    draft.enabled = p.enabled !== false
    draft.factor = p.factor != null && p.factor !== '' ? String(p.factor) : '0.68'
    draft.tiers = Array.isArray(p.tiers) ? [...p.tiers] : []
    draft.applyTo = p.applyTo === 'base' ? 'base' : PROMO_APPLY_USER_ONLY
    draft.label = p.label || ''
    draft.showToClient = p.showToClient !== false
    startInput.value = utcIsoToBeijingInput(p.startAt)
    endInput.value = utcIsoToBeijingInput(p.endAt)
  } else {
    draft.enabled = true
    draft.factor = '0.68'
    draft.tiers = []
    draft.applyTo = PROMO_APPLY_USER_ONLY
    draft.label = ''
    draft.showToClient = true
    startInput.value = ''
    endInput.value = ''
  }
}

const currentPromoLike = computed(() => ({
  enabled: draft.enabled,
  factor: draft.factor,
  tiers: draft.tiers,
  applyTo: draft.applyTo,
  startAt: beijingInputToUtcIso(startInput.value),
  endAt: beijingInputToUtcIso(endInput.value),
  label: draft.label,
  showToClient: draft.showToClient
}))

const promoNow = usePromoClock(() => props.show ? [currentPromoLike.value] : [])
const statusMeta = computed(() => promoStatusMeta(currentPromoLike.value, promoNow.value))
const discountPreviewText = computed(() => formatPromoDiscount(currentPromoLike.value))

const previewItems = computed(() => {
  const bp = props.basePrices
  if (!bp || !draft.enabled) return []
  const fields = [
    ['输入', bp.inputCost],
    ['输出', bp.outputCost],
    ['缓存写5m', bp.cacheCreateCost],
    ['缓存写1h', bp.cacheCreate1hCost],
    ['缓存写12h', bp.cacheCreate12hCost],
    ['缓存读', bp.cacheReadCost]
  ]
  return fields
    .filter(([, val]) => val != null && Number.isFinite(val))
    .map(([label, val]) => {
      const res = computePromoPrice(val, currentPromoLike.value, 'standard')
      return {
        label,
        changed: res.changed,
        baseText: formatPriceMoney(res.base),
        effectiveText: formatPriceMoney(res.effective)
      }
    })
})

const close = () => {
  if (!saving.value) emit('close')
}

const handleSave = async () => {
  errorMsg.value = ''
  let payload
  try {
    payload = buildPromoPayload(currentPromoLike.value)
  } catch (err) {
    errorMsg.value = err.message || '优惠参数不合法'
    return
  }
  saving.value = true
  const res = await saveModelPromoApi(props.modelName, payload)
  saving.value = false
  if (isOk(res)) {
    showToast(`已保存 ${props.modelName} 限时优惠`, 'success')
    emit('saved')
    emit('close')
  } else {
    errorMsg.value = msgOf(res, '保存限时优惠失败')
  }
}

const handleClear = async () => {
  errorMsg.value = ''
  saving.value = true
  const res = await deleteModelPromoApi(props.modelName)
  saving.value = false
  if (isOk(res)) {
    showToast(`已取消 ${props.modelName} 限时优惠`, 'success')
    emit('saved')
    emit('close')
  } else {
    errorMsg.value = msgOf(res, '取消限时优惠失败')
  }
}

let releaseEsc = null
watch(
  () => props.show,
  (visible) => {
    if (visible) {
      hydrate()
      if (!releaseEsc) {
        releaseEsc = registerModalEscape(close)
      }
    } else if (releaseEsc) {
      releaseEsc()
      releaseEsc = null
    }
  },
  { immediate: true }
)

onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})
</script>
