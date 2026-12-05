<template>
  <div class="payment-manage-page admin-list-page flex min-h-0 flex-1 flex-col">
    <!-- 页面标题与主 Tab「支付管理」重复，已移除 -->
    <!-- Tab 切换 + 全局配置入口 -->
    <SegmentedTabs v-model="activeTab" class="mb-4" :tabs="tabs" variant="underline">
      <template #extra>
        <button
          class="seg-tabs-extra-btn px-4 py-2 text-sm font-medium transition-colors"
          type="button"
          @click="openConfigModal"
        >
          <i class="i-lucide-settings mr-1" />全局配置
        </button>
      </template>
    </SegmentedTabs>

    <!-- 全局配置弹窗 -->
    <AppDialog
      v-model="configModal"
      icon="i-lucide-settings"
      size="xl"
      title="全局配置"
    >
      <!-- 加载中 -->
      <div v-if="configLoading" class="py-12 text-center text-gray-500 dark:text-gray-400">
        <i class="i-lucide-loader-circle animate-spin mr-2" />加载配置中...
      </div>

      <!-- 加载失败：禁止编辑/保存，提供重试，避免用默认值覆盖生产配置 -->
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
            <input
              v-model.number="config.orderTimeoutMinutes"
              :class="INPUT"
              min="1"
              type="number"
            />
          </div>
          <div>
            <label :class="LABEL">每用户最大待支付数</label>
            <input
              v-model.number="config.maxPendingOrders"
              :class="INPUT"
              min="1"
              type="number"
            />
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
              :options="lbStrategyOptions"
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
          <span class="text-sm font-medium text-gray-700 dark:text-gray-300"
            >允许自定义金额</span
          >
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
          @cancel="configModal = false"
          @save="saveConfig"
        />
      </template>
    </AppDialog>

    <!-- ② 充值商品 -->
    <div v-show="activeTab === 'plans'" class="space-y-3">
      <div class="admin-toolbar">
        <div class="admin-actions">
          <button :class="BTN_SECONDARY" :disabled="plansLoading" type="button" @click="loadPlans">
            <i :class="['mr-1', plansLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw']" />刷新
          </button>
          <button :class="BTN_PRIMARY" type="button" @click="openPlanModal()">
            <i class="i-lucide-plus mr-1" />新建商品
          </button>
        </div>
      </div>
      <VirtualTable class="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700" fill-height mobile-fill :row-key="p => p.id" :rows="plans">
<table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
          <thead class="bg-gray-100 dark:bg-gray-700">
            <tr>
              <th :class="TH">名称</th>
              <th :class="[TH, 'text-right']">额度</th>
              <th :class="[TH, 'text-right']">价格</th>
              <th :class="[TH, 'text-right']">排序</th>
              <th :class="TH">状态</th>
              <th :class="[TH, 'text-right']">操作</th>
            </tr>
          </thead>
          <tbody v-if="!plans.length" class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"><tr >
              <td :class="TD_EMPTY" colspan="6">暂无商品</td>
            </tr></tbody><VirtualTableRows class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800" v-slot="{ row: p }"><tr  :key="p.id" class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
              <td :class="TD">{{ p.name }}</td>
              <td :class="[TD, 'text-right text-green-600 dark:text-green-400']">
                ${{ p.quotaAmount }}
              </td>
              <td :class="[TD, 'text-right']">{{ p.price }} {{ p.currency }}</td>
              <td :class="[TD, 'text-right']">{{ p.sortOrder }}</td>
              <td :class="TD">
                <span
                  :class="[
                    'inline-flex rounded-full px-2 py-0.5 text-sm',
                    p.enabled ? BADGE_ON : BADGE_OFF
                  ]"
                >
                  {{ p.enabled ? '上架' : '下架' }}
                </span>
              </td>
              <td :class="[TD, 'text-right']">
                <button :class="LINK" @click="openPlanModal(p)">编辑</button>
                <button :class="[LINK, 'text-red-500']" @click="confirmDelete('plan', p)">
                  删除
                </button>
              </td>
            </tr></VirtualTableRows>
        </table>
</VirtualTable>
    </div>

    <!-- ③ 支付渠道 -->
    <div v-show="activeTab === 'providers'" class="space-y-3">
      <div class="admin-toolbar">
        <div class="admin-actions">
          <button
            :class="BTN_SECONDARY"
            :disabled="providersLoading"
            type="button"
            @click="loadProviders"
          >
            <i :class="['mr-1', providersLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw']" />刷新
          </button>
          <button :class="BTN_PRIMARY" type="button" @click="openProviderModal()">
            <i class="i-lucide-plus mr-1" />新建渠道
          </button>
        </div>
      </div>
      <VirtualTable class="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700" fill-height mobile-fill :row-key="p => p.id" :rows="providers">
