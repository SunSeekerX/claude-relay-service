<template>
  <AppDialog
    icon="i-lucide-settings"
    :model-value="modelValue"
    size="xl"
    title="全局配置"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="configLoading" class="py-12 text-center text-gray-500 dark:text-gray-400">
      <i class="i-lucide-loader-circle mr-2 animate-spin" />加载配置中...
    </div>

    <div v-else-if="configLoadFailed" class="py-12 text-center">
      <i class="i-lucide-triangle-alert mb-3 text-4xl text-amber-500" />
      <p class="mb-4 text-sm text-gray-600 dark:text-gray-300">
        配置加载失败，为避免覆盖现有配置，已禁止保存。
      </p>
      <button :class="BTN_PRIMARY" type="button" @click="loadConfig">
        <i class="i-lucide-redo-2 mr-1" />重新加载
      </button>
    </div>

    <div v-else class="space-y-4">
      <div class="flex items-center justify-between">
        <span class="text-sm font-medium text-gray-700 dark:text-gray-300">启用支付功能</span>
        <label class="relative inline-flex cursor-pointer items-center">
          <input v-model="config.enabled" class="peer sr-only" type="checkbox" />
          <div :class="TOGGLE" />
        </label>
      </div>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label :class="LABEL">订单超时（分钟）</label>
          <input v-model.number="config.orderTimeoutMinutes" :class="INPUT" min="1" type="number" />
        </div>
        <div>
          <label :class="LABEL">每用户最大待支付数</label>
          <input v-model.number="config.maxPendingOrders" :class="INPUT" min="1" type="number" />
        </div>
        <div>
          <label :class="LABEL">每日充值金额上限（元，0=不限）</label>
          <input v-model.number="config.dailyLimit" :class="INPUT" min="0" type="number" />
        </div>
        <div>
          <label :class="LABEL">手续费率（小数，如 0.02 表示 2%）</label>
          <input
            v-model.number="config.feeRate"
            :class="INPUT"
            min="0"
            placeholder="例如 0.02"
            step="0.01"
            type="number"
          />
        </div>
        <div>
          <label :class="LABEL">负载均衡策略</label>
          <CustomDropdown
            v-model="config.lbStrategy"
            accent="blue"
            icon="i-lucide-scale"
            :options="LB_STRATEGY_OPTIONS"
            placeholder="选择策略"
          />
        </div>
        <div>
          <label :class="LABEL">自定义金额倍率（1 USD 额度对应人民币，如 7.2）</label>
          <input
            v-model.number="config.customRatio"
            :class="INPUT"
            min="0"
            placeholder="例如 7.2"
            step="0.01"
            type="number"
          />
        </div>
      </div>
      <div class="flex items-center justify-between">
        <span class="text-sm font-medium text-gray-700 dark:text-gray-300">允许自定义金额</span>
        <label class="relative inline-flex cursor-pointer items-center">
          <input v-model="config.allowCustomAmount" class="peer sr-only" type="checkbox" />
          <div :class="TOGGLE" />
        </label>
      </div>
      <div>
        <label :class="LABEL">启用的支付方式</label>
        <div class="flex flex-wrap gap-3">
          <label
            v-for="t in ALL_PAYMENT_TYPES"
            :key="t"
            class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
          >
            <input
              v-model="config.enabledPaymentTypes"
              :class="CHECKBOX"
              type="checkbox"
              :value="t"
            />
            {{ paymentTypeLabel(t) }}
          </label>
        </div>
      </div>
    </div>
    <template #footer>
      <DialogSaveActions
        class="w-full"
        :disabled="configLoading || configLoadFailed"
        :loading="savingConfig"
        @cancel="emit('update:modelValue', false)"
        @save="saveConfig"
      />
    </template>
  </AppDialog>
</template>

<script setup>
import { ref, watch } from 'vue'
import AppDialog from '@/components/common/app_dialog.vue'
import { getPaymentConfigApi, updatePaymentConfigApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import {
  ALL_PAYMENT_TYPES,
  BTN_PRIMARY,
  CHECKBOX,
  INPUT,
  LABEL,
  LB_STRATEGY_OPTIONS,
  TOGGLE,
  paymentTypeLabel
} from './payment_constants'

const props = defineProps({
  modelValue: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue'])

const configLoading = ref(false)
const configLoadFailed = ref(false)
const savingConfig = ref(false)
const config = ref({
  enabled: false,
  orderTimeoutMinutes: 30,
  maxPendingOrders: 3,
  dailyLimit: 0,
  allowCustomAmount: false,
  customRatio: 0,
  feeRate: 0,
  lbStrategy: 'least_amount',
  enabledPaymentTypes: []
})

const loadConfig = async () => {
  configLoading.value = true
  configLoadFailed.value = false
  const res = await getPaymentConfigApi()
  configLoading.value = false
  if (isOk(res) && res.data) {
    config.value = { ...config.value, ...res.data }
  } else {
    configLoadFailed.value = true
    showToast(msgOf(res, '配置加载失败，请重试'), 'error')
  }
}

const saveConfig = async (closeAfter = false) => {
  if (configLoading.value || configLoadFailed.value) {
    return showToast('配置尚未加载成功，无法保存', 'error')
  }
  savingConfig.value = true
  const res = await updatePaymentConfigApi(config.value)
  savingConfig.value = false
  showToast(isOk(res) ? '配置已保存' : msgOf(res, '保存失败'), isOk(res) ? 'success' : 'error')
  if (isOk(res) && closeAfter) emit('update:modelValue', false)
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) loadConfig()
  }
)
</script>
