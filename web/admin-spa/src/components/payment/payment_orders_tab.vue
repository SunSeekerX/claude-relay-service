<template>
  <div class="space-y-3">
    <!-- 筛选结果统计摘要条 -->
    <div
      class="rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 shadow-sm dark:border-gray-700 dark:bg-gray-900"
    >
      <div
        class="flex flex-wrap items-center justify-between gap-2 text-sm text-gray-600 dark:text-gray-300"
      >
        <div class="flex flex-wrap items-center gap-x-5 gap-y-1">
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>匹配笔数：</span>
            <strong class="font-semibold tabular-nums text-gray-900 dark:text-gray-100">
              {{ orderSummary.totalCount }} 笔
            </strong>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>{{ orderSummary.paidScopePartial ? '本页净实付：' : '净实付：' }}</span>
            <strong class="font-semibold tabular-nums text-blue-600 dark:text-blue-400">
              ¥{{ formatMoney(orderNetPayAmount) }}
            </strong>
            <span
              v-if="
                orderSummary.totalRefundedAmount > 0 ||
                orderSummary.totalPayAmount > orderSummary.totalPaidAmount
              "
              class="text-gray-500 dark:text-gray-400"
            >
              （已付 ¥{{ formatMoney(orderSummary.totalPaidAmount)
              }}<template v-if="orderSummary.totalRefundedAmount > 0"
                >，已退 ¥{{ formatMoney(orderSummary.totalRefundedAmount) }}</template
              ><template v-if="orderSummary.totalPayAmount > orderSummary.totalPaidAmount"
                >，总应付 ¥{{ formatMoney(orderSummary.totalPayAmount) }}</template
              >）
            </span>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>总额度：</span>
            <strong class="font-semibold tabular-nums text-green-600 dark:text-green-400">
              ${{ formatMoney(orderSummary.totalQuotaAmount) }}
            </strong>
          </span>
        </div>
        <span class="text-gray-500 dark:text-gray-400">
          支持服务端全量检索与对账导出（单次最多 5000 条）
        </span>
      </div>
    </div>

    <div class="admin-toolbar">
      <div class="admin-filter-group">
        <div class="toolbar-search-wrap min-w-[260px]">
          <i class="input-affix-icon input-affix-icon--left i-lucide-search" />
          <input
            v-model.trim="orderSearch"
            aria-label="全量搜索订单号、商户单号、渠道单号或 Key"
            class="toolbar-search-input pr-8"
            placeholder="全量搜索订单号 / 商户单号 / 渠道单号 / Key"
            type="text"
            @keyup.enter="reloadOrders"
          />
          <button
            v-if="orderSearch"
            aria-label="清空订单搜索"
            class="input-affix-icon input-affix-icon--right cursor-pointer text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            title="清空"
            type="button"
            @click="clearOrderSearch"
          >
            <i class="i-lucide-x text-sm" />
          </button>
        </div>
        <div class="w-40 shrink-0">
          <CustomDropdown
            v-model="orderPaymentType"
            accent="blue"
            icon="i-lucide-credit-card"
            :options="ORDER_PAYMENT_TYPE_OPTIONS"
            placeholder="全部方式"
            size="sm"
            @change="reloadOrders"
          />
        </div>
        <div class="w-40 shrink-0">
          <CustomDropdown
            v-model="orderStatus"
            accent="blue"
            icon="i-lucide-filter"
            :options="ORDER_STATUS_OPTIONS"
            placeholder="全部状态"
            size="sm"
            @change="reloadOrders"
          />
        </div>
        <div class="w-[300px] max-w-full shrink-0">
          <AppDateRangePicker
            v-model="orderDateRange"
            class="w-full"
            clearable
            inclusive-end-minute
            presets="filter"
            size="sm"
            @update:model-value="reloadOrders"
          />
        </div>
        <button :class="BTN_SECONDARY" :disabled="ordersLoading" type="button" @click="reloadOrders">
          <i class="i-lucide-search mr-1" />查询
        </button>
        <button
          :class="BTN_SECONDARY"
          :disabled="ordersLoading || !hasOrderFilters"
          type="button"
          @click="resetOrderFilters"
        >
          重置
        </button>
      </div>
      <div class="admin-actions">
        <button
          :class="BTN_SECONDARY"
          :disabled="ordersExporting"
          type="button"
          @click="exportOrdersCsv"
        >
          <i
            :class="[
              'mr-1',
              ordersExporting ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-download'
            ]"
          />
          {{ ordersExporting ? '导出中...' : '导出 CSV' }}
        </button>
        <button :class="BTN_SECONDARY" :disabled="ordersLoading" type="button" @click="loadOrders">
          <i
            :class="[
              'mr-1',
              ordersLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'
            ]"
          />刷新
        </button>
      </div>
    </div>

    <AppPagination
      v-model:current-page="orderPage"
      v-model:page-size="orderPageSize"
      :page-sizes="[20, 50, 100]"
      :total="orderTotal"
      @current-change="handleOrderPageChange"
      @size-change="handleOrderSizeChange"
    />

    <VirtualTable
      class="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700"
      fill-height
      mobile-fill
      :row-key="(o) => o.id"
      :rows="orders"
    >
      <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
        <thead class="bg-gray-100 dark:bg-gray-700">
          <tr>
            <th :class="TH">订单号</th>
            <th :class="TH">Key</th>
            <th :class="[TH, 'text-right']">应付</th>
            <th :class="[TH, 'text-right']">额度</th>
            <th :class="TH">方式</th>
            <th :class="TH">状态</th>
            <th :class="TH">时间</th>
            <th :class="[TH, 'text-right']">操作</th>
          </tr>
        </thead>
        <tbody
          v-if="ordersLoading && !orders.length"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr>
            <td :class="TD_EMPTY" colspan="8">
              <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />正在加载订单...
            </td>
          </tr>
        </tbody>
        <tbody
          v-else-if="!orders.length"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr>
            <td :class="TD_EMPTY" colspan="8">
              {{ hasOrderFilters ? '没有符合筛选条件的订单' : '暂无订单' }}
            </td>
          </tr>
        </tbody>
        <VirtualTableRows
          v-else
          v-slot="{ row: o }"
          class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
        >
          <tr :key="o.id" class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td :class="[TD, 'font-mono']">
              <button
                class="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
                :title="`点击复制订单号：${o.outTradeNo}`"
                type="button"
                @click="copyText(o.outTradeNo, '已复制订单号')"
              >
                <span>{{ o.outTradeNo }}</span>
                <i class="i-lucide-copy shrink-0 text-sm opacity-60" />
              </button>
            </td>
            <td :class="TD">
              <button
                class="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
                :title="`点击复制 Key：${o.apiKeyName || o.apiKeyId}`"
                type="button"
                @click="copyText(o.apiKeyName || o.apiKeyId, '已复制 Key 标识')"
              >
                <span>{{ o.apiKeyName || o.apiKeyId }}</span>
                <i class="i-lucide-copy shrink-0 text-sm opacity-60" />
              </button>
            </td>
            <td :class="[TD, 'text-right tabular-nums']">{{ o.payAmount }} {{ o.currency }}</td>
            <td :class="[TD, 'text-right tabular-nums text-green-600 dark:text-green-400']">
              ${{ o.quotaAmount }}
            </td>
            <td :class="TD">{{ paymentTypeLabel(o.paymentType) }}</td>
            <td :class="TD">
              <span
                :class="[
                  'inline-flex rounded-full px-2 py-0.5 text-sm',
                  orderStatusClass(o.status)
                ]"
              >
                {{ orderStatusLabel(o.status) }}
              </span>
            </td>
            <td :class="[TD, 'tabular-nums text-gray-500 dark:text-gray-400']">
              <button
                class="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
                title="点击复制创建时间"
                type="button"
                @click="copyText(formatDateTime(o.createdAt), '已复制时间')"
              >
                <span>{{ formatDateTime(o.createdAt) || '-' }}</span>
                <i class="i-lucide-copy shrink-0 text-sm opacity-50" />
              </button>
            </td>
            <td :class="[TD, 'text-right']">
              <button :class="LINK" type="button" @click="openAudit(o)">审计</button>
              <button
                v-if="canVerifyOrder(o.status)"
                :class="[LINK, 'text-blue-600']"
                type="button"
                @click="doVerify(o)"
              >
                {{ o.status === 'refunding' ? '查退款' : '查单补单' }}
              </button>
              <button
                v-if="canManualComplete(o.status)"
                :class="[LINK, 'text-purple-600']"
                type="button"
                @click="openManualComplete(o)"
              >
                手工入账
              </button>
              <button
                v-if="o.status === 'completed' && canRefundProvider(o.providerKey)"
                :class="[LINK, 'text-orange-500']"
                type="button"
                @click="confirmRefund(o)"
              >
                退款
              </button>
              <span
                v-else-if="o.status === 'completed' && !canRefundProvider(o.providerKey)"
                class="ml-3 text-sm text-gray-400 dark:text-gray-500"
                title="该渠道无在线退款能力，请线下退款"
              >
                仅线下退
              </span>
              <template
                v-if="
                  o.status === 'refunding' &&
                  (o.channelRefundAttemptAt || o.channelRefundPendingAt || o.channelRefundedAt)
                "
              >
                <button
                  :class="[LINK, 'text-green-600']"
                  type="button"
                  @click="confirmResolve(o, 'refunded')"
                >
                  判已退
                </button>
                <button
                  v-if="!o.channelRefundedAt"
                  :class="[LINK, 'text-orange-500']"
                  type="button"
                  @click="confirmResolve(o, 'not_refunded')"
                >
                  判未退
                </button>
              </template>
            </td>
          </tr>
        </VirtualTableRows>
      </table>
    </VirtualTable>

    <!-- 审计弹窗 -->
    <AppDialog
      v-model="auditModal"
      :description="
        auditTargetOrder ? `Key: ${auditTargetOrder.apiKeyName || auditTargetOrder.apiKeyId || '-'}` : ''
      "
      fixed-height
      icon="i-lucide-scroll-text"
      size="lg"
      :title="auditTargetOrder ? `订单审计 - ${auditTargetOrder.outTradeNo}` : '订单审计'"
    >
      <div v-if="auditLoading" class="py-10 text-center text-sm text-gray-500 dark:text-gray-400">
        <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />正在加载审计记录...
      </div>
      <div v-else-if="!auditLogs.length" class="py-10 text-center text-sm text-gray-400">
        暂无审计记录
      </div>
      <ul v-else class="space-y-2.5">
        <li
          v-for="(log, i) in auditLogs"
          :key="i"
          class="rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-semibold text-gray-800 dark:text-gray-100">{{
              auditActionLabel(log.action)
            }}</span>
            <span class="whitespace-nowrap text-gray-500 dark:text-gray-400">{{
              formatDateTime(log.at)
            }}</span>
          </div>
          <p class="mt-1 text-gray-600 dark:text-gray-300">
            操作人：{{ formatAuditOperator(log.operator) }}
          </p>
          <div
            v-if="auditDetailEntries(log.detail).length"
            class="mt-2 grid grid-cols-1 gap-1 rounded bg-gray-50 px-2.5 py-2 dark:bg-gray-800/70"
          >
            <div
              v-for="entry in auditDetailEntries(log.detail)"
              :key="entry.key"
              class="flex flex-wrap gap-1.5 text-sm"
            >
              <span class="font-medium text-gray-500 dark:text-gray-400">{{ entry.label }}:</span>
              <span class="break-all text-gray-800 dark:text-gray-200">{{ entry.value }}</span>
            </div>
          </div>
          <details v-if="log.detail" class="mt-1.5">
            <summary
              class="cursor-pointer text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
            >
              查看原始 JSON
            </summary>
            <pre
              class="mt-1 overflow-x-auto rounded bg-gray-100 p-2 font-mono text-sm text-gray-700 dark:bg-gray-900 dark:text-gray-300"
              >{{ JSON.stringify(log.detail, null, 2) }}</pre
            >
          </details>
        </li>
      </ul>
      <template #footer>
        <button class="btn btn-secondary ml-auto" type="button" @click="auditModal = false">
          关闭
        </button>
      </template>
    </AppDialog>

    <!-- 手工入账弹窗 -->
    <AppDialog
      v-model="manualModal.show"
      :description="`订单 ${manualModal.outTradeNo}`"
      icon="i-lucide-file-check"
      icon-tone="orange"
      size="md"
      title="手工入账"
    >
      <p class="mb-4 text-sm text-gray-500 dark:text-gray-400">
        仅在渠道侧已确认收款且 webhook/查单不可用时使用。必须填写核对原因。
      </p>
      <label :class="LABEL">补单原因（必填）</label>
      <textarea
        v-model="manualModal.reason"
        :class="[INPUT, 'min-h-[80px]']"
        placeholder="渠道流水号 / 核对截图说明 / 客服工单号"
      />
      <label :class="[LABEL, 'mt-3']">渠道交易号（可选）</label>
      <input
        v-model="manualModal.tradeNo"
        :class="INPUT"
        placeholder="可选，填写渠道侧交易流水号"
        type="text"
      />
      <template #footer>
        <button :class="[BTN_SECONDARY, 'flex-1']" type="button" @click="manualModal.show = false">
          取消
        </button>
        <button
          :class="[BTN_PRIMARY, 'flex-1']"
          :disabled="manualModal.saving"
          type="button"
          @click="submitManualComplete"
        >
          {{ manualModal.saving ? '提交中...' : '确认入账' }}
        </button>
      </template>
    </AppDialog>

    <ConfirmModal
      :cancel-text="confirmModalConfig.cancelText"
      :confirm-text="confirmModalConfig.confirmText"
      :message="confirmModalConfig.message"
      :show="showConfirmModal"
      :title="confirmModalConfig.title"
      :type="confirmModalConfig.type"
      @cancel="handleCancelModal"
      @confirm="handleConfirmModal"
    />
  </div>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue'
