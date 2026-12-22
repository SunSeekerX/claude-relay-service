<template>
  <section class="global-error-history-panel flex min-h-0 flex-1 flex-col gap-2.5 text-sm">
    <!-- 顶部摘要条 -->
    <div
      class="shrink-0 space-y-2 rounded-xl border border-gray-200 bg-white px-3 py-2.5 shadow-sm dark:border-gray-700 dark:bg-gray-900"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div
          class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-600 dark:text-gray-400"
        >
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>总报错:</span>
            <span class="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{{
              summary.totalCount
            }}</span>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>受影响账户:</span>
            <span class="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{{
              summary.affectedAccountCount
            }}</span>
          </span>
          <span
            v-if="topStatusEntries.length > 0"
            class="inline-flex flex-wrap items-center gap-1.5"
          >
            <span>状态码:</span>
            <button
              v-for="entry in topStatusEntries"
              :key="`status-${entry.code}`"
              class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm font-semibold tabular-nums transition"
              :class="[
                statusBadgeClass(Number(entry.code)),
                filters.status === entry.code
                  ? 'ring-2 ring-blue-500 ring-offset-1 dark:ring-offset-gray-900'
                  : 'opacity-90 hover:opacity-100'
              ]"
              :title="
                filters.status === entry.code
                  ? `点击取消状态码 ${entry.code} 筛选`
                  : `点击按状态码 ${entry.code} 快捷筛选`
              "
              type="button"
              @click="toggleQuickStatus(entry.code)"
            >
              <span>{{ entry.code }}</span>
              <span class="opacity-80">({{ entry.count }})</span>
            </button>
          </span>
        </div>
        <span v-if="retention" class="text-sm text-gray-500 dark:text-gray-400">
          保留最近 {{ retention.days }} 天、最多 {{ retention.maxEntries }} 条全局记录
        </span>
      </div>

      <div
        v-if="platformDistributionEntries.length > 0"
        class="flex flex-wrap items-center gap-1.5 border-t border-gray-100 pt-2 text-sm text-gray-600 dark:border-gray-800 dark:text-gray-400"
      >
        <span class="whitespace-nowrap">平台分布:</span>
        <button
          v-for="entry in platformDistributionEntries"
          :key="`platform-${entry.platform}`"
          class="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-sm font-medium transition"
          :class="
            filters.accountType === entry.platform
              ? 'border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-900/30 dark:text-blue-200'
              : 'border-gray-200 bg-gray-50 text-gray-700 hover:border-gray-300 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
          "
          :title="
            filters.accountType === entry.platform
              ? `点击取消 ${platformLabel(entry.platform)} 平台筛选`
              : `点击筛选 ${platformLabel(entry.platform)} 平台报错`
          "
          type="button"
          @click="toggleQuickPlatform(entry.platform)"
        >
          <span>{{ platformLabel(entry.platform) }}</span>
          <span class="tabular-nums opacity-75">({{ entry.count }})</span>
        </button>
      </div>
    </div>

    <!-- 查询与操作工具栏 -->
    <div class="admin-toolbar !mb-0 shrink-0">
      <div class="admin-filter-group">
        <div class="w-[300px] max-w-full shrink-0">
          <AppDateRangePicker
            v-model="filters.dateRange"
            class="w-full"
            clearable
            :disabled="loading || clearing"
            presets="filter"
            size="sm"
            @update:model-value="applyFilters"
          />
        </div>

        <div class="w-[168px] shrink-0">
          <CustomDropdown
            v-model="filters.accountType"
            accent="blue"
            :disabled="loading || clearing"
            icon="i-lucide-server"
            :options="PLATFORM_OPTIONS"
            placeholder="平台"
            @change="applyFilters"
          />
        </div>

        <div class="w-[136px] shrink-0">
          <CustomDropdown
            v-model="filters.status"
            accent="amber"
            :disabled="loading || clearing"
            icon="i-lucide-activity"
            :options="STATUS_OPTIONS"
            placeholder="状态码"
            @change="applyFilters"
          />
        </div>

        <div class="w-[152px] shrink-0">
          <CustomDropdown
            v-model="filters.errorType"
            accent="purple"
            :disabled="loading || clearing"
            icon="i-lucide-tag"
            :options="ERROR_TYPE_OPTIONS"
            placeholder="错误类型"
            @change="applyFilters"
          />
        </div>

        <div class="toolbar-search-wrap min-w-[230px]">
          <div class="relative flex items-center">
            <input
              v-model="filters.search"
              aria-label="搜索全局错误历史"
              class="toolbar-search-input !pr-8"
              placeholder="搜账户名 / ID / 模型 / 错误 / URL"
              type="text"
              @keyup.enter="applyFilters"
            />
            <i class="input-affix-icon input-affix-icon--left i-lucide-search text-cyan-500" />
            <button
              v-if="filters.search"
              aria-label="清空搜索"
              class="absolute right-2 flex h-5 w-5 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
              type="button"
              @click="clearSearch"
            >
              <i class="i-lucide-x text-sm" />
            </button>
          </div>
        </div>

        <button
          class="toolbar-btn"
          :disabled="loading || clearing"
          type="button"
          @click="applyFilters"
        >
          <i class="i-lucide-search mr-1" />查询
        </button>
        <button
          class="toolbar-btn"
          :disabled="loading || clearing || !hasActiveFilters"
          type="button"
          @click="resetFilters"
        >
          重置
        </button>
      </div>

      <div class="admin-actions">
        <button
          class="toolbar-btn"
          :disabled="loading || clearing"
          type="button"
          @click="toggleSortOrder"
        >
          <i
            :class="
              filters.sortOrder === 'desc'
                ? 'i-lucide-arrow-down-wide-narrow'
                : 'i-lucide-arrow-up-narrow-wide'
            "
          />
          <span>{{ filters.sortOrder === 'desc' ? '时间降序' : '时间升序' }}</span>
        </button>
        <button
          class="toolbar-btn"
          :disabled="loading || clearing"
          type="button"
          @click="loadHistory()"
        >
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          <span>刷新</span>
        </button>
        <button
          class="toolbar-btn border-red-200 bg-red-50 text-red-700 hover:border-red-300 hover:bg-red-100 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300 dark:hover:bg-red-900/40"
          :disabled="loading || clearing || summary.totalCount === 0"
          type="button"
          @click="showClearConfirm = true"
        >
          <i :class="clearing ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-trash-2'" />
          <span>{{ clearing ? '清空中...' : clearButtonLabel }}</span>
        </button>
      </div>
    </div>

    <!-- 单账户锁定提示条 -->
    <div
      v-if="filters.accountId"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-800 dark:border-indigo-800/60 dark:bg-indigo-900/20 dark:text-indigo-200"
    >
      <span class="inline-flex flex-wrap items-center gap-1.5">
        <i class="i-lucide-filter text-base" />
        <span>当前仅查看单个账户:</span>
        <strong class="font-semibold">{{ focusedAccountLabel || filters.accountId }}</strong>
        <button
          class="inline-flex items-center gap-1 font-mono text-indigo-700 hover:underline dark:text-indigo-300"
          title="点击复制账户 ID"
          type="button"
          @click="copyText(filters.accountId, '已复制账户 ID')"
        >
          <span>{{ filters.accountId }}</span>
          <i class="i-lucide-copy text-sm opacity-70" />
        </button>
      </span>
      <button
        class="rounded-md border border-indigo-300 bg-white px-2.5 py-1 text-sm font-medium text-indigo-700 transition-colors hover:bg-indigo-100 dark:border-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-200 dark:hover:bg-indigo-900/40"
        type="button"
        @click="clearFocusedAccount"
      >
        查看全部账户
      </button>
    </div>

    <!-- 错误提示条 -->
    <div
      v-if="errorMessage"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
      role="alert"
    >
      <span>{{ errorMessage }}</span>
      <button
        class="rounded-md border border-red-300 bg-white px-2.5 py-1 text-sm font-medium text-red-700 hover:bg-red-100 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200"
        type="button"
        @click="loadHistory()"
      >
        重试
      </button>
    </div>

    <!-- 左对齐常显分页栏 -->
    <AppPagination
      v-model:current-page="pagination.page"
      v-model:page-size="pagination.pageSize"
      class="shrink-0"
      :class="{ 'pointer-events-none opacity-60': loading || clearing }"
      :page-sizes="[20, 50, 100]"
      :total="pagination.total"
      @current-change="handlePageChange"
      @size-change="handleSizeChange"
    />

    <!-- 桌面端主表 -->
    <div class="hidden min-h-0 flex-1 flex-col md:flex">
      <VirtualTable
        aria-label="跨账户全局错误历史"
        class="custom-scrollbar min-h-0 flex-1 overflow-auto rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900"
        fill-height
        mobile-fill
        role="region"
        :row-key="(row) => row.id || `${row.accountType}-${row.accountId}-${row.time}`"
        :rows="items"
        tabindex="0"
      >
        <table class="min-w-full text-left text-sm text-gray-700 dark:text-gray-200">
          <thead
            class="sticky top-0 z-10 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300"
          >
            <tr>
              <th class="whitespace-nowrap px-3 py-2.5">发生时间</th>
              <th class="whitespace-nowrap px-3 py-2.5">账户</th>
              <th class="whitespace-nowrap px-3 py-2.5">状态码 / 类型</th>
              <th class="whitespace-nowrap px-3 py-2.5">模型 / 错误摘要</th>
              <th class="whitespace-nowrap px-3 py-2.5">操作</th>
            </tr>
          </thead>

          <tbody v-if="loading && items.length === 0">
            <tr>
              <td class="px-4 py-12 text-center text-gray-500 dark:text-gray-400" colspan="5">
                <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />
                正在加载跨账户错误汇总...
              </td>
            </tr>
          </tbody>

          <tbody v-else-if="!loading && items.length === 0">
            <tr>
              <td class="px-4 py-12 text-center text-gray-500 dark:text-gray-400" colspan="5">
                <i
                  class="i-lucide-circle-check mb-2 block text-3xl text-emerald-400 dark:text-emerald-500"
                />
                <p>{{ emptyMessage }}</p>
                <p class="mt-1 text-gray-400 dark:text-gray-500">
                  各平台转发过程中的上游报错会自动汇总至此处，方便统一排查
                </p>
              </td>
            </tr>
          </tbody>

          <VirtualTableRows
            v-else
            v-slot="{ row: item }"
            class="divide-y divide-gray-100 dark:divide-gray-800"
          >
            <tr
              :key="item.id || `${item.accountType}-${item.accountId}-${item.time}`"
              class="transition-colors hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
            >
              <!-- 发生时间（完整单行不截断，支持一键复制） -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top tabular-nums">
                <button
                  class="inline-flex items-center gap-1 whitespace-nowrap text-gray-700 hover:text-blue-600 dark:text-gray-300 dark:hover:text-blue-400"
                  title="点击复制时间"
                  type="button"
                  @click="copyText(formatTime(item.time), '已复制时间')"
                >
                  <span>{{ formatTime(item.time) }}</span>
                  <i class="i-lucide-copy shrink-0 text-sm opacity-50" />
                </button>
              </td>

              <!-- 账户信息 -->
              <td class="px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-semibold text-gray-900 dark:text-gray-100">
                    {{ displayAccountName(item) }}
                  </span>
                  <span
                    class="inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-sm font-medium"
                    :class="platformBadgeClass(item.accountType)"
                  >
                    {{ platformLabel(item.accountType) }}
                  </span>
                  <span
                    v-if="item.accountExists === false"
                    class="whitespace-nowrap rounded bg-red-100 px-1.5 py-0.5 text-sm font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300"
                  >
                    已删除
                  </span>
                </div>
                <div class="mt-1 flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                  <button
                    v-if="item.accountId"
                    class="inline-flex items-center gap-1 font-mono hover:text-blue-600 dark:hover:text-blue-400"
                    :title="`点击复制账户 ID: ${item.accountId}`"
                    type="button"
                    @click="copyText(item.accountId, '已复制账户 ID')"
                  >
                    <span>{{ shortId(item.accountId) }}</span>
                    <i class="i-lucide-copy text-sm opacity-50" />
                  </button>
                </div>
              </td>

              <!-- 状态码 + 错误类型 -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    class="inline-flex items-center rounded px-2 py-0.5 text-sm font-bold tabular-nums"
                    :class="statusBadgeClass(item.status)"
                  >
                    {{ item.status ?? '-' }}
                  </span>
                  <span
                    class="rounded bg-gray-100 px-2 py-0.5 text-sm text-gray-700 dark:bg-gray-800 dark:text-gray-300"
                  >
                    {{ errorTypeLabel(item.errorType) }}
                  </span>
                </div>
                <div
                  v-if="item.context?.reason"
                  class="mt-1 max-w-[260px] truncate text-sm text-gray-500 dark:text-gray-400"
                  :title="item.context.reason"
                >
                  {{ reasonLabel(item.context.reason) }}
                </div>
              </td>

              <!-- 模型 / 错误摘要 -->
              <td class="max-w-[420px] px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span
                    v-if="item.context?.model"
                    class="inline-flex items-center gap-1 font-medium text-gray-800 dark:text-gray-200"
                  >
                    <i class="i-lucide-bot text-gray-400" />
                    <span>{{ item.context.model }}</span>
                  </span>
                  <span
                    v-if="item.context?.apiKeyName"
                    class="inline-flex items-center gap-1 text-gray-500 dark:text-gray-400"
                  >
                    <i class="i-lucide-key text-gray-400" />
                    <span>{{ item.context.apiKeyName }}</span>
                  </span>
                </div>
                <p
                  v-if="extractSummaryText(item)"
                  class="mt-1 line-clamp-2 break-all text-sm text-gray-600 dark:text-gray-300"
                  :title="extractSummaryText(item)"
                >
                  {{ extractSummaryText(item) }}
                </p>
                <p
                  v-else-if="item.context?.url || item.context?.path"
                  class="mt-1 truncate break-all font-mono text-sm text-gray-500 dark:text-gray-400"
                >
                  {{ item.context.method || '' }} {{ item.context.url || item.context.path }}
                </p>
                <p v-else class="mt-1 text-sm text-gray-400 dark:text-gray-500">无摘要详情</p>
              </td>

              <!-- 操作列（桌面与移动端保持一致顺序） -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-1">
                  <button
                    class="inline-flex items-center gap-1 rounded px-2 py-1 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-900/20"
                    title="查看完整脱敏错误详情"
                    type="button"
                    @click="openDetail(item)"
                  >
                    <i class="i-lucide-file-text" />
                    <span>详情</span>
                  </button>
                  <button
                    class="inline-flex items-center gap-1 rounded px-2 py-1 text-sm font-medium text-amber-600 transition-colors hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-900/20"
                    title="打开该账户独立错误历史弹窗"
                    type="button"
                    @click="openAccountHistory(item)"
                  >
                    <i class="i-lucide-history" />
                    <span>该账户记录</span>
                  </button>
                  <button
                    v-if="filters.accountId !== item.accountId"
                    class="inline-flex items-center gap-1 rounded px-2 py-1 text-sm font-medium text-indigo-600 transition-colors hover:bg-indigo-50 dark:text-indigo-400 dark:hover:bg-indigo-900/20"
                    title="仅筛选该账户的错误记录"
                    type="button"
                    @click="focusAccount(item)"
                  >
                    <i class="i-lucide-filter" />
                    <span>仅看此账户</span>
                  </button>
                  <button
                    v-else
                    class="inline-flex items-center gap-1 rounded px-2 py-1 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                    title="恢复查看全部账户"
                    type="button"
                    @click="clearFocusedAccount"
                  >
                    <i class="i-lucide-list" />
                    <span>全部账户</span>
                  </button>
                </div>
              </td>
            </tr>
          </VirtualTableRows>
        </table>
      </VirtualTable>
    </div>

    <!-- 移动端卡片视图 -->
    <div class="space-y-3 md:hidden">
      <div v-if="loading && items.length === 0" class="py-10 text-center text-gray-500">
        <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />
        正在加载跨账户错误汇总...
      </div>
      <div
        v-else-if="!loading && items.length === 0"
        class="rounded-xl border border-dashed border-gray-200 py-10 text-center text-gray-500 dark:border-gray-700 dark:text-gray-400"
      >
        {{ emptyMessage }}
      </div>
      <div
        v-for="item in items"
        v-else
        :key="`m-${item.id || `${item.accountType}-${item.accountId}-${item.time}`}`"
        class="rounded-xl border border-gray-200 bg-white p-3.5 shadow-sm dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5">
            <span
              class="inline-flex items-center rounded px-2 py-0.5 text-sm font-bold tabular-nums"
              :class="statusBadgeClass(item.status)"
            >
              {{ item.status ?? '-' }}
            </span>
            <span
              class="rounded bg-gray-100 px-2 py-0.5 text-sm text-gray-700 dark:bg-gray-800 dark:text-gray-300"
            >
              {{ errorTypeLabel(item.errorType) }}
            </span>
          </div>
          <span class="whitespace-nowrap text-sm tabular-nums text-gray-500 dark:text-gray-400">
            {{ formatTime(item.time) }}
          </span>
        </div>

        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <span class="font-semibold text-gray-900 dark:text-gray-100">{{
            displayAccountName(item)
          }}</span>
          <span
            class="inline-flex items-center rounded-full px-2 py-0.5 text-sm font-medium"
            :class="platformBadgeClass(item.accountType)"
          >
            {{ platformLabel(item.accountType) }}
          </span>
          <span
            v-if="item.accountExists === false"
            class="rounded bg-red-100 px-1.5 py-0.5 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300"
          >
            已删除
          </span>
        </div>

        <div v-if="item.context?.model" class="mt-1.5 text-sm text-gray-600 dark:text-gray-300">
          <i class="i-lucide-bot mr-1 text-gray-400" />{{ item.context.model }}
        </div>

        <p
          v-if="extractSummaryText(item)"
          class="mt-1.5 line-clamp-3 break-all text-sm text-gray-600 dark:text-gray-300"
        >
          {{ extractSummaryText(item) }}
        </p>

        <div class="mt-2.5 flex flex-wrap gap-2 border-t border-gray-100 pt-2.5 dark:border-gray-800">
          <button
            class="rounded-md bg-blue-50 px-3 py-1 text-sm font-medium text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
            type="button"
            @click="openDetail(item)"
          >
            详情
          </button>
          <button
            class="rounded-md bg-amber-50 px-3 py-1 text-sm font-medium text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
            type="button"
            @click="openAccountHistory(item)"
          >
            该账户记录
          </button>
          <button
            v-if="filters.accountId !== item.accountId"
            class="rounded-md bg-indigo-50 px-3 py-1 text-sm font-medium text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-300"
            type="button"
            @click="focusAccount(item)"
          >
            仅看此账户
          </button>
          <button
            v-else
            class="rounded-md bg-gray-100 px-3 py-1 text-sm font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300"
            type="button"
            @click="clearFocusedAccount"
          >
            全部账户
          </button>
        </div>
      </div>
    </div>

    <!-- 内置详情弹窗 -->
    <AppDialog
      v-model="showDetailDialog"
      :description="detailSubtitle"
      fixed-height
      icon="i-lucide-triangle-alert"
      icon-tone="red"
      size="xl"
      title="错误记录详情"
    >
      <div v-if="detailItem" class="space-y-4 text-sm">
        <!-- 元数据网格 -->
        <div
          class="grid grid-cols-1 gap-2.5 rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-800/50 sm:grid-cols-2"
        >
          <div class="flex items-center gap-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">发生时间:</span>
            <span class="font-medium tabular-nums text-gray-900 dark:text-gray-100">{{
              formatTime(detailItem.time)
            }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">状态 / 类型:</span>
            <span
              class="inline-flex items-center rounded px-2 py-0.5 text-sm font-bold tabular-nums"
              :class="statusBadgeClass(detailItem.status)"
            >
              {{ detailItem.status ?? '-' }}
            </span>
            <span class="text-gray-800 dark:text-gray-200">{{
              errorTypeLabel(detailItem.errorType)
            }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">账户名称:</span>
            <span class="font-medium text-gray-900 dark:text-gray-100">{{
              displayAccountName(detailItem)
            }}</span>
            <span
              v-if="detailItem.accountExists === false"
              class="rounded bg-red-100 px-1.5 py-0.5 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300"
            >
              已删除
            </span>
          </div>
          <div class="flex items-center gap-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">平台:</span>
            <span
              class="inline-flex items-center rounded-full px-2 py-0.5 text-sm font-medium"
              :class="platformBadgeClass(detailItem.accountType)"
            >
              {{ platformLabel(detailItem.accountType) }}
            </span>
          </div>
          <div class="flex min-w-0 items-center gap-2 sm:col-span-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">账户 ID:</span>
            <code class="break-all font-mono text-gray-800 dark:text-gray-200">{{
              detailItem.accountId || '-'
            }}</code>
            <button
              v-if="detailItem.accountId"
              class="shrink-0 rounded p-1 text-gray-400 hover:bg-gray-200 hover:text-blue-600 dark:hover:bg-gray-700"
              title="复制账户 ID"
              type="button"
              @click="copyText(detailItem.accountId, '已复制账户 ID')"
            >
              <i class="i-lucide-copy" />
            </button>
          </div>
          <div v-if="detailItem.context?.model" class="flex items-center gap-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">模型:</span>
            <span class="break-all font-mono text-gray-900 dark:text-gray-100">{{
              detailItem.context.model
            }}</span>
          </div>
          <div v-if="detailItem.context?.apiKeyName" class="flex items-center gap-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">API Key:</span>
            <span class="break-all text-gray-900 dark:text-gray-100">{{
              detailItem.context.apiKeyName
            }}</span>
          </div>
          <div v-if="detailItem.context?.path" class="flex items-center gap-2 sm:col-span-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">入站路径:</span>
            <code class="break-all font-mono text-gray-800 dark:text-gray-200">{{
              detailItem.context.path
            }}</code>
          </div>
          <div v-if="detailItem.context?.reason" class="flex items-center gap-2 sm:col-span-2">
            <span class="shrink-0 text-gray-500 dark:text-gray-400">原因说明:</span>
            <span class="text-gray-800 dark:text-gray-200"
              >{{ reasonLabel(detailItem.context.reason) }} ({{ detailItem.context.reason }})</span
            >
          </div>
        </div>

        <!-- 请求与响应详情字段 -->
        <div v-if="detailFields.length > 0" class="space-y-3">
          <div v-for="field in detailFields" :key="field.key" class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-gray-800 dark:text-gray-200">{{ field.label }}</span>
              <button
                class="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-0.5 text-sm text-gray-600 transition hover:bg-gray-50 hover:text-blue-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                type="button"
                @click="copyText(field.value, `已复制${field.label}`)"
              >
                <i class="i-lucide-copy" />
                <span>复制</span>
              </button>
            </div>
            <pre
              class="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-800/80 dark:text-gray-200"
              >{{ field.value }}</pre
            >
          </div>
        </div>

        <div
          v-else
          class="rounded-xl border border-dashed border-gray-200 py-8 text-center text-gray-500 dark:border-gray-700 dark:text-gray-400"
        >
          本条记录未采集到请求或响应正文详情（多为早期历史薄记录）
        </div>
      </div>

      <template #footer>
        <button
          v-if="detailItem"
          class="btn btn-secondary"
          type="button"
          @click="copyFullDetail"
        >
          <i class="i-lucide-copy mr-1" />
          复制全部详情
        </button>
        <button
          class="btn btn-primary ml-auto"
          type="button"
          @click="showDetailDialog = false"
        >
          关闭
        </button>
      </template>
    </AppDialog>

    <!-- 清空汇总确认弹窗 -->
    <ConfirmModal
      cancel-text="取消"
      confirm-text="确认清空"
      :message="clearConfirmMessage"
      :show="showClearConfirm"
      title="确认清空全局错误汇总"
      type="danger"
      @cancel="showClearConfirm = false"
      @confirm="confirmClearGlobal"
    />
  </section>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'

import AppDateRangePicker from '@/components/common/app_date_range_picker.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import CustomDropdown from '@/components/common/custom_dropdown.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import {
  clearGlobalAccountErrorHistoryApi,
  getGlobalAccountErrorHistoryApi
} from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { formatLocalDateTime, localDateTimeInputToISOString } from '@/libs/time'
import { copyText, showToast } from '@/libs/tools'

const emit = defineEmits(['open-account-history'])

const PLATFORM_LABELS = {
  'claude-official': 'Claude OAuth',
  claude: 'Claude OAuth',
  'claude-oauth': 'Claude OAuth',
  'claude-console': 'Claude Console',
  bedrock: 'AWS Bedrock',
  ccr: 'CCR Relay',
  openai: 'OpenAI OAuth',
  'openai-responses': 'OpenAI Responses',
  'azure-openai': 'Azure OpenAI',
  azure_openai: 'Azure OpenAI',
  gemini: 'Gemini OAuth',
  'gemini-api': 'Gemini API',
  droid: 'Droid',
  grok: 'Grok'
}

const PLATFORM_BADGE_CLASSES = {
  'claude-official': 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300',
  claude: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300',
  'claude-console': 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300',
  bedrock: 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300',
  ccr: 'bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300',
  openai: 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200',
  'openai-responses': 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  'azure-openai': 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  azure_openai: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  gemini: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300',
  'gemini-api': 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  droid: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/40 dark:text-cyan-300',
  grok: 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-200'
}

const PLATFORM_OPTIONS = [
  { value: '', label: '全部平台' },
  { value: 'claude-official', label: 'Claude OAuth' },
  { value: 'claude-console', label: 'Claude Console' },
  { value: 'bedrock', label: 'AWS Bedrock' },
  { value: 'ccr', label: 'CCR Relay' },
  { value: 'openai', label: 'OpenAI OAuth' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'azure-openai', label: 'Azure OpenAI' },
  { value: 'gemini', label: 'Gemini OAuth' },
  { value: 'gemini-api', label: 'Gemini API' },
  { value: 'droid', label: 'Droid' },
  { value: 'grok', label: 'Grok' }
]

const STATUS_OPTIONS = [
  { value: '', label: '全部状态码' },
  { value: '4xx', label: '全部 4xx' },
  { value: '5xx', label: '全部 5xx' },
  { value: '401', label: '401 未授权' },
  { value: '402', label: '402 额度不足' },
  { value: '403', label: '403 拒绝访问' },
  { value: '429', label: '429 限流' },
  { value: '500', label: '500 内部错误' },
  { value: '502', label: '502 网关错误' },
  { value: '503', label: '503 服务不可用' },
  { value: '504', label: '504 网关超时' },
  { value: '529', label: '529 上游过载' }
]

const ERROR_TYPE_LABELS = {
  rate_limit: '限流',
  auth_error: '鉴权失败',
  unauthorized: '鉴权失败',
  overload: '过载',
  service_unavailable: '服务不可用',
  server_error: '上游 5xx',
  timeout: '超时',
  token_refresh_failed: 'Token 刷新失败',
  unknown: '未知'
}

const ERROR_TYPE_OPTIONS = [
  { value: '', label: '全部错误类型' },
  { value: 'rate_limit', label: '限流 (rate_limit)' },
  { value: 'auth_error', label: '鉴权失败 (auth_error)' },
  { value: 'overload', label: '过载 (overload)' },
  { value: 'service_unavailable', label: '服务不可用 (503)' },
  { value: 'server_error', label: '上游 5xx' },
  { value: 'timeout', label: '超时 (timeout)' },
  { value: 'token_refresh_failed', label: 'Token 刷新失败' },
  { value: 'unknown', label: '未知' }
]

const REASON_LABELS = {
  auto_protection_disabled_rate_limit: '自动防护已关 · 上游限流（仅记历史）',
  auto_protection_disabled_unauthorized: '自动防护已关 · 上游鉴权失败（仅记历史）',
  account_auto_protection_disabled: '自动防护已关 · 跳过暂停（仍记历史）',
  token_refresh_failed: 'Token 刷新失败'
}

const loading = ref(false)
const clearing = ref(false)
const showClearConfirm = ref(false)
const errorMessage = ref('')
const items = ref([])
const retention = ref(null)
const focusedAccountLabel = ref('')

const showDetailDialog = ref(false)
const detailItem = ref(null)

const filters = reactive({
  dateRange: null,
  accountType: '',
  accountId: '',
  status: '',
  errorType: '',
  search: '',
  sortOrder: 'desc'
})

const pagination = reactive({
  page: 1,
  pageSize: 20,
  total: 0,
  totalPages: 0
})

const summary = reactive({
  totalCount: 0,
  affectedAccountCount: 0,
  byStatus: {},
  byPlatform: {},
  byErrorType: {}
})

let loadSeq = 0
let activeController = null

const hasActiveFilters = computed(() =>
  Boolean(
    (Array.isArray(filters.dateRange) && (filters.dateRange[0] || filters.dateRange[1])) ||
      filters.accountType ||
      filters.accountId ||
      filters.status ||
      filters.errorType ||
      filters.search.trim()
  )
)

const emptyMessage = computed(() => {
  if (hasActiveFilters.value) return '当前筛选条件下暂无错误记录'
  return retention.value ? `近 ${retention.value.days} 天暂无上游错误记录` : '暂无上游错误记录'
})

const topStatusEntries = computed(() =>
  Object.entries(summary.byStatus || {})
    .map(([code, count]) => ({ code, count: Number(count) || 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
)

const platformDistributionEntries = computed(() =>
  Object.entries(summary.byPlatform || {})
    .map(([platform, count]) => ({ platform, count: Number(count) || 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count)
)

const clearButtonLabel = computed(() =>
  filters.accountType ? `清空 ${platformLabel(filters.accountType)}` : '清空汇总'
)

const clearConfirmMessage = computed(() => {
  if (filters.accountType) {
    return `确定清空平台「${platformLabel(filters.accountType)}」的全局错误汇总记录吗？此操作仅清理全局汇总索引，不影响各账户独立明细。`
  }
  return `确定清空全部 ${summary.totalCount} 条跨账户全局错误汇总记录吗？此操作仅清理全局汇总索引，不影响各账户独立明细。`
})

const platformLabel = (accountType) => PLATFORM_LABELS[accountType] || accountType || '未知平台'

const platformBadgeClass = (accountType) =>
  PLATFORM_BADGE_CLASSES[accountType] ||
  'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'

const errorTypeLabel = (type) => ERROR_TYPE_LABELS[type] || type || '-'

const reasonLabel = (reason) => REASON_LABELS[reason] || reason || ''

const formatTime = (time) => formatLocalDateTime(time) || '-'

const shortId = (id) => {
  if (!id) return ''
  return id.length > 16 ? `${id.slice(0, 8)}...${id.slice(-4)}` : id
}

const displayAccountName = (item) => {
  if (item?.accountName) return item.accountName
  if (item?.accountId) return `账户 ${shortId(item.accountId)}`
  return '未知账户'
}

const statusBadgeClass = (status) => {
  if (status >= 500 || status === 529) {
    return 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300'
  }
  if (status === 429) {
    return 'bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300'
  }
  if (status === 401 || status === 402 || status === 403) {
    return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-500/20 dark:text-yellow-300'
  }
  return 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
}

const formatStructuredText = (value) => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2)
    } catch {
      return value
    }
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const extractSummaryText = (item) => {
  const ctx = item?.context
  if (!ctx) return ''
  const candidate = ctx.message || ctx.errorBody || ''
  if (!candidate) return ''
  const normalized = String(candidate).replace(/\s+/g, ' ').trim()
  return normalized.length > 180 ? `${normalized.slice(0, 180)}...` : normalized
}

const DETAIL_DEFS = [
  {
    key: 'request',
    label: '请求地址',
    get: (c) => (c.method || c.url ? `${c.method || ''} ${c.url || ''}`.trim() : null),
    raw: true
  },
  { key: 'requestHeaders', label: '请求头（已脱敏）', get: (c) => c.requestHeaders },
  { key: 'requestBody', label: '请求体摘要（已脱敏）', get: (c) => c.requestBody },
  { key: 'responseHeaders', label: '响应头（已脱敏）', get: (c) => c.responseHeaders },
  { key: 'errorBody', label: '错误响应体（已脱敏）', get: (c) => c.errorBody },
  { key: 'message', label: '错误信息', get: (c) => c.message, raw: true }
]

const detailFields = computed(() => {
  const ctx = detailItem.value?.context
  if (!ctx) return []
  return DETAIL_DEFS.map((def) => ({
    key: def.key,
    label: def.label,
    raw: def.raw,
    value: def.get(ctx)
  }))
    .filter((field) => field.value !== undefined && field.value !== null && field.value !== '')
    .map((field) => ({
      ...field,
      value: field.raw ? String(field.value) : formatStructuredText(field.value)
    }))
})

const detailSubtitle = computed(() => {
  if (!detailItem.value) return ''
  return `${displayAccountName(detailItem.value)} · ${platformLabel(detailItem.value.accountType)}`
})

const buildQueryParams = (page) => {
  const params = {
    page,
    pageSize: pagination.pageSize,
    sortOrder: filters.sortOrder
  }
  if (filters.accountType) params.accountType = filters.accountType
  if (filters.accountId) params.accountId = filters.accountId
  if (filters.status) params.status = filters.status
  if (filters.errorType) params.errorType = filters.errorType
  if (filters.search.trim()) params.search = filters.search.trim()
  if (Array.isArray(filters.dateRange) && filters.dateRange.length === 2) {
    const [startRaw, endRaw] = filters.dateRange
    const startIso = startRaw ? localDateTimeInputToISOString(startRaw) : ''
    const endIso = endRaw ? localDateTimeInputToISOString(endRaw) : ''
    if (startIso) params.startTime = startIso
    if (endIso) params.endTime = endIso
  }
  return params
}

const loadHistory = async (targetPage = pagination.page) => {
  const seq = ++loadSeq
  if (activeController) {
    activeController.abort()
  }
  const controller = new AbortController()
  activeController = controller
  loading.value = true
  errorMessage.value = ''

  try {
    const response = await getGlobalAccountErrorHistoryApi(buildQueryParams(targetPage), {
      signal: controller.signal
    })
    if (seq !== loadSeq || controller.signal.aborted) return
    if (!isOk(response)) {
      const msg = msgOf(response, '加载跨账户错误汇总失败')
      errorMessage.value = msg
      showToast(msg, 'error')
      return
    }
    const data = response.data || {}
    retention.value = data.retention
    items.value = Array.isArray(data.items) ? data.items : []

    const pageInfo = data.pagination || {}
    pagination.page = pageInfo.page || targetPage
    pagination.pageSize = pageInfo.pageSize || pagination.pageSize
    pagination.total = pageInfo.total || 0
    pagination.totalPages = pageInfo.totalPages || 0

    const sum = data.summary || {}
    summary.totalCount = sum.totalCount || 0
    summary.affectedAccountCount = sum.affectedAccountCount || 0
    summary.byStatus = sum.byStatus && typeof sum.byStatus === 'object' ? sum.byStatus : {}
    summary.byPlatform = sum.byPlatform && typeof sum.byPlatform === 'object' ? sum.byPlatform : {}
    summary.byErrorType =
      sum.byErrorType && typeof sum.byErrorType === 'object' ? sum.byErrorType : {}

    if (filters.accountId && !focusedAccountLabel.value && items.value.length > 0) {
      focusedAccountLabel.value = displayAccountName(items.value[0])
    }
  } catch (error) {
    if (seq !== loadSeq || controller.signal.aborted || error?.name === 'CanceledError') return
    errorMessage.value = error?.message || '加载跨账户错误汇总失败'
    showToast(errorMessage.value, 'error')
  } finally {
    if (seq === loadSeq) {
      loading.value = false
      if (activeController === controller) activeController = null
    }
  }
}

const applyFilters = () => {
  pagination.page = 1
  return loadHistory(1)
}

const clearSearch = () => {
  filters.search = ''
  return applyFilters()
}

const resetFilters = () => {
  filters.dateRange = null
  filters.accountType = ''
  filters.accountId = ''
  filters.status = ''
  filters.errorType = ''
  filters.search = ''
  focusedAccountLabel.value = ''
  return applyFilters()
}

const toggleSortOrder = () => {
  filters.sortOrder = filters.sortOrder === 'desc' ? 'asc' : 'desc'
  return applyFilters()
}

const toggleQuickStatus = (code) => {
  filters.status = filters.status === code ? '' : code
  return applyFilters()
}

const toggleQuickPlatform = (platform) => {
  filters.accountType = filters.accountType === platform ? '' : platform
  return applyFilters()
}

const focusAccount = (item) => {
  if (!item?.accountId) return
  filters.accountId = item.accountId
  focusedAccountLabel.value = displayAccountName(item)
  return applyFilters()
}

const clearFocusedAccount = () => {
  filters.accountId = ''
  focusedAccountLabel.value = ''
  return applyFilters()
}

const openDetail = (item) => {
  detailItem.value = item
  showDetailDialog.value = true
}

const openAccountHistory = (item) => {
  if (!item?.accountId || !item?.accountType) return
  emit('open-account-history', {
    accountType: item.accountType,
    accountId: item.accountId,
    accountName: displayAccountName(item)
  })
}

const copyFullDetail = async () => {
  const item = detailItem.value
  if (!item) return
  const lines = [
    `时间: ${formatTime(item.time)}`,
    `账户: ${displayAccountName(item)} (${item.accountId || '-'})`,
    `平台: ${platformLabel(item.accountType)}`,
    `状态码: ${item.status ?? '-'} | 类型: ${errorTypeLabel(item.errorType)}`
  ]
  if (item.context?.model) lines.push(`模型: ${item.context.model}`)
  if (item.context?.apiKeyName) lines.push(`API Key: ${item.context.apiKeyName}`)
  if (item.context?.path) lines.push(`路径: ${item.context.path}`)
  if (item.context?.reason) {
    lines.push(`原因: ${reasonLabel(item.context.reason)} (${item.context.reason})`)
  }
  for (const field of detailFields.value) {
    lines.push('', `### ${field.label}`, field.value)
  }
  await copyText(lines.join('\n'), '已复制完整错误详情')
}

const confirmClearGlobal = async () => {
  showClearConfirm.value = false
  if (clearing.value) return
  clearing.value = true
  try {
    const params = filters.accountType ? { accountType: filters.accountType } : {}
    const res = await clearGlobalAccountErrorHistoryApi(params)
    if (isOk(res)) {
      const deletedCount = res?.data?.deletedCount ?? 0
      showToast(
        filters.accountType
          ? `已清空 ${platformLabel(filters.accountType)} 的 ${deletedCount} 条汇总记录`
          : `已清空全局错误汇总（共 ${deletedCount} 条）`,
        'success'
      )
      pagination.page = 1
      await loadHistory(1)
    } else {
      showToast(msgOf(res, '清空全局错误汇总失败'), 'error')
    }
  } catch (error) {
    showToast(error?.message || '清空全局错误汇总失败', 'error')
  } finally {
    clearing.value = false
  }
}

const handlePageChange = (page) => loadHistory(page)

const handleSizeChange = () => {
  pagination.page = 1
  return loadHistory(1)
}

const refresh = () => loadHistory(pagination.page)

onMounted(() => {
  loadHistory(1)
})

onUnmounted(() => {
  if (activeController) {
    activeController.abort()
    activeController = null
  }
})

defineExpose({ refresh })
</script>