<table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
          <thead class="bg-gray-100 dark:bg-gray-700">
            <tr>
              <th :class="TH">名称</th>
              <th :class="TH">渠道</th>
              <th :class="TH">支付方式</th>
              <th :class="TH">状态</th>
              <th :class="[TH, 'text-right']">操作</th>
            </tr>
          </thead>
          <tbody v-if="!providers.length" class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"><tr >
              <td :class="TD_EMPTY" colspan="5">暂无渠道</td>
            </tr></tbody><VirtualTableRows class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800" v-slot="{ row: p }"><tr

              :key="p.id"
              class="hover:bg-gray-50 dark:hover:bg-gray-700/50"
            >
              <td :class="TD">{{ p.name }}</td>
              <td :class="TD">{{ providerLabel(p.providerKey) }}</td>
              <td :class="TD">
                <span
                  v-for="t in p.supportedTypes"
                  :key="t"
                  class="mr-1 inline-flex rounded bg-blue-100 px-1.5 py-0.5 text-sm text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                  >{{ paymentTypeLabel(t) }}</span
                >
              </td>
              <td :class="TD">
                <span
                  :class="[
                    'inline-flex rounded-full px-2 py-0.5 text-sm',
                    p.enabled ? BADGE_ON : BADGE_OFF
                  ]"
                >
                  {{ p.enabled ? '启用' : '停用' }}
                </span>
              </td>
              <td :class="[TD, 'text-right']">
                <button :class="LINK" @click="openProviderModal(p)">编辑</button>
                <button :class="[LINK, 'text-red-500']" @click="confirmDelete('provider', p)">
                  删除
                </button>
              </td>
            </tr></VirtualTableRows>
        </table>
</VirtualTable>
    </div>

    <!-- ④ 订单 -->
    <div v-show="activeTab === 'orders'" class="space-y-3">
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
              :options="orderPaymentTypeOptions"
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
              :options="orderStatusOptions"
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
              presets="filter"
              size="sm"
              @update:model-value="reloadOrders"
            />
          </div>
          <button
            :class="BTN_SECONDARY"
            :disabled="ordersLoading"
            type="button"
            @click="reloadOrders"
          >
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
            <i :class="['mr-1', ordersLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw']" />刷新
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
<VirtualTable class="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700" fill-height mobile-fill :row-key="o => o.id" :rows="orders">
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
          <tbody v-if="ordersLoading && !orders.length" class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"><tr>
              <td :class="TD_EMPTY" colspan="8">
                <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />正在加载订单...
              </td>
            </tr></tbody>
          <tbody v-else-if="!orders.length" class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"><tr >
              <td :class="TD_EMPTY" colspan="8">
                {{ hasOrderFilters ? '没有符合筛选条件的订单' : '暂无订单' }}
              </td>
            </tr></tbody><VirtualTableRows v-else class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800" v-slot="{ row: o }"><tr  :key="o.id" class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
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
                  @click="doVerify(o)"
                >
                  查单补单
                </button>
                <button
                  v-if="canManualComplete(o.status)"
                  :class="[LINK, 'text-purple-600']"
                  @click="openManualComplete(o)"
                >
                  手工入账
                </button>
                <button
                  v-if="o.status === 'completed' && canRefundProvider(o.providerKey)"
                  :class="[LINK, 'text-orange-500']"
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
                    o.status === 'refunding' && (o.channelRefundAttemptAt || o.channelRefundedAt)
                  "
                >
                  <button :class="[LINK, 'text-green-600']" @click="confirmResolve(o, 'refunded')">
                    判已退
                  </button>
                  <button
                    v-if="!o.channelRefundedAt"
                    :class="[LINK, 'text-orange-500']"
                    @click="confirmResolve(o, 'not_refunded')"
                  >
                    判未退
                  </button>
                </template>
              </td>
            </tr></VirtualTableRows>
        </table>