import AppDateRangePicker from '@/components/common/app_date_range_picker.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import {
  exportPaymentOrdersAdminApi,
  getPaymentOrderAuditApi,
  getPaymentOrdersAdminApi,
  manualCompletePaymentOrderApi,
  refundPaymentOrderApi,
  resolvePaymentRefundApi,
  verifyPaymentOrderAdminApi
} from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { buildPaymentOrderQueryParams } from '@/libs/payment_order_query'
import { copyText, filenameFromDisposition, formatDateTime, showToast } from '@/libs/tools'
import { useConfirmModal } from '@/libs/use_confirm'
import {
  BTN_PRIMARY,
  BTN_SECONDARY,
  INPUT,
  LABEL,
  LINK,
  ORDER_PAYMENT_TYPE_OPTIONS,
  ORDER_STATUS_OPTIONS,
  PAID_ORDER_STATUSES,
  TD,
  TD_EMPTY,
  TH,
  auditActionLabel,
  auditDetailEntries,
  canManualComplete,
  canRefundProvider,
  canVerifyOrder,
  formatAuditOperator,
  formatMoney,
  getOrderPaidAmount,
  isPaidOrder,
  orderStatusClass,
  orderStatusLabel,
  paymentTypeLabel
} from './payment_constants'

const props = defineProps({
  active: { type: Boolean, default: false }
})

