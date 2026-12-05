<template>
  <section class="admin-audit-page flex h-full min-h-0 flex-1 flex-col gap-3 text-sm">
    <!-- 顶部摘要条 -->
    <div
      class="shrink-0 rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 shadow-sm dark:border-gray-700 dark:bg-gray-900"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div
          class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm text-gray-600 dark:text-gray-300"
        >
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>匹配记录：</span>
            <strong class="font-semibold tabular-nums text-gray-900 dark:text-gray-100">
              {{ summary.totalCount }}
            </strong>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>成功：</span>
            <strong class="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              {{ summary.successCount }}
            </strong>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>失败：</span>
            <strong class="font-semibold tabular-nums text-rose-600 dark:text-rose-400">
              {{ summary.failedCount }}
            </strong>
          </span>
          <template v-if="moduleSummaryList.length > 0">
            <span class="text-gray-300 dark:text-gray-700">|</span>
            <button
              v-for="entry in moduleSummaryList"
              :key="entry.key"
              class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm transition-colors"
              :class="
                filters.module === entry.key
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
              "
              :title="`点击按「${entry.label}」筛选`"
              type="button"
              @click="toggleModuleFilter(entry.key)"
            >
              <span>{{ entry.label }}</span>
              <span class="tabular-nums opacity-80">{{ entry.count }}</span>
            </button>
          </template>
        </div>
        <span class="whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
          保留最近 180 天、最多 10000 条记录
        </span>
      </div>
    </div>

    <!-- 工具栏 -->
    <div class="admin-toolbar !mb-0 shrink-0">
      <div class="admin-filter-group">
        <div class="w-[300px] max-w-full shrink-0">
          <AppDateRangePicker
            v-model="filters.dateRange"
            class="w-full"
            clearable
            presets="filter"
            size="sm"
            @update:model-value="applyFilters"
          />
        </div>

        <div class="w-[152px] shrink-0">
          <CustomDropdown
            v-model="filters.module"
            accent="blue"
            icon="i-lucide-layers"
            :options="MODULE_OPTIONS"
            placeholder="业务模块"
            size="sm"
            @change="applyFilters"
          />
        </div>

        <div class="w-[132px] shrink-0">
          <CustomDropdown
            v-model="filters.method"
            accent="purple"
            icon="i-lucide-git-commit-horizontal"
            :options="METHOD_OPTIONS"
            placeholder="请求方法"
            size="sm"
            @change="applyFilters"
          />
        </div>

        <div class="toolbar-search-wrap min-w-[240px]">
          <div class="relative flex items-center">
            <input
              v-model="filters.search"
              aria-label="搜索操作审计日志"
              class="toolbar-search-input !pr-8"
              placeholder="搜摘要 / 路径 / 目标 / 操作人 / IP"
              type="text"
              @keyup.enter="applyFilters"
            />
            <i class="input-affix-icon input-affix-icon--left i-lucide-search text-blue-500" />
            <button
              v-if="filters.search"
              aria-label="清空搜索"
              class="absolute right-2 flex h-5 w-5 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
              title="清空"
              type="button"
              @click="clearSearch"
            >
              <i class="i-lucide-x text-sm" />
            </button>
          </div>
        </div>

        <button class="toolbar-btn" :disabled="loading" type="button" @click="applyFilters">
          <i class="i-lucide-search mr-1" />查询
        </button>
        <button
          class="toolbar-btn"
          :disabled="loading || !hasActiveFilters"
          type="button"
          @click="resetFilters"
        >
          重置
        </button>
      </div>

      <div class="admin-actions">
        <button class="toolbar-btn" :disabled="loading" type="button" @click="toggleSortOrder">
          <i
            :class="
              filters.sortOrder === 'desc'
                ? 'i-lucide-arrow-down-wide-narrow'
                : 'i-lucide-arrow-up-narrow-wide'
            "
          />
          <span>{{ filters.sortOrder === 'desc' ? '时间降序' : '时间升序' }}</span>
        </button>
        <button class="toolbar-btn" :disabled="loading" type="button" @click="loadLogs()">
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          <span>刷新</span>
        </button>
      </div>
    </div>

    <!-- 错误提示 -->
    <div
      v-if="errorMessage"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
      role="alert"
    >
      <span>{{ errorMessage }}</span>
      <button
        class="rounded-md border border-red-300 bg-white px-2.5 py-1 text-sm font-medium text-red-700 hover:bg-red-100 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200"
        type="button"
        @click="loadLogs()"
      >
        重试
      </button>
    </div>

    <!-- 左对齐常显分页栏 -->
    <AppPagination
      v-model:current-page="pagination.page"
      v-model:page-size="pagination.pageSize"
      class="shrink-0"
      :class="{ 'pointer-events-none opacity-60': loading }"
      :page-sizes="[20, 50, 100]"
      :total="pagination.total"
      @current-change="handlePageChange"
      @size-change="handleSizeChange"
    />

    <!-- 桌面端主表 -->
    <div class="hidden min-h-0 flex-1 flex-col md:flex">
      <VirtualTable
        aria-label="管理操作审计日志"
        class="custom-scrollbar min-h-0 flex-1 overflow-auto rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900"
        fill-height
        mobile-fill
        role="region"
        :row-key="(row) => row.id || `${row.time}-${row.path}`"
        :rows="items"
        tabindex="0"
      >
        <table class="min-w-full text-left text-sm text-gray-700 dark:text-gray-200">
          <thead
            class="sticky top-0 z-10 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300"
          >
            <tr>
              <th class="whitespace-nowrap px-3 py-2.5 font-medium">操作时间</th>
              <th class="whitespace-nowrap px-3 py-2.5 font-medium">业务模块</th>
              <th class="whitespace-nowrap px-3 py-2.5 font-medium">操作摘要</th>
              <th class="whitespace-nowrap px-3 py-2.5 font-medium">目标对象</th>
              <th class="whitespace-nowrap px-3 py-2.5 font-medium">操作人 / IP</th>
              <th class="whitespace-nowrap px-3 py-2.5 font-medium">结果状态码</th>
              <th class="whitespace-nowrap px-3 py-2.5 text-right font-medium">操作</th>
            </tr>
          </thead>

          <tbody v-if="loading && items.length === 0">
            <tr>
              <td class="px-4 py-12 text-center text-gray-500 dark:text-gray-400" colspan="7">
                <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />
                正在加载操作审计日志...
              </td>
            </tr>
          </tbody>

          <tbody v-else-if="!loading && items.length === 0">
            <tr>
              <td class="px-4 py-12 text-center text-gray-500 dark:text-gray-400" colspan="7">
                <i class="i-lucide-inbox mb-2 block text-3xl text-gray-300 dark:text-gray-600" />
                <p>暂无符合条件的操作审计日志</p>
              </td>
            </tr>
          </tbody>

          <VirtualTableRows
            v-else
            v-slot="{ row: item }"
            class="divide-y divide-gray-100 dark:divide-gray-800"
          >
            <tr
              :key="item.id || `${item.time}-${item.path}`"
              class="transition-colors hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
            >
              <!-- 时间（单行完整可复制） -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top tabular-nums">
                <button
                  class="inline-flex items-center gap-1 text-gray-700 hover:text-blue-600 dark:text-gray-300 dark:hover:text-blue-400"
                  title="点击复制时间"
                  type="button"
                  @click="copyText(formatDateTime(item.time), '已复制时间')"
                >
                  <span>{{ formatDateTime(item.time) || '-' }}</span>
                  <i class="i-lucide-copy shrink-0 text-sm opacity-50" />
                </button>
              </td>

              <!-- 业务模块徽章 -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top">
                <span
                  class="inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-medium"
                  :class="moduleBadgeClass(item.module)"
                >
                  {{ moduleLabel(item.module) }}
                </span>
              </td>

              <!-- 操作摘要 -->
              <td class="px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    class="inline-flex items-center rounded px-1.5 py-0.5 font-mono text-sm font-medium"
                    :class="methodBadgeClass(item.method)"
                  >
                    {{ item.method || '-' }}
                  </span>
                  <span class="font-medium text-gray-900 dark:text-gray-100">
                    {{ item.summary || item.action || '-' }}
                  </span>
                </div>
                <div class="mt-0.5 font-mono text-sm text-gray-500 dark:text-gray-400">
                  {{ item.path || '-' }}
                </div>
              </td>

              <!-- 目标对象 -->
              <td class="px-3 py-2.5 align-top">
                <div v-if="item.targetName || item.targetId" class="space-y-0.5">
                  <div v-if="item.targetName" class="font-medium text-gray-900 dark:text-gray-100">
                    {{ item.targetName }}
                  </div>
                  <button
                    v-if="item.targetId"
                    class="inline-flex items-center gap-1 font-mono text-sm text-gray-500 hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-400"
                    :title="`点击复制目标 ID：${item.targetId}`"
                    type="button"
                    @click="copyText(item.targetId, '已复制目标 ID')"
                  >
                    <span>{{ shortTargetId(item.targetId) }}</span>
                    <i class="i-lucide-copy shrink-0 text-sm opacity-50" />
                  </button>
                </div>
                <span v-else class="text-gray-400 dark:text-gray-500">-</span>
              </td>

              <!-- 操作人 / IP -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top">
                <div class="inline-flex items-center gap-1 text-gray-800 dark:text-gray-200">
                  <i class="i-lucide-user text-gray-400" />
                  <span>{{ item.operator || 'admin' }}</span>
                </div>
                <div v-if="item.ip" class="mt-0.5">
                  <button
                    class="inline-flex items-center gap-1 font-mono text-sm text-gray-500 hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-400"
                    title="点击复制 IP"
                    type="button"
                    @click="copyText(item.ip, '已复制 IP')"
                  >
                    <span>{{ item.ip }}</span>
                    <i class="i-lucide-copy shrink-0 text-sm opacity-50" />
                  </button>
                </div>
              </td>

              <!-- 结果状态码 -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top tabular-nums">
                <span
                  class="inline-flex items-center rounded-full px-2.5 py-0.5 font-mono text-sm font-medium"
                  :class="statusBadgeClass(item.statusCode)"
                >
                  {{ item.statusCode || '-' }}
                </span>
              </td>

              <!-- 操作 -->
              <td class="whitespace-nowrap px-3 py-2.5 text-right align-top">
                <button
                  class="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-50 dark:border-gray-600 dark:text-blue-400 dark:hover:bg-blue-900/20"
                  type="button"
                  @click="openDetail(item)"
                >
                  <i class="i-lucide-file-text" />
                  详情
                </button>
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
        正在加载操作审计日志...
      </div>
      <div
        v-else-if="!loading && items.length === 0"
        class="rounded-xl border border-dashed border-gray-200 py-10 text-center text-gray-500 dark:border-gray-700 dark:text-gray-400"
      >
        暂无符合条件的操作审计日志
      </div>
      <div
        v-for="item in items"
        v-else
        :key="`m-${item.id || item.time}`"
        class="rounded-xl border border-gray-200 bg-white p-3.5 shadow-sm dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5">
            <span
              class="inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-medium"
              :class="moduleBadgeClass(item.module)"
            >
              {{ moduleLabel(item.module) }}
            </span>
            <span
              class="inline-flex items-center rounded px-1.5 py-0.5 font-mono text-sm font-medium"
              :class="methodBadgeClass(item.method)"
            >
              {{ item.method }}
            </span>
          </div>
          <span
            class="inline-flex items-center rounded-full px-2.5 py-0.5 font-mono text-sm font-medium"
            :class="statusBadgeClass(item.statusCode)"
          >
            {{ item.statusCode || '-' }}
          </span>
        </div>

        <p class="mt-2 font-medium text-gray-900 dark:text-gray-100">
          {{ item.summary || item.action || '-' }}
        </p>
        <p class="mt-0.5 break-all font-mono text-sm text-gray-500 dark:text-gray-400">
          {{ item.path }}
        </p>
        <p
          v-if="item.targetName || item.targetId"
          class="mt-1 text-sm text-gray-600 dark:text-gray-300"
        >
          目标：{{ item.targetName || item.targetId }}
        </p>

        <div
          class="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm text-gray-500 dark:text-gray-400"
        >
          <span>
            <i class="i-lucide-user mr-1" />{{ item.operator || 'admin' }}
            <template v-if="item.ip"> · {{ item.ip }}</template>
          </span>
          <span class="whitespace-nowrap tabular-nums">{{ formatDateTime(item.time) }}</span>
        </div>

        <div class="mt-2.5 flex justify-end border-t border-gray-100 pt-2.5 dark:border-gray-800">
          <button
            class="inline-flex items-center gap-1 rounded-md bg-blue-50 px-3 py-1 text-sm font-medium text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
            type="button"
            @click="openDetail(item)"
          >
            <i class="i-lucide-file-text" />
            查看详情
          </button>
        </div>
      </div>
    </div>

    <!-- 详情弹窗 -->
    <AppDialog
      v-model="detailVisible"
      :description="selectedLog ? `${selectedLog.method} ${selectedLog.path}` : ''"
      fixed-height
      icon="i-lucide-scroll-text"
      size="lg"
      :title="selectedLog ? `审计详情 - ${selectedLog.summary || selectedLog.action}` : '审计详情'"
    >
      <div v-if="selectedLog" class="space-y-4 text-sm">
        <div
          class="grid grid-cols-1 gap-3 rounded-xl border border-gray-200 bg-gray-50 p-3.5 sm:grid-cols-2 dark:border-gray-700 dark:bg-gray-800/60"
        >
          <div>
            <div class="text-gray-500 dark:text-gray-400">操作时间</div>
            <div class="mt-0.5 font-medium tabular-nums text-gray-900 dark:text-gray-100">
              {{ formatDateTime(selectedLog.time) || '-' }}
            </div>
          </div>
          <div>
            <div class="text-gray-500 dark:text-gray-400">业务模块 / 动作</div>
            <div class="mt-0.5 flex flex-wrap items-center gap-1.5">
              <span
                class="inline-flex rounded-full px-2 py-0.5 text-sm font-medium"
                :class="moduleBadgeClass(selectedLog.module)"
              >
                {{ moduleLabel(selectedLog.module) }}
              </span>
              <span class="font-mono text-gray-700 dark:text-gray-300">
                {{ selectedLog.action || '-' }}
              </span>
            </div>
          </div>
          <div>
            <div class="text-gray-500 dark:text-gray-400">操作人</div>
            <div class="mt-0.5 font-medium text-gray-900 dark:text-gray-100">
              {{ selectedLog.operator || 'admin' }}
            </div>
          </div>
          <div>
            <div class="text-gray-500 dark:text-gray-400">来源 IP</div>
            <div class="mt-0.5 font-mono text-gray-800 dark:text-gray-200">
              {{ selectedLog.ip || '-' }}
            </div>
          </div>
          <div>
            <div class="text-gray-500 dark:text-gray-400">目标对象</div>
            <div class="mt-0.5 break-all text-gray-900 dark:text-gray-100">
              <span v-if="selectedLog.targetName" class="mr-2 font-medium">
                {{ selectedLog.targetName }}
              </span>
              <span v-if="selectedLog.targetId" class="font-mono text-gray-600 dark:text-gray-300">
                {{ selectedLog.targetId }}
              </span>
              <span v-if="!selectedLog.targetName && !selectedLog.targetId">-</span>
            </div>
          </div>
          <div>
            <div class="text-gray-500 dark:text-gray-400">HTTP 结果</div>
            <div class="mt-0.5 flex items-center gap-2">
              <span
                class="inline-flex rounded px-1.5 py-0.5 font-mono text-sm font-medium"
                :class="methodBadgeClass(selectedLog.method)"
              >
                {{ selectedLog.method }}
              </span>
              <span
                class="inline-flex rounded-full px-2.5 py-0.5 font-mono text-sm font-medium"
                :class="statusBadgeClass(selectedLog.statusCode)"
              >
                {{ selectedLog.statusCode || '-' }}
              </span>
            </div>
          </div>
          <div class="sm:col-span-2">
            <div class="text-gray-500 dark:text-gray-400">请求路径</div>
            <div class="mt-0.5 flex items-center justify-between gap-2">
              <span class="break-all font-mono text-gray-800 dark:text-gray-200">
                {{ selectedLog.path || '-' }}
              </span>
              <button
                v-if="selectedLog.path"
                class="inline-flex shrink-0 items-center gap-1 rounded border border-gray-200 px-2 py-0.5 text-sm text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                type="button"
                @click="copyText(selectedLog.path, '已复制请求路径')"
              >
                <i class="i-lucide-copy" />复制
              </button>
            </div>
          </div>
        </div>

        <!-- 结构化字段变更对比 -->
        <div v-if="detailChanges.length > 0">
          <div class="mb-1.5 flex items-center justify-between gap-2">
            <h4 class="font-semibold text-gray-800 dark:text-gray-100">
              字段变更对比（{{ detailChanges.length }} 项）
            </h4>
          </div>
          <div
            class="custom-scrollbar max-h-[260px] overflow-auto rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900"
          >
            <table class="min-w-full text-left text-sm">
              <thead
                class="sticky top-0 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300"
              >
                <tr>
                  <th class="whitespace-nowrap px-3 py-2 font-medium">变更字段</th>
                  <th class="whitespace-nowrap px-3 py-2 font-medium">修改前</th>
                  <th class="whitespace-nowrap px-3 py-2 font-medium">修改后</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
                <tr v-for="(change, idx) in detailChanges" :key="`${change.field}-${idx}`">
                  <td
                    class="whitespace-nowrap px-3 py-2 align-top font-mono font-medium text-gray-800 dark:text-gray-200"
                  >
                    {{ change.field }}
                  </td>
                  <td
                    class="break-all px-3 py-2 align-top font-mono text-rose-700 dark:text-rose-300"
                  >
                    <pre class="m-0 whitespace-pre-wrap break-all font-mono text-sm">{{
                      formatChangeValue(change.before)
                    }}</pre>
                  </td>
                  <td
                    class="break-all px-3 py-2 align-top font-mono text-emerald-700 dark:text-emerald-300"
                  >
                    <pre class="m-0 whitespace-pre-wrap break-all font-mono text-sm">{{
                      formatChangeValue(change.after)
                    }}</pre>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- 修改前 / 删除前快照 -->
        <div v-if="detailBefore">
          <div class="mb-1.5 flex items-center justify-between gap-2">
            <h4 class="font-semibold text-gray-800 dark:text-gray-100">
              {{ selectedLog.method === 'DELETE' ? '删除前快照（已脱敏）' : '修改前快照（已脱敏）' }}
            </h4>
            <button
              class="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-sm text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
              type="button"
              @click="copyText(formattedDetailBefore, '已复制快照 JSON')"
            >
              <i class="i-lucide-copy" />复制快照
            </button>
          </div>
          <pre
            class="custom-scrollbar max-h-[260px] overflow-auto rounded-xl border border-amber-200/80 bg-gray-900 p-3.5 font-mono text-sm leading-relaxed text-amber-100 dark:border-amber-800/60"
            >{{ formattedDetailBefore }}</pre
          >
        </div>

        <div>
          <div class="mb-1.5 flex items-center justify-between gap-2">
            <h4 class="font-semibold text-gray-800 dark:text-gray-100">
              脱敏后的请求与变更详情
            </h4>
            <button
              v-if="selectedLog.detail"
              class="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-sm text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
              type="button"
              @click="copyText(formattedSelectedDetail, '已复制详情 JSON')"
            >
              <i class="i-lucide-copy" />复制 JSON
            </button>
          </div>
          <pre
            v-if="selectedLog.detail"
            class="custom-scrollbar max-h-[380px] overflow-auto rounded-xl border border-gray-200 bg-gray-900 p-3.5 font-mono text-sm leading-relaxed text-gray-100 dark:border-gray-700"
            >{{ formattedSelectedDetail }}</pre
          >
          <div
            v-else
            class="rounded-xl border border-dashed border-gray-200 py-8 text-center text-gray-400 dark:border-gray-700 dark:text-gray-500"
          >
            无附加请求详情
          </div>
        </div>
      </div>
      <template #footer>
        <button class="btn btn-secondary ml-auto" type="button" @click="detailVisible = false">
          关闭
        </button>
      </template>
    </AppDialog>
  </section>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import AppDateRangePicker from '@/components/common/app_date_range_picker.vue'