</VirtualTable>

    </div>

    <!-- ⑤ 看板 -->
    <div v-show="activeTab === 'dashboard'" class="space-y-4">
      <div class="flex items-center justify-end">
        <button :class="BTN_SECONDARY" :disabled="dashboardLoading" @click="loadDashboard">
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
            <span class="font-medium text-gray-800 dark:text-gray-100">¥{{ formatMoney(u.amount) }}</span>
          </div>
          <p v-if="!dashboard.topKeys || !dashboard.topKeys.length" class="text-sm text-gray-400">
            暂无数据
          </p>
        </div>
      </div>
    </div>

    <!-- 商品弹窗 -->
    <AppDialog
      v-model="planModal"
      icon="i-lucide-box"
      size="md"
      :title="planForm.id ? '编辑商品' : '新建商品'"
    >
      <div class="space-y-3">
        <div>
          <label :class="LABEL">名称</label
          ><input v-model="planForm.name" :class="INPUT" type="text" />
        </div>
        <div>
          <label :class="LABEL">额度（USD）</label>
          <input v-model.number="planForm.quotaAmount" :class="INPUT" min="0" type="number" />
        </div>
        <div>
          <label :class="LABEL">价格</label>
          <input
            v-model.number="planForm.price"
            :class="INPUT"
            min="0"
            step="0.01"
            type="number"
          />
        </div>
        <div>
          <label :class="LABEL">货币</label>
          <CustomDropdown
            v-model="planForm.currency"
            accent="blue"
            icon="i-lucide-coins"
            :options="currencyOptions"
            placeholder="选择货币"
          />
        </div>
        <div>
          <label :class="LABEL">排序</label>
          <input v-model.number="planForm.sortOrder" :class="INPUT" type="number" />
        </div>
        <div>
          <label :class="LABEL">描述</label>
          <input v-model="planForm.description" :class="INPUT" type="text" />
        </div>
        <label class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <input v-model="planForm.enabled" :class="CHECKBOX" type="checkbox" />上架
        </label>
      </div>
      <template #footer>
        <DialogSaveActions
          class="w-full"
          :loading="savingPlan"
          @cancel="planModal = false"
          @save="savePlan"
        />
      </template>
    </AppDialog>

    <!-- 渠道弹窗 -->
    <AppDialog
      v-model="providerModal"
      icon="i-lucide-plug"
      size="lg"
      :title="providerForm.id ? '编辑渠道' : '新建渠道'"
    >
      <div class="space-y-3">
        <div>
          <label :class="LABEL">渠道类型</label>
          <CustomDropdown
            v-model="providerForm.providerKey"
            accent="blue"
            :disabled="!!providerForm.id"
            icon="i-lucide-plug"
            :options="providerKeyOptions"
            placeholder="选择渠道类型"
          />
        </div>
        <div>
          <label :class="LABEL">实例名称</label>
          <input v-model="providerForm.name" :class="INPUT" type="text" />
        </div>
        <div>
          <div class="mb-1 flex items-center justify-between">
            <label class="text-sm font-medium text-gray-700 dark:text-gray-300"
              >配置 {{ providerForm.id ? '（留空则不修改）' : '' }}</label
            >
            <div
              class="inline-flex overflow-hidden rounded-lg border border-gray-300 dark:border-gray-600"
            >
              <button
                :class="[
                  'px-3 py-1 text-sm transition-colors',
                  configMode === 'fields'
                    ? 'bg-blue-500 text-white'
                    : 'bg-white text-gray-600 hover:bg-gray-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
                ]"
                type="button"
                @click="switchConfigMode('fields')"
              >
                字段
              </button>
              <button
                :class="[
                  'px-3 py-1 text-sm transition-colors',
                  configMode === 'json'
                    ? 'bg-blue-500 text-white'
                    : 'bg-white text-gray-600 hover:bg-gray-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
                ]"
                type="button"
                @click="switchConfigMode('json')"
              >
                JSON
              </button>
            </div>
          </div>
          <div v-if="configMode === 'fields'" class="space-y-2">
            <div v-for="f in configFields" :key="f.key">
              <label class="mb-0.5 block text-sm text-gray-500 dark:text-gray-400">{{
                f.label
              }}</label>
              <textarea
                v-if="f.type === 'textarea'"
                v-model="configForm[f.key]"
                :class="[INPUT]"
                rows="3"
              />
              <div v-else-if="f.type === 'password'" class="relative">
                <input
                  v-model="configForm[f.key]"
                  autocomplete="off"
                  :class="[INPUT, 'pr-10']"
                  :type="secretVisible[f.key] ? 'text' : 'password'"
                />
                <button
                  :aria-label="secretVisible[f.key] ? '隐藏密钥' : '显示密钥'"
                  class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                  :title="secretVisible[f.key] ? '隐藏' : '显示'"
                  type="button"
                  @click="secretVisible[f.key] = !secretVisible[f.key]"
                >
                  <i :class="secretVisible[f.key] ? 'i-lucide-eye-off' : 'i-lucide-eye'" />
                </button>
              </div>
              <input
                v-else
                v-model="configForm[f.key]"
                autocomplete="off"
                :class="INPUT"
                type="text"
              />
            </div>
            <p v-if="!configFields.length" class="text-sm text-gray-400">
              该渠道类型暂无字段模板，请切换到 JSON 模式
            </p>
          </div>
          <textarea
            v-else
            v-model="providerForm.configText"
            :class="[INPUT]"
            :placeholder="configHint(providerForm.providerKey)"
            rows="6"
          />
        </div>
        <div>
          <label :class="LABEL">支持的支付方式</label>
          <div class="flex flex-wrap gap-3">
            <label
              v-for="t in SUPPORTED_TYPES"
              :key="t"
              class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
            >
              <input
                v-model="providerForm.supportedTypes"
                :class="CHECKBOX"
                type="checkbox"
                :value="t"
              />{{ paymentTypeLabel(t) }}
            </label>
          </div>
        </div>
        <div class="grid grid-cols-3 gap-2">
          <div>
            <label :class="LABEL">排序</label>
            <input v-model.number="providerForm.sortOrder" :class="INPUT" type="number" />
          </div>
          <div>
            <label :class="LABEL">单笔下限</label>
            <input v-model.number="providerForm.singleMin" :class="INPUT" type="number" />
          </div>
          <div>
            <label :class="LABEL">单笔上限</label>
            <input v-model.number="providerForm.singleMax" :class="INPUT" type="number" />
          </div>
        </div>
        <div class="flex gap-3 sm:gap-4">
          <label class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            <input v-model="providerForm.enabled" :class="CHECKBOX" type="checkbox" />启用
          </label>
          <label class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            <input
              v-model="providerForm.refundEnabled"
              :class="CHECKBOX"
              :disabled="!refundSupported"
              type="checkbox"
            />支持退款
            <span v-if="!refundSupported" class="text-sm text-gray-400 dark:text-gray-500"
              >（该渠道未实现退款）</span
            >
          </label>
        </div>
      </div>
      <template #footer>
        <DialogSaveActions
          class="w-full"
          :disabled="loadingProviderDetail"
          :loading="savingProvider"
          @cancel="providerModal = false"
          @save="saveProvider"
        />
      </template>
    </AppDialog>

    <!-- 审计弹窗（桌面固定稳定高度 + 加载态 + 中文操作与字段摘要） -->
    <AppDialog
      v-model="auditModal"
      :description="auditTargetOrder ? `Key: ${auditTargetOrder.apiKeyName || auditTargetOrder.apiKeyId || '-'}` : ''"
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
            <summary class="cursor-pointer text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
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

    <!-- 通用确认 -->
    <ConfirmModal
      cancel-text="取消"
      :confirm-text="confirmState.confirmText || '确定'"
      :message="confirmState.message"
      :show="confirmState.show"
      :title="confirmState.title || '操作确认'"
      :type="confirmState.type || 'primary'"
      @cancel="confirmState.show = false"
      @confirm="runConfirm"
    />
  </div>