const {
  showConfirmModal,
  confirmModalConfig,
  showConfirm,
  handleConfirmModal,
  handleCancelModal
} = useConfirmModal({ confirmText: '确定', cancelText: '取消', type: 'primary' })

const orders = ref([])
const ordersLoading = ref(false)
const ordersExporting = ref(false)
const orderStatus = ref('')
const orderPaymentType = ref('')
const orderSearch = ref('')
const orderDateRange = ref(null)
const orderPage = ref(1)
const orderPageSize = ref(20)
const orderTotal = ref(0)

const orderSummary = reactive({
  totalCount: 0,
  totalPayAmount: 0,
  totalPaidAmount: 0,
  totalRefundedAmount: 0,
  netPayAmount: 0,
  totalQuotaAmount: 0,
  paidScopePartial: false
})
let orderReqSeq = 0

const hasOrderFilters = computed(() =>
  Boolean(
    orderSearch.value.trim() ||
      orderStatus.value ||
      orderPaymentType.value ||
      (Array.isArray(orderDateRange.value) && orderDateRange.value.length === 2)
  )
)

const orderNetPayAmount = computed(() => Math.max(0, Number(orderSummary.netPayAmount) || 0))

const buildOrderQueryParams = (extra = {}) =>
  buildPaymentOrderQueryParams({
    status: orderStatus.value,
    paymentType: orderPaymentType.value,
    search: orderSearch.value,
    dateRange: orderDateRange.value,
    extra
  })