import AppDialog from '@/components/common/app_dialog.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import CustomDropdown from '@/components/common/custom_dropdown.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import { getAdminAuditLogsApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { localDateTimeInputToISOString } from '@/libs/time'
import { copyText, formatDateTime, showToast } from '@/libs/tools'

const MODULE_META = {
  api_keys: {
    label: 'API Key',
    badge: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  },
  accounts: {
    label: '上游账户',
    badge: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
  },
  account_groups: {
    label: '账户分组',
    badge: 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300'
  },
  quota_cards: {
    label: '额度卡',
    badge: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  },
  payment: {
    label: '支付管理',
    badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  },
  pricing: {
    label: '模型定价',
    badge: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-300'
  },
  proxy_pool: {
    label: '代理池',
    badge: 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300'
  },
  settings: {
    label: '系统设置',
    badge: 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300'
  },
  webhook: {
    label: 'Webhook',
    badge: 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/30 dark:text-fuchsia-300'
  },
  relay_routes: {
    label: '转发路由',
    badge: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300'
  },
  system: {
    label: '系统运维',
    badge: 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200'
  },
  users: {
    label: '用户管理',
    badge: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
  },
  tokenizers: {
    label: '词表管理',
    badge: 'bg-lime-100 text-lime-700 dark:bg-lime-900/30 dark:text-lime-300'
  }
}

const MODULE_OPTIONS = [
  { value: '', label: '全部模块' },
  ...Object.entries(MODULE_META).map(([value, meta]) => ({ value, label: meta.label }))
]

const METHOD_OPTIONS = [
  { value: '', label: '全部方法' },
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'PATCH', label: 'PATCH' },
  { value: 'DELETE', label: 'DELETE' }
]