</template>

<script setup>
import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import { ref, reactive, computed, onMounted, watch } from 'vue'

import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import AppDateRangePicker from '@/components/common/app_date_range_picker.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import { isOk, msgOf } from '@/libs/http_envelope'
import { localDateTimeInputToISOString } from '@/libs/time'
import { copyText, showToast, formatDateTime } from '@/libs/tools'
import {
  getPaymentConfigApi,
  updatePaymentConfigApi,
  getPaymentPlansAdminApi,
  createPaymentPlanApi,
  updatePaymentPlanApi,
  deletePaymentPlanApi,
  getPaymentProvidersApi,
  getPaymentProviderApi,
  createPaymentProviderApi,
  updatePaymentProviderApi,
  deletePaymentProviderApi,
  getPaymentOrdersAdminApi,
  exportPaymentOrdersAdminApi,
  verifyPaymentOrderAdminApi,
  manualCompletePaymentOrderApi,
  refundPaymentOrderApi,
  resolvePaymentRefundApi,
  getPaymentDashboardApi,
  getPaymentOrderAuditApi
} from '@/libs/http_apis'

// 复用的 Tailwind class 串（对齐 QuotaCardsView 风格，纯 Tailwind 玻璃态）
const TH =
  'px-4 py-3 text-left text-sm font-medium uppercase tracking-wider text-gray-500 dark:text-gray-300'
const TD = 'whitespace-nowrap px-4 py-3 text-sm text-gray-700 dark:text-gray-200'
const TD_EMPTY = 'px-4 py-5 text-center text-sm text-gray-400'
const INPUT = 'form-input w-full'
const LABEL = 'mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300'
const CHECKBOX =
  'h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700'
const TOGGLE = 'app-toggle-track'
const BTN_PRIMARY =
  'btn btn-primary h-10 inline-flex items-center justify-center rounded-xl px-4 text-sm font-medium text-white shadow-sm transition-colors disabled:opacity-50'
const BTN_SECONDARY =
  'toolbar-btn h-10 inline-flex items-center justify-center px-4 text-sm font-medium disabled:opacity-50'
const LINK =
  'mx-0.5 inline-flex min-h-8 items-center rounded-md border border-gray-200 px-2 py-1 text-sm text-blue-500 hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-800'
const BADGE_ON = 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
const BADGE_OFF = 'bg-gray-100 text-gray-500 dark:bg-gray-700'
const STAT_CARD =
  'flex items-center justify-between gap-3 rounded-xl bg-[var(--surface-muted)] px-3 py-2.5 dark:bg-gray-800/80'
const STAT_LABEL = 'text-sm text-gray-500 dark:text-gray-400'
const STAT_VALUE = 'text-base font-bold tabular-nums text-gray-800 dark:text-gray-100'