const loadOrders = async () => {
  const seq = ++orderReqSeq
  ordersLoading.value = true
  try {
    const res = await getPaymentOrdersAdminApi(
      buildOrderQueryParams({
        offset: (orderPage.value - 1) * orderPageSize.value,
        limit: orderPageSize.value
      })
    )
    if (seq !== orderReqSeq) return
    if (isOk(res)) {
      orders.value = res.data?.orders || res.data || []
      orderTotal.value = res.data?.total ?? orders.value.length
      const sum = res.data?.summary
      const paidOrders = orders.value.filter(isPaidOrder)
      const pagePaidAmount = paidOrders.reduce((acc, o) => acc + getOrderPaidAmount(o), 0)
      const pageRefundedAmount = paidOrders.reduce(
        (acc, o) => acc + (Number(o.refundedAmount) || 0),
        0
      )
      if (sum && typeof sum === 'object') {
        orderSummary.totalCount = Number(sum.totalCount) || 0
        orderSummary.totalPayAmount = Number(sum.totalPayAmount) || 0
        orderSummary.totalRefundedAmount = Number(sum.totalRefundedAmount) || 0
        orderSummary.totalQuotaAmount = Number(sum.totalQuotaAmount) || 0
        const hasServerPaidAmount =
          sum.totalPaidAmount !== undefined &&
          sum.totalPaidAmount !== null &&
          Number.isFinite(Number(sum.totalPaidAmount))
        const hasServerNetPayAmount =
          sum.netPayAmount !== undefined &&
          sum.netPayAmount !== null &&
          Number.isFinite(Number(sum.netPayAmount))

        if (hasServerPaidAmount) {
          orderSummary.totalPaidAmount = Number(sum.totalPaidAmount)
          orderSummary.netPayAmount = hasServerNetPayAmount
            ? Math.max(0, Number(sum.netPayAmount))
            : Math.max(0, orderSummary.totalPaidAmount - orderSummary.totalRefundedAmount)
          orderSummary.paidScopePartial = false
        } else if (orderStatus.value && !PAID_ORDER_STATUSES.has(orderStatus.value)) {
          orderSummary.totalPaidAmount = 0
          orderSummary.netPayAmount = 0
          orderSummary.paidScopePartial = false
        } else if (orderStatus.value && PAID_ORDER_STATUSES.has(orderStatus.value)) {
          orderSummary.totalPaidAmount = orderSummary.totalPayAmount
          orderSummary.netPayAmount = Math.max(
            0,
            orderSummary.totalPaidAmount - orderSummary.totalRefundedAmount
          )
          orderSummary.paidScopePartial = false
        } else if (orderTotal.value <= orders.value.length) {
          orderSummary.totalPaidAmount = pagePaidAmount
          orderSummary.netPayAmount = Math.max(0, pagePaidAmount - pageRefundedAmount)
          orderSummary.paidScopePartial = false
        } else {
          orderSummary.totalPaidAmount = pagePaidAmount
          orderSummary.netPayAmount = Math.max(0, pagePaidAmount - pageRefundedAmount)
          orderSummary.paidScopePartial = true
        }
      } else {
        orderSummary.totalCount = orderTotal.value
        orderSummary.totalPayAmount = orders.value.reduce(
          (acc, o) => acc + (Number(o.payAmount) || 0),
          0
        )
        orderSummary.totalPaidAmount = pagePaidAmount
        orderSummary.totalRefundedAmount = pageRefundedAmount
        orderSummary.netPayAmount = Math.max(0, pagePaidAmount - pageRefundedAmount)
        orderSummary.totalQuotaAmount = orders.value.reduce(
          (acc, o) => acc + (Number(o.quotaAmount) || 0),
          0
        )
        orderSummary.paidScopePartial = orderTotal.value > orders.value.length
      }
    } else {
      showToast(msgOf(res, '加载订单失败'), 'error')
    }
  } finally {
    if (seq === orderReqSeq) ordersLoading.value = false
  }
}

