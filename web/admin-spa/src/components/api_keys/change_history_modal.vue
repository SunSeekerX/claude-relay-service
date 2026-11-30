<template>
  <ModalTransition @after-leave="onClosed">
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-4"
      @click.self="requestClose"
    >
      <div
        class="modal-content mx-auto flex h-[min(84dvh,760px)] w-full max-w-2xl flex-col p-3 dark:bg-gray-800 sm:p-4"
      >
        <div class="mb-4 flex shrink-0 items-center justify-between">
          <div class="min-w-0">
            <div class="flex items-center gap-3">
              <div
                class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-purple-500 to-indigo-600"
              >
                <i class="i-lucide-scroll-text text-white" />
              </div>
              <div class="min-w-0">
                <h3 class="text-xl font-bold text-gray-900 dark:text-gray-100">变更记录</h3>
                <p class="truncate text-sm text-gray-500 dark:text-gray-400">
                  {{ apiKeyName || keyId }}
                </p>
              </div>
            </div>
          </div>
          <button
            aria-label="关闭"
            class="text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-200"
            type="button"
            @click="requestClose"
          >
            <i class="i-lucide-x text-xl" />
          </button>
        </div>

        <div class="modal-scroll-content custom-scrollbar min-h-0 flex-1">
          <div v-if="loading" class="py-12 text-center">
            <div class="loading-spinner mx-auto" />
            <p class="mt-3 text-sm text-gray-500 dark:text-gray-400">加载变更记录...</p>
          </div>

          <div
            v-else-if="items.length === 0"
            class="rounded-xl border border-dashed border-gray-200 py-12 text-center dark:border-gray-700"
          >
            <i class="i-lucide-inbox mb-3 text-3xl text-gray-300 dark:text-gray-600" />
            <p class="text-sm text-gray-500 dark:text-gray-400">暂无变更记录</p>
            <p class="mt-1 text-sm text-gray-400 dark:text-gray-500">
              快捷调整额度/有效期、禁用/激活会记在这里
            </p>
          </div>

          <div v-else class="space-y-3">
            <div
              v-for="item in items"
              :key="item.id || item.time"
              class="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-900/40"
            >
              <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span
                  :class="[
                    'inline-flex items-center rounded-full px-2.5 py-1 text-sm font-medium',
                    actionBadgeClass(item.action)
                  ]"
                >
                  <i :class="[actionIcon(item.action), 'mr-1.5']" />
                  {{ actionLabel(item.action) }}
                </span>
                <span class="whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                  {{ formatDateTime(item.time) }}
                </span>
              </div>

              <p class="text-sm text-gray-700 dark:text-gray-200">
                {{ formatChangeSummary(item) }}
              </p>

              <div
                class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-gray-400"
              >
                <span>
                  <i class="i-lucide-user mr-1" />
                  {{ formatOperator(item) }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div
          v-if="pagination.total > 0"
          class="mt-3 shrink-0 border-t border-gray-100 pt-2 dark:border-gray-700"
        >
          <AppPagination
            v-model:current-page="pagination.page"
            v-model:page-size="pagination.pageSize"
            :class="{ 'pointer-events-none opacity-50': loading }"
            :page-sizes="[20, 50, 100]"
            :total="pagination.total"
            @current-change="goPage"
            @size-change="handleSizeChange"
          />
        </div>

        <div
          class="mt-3 flex shrink-0 items-center justify-end gap-2 border-t border-gray-200 pt-3 dark:border-gray-700"
        >
          <button
            class="btn btn-secondary px-5 py-2 text-sm"
            type="button"
            @click="requestClose"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { ref, reactive, onMounted, onUnmounted } from 'vue'

import AppPagination from '@/components/common/app_pagination.vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import { registerModalEscape } from '@/libs/modal_escape'
import { formatDateTime, showToast } from '@/libs/tools'
import * as httpApis from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'

const props = defineProps({
  keyId: {
    type: String,
    required: true
  },
  apiKeyName: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['close'])

const visible = ref(false)
const loading = ref(false)
const items = ref([])
const pagination = reactive({
  page: 1,
  pageSize: 20,
  total: 0,
  totalPages: 0
})
let loadSeq = 0
let releaseEsc = null

const requestClose = () => {
  visible.value = false
}
const onClosed = () => emit('close')

onMounted(() => {
  visible.value = true
  releaseEsc = registerModalEscape(requestClose)
  loadHistory(1)
})

onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})