const tabs = [
  { key: 'dashboard', name: '数据看板', icon: 'i-lucide-chart-pie' },
  { key: 'plans', name: '充值商品', icon: 'i-lucide-box' },
  { key: 'providers', name: '支付渠道', icon: 'i-lucide-plug' },
  { key: 'orders', name: '订单管理', icon: 'i-lucide-list' }
]
const ALL_PAYMENT_TYPES = ['alipay', 'wxpay', 'stripe', 'mock']
const PROVIDER_KEYS = ['epay', 'xunhupay', 'stripe', 'alipay', 'wxpay']
const SUPPORTED_TYPES = ['alipay', 'wxpay', 'stripe', 'card']
const lbStrategyOptions = [
  { value: 'least_amount', label: '最少金额' },
  { value: 'round_robin', label: '轮询' }
]
const currencyOptions = [
  { value: 'CNY', label: '人民币 (CNY)' },
  { value: 'USD', label: '美元 (USD)' },
  { value: 'HKD', label: '港币 (HKD)' },
  { value: 'EUR', label: '欧元 (EUR)' }
]
const orderStatusOptions = [
  { value: '', label: '全部状态' },
  { value: 'pending', label: '待支付' },
  { value: 'paid', label: '已支付' },
  { value: 'completed', label: '已完成' },
  { value: 'refunding', label: '退款中' },
  { value: 'refunded', label: '已退款' },
  { value: 'expired', label: '已过期' },
  { value: 'cancelled', label: '已取消' },
  { value: 'failed', label: '失败' }
]
const orderPaymentTypeOptions = [
  { value: '', label: '全部方式' },
  { value: 'alipay', label: '支付宝' },
  { value: 'wxpay', label: '微信支付' },
  { value: 'stripe', label: 'Stripe/卡' },
  { value: 'card', label: '银行卡' },
  { value: 'mock', label: '测试通道' }
]
// 各渠道配置字段表（字段模式按此渲染表单；JSON 模式占位提示也由它派生，单一事实源）
// type 省略=普通文本，'password'=密钥框，'textarea'=多行（私钥/公钥）
const CONFIG_FIELDS = {
  epay: [
    { key: 'apiUrl', label: 'API 地址' },
    { key: 'pid', label: '商户 PID' },
    { key: 'key', label: '商户密钥', type: 'password' },
    { key: 'notifyUrl', label: '异步通知地址' },
    { key: 'returnUrl', label: '同步跳转地址' }
  ],
  xunhupay: [
    { key: 'appid', label: 'AppID' },
    { key: 'appSecret', label: 'AppSecret', type: 'password' },
    { key: 'gateway', label: '支付网关' },
    { key: 'notifyUrl', label: '异步通知地址' },
    { key: 'returnUrl', label: '同步跳转地址' },
    { key: 'callbackUrl', label: '回调地址' }
  ],
  stripe: [
    { key: 'secretKey', label: 'Secret Key', type: 'password' },
    { key: 'webhookSecret', label: 'Webhook Secret', type: 'password' },
    { key: 'successUrl', label: '成功跳转地址' },
    { key: 'cancelUrl', label: '取消跳转地址' }
  ],
  alipay: [
    { key: 'appId', label: '应用 ID' },
    { key: 'privateKey', label: '商户私钥', type: 'textarea' },
    { key: 'alipayPublicKey', label: '支付宝公钥', type: 'textarea' },
    { key: 'notifyUrl', label: '异步通知地址' }
  ],
  wxpay: [
    { key: 'appId', label: '应用 ID' },
    { key: 'mchId', label: '商户号' },
    { key: 'serialNo', label: '证书序列号' },
    { key: 'privateKey', label: '商户私钥', type: 'textarea' },
    { key: 'apiV3Key', label: 'APIv3 密钥', type: 'password' },
    { key: 'notifyUrl', label: '异步通知地址' }
  ]
}
const TYPE_LABELS = {
  alipay: '支付宝',
  wxpay: '微信支付',
  stripe: 'Stripe/卡',
  card: '银行卡',
  mock: '测试通道'
}
const paymentTypeLabel = (t) => TYPE_LABELS[t] || t
// 渠道类型（providerKey）中文名
const PROVIDER_LABELS = {
  epay: '易支付',
  xunhupay: '虎皮椒',
  stripe: 'Stripe',
  alipay: '支付宝官方',
  wxpay: '微信支付官方'
}
const providerLabel = (k) => PROVIDER_LABELS[k] || k
const providerKeyOptions = PROVIDER_KEYS.map((k) => ({
  value: k,
  label: PROVIDER_LABELS[k] || k
}))
// JSON 模式占位：由字段表派生空对象，避免与字段表脱节
const configHint = (k) => {
  const fields = CONFIG_FIELDS[k]
  if (!fields) return '{}'
  return JSON.stringify(Object.fromEntries(fields.map((f) => [f.key, ''])))
}

const activeTab = ref('dashboard')

// 全局配置改为 dialog 弹出（不再占用 tab）
const configModal = ref(false)
// 配置加载状态：loading 期间与失败后禁止保存，防止用本地默认值覆盖生产配置
const configLoading = ref(false)
const configLoadFailed = ref(false)
const openConfigModal = async () => {
  configModal.value = true
  await loadConfig()
}

// ========== 配置 ==========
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
const savingConfig = ref(false)
const loadConfig = async () => {
  configLoading.value = true
  configLoadFailed.value = false
  const res = await getPaymentConfigApi()
  configLoading.value = false
  if (isOk(res) && res.data) {
    config.value = { ...config.value, ...res.data }
  } else {
    // 加载失败：标记失败态，禁止保存，避免用本地默认值覆盖生产配置
    configLoadFailed.value = true
    showToast(msgOf(res, '配置加载失败，请重试'), 'error')
  }
}
const saveConfig = async (closeAfter = false) => {
  // 配置未成功加载时禁止保存（否则会把生产配置覆盖成本地默认值）
  if (configLoading.value || configLoadFailed.value) {
    return showToast('配置尚未加载成功，无法保存', 'error')
  }
  savingConfig.value = true
  const res = await updatePaymentConfigApi(config.value)
  savingConfig.value = false
  showToast(isOk(res) ? '配置已保存' : msgOf(res, '保存失败'), isOk(res) ? 'success' : 'error')
  if (isOk(res) && closeAfter) configModal.value = false
}

// ========== 商品 ==========
const plans = ref([])
const plansLoading = ref(false)
const planModal = ref(false)
const planForm = ref({})
const loadPlans = async () => {
  plansLoading.value = true
  try {
    const res = await getPaymentPlansAdminApi()
    if (isOk(res)) plans.value = res.data || []
  } finally {
    plansLoading.value = false
  }
}
const openPlanModal = (p) => {
  planForm.value = p
    ? { ...p }
    : {
        name: '',
        quotaAmount: 0,
        price: 0,
        currency: 'CNY',
        sortOrder: 0,
        description: '',
        enabled: true
      }
  planModal.value = true
}
const savingPlan = ref(false)
const savePlan = async (closeAfter = false) => {
  const { id, ...data } = planForm.value
  savingPlan.value = true
  const res = id ? await updatePaymentPlanApi(id, data) : await createPaymentPlanApi(data)
  savingPlan.value = false
  if (!isOk(res)) return showToast(msgOf(res, '保存失败'), 'error')
  showToast('已保存', 'success')
  if (!id) planForm.value.id = res.data.id
  if (closeAfter) planModal.value = false
  loadPlans()
}