const reloadOrders = () => {
  orderPage.value = 1
  loadOrders()
}

const clearOrderSearch = () => {
  orderSearch.value = ''
  reloadOrders()
}

const resetOrderFilters = () => {
  orderSearch.value = ''
  orderStatus.value = ''
  orderPaymentType.value = ''
  orderDateRange.value = null
  reloadOrders()
}

const exportOrdersCsv = async () => {
  if (ordersExporting.value) return
  ordersExporting.value = true
  try {
    const response = await exportPaymentOrdersAdminApi(buildOrderQueryParams({ format: 'csv' }))
    if (!response || !response.ok) {
      const text = response ? await response.text().catch(() => '') : ''
      let message = text
      try {
        const parsed = JSON.parse(text)
        message = parsed.msg || parsed.message || parsed.error || text
      } catch {
        // 非 JSON 响应，原样提示
      }
      showToast(message || '导出订单失败', 'error')
      return
    }
    const blob = await response.blob()
    const filename = filenameFromDisposition(response, 'payment-orders.csv')
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    const count = parseInt(response.headers.get('x-export-count') || '0', 10) || 0
    const truncated = response.headers.get('x-export-truncated') === 'true'
    showToast(
      truncated
        ? `已导出 ${count} 条订单（已达单次导出上限 5000 条，请缩小时间范围分批导出）`
        : `已导出 ${count} 条订单`,
      truncated ? 'warning' : 'success'
    )
  } catch (error) {
    showToast(error?.message || '导出订单失败', 'error')
  } finally {
    ordersExporting.value = false
  }
}