const loading = ref(false)
const errorMessage = ref('')
const items = ref([])
const detailVisible = ref(false)
const selectedLog = ref(null)

const filters = reactive({
  dateRange: null,
  module: '',
  method: '',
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
  successCount: 0,
  failedCount: 0,
  byModule: {}
})

let loadSeq = 0
let activeController = null

const hasActiveFilters = computed(() =>
  Boolean(
    (Array.isArray(filters.dateRange) && filters.dateRange.length === 2) ||
      filters.module ||
      filters.method ||
      filters.search.trim()
  )
)

const moduleSummaryList = computed(() =>
  Object.entries(summary.byModule || {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 6)
    .map(([key, count]) => ({
      key,
      label: moduleLabel(key),
      count
    }))
)

const detailChanges = computed(() => {
  const changes = selectedLog.value?.detail?.changes
  return Array.isArray(changes) ? changes : []
})

const detailBefore = computed(() => {
  const before = selectedLog.value?.detail?.before
  return before && typeof before === 'object' ? before : null
})

const formattedDetailBefore = computed(() => {
  if (!detailBefore.value) return ''
  try {
    return JSON.stringify(detailBefore.value, null, 2)
  } catch {
    return String(detailBefore.value)
  }
})

const formatChangeValue = (val) => {
  if (val === undefined || val === null) return '(空)'
  if (typeof val === 'string') return val === '' ? '(空字符串)' : val
  if (typeof val === 'boolean' || typeof val === 'number') return String(val)
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

const formattedSelectedDetail = computed(() => {
  if (!selectedLog.value?.detail) return ''
  try {
    return JSON.stringify(selectedLog.value.detail, null, 2)
  } catch {
    return String(selectedLog.value.detail)
  }
})

const moduleLabel = (mod) => MODULE_META[mod]?.label || mod || '系统'
const moduleBadgeClass = (mod) =>
  MODULE_META[mod]?.badge || 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'

const methodBadgeClass = (method) => {
  const upper = String(method || '').toUpperCase()
  if (upper === 'POST') return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  if (upper === 'PUT' || upper === 'PATCH') {
    return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  }
  if (upper === 'DELETE') return 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
  return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'
}

const statusBadgeClass = (code) => {
  const num = Number(code)
  if (num >= 200 && num < 400) {
    return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  }
  if (num >= 400 && num < 500) {
    return 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  }
  if (num >= 500) {
    return 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
  }
  return 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400'
}

const shortTargetId = (id) => {
  const text = String(id || '')
  return text.length > 22 ? `${text.slice(0, 12)}...${text.slice(-6)}` : text
}

const buildQueryParams = (page) => {
  const params = {
    page,
    pageSize: pagination.pageSize,
    sortOrder: filters.sortOrder
  }
  if (filters.module) params.module = filters.module
  if (filters.method) params.method = filters.method
  if (filters.search.trim()) params.search = filters.search.trim()
  if (Array.isArray(filters.dateRange) && filters.dateRange.length === 2) {
    const startIso = localDateTimeInputToISOString(filters.dateRange[0])
    const endIso = localDateTimeInputToISOString(filters.dateRange[1])
    if (startIso) params.startTime = startIso
    if (endIso) params.endTime = endIso
  }
  return params
}

const loadLogs = async (targetPage = pagination.page) => {
  const seq = ++loadSeq
  if (activeController) {
    activeController.abort()
  }
  const controller = new AbortController()
  activeController = controller
  loading.value = true
  errorMessage.value = ''

  try {
    const response = await getAdminAuditLogsApi(buildQueryParams(targetPage), {
      signal: controller.signal
    })
    if (seq !== loadSeq || controller.signal.aborted) return
    if (!isOk(response)) {
      const msg = msgOf(response, '加载操作审计日志失败')
      errorMessage.value = msg
      showToast(msg, 'error')
      return
    }
    const data = response.data || {}
    items.value = Array.isArray(data.items) ? data.items : []

    const pageInfo = data.pagination || {}
    pagination.page = pageInfo.page || targetPage
    pagination.pageSize = pageInfo.pageSize || pagination.pageSize
    pagination.total = pageInfo.total || 0
    pagination.totalPages = pageInfo.totalPages || 0

    const sum = data.summary || {}
    summary.totalCount = sum.totalCount || 0
    summary.successCount = sum.successCount || 0
    summary.failedCount = sum.failedCount || 0
    summary.byModule = sum.byModule || {}
  } catch (error) {
    if (seq !== loadSeq || controller.signal.aborted || error?.name === 'CanceledError') return
    errorMessage.value = error?.message || '加载操作审计日志失败'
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
  return loadLogs(1)
}

const toggleModuleFilter = (mod) => {
  filters.module = filters.module === mod ? '' : mod
  return applyFilters()
}

const clearSearch = () => {
  filters.search = ''
  return applyFilters()
}

const resetFilters = () => {
  filters.dateRange = null
  filters.module = ''
  filters.method = ''
  filters.search = ''
  return applyFilters()
}

const toggleSortOrder = () => {
  filters.sortOrder = filters.sortOrder === 'desc' ? 'asc' : 'desc'
  return applyFilters()
}

const handlePageChange = (page) => loadLogs(page)

const handleSizeChange = () => {
  pagination.page = 1
  return loadLogs(1)
}

const openDetail = (item) => {
  selectedLog.value = item
  detailVisible.value = true
}

onMounted(() => {
  loadLogs(1)
})

onUnmounted(() => {
  if (activeController) {
    activeController.abort()
    activeController = null
  }
})
</script>