// ========== 渠道 ==========
const providers = ref([])
const providersLoading = ref(false)
const providerModal = ref(false)
const providerForm = ref({})
const loadingProviderDetail = ref(false)
const secretVisible = reactive({})
// 配置输入双模式：'fields' 字段表单 / 'json' 文本框。configForm 存字段模式的值，configText 存 JSON 文本
const configMode = ref('fields')
const configForm = ref({})
const configFields = computed(() => CONFIG_FIELDS[providerForm.value.providerKey] || [])
// 已实现退款的渠道（与后端 provider.supportsRefund 逐项同步；后端配置保存/退款入口是权威硬门，
// 此处仅预禁用提示。mock 无实例、不在 PROVIDER_KEYS 下拉中，列入仅为与后端机械同步）
// 与后端 supportsRefund 对齐：epay 无标准退款 API，仅线下
const REFUND_SUPPORTED = new Set(['alipay', 'wxpay', 'stripe', 'xunhupay', 'mock'])
const canRefundProvider = (providerKey) => REFUND_SUPPORTED.has(providerKey)
// expired/cancelled 可查单/手工复活（误关单恢复）
const canVerifyOrder = (status) => ['pending', 'paid', 'expired', 'cancelled'].includes(status)
const canManualComplete = (status) => ['pending', 'paid', 'expired', 'cancelled'].includes(status)
const refundSupported = computed(() => REFUND_SUPPORTED.has(providerForm.value.providerKey))
// 切到未实现退款的渠道类型时强制关掉开关（disabled 只挡交互、挡不住已勾选残留）
watch(
  () => providerForm.value.providerKey,
  (key) => {
    if (key && !REFUND_SUPPORTED.has(key)) providerForm.value.refundEnabled = false
  }
)
const loadProviders = async () => {
  providersLoading.value = true
  try {
    const res = await getPaymentProvidersApi()
    if (isOk(res)) providers.value = res.data || []
  } finally {
    providersLoading.value = false
  }
}
const openProviderModal = async (p) => {
  configMode.value = 'fields'
  configForm.value = {}
  Object.keys(secretVisible).forEach((k) => {
    secretVisible[k] = false
  })
  if (!p) {
    providerForm.value = {
      providerKey: 'epay',
      name: '',
      configText: '',
      supportedTypes: [],
      sortOrder: 0,
      singleMin: 0,
      singleMax: 0,
      enabled: true,
      refundEnabled: false
    }
    providerModal.value = true
    return
  }
  loadingProviderDetail.value = true
  const res = await getPaymentProviderApi(p.id)
  loadingProviderDetail.value = false
  if (!isOk(res) || !res.data) {
    return showToast(msgOf(res, '加载渠道配置失败'), 'error')
  }
  providerForm.value = {
    ...res.data,
    configText: res.data.config ? JSON.stringify(res.data.config, null, 2) : '',
    supportedTypes: [...(res.data.supportedTypes || [])]
  }
  configForm.value = { ...(res.data.config || {}) }
  providerModal.value = true
}
// 字段 → JSON 文本（merge：保留 JSON 里字段表未列出的键，空值则删除）
const fieldsToJson = () => {
  let base = {}
  try {
    base = providerForm.value.configText ? JSON.parse(providerForm.value.configText) : {}
  } catch (e) {
    base = {}
  }
  for (const f of configFields.value) {
    const v = configForm.value[f.key]
    if (v !== undefined && v !== '') base[f.key] = v
    else delete base[f.key]
  }
  providerForm.value.configText = Object.keys(base).length ? JSON.stringify(base, null, 2) : ''
}
const switchConfigMode = (mode) => {
  if (mode === configMode.value) return
  if (mode === 'json') {
    fieldsToJson()
  } else {
    // JSON → 字段：解析失败则不切换，避免丢失用户已输入的 JSON
    let obj = {}
    try {
      obj = providerForm.value.configText ? JSON.parse(providerForm.value.configText) : {}
    } catch (e) {
      return showToast('配置 JSON 格式错误，无法切换到字段模式', 'error')
    }
    configForm.value = { ...obj }
  }
  configMode.value = mode
}
const savingProvider = ref(false)
const saveProvider = async (closeAfter = false) => {
  // 字段模式先并回 JSON 文本，统一从 configText 出口
  if (configMode.value === 'fields') fieldsToJson()
  const { id, configText, ...rest } = providerForm.value
  const data = { ...rest }
  if (configText && configText.trim()) {
    try {
      data.config = JSON.parse(configText)
    } catch (e) {
      return showToast('配置 JSON 格式错误', 'error')
    }
  }
  savingProvider.value = true
  const res = id ? await updatePaymentProviderApi(id, data) : await createPaymentProviderApi(data)
  savingProvider.value = false
  if (!isOk(res)) return showToast(msgOf(res, '保存失败'), 'error')
  showToast('已保存', 'success')
  if (!id) providerForm.value.id = res.data.id
  if (closeAfter) providerModal.value = false
  loadProviders()
}