const handleOrderPageChange = (page) => {
  orderPage.value = page
  loadOrders()
}

const handleOrderSizeChange = (size) => {
  orderPageSize.value = size
  orderPage.value = 1
  loadOrders()
}

// 审计弹窗
const auditModal = ref(false)
const auditLoading = ref(false)
const auditTargetOrder = ref(null)
const auditLogs = ref([])
let auditReqSeq = 0

const openAudit = async (order) => {
  const id = typeof order === 'object' ? order.id : order
  auditTargetOrder.value = typeof order === 'object' ? order : null
  auditLogs.value = []
  auditLoading.value = true
  auditModal.value = true
  const seq = ++auditReqSeq
  try {
    const res = await getPaymentOrderAuditApi(id)
    if (seq !== auditReqSeq) return
    if (isOk(res)) auditLogs.value = res.data || []
    else showToast(msgOf(res, '加载审计记录失败'), 'error')
  } finally {
    if (seq === auditReqSeq) auditLoading.value = false
  }
}

// 退款 / 查单 / 手工入账 / 人工裁决
const confirmRefund = async (o) => {
  if (!canRefundProvider(o.providerKey)) {
    return showToast('该渠道不支持在线退款，请线下处理', 'error')
  }
  const ok = await showConfirm(
    '订单退款确认',
    `确定为订单 ${o.outTradeNo} 退款吗？（按未消费余额对称退还）`,
    '确认退款',
    '取消',
    'danger'
  )
  if (!ok) return
  const res = await refundPaymentOrderApi(o.id)
  if (!isOk(res)) return showToast(msgOf(res, '退款失败'), 'error')
  if (res.data?.pending || res.data?.status === 'refunding') {
    showToast(`渠道退款处理中（待确认 ${res.data?.refundAmount ?? ''}）`, 'warning')
  } else {
    showToast(`已退款 ${res.data?.refundAmount ?? ''}`, 'success')
  }
  loadOrders()
}