const actionLabel = (action) => {
  if (action === 'add_cost_limit') return '调整额度'
  if (action === 'extend_expiry') return '延长有效期'
  if (action === 'enable') return '激活'
  if (action === 'disable') return '禁用'
  return action || '变更'
}

const actionIcon = (action) => {
  if (action === 'add_cost_limit') return 'i-lucide-dollar-sign'
  if (action === 'extend_expiry') return 'i-lucide-clock'
  if (action === 'enable') return 'i-lucide-circle-check'
  if (action === 'disable') return 'i-lucide-ban'
  return 'i-lucide-arrow-left-right'
}

const actionBadgeClass = (action) => {
  if (action === 'add_cost_limit') {
    return 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  }
  if (action === 'extend_expiry') {
    return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  }
  if (action === 'enable') {
    return 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
  }
  if (action === 'disable') {
    return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'
  }
  return 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
}

const formatOperator = (item) => {
  const name = item?.operator
  if (item?.operatorType === 'system') {
    if (!name || name === 'system') return '系统'
    return `${name}（系统）`
  }
  return name || '系统'
}

const formatMoney = (value) => {
  if (value === null || value === undefined || value === '') return '无限制'
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return '无限制'
  return `$${number}`
}

const formatDeltaMoney = (value) => {
  const number = Number(value)
  if (!Number.isFinite(number) || number === 0) return ''
  return number > 0 ? `（+$${number}）` : `（-$${Math.abs(number)}）`
}

const formatExpiry = (value) => {
  if (!value) return '永不过期'
  return formatDateTime(value)
}

const unitLabel = (unit) => {
  if (unit === 'hours') return '小时'
  if (unit === 'months') return '月'
  return '天'
}

const FIELD_LABELS = {
  name: '名称',
  totalCostLimit: '总额度',
  dailyCostLimit: '日额度',
  weeklyCostLimit: '周额度',
  expiresAt: '过期时间',
  isActive: '启用状态',
  concurrencyLimit: '并发限制',
  rateLimitRequests: '速率限制',
  description: '备注'
}

const formatFieldValue = (key, value) => {
  if (value === null || value === undefined || value === '') return '-'
  if (key === 'expiresAt') return formatExpiry(value)
  if (key.endsWith('CostLimit')) return formatMoney(value)
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}

const formatChangeSummary = (item) => {
  if (item.action === 'add_cost_limit') {
    const before = item.before?.totalCostLimit
    const after = item.after?.totalCostLimit
    return `总额度 ${formatMoney(before)} → ${formatMoney(after)}${formatDeltaMoney(item.delta?.amount)}`
  }
  if (item.action === 'extend_expiry') {
    const before = formatExpiry(item.before?.expiresAt)
    const after = formatExpiry(item.after?.expiresAt)
    const amount = item.delta?.amount
    const unit = unitLabel(item.delta?.unit)
    const suffix = amount ? `（+${amount}${unit}）` : ''
    return `过期时间 ${before} → ${after}${suffix}`
  }
  if (item.action === 'enable') return '状态：禁用 → 激活'
  if (item.action === 'disable') return '状态：激活 → 禁用'
  const keys = Array.from(
    new Set([...Object.keys(item.before || {}), ...Object.keys(item.after || {})])
  )
  if (keys.length > 0) {
    return keys
      .map(
        (key) =>
          `${FIELD_LABELS[key] || key}：${formatFieldValue(key, item.before?.[key])} → ${formatFieldValue(key, item.after?.[key])}`
      )
      .join('；')
  }
  return '配置已更新'
}

const loadHistory = async (page) => {
  const seq = ++loadSeq
  loading.value = true
  try {
    const result = await httpApis.getApiKeyChangeHistoryApi(props.keyId, {
      page,
      pageSize: pagination.pageSize
    })
    if (seq !== loadSeq) return
    if (isOk(result)) {
      items.value = result.data?.items || []
      const pageInfo = result.data?.pagination || {}
      pagination.page = pageInfo.page || page
      pagination.pageSize = pageInfo.pageSize || pagination.pageSize
      pagination.total = pageInfo.total || 0
      pagination.totalPages = pageInfo.totalPages || 0
    } else {
      showToast(msgOf(result, '加载变更记录失败'), 'error')
    }
  } catch (error) {
    if (seq !== loadSeq) return
    showToast('加载变更记录失败', 'error')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const goPage = (page) => {
  if (page < 1 || (pagination.totalPages > 0 && page > pagination.totalPages)) return
  loadHistory(page)
}

const handleSizeChange = () => {
  pagination.page = 1
  loadHistory(1)
}
</script>