// ========== 订单 ==========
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
// 已付款订单状态（排除 pending / expired / cancelled / failed 未支付订单）
const PAID_ORDER_STATUSES = new Set(['paid', 'completed', 'refunding', 'refunded'])
const isPaidOrder = (order) => PAID_ORDER_STATUSES.has(order?.status)
const getOrderPaidAmount = (order) => {
  if (!isPaidOrder(order)) return 0
  const paid = Number(order?.paidAmount)
  if (Number.isFinite(paid) && paid > 0) return paid
  const pay = Number(order?.payAmount)
  return Number.isFinite(pay) && pay > 0 ? pay : 0
}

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

const orderNetPayAmount = computed(() => {
  const net = Number(orderSummary.netPayAmount) || 0
  return Math.max(0, net)
})

const formatMoney = (value) => {
  const num = Number(value ?? 0)
  return Number.isFinite(num) ? num.toFixed(2) : '0.00'
}

const buildOrderQueryParams = (extra = {}) => {
  const params = { ...extra }
  if (orderStatus.value) params.status = orderStatus.value
  if (orderPaymentType.value) params.paymentType = orderPaymentType.value
  const keyword = orderSearch.value.trim()
  if (keyword) params.search = keyword
  if (Array.isArray(orderDateRange.value) && orderDateRange.value.length === 2) {
    const startIso = localDateTimeInputToISOString(orderDateRange.value[0])
    const endIso = localDateTimeInputToISOString(orderDateRange.value[1])
    if (startIso) params.startTime = startIso
    if (endIso) params.endTime = endIso
  }
  return params
}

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
          // 明确筛选未支付状态（pending / expired / cancelled / failed）时，实付与净实付恒为 0
          orderSummary.totalPaidAmount = 0
          orderSummary.netPayAmount = 0
          orderSummary.paidScopePartial = false
        } else if (orderStatus.value && PAID_ORDER_STATUSES.has(orderStatus.value)) {
          // 明确筛选已付款状态时，后端汇总均为已付订单
          orderSummary.totalPaidAmount = orderSummary.totalPayAmount
          orderSummary.netPayAmount = Math.max(
            0,
            orderSummary.totalPaidAmount - orderSummary.totalRefundedAmount
          )
          orderSummary.paidScopePartial = false
        } else if (orderTotal.value <= orders.value.length) {
          // 未分页（全量已在当前响应中）：直接仅汇总已付款订单，排除未支付订单
          orderSummary.totalPaidAmount = pagePaidAmount
          orderSummary.netPayAmount = Math.max(0, pagePaidAmount - pageRefundedAmount)
          orderSummary.paidScopePartial = false
        } else {
          // 多页混合状态且后端未单独返回已付总额时，仅汇总本页已付款订单，不将未支付订单计入净实付
          orderSummary.totalPaidAmount = pagePaidAmount
          orderSummary.netPayAmount = Math.max(0, pagePaidAmount - pageRefundedAmount)
          orderSummary.paidScopePartial = true
        }
      } else {
        orderSummary.totalCount = orderTotal.value
        orderSummary.totalPayAmount = orders.value.reduce((acc, o) => acc + (Number(o.payAmount) || 0), 0)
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
const filenameFromDisposition = (response, fallback) => {
  const disposition = response.headers.get('content-disposition') || ''
  const match = disposition.match(/filename="?([^"]+)"?/i)
  return match ? decodeURIComponent(match[1]) : fallback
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
const ORDER_STATUS = {
  pending: ['待支付', 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300'],
  paid: ['已支付', 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'],
  completed: ['已完成', 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'],
  refunding: ['退款中', 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'],
  refunded: ['已退款', 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'],
  expired: ['已过期', 'bg-gray-100 text-gray-500 dark:bg-gray-700'],
  cancelled: ['已取消', 'bg-gray-100 text-gray-500 dark:bg-gray-700'],
  failed: ['失败', 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300']
}
const orderStatusLabel = (s) => (ORDER_STATUS[s] ? ORDER_STATUS[s][0] : s)
const orderStatusClass = (s) =>
  ORDER_STATUS[s] ? ORDER_STATUS[s][1] : 'bg-gray-100 text-gray-600 dark:bg-gray-700'

// ========== 审计 ==========
const AUDIT_ACTION_LABELS = {
  ORDER_CREATED: '创建订单',
  ORDER_PAID: '支付成功',
  ORDER_FULFILLED: '入账完成',
  ORDER_MANUAL_FULFILL: '管理员补入账',
  ORDER_MANUAL_COMPLETE: '管理员手工确认收款',
  ORDER_FULFILL_STUCK_RETRY: '重试未完成入账',
  ORDER_FULFILL_RETRY: '入账失败待重试',
  ORDER_RECOVERED_ON_EXPIRE: '超时查单确认收款',
  ORDER_RECOVERED_FROM_EXPIRED: '已过期订单确认收款',
  ORDER_RECOVERED_FROM_CANCELLED: '已取消订单确认收款',
  ORDER_EXPIRED: '订单超时过期',
  ORDER_EXPIRED_QUERY_FAILED: '查单失败后订单过期',
  REFUND_RESOLVED: '退款人工裁决',
  REFUND_ROLLBACK_FAILED: '退款额度回滚失败',
  REFUND_IN_DOUBT: '退款结果待核实',
  REFUNDED: '退款完成'
}
const AUDIT_FIELD_LABELS = {
  reason: '原因',
  tradeNo: '渠道交易号',
  outTradeNo: '商户订单号',
  status: '状态',
  fromStatus: '变更前状态',
  toStatus: '变更后状态',
  payAmount: '应付金额',
  refundAmount: '退款金额',
  quotaAmount: '充值额度',
  currency: '货币',
  providerKey: '支付渠道',
  outcome: '裁决结果',
  error: '错误信息',
  message: '说明'
}
const auditActionLabel = (action) => AUDIT_ACTION_LABELS[action] || action || '状态记录'
const formatAuditOperator = (op) => {
  if (!op || op === 'system') return '系统自动'
  if (op === 'webhook') return '渠道回调'
  return op
}
const auditDetailEntries = (detail) => {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return []
  return Object.entries(detail)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => ({
      key,
      label: AUDIT_FIELD_LABELS[key] || key,
      value:
        key === 'status' || key === 'fromStatus' || key === 'toStatus'
          ? orderStatusLabel(String(value))
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value)
    }))
}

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

// ========== 看板 ==========
const dashboard = ref({
  todayAmount: 0,
  totalAmount: 0,
  todayCount: 0,
  totalCount: 0,
  byChannel: {},
  topKeys: []
})
const dashboardLoading = ref(false)
const dashboardLoaded = ref(false)
const loadDashboard = async () => {
  dashboardLoading.value = true
  const res = await getPaymentDashboardApi()
  dashboardLoading.value = false
  if (isOk(res) && res.data) {
    dashboard.value = res.data
    dashboardLoaded.value = true
  } else {
    showToast(msgOf(res, '数据看板加载失败，请重试'), 'error')
  }
}

// ========== 通用确认（删除/退款） ==========
const confirmState = reactive({
  show: false,
  title: '',
  message: '',
  confirmText: '确定',
  type: 'primary',
  action: null
})
const confirmDelete = (kind, item) => {
  confirmState.title = kind === 'plan' ? '删除充值商品' : '删除支付渠道'
  confirmState.message = `确定删除${kind === 'plan' ? '商品' : '渠道'}「${item.name}」吗？此操作不可恢复。`
  confirmState.confirmText = '确认删除'
  confirmState.type = 'danger'
  confirmState.action = async () => {
    const res =
      kind === 'plan'
        ? await deletePaymentPlanApi(item.id)
        : await deletePaymentProviderApi(item.id)
    if (!isOk(res)) return showToast(msgOf(res, '删除失败'), 'error')
    showToast('已删除', 'success')
    if (kind === 'plan') loadPlans()
    else loadProviders()
  }
  confirmState.show = true
}
const confirmRefund = (o) => {
  if (!canRefundProvider(o.providerKey)) {
    return showToast('该渠道不支持在线退款，请线下处理', 'error')
  }
  confirmState.title = '订单退款确认'
  confirmState.message = `确定为订单 ${o.outTradeNo} 退款吗？（按未消费余额对称退还）`
  confirmState.confirmText = '确认退款'
  confirmState.type = 'danger'
  confirmState.action = async () => {
    const res = await refundPaymentOrderApi(o.id)
    if (!isOk(res)) return showToast(msgOf(res, '退款失败'), 'error')
    showToast(`已退款 ${res.data?.refundAmount ?? ''}`, 'success')
    loadOrders()
  }
  confirmState.show = true
}
// 管理端查单补单
const doVerify = async (o) => {
  const res = await verifyPaymentOrderAdminApi(o.id)
  if (!isOk(res)) return showToast(msgOf(res, '查单失败'), 'error')
  const st = res.data?.status
  showToast(
    st === 'completed' ? '已补单入账' : `查单完成，状态：${orderStatusLabel(st)}`,
    'success'
  )
  loadOrders()
}
// 手工入账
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
// in-doubt 卡单人工裁决：先在渠道后台核对流水，再二选一
const confirmResolve = (o, outcome) => {
  confirmState.title = outcome === 'refunded' ? '人工裁决：确认已退款' : '人工裁决：确认未退款'
  confirmState.confirmText = '确认裁决'
  confirmState.type = 'warning'
  confirmState.message =
    outcome === 'refunded'
      ? `确认渠道侧【已退款】订单 ${o.outTradeNo}？（将补退款终态，不再调渠道）`
      : `确认渠道侧【未退款】订单 ${o.outTradeNo}？（将回滚已扣额度并解锁，需退款请重新发起）`
  confirmState.action = async () => {
    const res = await resolvePaymentRefundApi(o.id, outcome)
    if (!isOk(res)) return showToast(msgOf(res, '裁决失败'), 'error')
    showToast('裁决完成', 'success')
    loadOrders()
  }
  confirmState.show = true
}
const runConfirm = async () => {
  const fn = confirmState.action
  confirmState.show = false
  if (fn) await fn()
}

const loadActiveTab = () => {
  if (activeTab.value === 'plans') return loadPlans()
  if (activeTab.value === 'providers') return loadProviders()
  if (activeTab.value === 'orders') return reloadOrders()
  return loadDashboard()
}

watch(activeTab, loadActiveTab)
onMounted(loadActiveTab)
</script>