const doVerify = async (o) => {
  const wasRefunding = o.status === 'refunding'
  const res = await verifyPaymentOrderAdminApi(o.id)
  if (!isOk(res)) return showToast(msgOf(res, '查单失败'), 'error')
  const st = res.data?.status
  const msg = wasRefunding
    ? st === 'refunded'
      ? '渠道已确认退款完成'
      : st === 'completed'
        ? '渠道退款失败，已恢复额度'
        : `查单完成，状态：${orderStatusLabel(st)}`
    : st === 'completed'
      ? '已补单入账'
      : `查单完成，状态：${orderStatusLabel(st)}`
  showToast(msg, 'success')
  loadOrders()
}

const manualModal = reactive({
  show: false,
  id: '',
  outTradeNo: '',
  reason: '',
  tradeNo: '',
  saving: false
})

const openManualComplete = (o) => {
  manualModal.id = o.id
  manualModal.outTradeNo = o.outTradeNo
  manualModal.reason = ''
  manualModal.tradeNo = o.tradeNo || ''
  manualModal.saving = false
  manualModal.show = true
}

const submitManualComplete = async () => {
  if (!String(manualModal.reason || '').trim()) {
    return showToast('必须填写补单原因', 'error')
  }
  manualModal.saving = true
  const res = await manualCompletePaymentOrderApi(manualModal.id, {
    reason: manualModal.reason,
    tradeNo: manualModal.tradeNo
  })
  manualModal.saving = false
  if (!isOk(res)) return showToast(msgOf(res, '入账失败'), 'error')
  showToast(res.data?.alreadyDone ? '订单已完成' : '手工入账成功', 'success')
  manualModal.show = false
  loadOrders()
}

const confirmResolve = async (o, outcome) => {
  const ok = await showConfirm(
    outcome === 'refunded' ? '人工裁决：确认已退款' : '人工裁决：确认未退款',
    outcome === 'refunded'
      ? `确认渠道侧【已退款】订单 ${o.outTradeNo}？（将补退款终态，不再调渠道）`
      : `确认渠道侧【未退款】订单 ${o.outTradeNo}？（将回滚已扣额度并解锁，需退款请重新发起）`,
    '确认裁决',
    '取消',
    'warning'
  )
  if (!ok) return
  const res = await resolvePaymentRefundApi(o.id, outcome)
  if (!isOk(res)) return showToast(msgOf(res, '裁决失败'), 'error')
  showToast('裁决完成', 'success')
  loadOrders()
}

watch(
  () => props.active,
  (isActive) => {
    if (isActive) reloadOrders()
  },
  { immediate: true }
)
</script>
