<script setup>
import { onUnmounted, ref, watch } from 'vue'

import AppPagination from '@/components/common/app_pagination.vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import {
  formatBalance,
  formatMoney,
  formatNumberTrimmed,
  formatSignedMoney
} from '@/libs/api_key_change_history'
import { getCustomerKeyQuotaHistoryApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { registerModalEscape } from '@/libs/modal_escape'
import { formatBeijingDateTime } from '@/libs/time'

// DEC_20261205_163302 客户自助端展示该 Key 全部额度变动，脱敏隐藏管理员名、内部来源与内部备注
const props = defineProps({
  apiKey: { type: String, default: '' }
})

const visible = ref(false)
const rows = ref([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(20)
const loading = ref(false)
const error = ref('')
const sortOrder = ref('desc')
const keyName = ref('')
let sequence = 0

const CATEGORY_META = {
  adjust: {
    label: '额度调整',
    icon: 'i-lucide-sliders-horizontal',
    badgeClass: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  },
  card_redeem: {
    label: '额度卡兑换',
    icon: 'i-lucide-ticket',
    badgeClass: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300'
  },
  card_revoke: {
    label: '额度卡撤销',
    icon: 'i-lucide-undo-2',
    badgeClass: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  },
  recharge: {
    label: '余额充值',
    icon: 'i-lucide-wallet',
    badgeClass: 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300'
  },
  refund: {
    label: '余额退款',
    icon: 'i-lucide-rotate-ccw',
    badgeClass: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
  },
  balance_adjust: {
    label: '余额调整',
    icon: 'i-lucide-coins',
    badgeClass: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  }
}

const getCategoryMeta = (category) =>
  CATEGORY_META[category] || {
    label: '额度变动',
    icon: 'i-lucide-arrow-up-down',
    badgeClass: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
  }

const formatDeltaDisplay = (row) => {
  const num = Number(row?.deltaAmount)
  if (row?.deltaAmount !== null && row?.deltaAmount !== undefined && Number.isFinite(num) && num !== 0) {
    return {
      text: formatSignedMoney(num),
      toneClass:
        num > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
    }
  }
  if (row?.afterTotalCostLimit === 0 && Number(row?.beforeTotalCostLimit) > 0) {
    return { text: '设为无限制', toneClass: 'text-amber-600 dark:text-amber-400' }
  }
  if (row?.beforeTotalCostLimit === 0 && Number(row?.afterTotalCostLimit) > 0) {
    return {
      text: `设上限 $${formatNumberTrimmed(row.afterTotalCostLimit)}`,
      toneClass: 'text-blue-600 dark:text-blue-400'
    }
  }
  return { text: '策略调整', toneClass: 'text-amber-600 dark:text-amber-400' }
}

const formatDetailText = (row) => {
  const parts = []
  const hasLimit =
    row?.beforeTotalCostLimit !== null &&
    row?.beforeTotalCostLimit !== undefined &&
    row?.afterTotalCostLimit !== null &&
    row?.afterTotalCostLimit !== undefined
  const hasBalance =
    row?.beforeBalance !== null &&
    row?.beforeBalance !== undefined &&
    row?.afterBalance !== null &&
    row?.afterBalance !== undefined

  if (hasLimit) {
    parts.push(
      `总额度：${formatMoney(row.beforeTotalCostLimit)} → ${formatMoney(row.afterTotalCostLimit)}`
    )
  } else if (hasBalance) {
    parts.push(`余额：${formatBalance(row.beforeBalance)} → ${formatBalance(row.afterBalance)}`)
  } else if (row?.deltaAmount !== null && row?.deltaAmount !== undefined) {
    const signed = formatSignedMoney(row.deltaAmount)
    if (signed) {
      parts.push(`变动 ${signed}`)
    }
  }

  if (row?.cardCodeMasked) {
    parts.push(`卡号：${row.cardCodeMasked}`)
  }

  return parts.length > 0 ? parts.join(' · ') : '-'
}

const close = () => {
  sequence += 1
  visible.value = false
  rows.value = []
  total.value = 0
  loading.value = false
  error.value = ''
}

let releaseEsc = null
watch(visible, (isOpen) => {
  if (isOpen) {
    if (!releaseEsc) releaseEsc = registerModalEscape(close)
  } else if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})

onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})

const load = async () => {
  const run = ++sequence
  loading.value = true
  rows.value = []
  error.value = ''
  try {
    const response = await getCustomerKeyQuotaHistoryApi({
      apiKey: props.apiKey,
      page: page.value,
      pageSize: pageSize.value,
      sortOrder: sortOrder.value
    })
    if (run !== sequence) return
    if (!isOk(response)) {
      error.value = msgOf(response, '额度变动记录加载失败，请重试')
      total.value = 0
      return
    }
    rows.value = Array.isArray(response.data?.rows) ? response.data.rows : []
    total.value = Number(response.data?.total) || 0
  } catch (failure) {
    console.error('[customer quota history]', failure)
    if (run === sequence) {
      error.value = failure?.message || '额度变动记录加载失败，请重试'
      total.value = 0
    }
  } finally {
    if (run === sequence) loading.value = false
  }
}

const open = (row) => {
  keyName.value = row?.name ?? ''
  page.value = 1
  sortOrder.value = 'desc'
  total.value = 0
  visible.value = true
  return load()
}

const toggleSort = () => {
  sortOrder.value = sortOrder.value === 'desc' ? 'asc' : 'desc'
  page.value = 1
  return load()
}

const handleSizeChange = () => {
  page.value = 1
  return load()
}

watch(() => props.apiKey, close)
defineExpose({ open, close })
</script>

<template>
  <ModalTransition>
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-3"
      @click.self="close"
    >
      <div
        class="modal-content flex h-[min(640px,90dvh)] max-h-full w-full max-w-4xl flex-col p-4 dark:bg-gray-800"
      >
        <div class="mb-3 flex shrink-0 items-center justify-between gap-2">
          <h3 class="truncate text-lg font-semibold text-gray-900 dark:text-gray-100">
            {{ keyName ? `${keyName} - 额度变动记录` : '额度变动记录' }}
          </h3>
          <button
            aria-label="关闭"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            type="button"
            @click="close"
          >
            <i class="i-lucide-x text-lg" />
          </button>
        </div>

        <div
          class="mb-2 flex shrink-0 flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
        >
          <span>展示当前 API Key 的额度调整、额度卡兑换及预付费余额变动记录。</span>
          <button class="btn btn-secondary" :disabled="loading" type="button" @click="toggleSort">
            {{ sortOrder === 'desc' ? '时间降序' : '时间升序' }}
          </button>
          <button class="btn btn-secondary" :disabled="loading" type="button" @click="load">
            刷新
          </button>
        </div>

        <div class="mb-1 shrink-0">
          <AppPagination
            v-model:current-page="page"
            v-model:page-size="pageSize"
            :class="{ 'pointer-events-none opacity-50': loading }"
            :page-sizes="[20, 50, 100]"
            :total="total"
            @current-change="load"
            @size-change="handleSizeChange"
          />
        </div>

        <VirtualTable
          class="min-h-0 flex-1 overflow-auto rounded border border-gray-200 dark:border-gray-700"
          fill-height
          :row-key="(row) => row.id || row.time"
          :rows="rows"
        >
          <table class="w-full text-left text-sm text-gray-700 dark:text-gray-200">
            <thead class="sticky top-0 bg-gray-100 dark:bg-gray-900">
              <tr>
                <th class="whitespace-nowrap p-2">时间（北京时间）</th>
                <th class="whitespace-nowrap p-2">变动类型</th>
                <th class="whitespace-nowrap p-2">变动幅度</th>
                <th class="whitespace-nowrap p-2">变动详情</th>
              </tr>
            </thead>
            <VirtualTableRows v-slot="{ row }">
              <tr :key="row.id || row.time" class="border-t border-gray-200 dark:border-gray-700">
                <td class="whitespace-nowrap p-2 tabular-nums">
                  {{ formatBeijingDateTime(row.time) || '-' }}
                </td>
                <td class="whitespace-nowrap p-2">
                  <span
                    class="inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-sm font-medium"
                    :class="getCategoryMeta(row.category).badgeClass"
                  >
                    <i class="mr-1" :class="getCategoryMeta(row.category).icon" />
                    {{ getCategoryMeta(row.category).label }}
                  </span>
                </td>
                <td class="whitespace-nowrap p-2 font-semibold tabular-nums">
                  <span :class="formatDeltaDisplay(row).toneClass">
                    {{ formatDeltaDisplay(row).text }}
                  </span>
                </td>
                <td class="whitespace-nowrap p-2 text-gray-700 dark:text-gray-200">
                  {{ formatDetailText(row) }}
                </td>
              </tr>
            </VirtualTableRows>
            <tbody v-if="loading || error || !rows.length">
              <tr>
                <td
                  class="p-6 text-center text-gray-500 dark:text-gray-400"
                  :class="error ? 'text-red-600 dark:text-red-400' : ''"
                  colspan="4"
                >
                  {{ loading ? '正在加载...' : error || '暂无额度变动记录' }}
                </td>
              </tr>
            </tbody>
          </table>
        </VirtualTable>

        <div class="mt-3 flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button class="btn btn-secondary" type="button" @click="close">关闭</button>
        </div>
      </div>
    </div>
  </ModalTransition>
</template>
