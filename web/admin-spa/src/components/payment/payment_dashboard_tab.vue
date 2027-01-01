<template>
  <div class="space-y-4">
    <div class="flex items-center justify-end">
      <button :class="BTN_SECONDARY" :disabled="dashboardLoading" type="button" @click="loadDashboard">
        <i :class="['i-lucide-redo-2 mr-1', dashboardLoading && 'animate-spin']" />刷新
      </button>
    </div>
    <div class="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
      <div :class="STAT_CARD">
        <p :class="STAT_LABEL">今日金额</p>
        <p :class="STAT_VALUE">¥{{ formatMoney(dashboard.todayAmount) }}</p>
      </div>
      <div :class="STAT_CARD">
        <p :class="STAT_LABEL">累计金额</p>
        <p :class="STAT_VALUE">¥{{ formatMoney(dashboard.totalAmount) }}</p>
      </div>
      <div :class="STAT_CARD">
        <p :class="STAT_LABEL">今日笔数</p>
        <p :class="STAT_VALUE">{{ dashboard.todayCount }} 笔</p>
      </div>
      <div :class="STAT_CARD">
        <p :class="STAT_LABEL">累计笔数</p>
        <p :class="STAT_VALUE">{{ dashboard.totalCount }} 笔</p>
      </div>
    </div>
    <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
      <div class="rounded-xl border border-gray-200 p-4 dark:border-gray-700">
        <p class="mb-2 text-sm font-semibold text-gray-700 dark:text-gray-200">渠道分布</p>
        <div
          v-for="(amt, ch) in dashboard.byChannel"
          :key="ch"
          class="flex justify-between py-1 text-sm"
        >
          <span class="text-gray-600 dark:text-gray-300">{{ providerLabel(ch) }}</span>
          <span class="font-medium text-gray-800 dark:text-gray-100">¥{{ formatMoney(amt) }}</span>
        </div>
        <p
          v-if="!dashboard.byChannel || !Object.keys(dashboard.byChannel).length"
          class="text-sm text-gray-400"
        >
          暂无数据
        </p>
      </div>
      <div class="rounded-xl border border-gray-200 p-4 dark:border-gray-700">
        <p class="mb-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
          充值 Top API Key
        </p>
        <div
          v-for="u in dashboard.topKeys"
          :key="u.apiKeyId"
          class="flex justify-between py-1 text-sm"
        >
          <span class="font-mono text-gray-600 dark:text-gray-300">{{ u.apiKeyName }}</span>
          <span class="font-medium text-gray-800 dark:text-gray-100"
            >¥{{ formatMoney(u.amount) }}</span
          >
        </div>
        <p v-if="!dashboard.topKeys || !dashboard.topKeys.length" class="text-sm text-gray-400">
          暂无数据
        </p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue'
import { getPaymentDashboardApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import {
  BTN_SECONDARY,
  STAT_CARD,
  STAT_LABEL,
  STAT_VALUE,
  formatMoney,
  providerLabel
} from './payment_constants'

const props = defineProps({
  active: { type: Boolean, default: false }
})

const dashboard = ref({
  todayAmount: 0,
  totalAmount: 0,
  todayCount: 0,
  totalCount: 0,
  byChannel: {},
  topKeys: []
})
const dashboardLoading = ref(false)

const loadDashboard = async () => {
  dashboardLoading.value = true
  const res = await getPaymentDashboardApi()
  dashboardLoading.value = false
  if (isOk(res) && res.data) {
    dashboard.value = res.data
  } else {
    showToast(msgOf(res, '数据看板加载失败，请重试'), 'error')
  }
}

watch(
  () => props.active,
  (isActive) => {
    if (isActive) loadDashboard()
  },
  { immediate: true }
)
</script>
