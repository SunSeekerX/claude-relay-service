<template>
  <section class="quota-history-panel flex min-h-0 flex-1 flex-col gap-2.5 text-sm">
    <!-- 摘要栏 -->
    <div
      class="shrink-0 rounded-xl border border-gray-200 bg-white px-3 py-2 shadow-sm dark:border-gray-700 dark:bg-gray-900"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div
          class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-600 dark:text-gray-400"
        >
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>匹配记录:</span>
            <span class="font-semibold text-gray-900 dark:text-gray-100">{{
              summary.totalCount
            }}</span>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>涉及 Key:</span>
            <span class="font-semibold text-gray-900 dark:text-gray-100">{{
              summary.affectedKeyCount
            }}</span>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>增加:</span>
            <span class="font-semibold text-emerald-600 dark:text-emerald-400">
              {{ summary.increaseCount }} 笔
              <template v-if="summary.totalIncreased > 0">
                （+${{ formatNumberTrimmed(summary.totalIncreased) }}）
              </template>
            </span>
          </span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap">
            <span>减少/扣回:</span>
            <span class="font-semibold text-rose-600 dark:text-rose-400">
              {{ summary.decreaseCount }} 笔
              <template v-if="summary.totalDecreased > 0">
                （-${{ formatNumberTrimmed(summary.totalDecreased) }}）
              </template>
            </span>
          </span>
          <span
            v-if="summary.otherCount > 0"
            class="inline-flex items-center gap-1 whitespace-nowrap"
          >
            <span>策略调整:</span>
            <span class="font-semibold text-amber-600 dark:text-amber-400">
              {{ summary.otherCount }} 笔
            </span>
          </span>
        </div>
        <span class="text-sm text-gray-500 dark:text-gray-400">
          保留最近 180 天、最多 5000 条全局记录
        </span>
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
            presets="filter"
            size="sm"
            @update:model-value="applyFilters"
          />
        </div>

        <div class="w-[140px] shrink-0">
          <CustomDropdown
            v-model="filters.scope"
            accent="blue"
            icon="i-lucide-layers"
            :options="SCOPE_OPTIONS"
            placeholder="记录范围"
            @change="onScopeChange"
          />
        </div>

        <div class="w-[152px] shrink-0">
          <CustomDropdown
            v-model="filters.action"
            accent="purple"
            icon="i-lucide-tag"
            :options="ACTION_OPTIONS"
            placeholder="变更类型"
            @change="onActionChange"
          />
        </div>

        <div class="w-[138px] shrink-0">
          <CustomDropdown
            v-model="filters.source"
            accent="indigo"
            icon="i-lucide-compass"
            :options="SOURCE_OPTIONS"
            placeholder="来源"
            @change="applyFilters"
          />
        </div>

        <div class="w-[142px] shrink-0">
          <CustomDropdown
            v-model="filters.direction"
            accent="green"
            icon="i-lucide-arrow-up-down"
            :options="DIRECTION_OPTIONS"
            placeholder="变动方向"
            @change="applyFilters"
          />
        </div>

        <div class="toolbar-search-wrap min-w-[240px]">
          <div class="relative flex items-center">
            <input
              v-model="filters.search"
              aria-label="搜索额度变化记录"
              class="toolbar-search-input !pr-8"
              placeholder="搜 Key 名称 / ID / 完整 Key / 操作人 / 单号"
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
        <button class="toolbar-btn" :disabled="loading" type="button" @click="loadHistory()">
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          <span>刷新</span>
        </button>
      </div>
    </div>

    <!-- 单 Key 锁定提示 -->
    <div
      v-if="filters.keyId"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-800 dark:border-indigo-800/60 dark:bg-indigo-900/20 dark:text-indigo-200"
    >
      <span class="inline-flex flex-wrap items-center gap-1.5">
        <i class="i-lucide-filter text-base" />
        <span>当前仅查看单个 Key：</span>
        <strong class="font-semibold">{{ focusedKeyLabel || filters.keyId }}</strong>
        <button
          class="inline-flex items-center gap-1 font-mono text-indigo-700 hover:underline dark:text-indigo-300"
          title="点击复制 Key ID"
          type="button"
          @click="copyText(filters.keyId, '已复制 Key ID')"
        >
          <span>{{ filters.keyId }}</span>
          <i class="i-lucide-copy text-sm opacity-70" />
        </button>
      </span>
      <button
        class="rounded-md border border-indigo-300 bg-white px-2.5 py-1 text-sm font-medium text-indigo-700 transition-colors hover:bg-indigo-100 dark:border-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-200 dark:hover:bg-indigo-900/40"
        type="button"
        @click="clearFocusedKey"
      >
        查看全部 Key
      </button>
    </div>

    <!-- 完整 API Key 精确匹配提示 -->
    <div
      v-if="matchedKey?.found"
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800 dark:border-blue-800/60 dark:bg-blue-900/20 dark:text-blue-200"
    >
      <span class="inline-flex items-center gap-1.5">
        <i class="i-lucide-key-round text-base" />
        <span>
          已通过{{ matchedKey.matchedBy === 'history' ? '历史旧 Key' : '当前 Key' }}精确匹配到「{{
            matchedKey.keyName || matchedKey.keyId
          }}」{{ matchedKey.isDeleted ? '（已删除）' : '' }}
        </span>
      </span>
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
        @click="loadHistory()"
      >
        重试
      </button>
    </div>

    <!-- 分页栏（居左常显，上下 4px 左右 0） -->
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
        aria-label="额度变化统一记录"
        class="custom-scrollbar min-h-0 flex-1 overflow-auto rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900"
        fill-height
        mobile-fill
        role="region"
        :row-key="(row) => row.id || `${row.keyId}-${row.time}`"
        :rows="items"
        tabindex="0"
      >
        <table class="min-w-full text-left text-sm text-gray-700 dark:text-gray-200">
          <thead
            class="sticky top-0 z-10 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300"
          >
            <tr>
              <th class="whitespace-nowrap px-3 py-2.5">变更时间</th>
              <th class="whitespace-nowrap px-3 py-2.5">变更对象 (API Key)</th>
              <th class="whitespace-nowrap px-3 py-2.5">变更类型 / 来源</th>
              <th class="whitespace-nowrap px-3 py-2.5">变动幅度</th>
              <th class="whitespace-nowrap px-3 py-2.5">变更明细 (修改前 → 修改后)</th>
              <th class="whitespace-nowrap px-3 py-2.5">操作人</th>
              <th class="whitespace-nowrap px-3 py-2.5">操作</th>
            </tr>
          </thead>

          <tbody v-if="loading && items.length === 0">
            <tr>
              <td class="px-4 py-12 text-center text-gray-500 dark:text-gray-400" colspan="7">
                <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />
                正在加载额度变化记录...
              </td>
            </tr>
          </tbody>

          <tbody v-else-if="!loading && items.length === 0">
            <tr>
              <td class="px-4 py-12 text-center text-gray-500 dark:text-gray-400" colspan="7">
                <i class="i-lucide-inbox mb-2 block text-3xl text-gray-300 dark:text-gray-600" />
                <p>暂无符合条件的额度变化记录</p>
                <p class="mt-1 text-gray-400 dark:text-gray-500">
                  快捷调整、编辑改额、批量编辑、额度卡核销/撤销与预付费充值/退款都会记录在这里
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
              :key="item.id || `${item.keyId}-${item.time}`"
              class="transition-colors hover:bg-gray-50/70 dark:hover:bg-gray-800/40"
            >
              <!-- 变更时间 -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top tabular-nums">
                <button
                  class="inline-flex items-center gap-1 text-gray-700 hover:text-blue-600 dark:text-gray-300 dark:hover:text-blue-400"
                  title="点击复制时间"
                  type="button"
                  @click="copyText(formatDateTime(item.time), '已复制时间')"
                >
                  <span>{{ formatDateTime(item.time) || '-' }}</span>
                  <i class="i-lucide-copy text-sm opacity-50" />
                </button>
              </td>

              <!-- 变更对象 -->
              <td class="px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-1.5">
                  <button
                    class="inline-flex items-center gap-1 font-semibold text-gray-900 hover:text-blue-600 dark:text-gray-100 dark:hover:text-blue-400"
                    title="点击复制 Key 名称"
                    type="button"
                    @click="copyText(displayKeyName(item), '已复制 Key 名称')"
                  >
                    <span>{{ displayKeyName(item) }}</span>
                    <i class="i-lucide-copy text-sm opacity-50" />
                  </button>
                  <span
                    v-if="!item.currentKey?.exists || item.currentKey?.isDeleted"
                    class="rounded bg-red-100 px-1.5 py-0.5 text-sm font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300"
                  >
                    已删除
                  </span>
                  <span
                    v-else-if="item.currentKey?.status === 'disabled'"
                    class="rounded bg-orange-100 px-1.5 py-0.5 text-sm font-medium text-orange-700 dark:bg-orange-900/30 dark:text-orange-300"
                  >
                    已禁用
                  </span>
                  <span
                    v-else-if="item.currentKey?.billingMode === 'prepaid'"
                    class="rounded bg-teal-100 px-1.5 py-0.5 text-sm font-medium text-teal-700 dark:bg-teal-900/30 dark:text-teal-300"
                  >
                    预付费
                  </span>
                </div>
                <div
                  v-if="
                    item.currentKey?.exists &&
                    item.currentKey?.name &&
                    item.keyName &&
                    item.currentKey.name !== item.keyName
                  "
                  class="mt-0.5 text-sm text-amber-600 dark:text-amber-400"
                >
                  现名：{{ item.currentKey.name }}
                </div>
                <div
                  class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-gray-500 dark:text-gray-400"
                >
                  <span v-if="displayOwnerName(item)">归属：{{ displayOwnerName(item) }}</span>
                  <button
                    v-if="item.keyId"
                    class="inline-flex items-center gap-1 font-mono hover:text-blue-600 dark:hover:text-blue-400"
                    :title="`点击复制 Key ID：${item.keyId}`"
                    type="button"
                    @click="copyText(item.keyId, '已复制 Key ID')"
                  >
                    <span>{{ shortKeyId(item.keyId) }}</span>
                    <i class="i-lucide-copy text-sm opacity-50" />
                  </button>
                </div>
              </td>

              <!-- 变更类型与来源 -->
              <td class="px-3 py-2.5 align-top">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    :class="[
                      'inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-sm font-medium',
                      actionBadgeClass(item.action)
                    ]"
                  >
                    <i :class="[actionIcon(item.action), 'mr-1']" />
                    {{ actionLabel(item.action) }}
                  </span>
                  <span
                    v-if="sourceLabel(item.source)"
                    class="whitespace-nowrap rounded bg-gray-100 px-2 py-0.5 text-sm text-gray-600 dark:bg-gray-800 dark:text-gray-300"
                  >
                    {{ sourceLabel(item.source) }}
                  </span>
                  <span
                    v-if="item.isRevoked || item.revokedByEntryId"
                    class="whitespace-nowrap rounded bg-gray-200 px-2 py-0.5 text-sm font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300"
                  >
                    已撤回
                  </span>
                </div>
                <div
                  v-if="extractMetaEntries(item).length > 0"
                  class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-gray-500 dark:text-gray-400"
                >
                  <template v-for="meta in extractMetaEntries(item)" :key="`${meta.label}-${meta.value}`">
                    <button
                      v-if="meta.copyable"
                      class="inline-flex items-center gap-1 font-mono hover:text-blue-600 dark:hover:text-blue-400"
                      :title="`点击复制${meta.label}：${meta.value}`"
                      type="button"
                      @click="copyText(meta.value, `已复制${meta.label}`)"
                    >
                      <span>{{ meta.label }}:{{ meta.value }}</span>
                      <i class="i-lucide-copy text-sm opacity-50" />
                    </button>
                    <span v-else>{{ meta.label }}:{{ meta.value }}</span>
                  </template>
                </div>
              </td>

              <!-- 变动幅度 -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top font-semibold tabular-nums">
                <span :class="formatAmountBadge(item).toneClass">
                  {{ formatAmountBadge(item).text }}
                </span>
              </td>

              <!-- 变更明细 -->
              <td class="px-3 py-2.5 align-top">
                <div class="space-y-0.5">
                  <div
                    v-for="(change, idx) in buildFieldChanges(item)"
                    :key="`${item.id}-chg-${idx}`"
                    class="whitespace-nowrap text-gray-800 dark:text-gray-200"
                  >
                    <span class="text-gray-500 dark:text-gray-400">{{ change.label }}：</span>
                    <template v-if="change.beforeText">
                      <span>{{ change.beforeText }}</span>
                      <span class="mx-1 text-gray-400">→</span>
                      <span class="font-medium">{{ change.afterText }}</span>
                    </template>
                    <span v-else class="font-medium">{{ change.afterText }}</span>
                    <span v-if="change.deltaText" class="ml-1 text-gray-500 dark:text-gray-400">
                      ({{ change.deltaText }})
                    </span>
                  </div>
                </div>
                <div
                  v-if="currentLimitHint(item)"
                  class="mt-1 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400"
                >
                  {{ currentLimitHint(item) }}
                </div>
              </td>

              <!-- 操作人 -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top text-gray-700 dark:text-gray-300">
                <span class="inline-flex items-center gap-1">
                  <i class="i-lucide-user text-gray-400" />
                  <span>{{ formatOperator(item) }}</span>
                </span>
              </td>

              <!-- 操作列（固定顺序：编辑第一项、非破坏操作随后） -->
              <td class="whitespace-nowrap px-3 py-2.5 align-top">
                <div class="admin-action-row">
                  <button
                    class="rounded px-2 py-1 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-40 dark:text-blue-400 dark:hover:bg-blue-900/20"
                    :disabled="!canEditKey(item)"
                    :title="canEditKey(item) ? '直接编辑此 Key 额度/配置' : '该 Key 已删除，无法直接编辑'"
                    type="button"
                    @click="emit('edit-key', item.keyId, item)"
                  >
                    <i class="i-lucide-pen-line mr-1" />编辑
                  </button>
                  <button
                    class="rounded px-2 py-1 text-sm font-medium text-indigo-600 transition-colors hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-40 dark:text-indigo-400 dark:hover:bg-indigo-900/20"
                    :disabled="!item.currentKey?.exists"
                    :title="item.currentKey?.exists ? '前往 API Keys 列表定位此 Key' : '该 Key 已彻底删除'"
                    type="button"
                    @click="locateKey(item)"
                  >
                    <i class="i-lucide-locate-fixed mr-1" />定位
                  </button>
                  <button
                    v-if="filters.keyId !== item.keyId"
                    class="rounded px-2 py-1 text-sm font-medium text-purple-600 transition-colors hover:bg-purple-50 dark:text-purple-400 dark:hover:bg-purple-900/20"
                    title="仅查看此 Key 的全部变更记录"
                    type="button"
                    @click="focusKey(item.keyId, displayKeyName(item))"
                  >
                    <i class="i-lucide-scroll-text mr-1" />仅看此 Key
                  </button>
                  <button
                    v-else
                    class="rounded px-2 py-1 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                    title="返回查看全部 Key"
                    type="button"
                    @click="clearFocusedKey"
                  >
                    <i class="i-lucide-list mr-1" />全部 Key
                  </button>
                  <button
                    v-if="canRevokeEntry(item)"
                    class="rounded px-2 py-1 text-sm font-medium text-rose-600 transition-colors hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40 dark:text-rose-400 dark:hover:bg-rose-900/20"
                    :disabled="revokingId === item.id"
                    title="撤回此笔误加额度"
                    type="button"
                    @click="promptRevoke(item)"
                  >
                    <i
                      :class="
                        revokingId === item.id
                          ? 'i-lucide-loader-circle mr-1 animate-spin'
                          : 'i-lucide-undo-2 mr-1'
                      "
                    />撤回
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
        正在加载额度变化记录...
      </div>
      <div
        v-else-if="!loading && items.length === 0"
        class="rounded-xl border border-dashed border-gray-200 py-10 text-center text-gray-500 dark:border-gray-700 dark:text-gray-400"
      >
        暂无符合条件的额度变化记录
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
              :class="[
                'inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-medium',
                actionBadgeClass(item.action)
              ]"
            >
              <i :class="[actionIcon(item.action), 'mr-1']" />
              {{ actionLabel(item.action) }}
            </span>
            <span
              v-if="item.isRevoked || item.revokedByEntryId"
              class="rounded bg-gray-200 px-2 py-0.5 text-sm font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300"
            >
              已撤回
            </span>
          </div>
          <span :class="['font-semibold tabular-nums', formatAmountBadge(item).toneClass]">
            {{ formatAmountBadge(item).text }}
          </span>
        </div>

        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <span class="font-semibold text-gray-900 dark:text-gray-100">{{
            displayKeyName(item)
          }}</span>
          <span
            v-if="!item.currentKey?.exists || item.currentKey?.isDeleted"
            class="rounded bg-red-100 px-1.5 py-0.5 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300"
          >
            已删除
          </span>
        </div>

        <p class="mt-1.5 text-gray-700 dark:text-gray-200">{{ formatChangeSummary(item) }}</p>
        <p v-if="currentLimitHint(item)" class="mt-1 text-gray-500 dark:text-gray-400">
          {{ currentLimitHint(item) }}
        </p>

        <div
          class="mt-2 flex flex-wrap items-center justify-between gap-2 text-gray-500 dark:text-gray-400"
        >
          <span>
            <i class="i-lucide-user mr-1" />{{ formatOperator(item) }}
            <template v-if="sourceLabel(item.source)"> · {{ sourceLabel(item.source) }}</template>
          </span>
          <span class="whitespace-nowrap tabular-nums">{{ formatDateTime(item.time) }}</span>
        </div>

        <div class="mt-2.5 flex flex-wrap gap-2 border-t border-gray-100 pt-2.5 dark:border-gray-800">
          <button
            class="rounded-md bg-blue-50 px-3 py-1 text-sm font-medium text-blue-600 disabled:opacity-40 dark:bg-blue-900/30 dark:text-blue-300"
            :disabled="!canEditKey(item)"
            type="button"
            @click="emit('edit-key', item.keyId, item)"
          >
            编辑
          </button>
          <button
            class="rounded-md bg-indigo-50 px-3 py-1 text-sm font-medium text-indigo-600 disabled:opacity-40 dark:bg-indigo-900/30 dark:text-indigo-300"
            :disabled="!item.currentKey?.exists"
            type="button"
            @click="locateKey(item)"
          >
            定位
          </button>
          <button
            v-if="filters.keyId !== item.keyId"
            class="rounded-md bg-purple-50 px-3 py-1 text-sm font-medium text-purple-600 dark:bg-purple-900/30 dark:text-purple-300"
            type="button"
            @click="focusKey(item.keyId, displayKeyName(item))"
          >
            仅看此 Key
          </button>
          <button
            v-if="canRevokeEntry(item)"
            class="rounded-md bg-rose-50 px-3 py-1 text-sm font-medium text-rose-600 disabled:opacity-40 dark:bg-rose-900/30 dark:text-rose-300"
            :disabled="revokingId === item.id"
            type="button"
            @click="promptRevoke(item)"
          >
            {{ revokingId === item.id ? '撤回中...' : '撤回' }}
          </button>
        </div>
      </div>
    </div>

    <ConfirmModal
      cancel-text="取消"
      confirm-text="确认撤回"
      :message="revokeConfirmMessage"
      :show="Boolean(pendingRevokeItem)"
      title="确认撤回增额"
      type="warning"
      @cancel="cancelRevoke"
      @confirm="confirmRevoke"
    />
  </section>
</template>

<script setup>
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'

import AppDateRangePicker from '@/components/common/app_date_range_picker.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import CustomDropdown from '@/components/common/custom_dropdown.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import {
  ACTION_OPTIONS,
  DIRECTION_OPTIONS,
  SCOPE_OPTIONS,
  SOURCE_OPTIONS,
  actionBadgeClass,
  actionIcon,
  actionLabel,
  buildFieldChanges,
  extractMetaEntries,
  formatAmountBadge,
  formatChangeSummary,
  formatMoney,
  formatNumberTrimmed,
  formatOperator,
  sourceLabel
} from '@/libs/api_key_change_history'
import { getApiKeysChangeHistoryApi, revokeApiKeyChangeHistoryApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { localDateTimeInputToISOString } from '@/libs/time'
import { copyText, formatDateTime, showToast } from '@/libs/tools'

const NON_QUOTA_ACTIONS = new Set(['extend_expiry', 'update_expiry', 'enable', 'disable'])

const props = defineProps({
  initialKeyId: {
    type: String,
    default: ''
  },
  initialKeyName: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['edit-key', 'locate-key', 'key-filter-change'])

const loading = ref(false)
const errorMessage = ref('')
const items = ref([])
const matchedKey = ref(null)
const focusedKeyLabel = ref(props.initialKeyName || '')
const revokingId = ref('')
const pendingRevokeItem = ref(null)

const filters = reactive({
  dateRange: null,
  scope: 'quota',
  action: '',
  source: '',
  direction: '',
  search: '',
  keyId: props.initialKeyId || '',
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
  quotaEventCount: 0,
  increaseCount: 0,
  decreaseCount: 0,
  otherCount: 0,
  totalIncreased: 0,
  totalDecreased: 0,
  affectedKeyCount: 0
})

let loadSeq = 0
let activeController = null

const hasActiveFilters = computed(() =>
  Boolean(
    filters.dateRange?.length === 2 ||
      filters.scope !== 'quota' ||
      filters.action ||
      filters.source ||
      filters.direction ||
      filters.search.trim() ||
      filters.keyId
  )
)

const displayKeyName = (item) => {
  if (item?.keyName) return item.keyName
  if (item?.currentKey?.name) return item.currentKey.name
  return item?.keyId ? `Key ${shortKeyId(item.keyId)}` : '未知 Key'
}

const displayOwnerName = (item) => {
  if (item?.ownerName) return item.ownerName === 'admin' ? 'Admin' : item.ownerName
  if (item?.currentKey?.ownerName) return item.currentKey.ownerName
  return ''
}

const shortKeyId = (id) => {
  if (!id) return ''
  return id.length > 14 ? `${id.slice(0, 8)}...${id.slice(-4)}` : id
}

const canEditKey = (item) => Boolean(item?.currentKey?.exists && !item?.currentKey?.isDeleted)

const canRevokeEntry = (item) =>
  item?.action === 'add_cost_limit' &&
  Number(item?.delta?.amount) > 0 &&
  !item?.isRevoked &&
  !item?.revokedByEntryId &&
  Boolean(item?.currentKey?.exists && !item?.currentKey?.isDeleted) &&
  item?.currentKey?.billingMode !== 'prepaid'

const revokeConfirmMessage = computed(() => {
  const target = pendingRevokeItem.value
  if (!target) return ''
  const amount = formatNumberTrimmed(target.delta?.amount)
  return `确认撤回 Key「${displayKeyName(target)}」的该笔快捷增额（+$${amount}）吗？\n\n系统将从该 Key 当前总额度中扣回对应金额（受已用额度下限保护），并新增一条扣减记录。`
})

const promptRevoke = (item) => {
  if (!canRevokeEntry(item) || revokingId.value) return
  pendingRevokeItem.value = item
}

const cancelRevoke = () => {
  pendingRevokeItem.value = null
}

const confirmRevoke = async () => {
  const target = pendingRevokeItem.value
  if (!target || revokingId.value) return
  pendingRevokeItem.value = null
  revokingId.value = target.id
  try {
    const response = await revokeApiKeyChangeHistoryApi(target.id, { reason: '撤回误加额度' })
    if (!isOk(response)) {
      showToast(msgOf(response, '撤回失败'), 'error')
      return
    }
    const data = response.data || {}
    const deducted = formatNumberTrimmed(data.actualDeducted ?? target.delta?.amount)
    showToast(`已撤回增额，实际扣回 $${deducted}`, 'success')
    await loadHistory(pagination.page)
  } catch (error) {
    showToast(error?.message || '撤回失败', 'error')
  } finally {
    revokingId.value = ''
  }
}

const currentLimitHint = (item) => {
  const cur = item?.currentKey
  if (!cur?.exists || cur.isDeleted) return ''
  if (cur.billingMode === 'prepaid') {
    return '当前模式：预付费（余额计费）'
  }
  const parts = [`当前总额度：${formatMoney(cur.totalCostLimit)}`]
  if (cur.dailyCostLimit > 0) {
    parts.push(`日额度：${formatMoney(cur.dailyCostLimit)}`)
  }
  if (cur.weeklyOpusCostLimit > 0) {
    parts.push(`周额度：${formatMoney(cur.weeklyOpusCostLimit)}`)
  }
  return parts.join(' · ')
}

const locateKey = (item) => {
  if (!item?.currentKey?.exists) return
  emit('locate-key', {
    keyId: item.keyId,
    keyName: item.currentKey.name || item.keyName || item.keyId,
    isDeleted: Boolean(item.currentKey.isDeleted)
  })
}

const buildQueryParams = (page) => {
  const params = {
    page,
    pageSize: pagination.pageSize,
    scope: filters.scope,
    sortOrder: filters.sortOrder
  }
  if (filters.action) params.action = filters.action
  if (filters.source) params.source = filters.source
  if (filters.direction) params.direction = filters.direction
  if (filters.keyId) params.keyId = filters.keyId
  if (filters.search.trim()) params.search = filters.search.trim()
  if (Array.isArray(filters.dateRange) && filters.dateRange.length === 2) {
    const [startRaw, endRaw] = filters.dateRange
    const startIso = localDateTimeInputToISOString(startRaw)
    const endIso = localDateTimeInputToISOString(endRaw)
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
    const response = await getApiKeysChangeHistoryApi(buildQueryParams(targetPage), {
      signal: controller.signal
    })
    if (seq !== loadSeq || controller.signal.aborted) return
    if (!isOk(response)) {
      const msg = msgOf(response, '加载额度变化记录失败')
      errorMessage.value = msg
      showToast(msg, 'error')
      return
    }
    const data = response.data || {}
    items.value = Array.isArray(data.items) ? data.items : []
    matchedKey.value = data.matchedKey || null

    const pageInfo = data.pagination || {}
    pagination.page = pageInfo.page || targetPage
    pagination.pageSize = pageInfo.pageSize || pagination.pageSize
    pagination.total = pageInfo.total || 0
    pagination.totalPages = pageInfo.totalPages || 0

    const sum = data.summary || {}
    summary.totalCount = sum.totalCount || 0
    summary.quotaEventCount = sum.quotaEventCount || 0
    summary.increaseCount = sum.increaseCount || 0
    summary.decreaseCount = sum.decreaseCount || 0
    summary.otherCount = sum.otherCount || 0
    summary.totalIncreased = sum.totalIncreased || 0
    summary.totalDecreased = sum.totalDecreased || 0
    summary.affectedKeyCount = sum.affectedKeyCount || 0

    if (filters.keyId && !focusedKeyLabel.value && items.value.length > 0) {
      focusedKeyLabel.value = displayKeyName(items.value[0])
    }
  } catch (error) {
    if (seq !== loadSeq || controller.signal.aborted || error?.name === 'CanceledError') return
    errorMessage.value = error?.message || '加载额度变化记录失败'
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

const onScopeChange = () => {
  if (filters.scope === 'quota' && NON_QUOTA_ACTIONS.has(filters.action)) {
    filters.action = ''
  }
  return applyFilters()
}

const onActionChange = () => {
  if (NON_QUOTA_ACTIONS.has(filters.action) && filters.scope === 'quota') {
    filters.scope = 'all'
  }
  return applyFilters()
}

const clearSearch = () => {
  filters.search = ''
  return applyFilters()
}

const resetFilters = () => {
  filters.dateRange = null
  filters.scope = 'quota'
  filters.action = ''
  filters.source = ''
  filters.direction = ''
  filters.search = ''
  filters.keyId = ''
  focusedKeyLabel.value = ''
  emit('key-filter-change', '')
  return applyFilters()
}

const toggleSortOrder = () => {
  filters.sortOrder = filters.sortOrder === 'desc' ? 'asc' : 'desc'
  return applyFilters()
}

const focusKey = (keyId, keyName = '') => {
  filters.keyId = keyId || ''
  focusedKeyLabel.value = keyName || ''
  emit('key-filter-change', filters.keyId)
  return applyFilters()
}

const clearFocusedKey = () => {
  filters.keyId = ''
  focusedKeyLabel.value = ''
  emit('key-filter-change', '')
  return applyFilters()
}

const handlePageChange = (page) => loadHistory(page)

const handleSizeChange = () => {
  pagination.page = 1
  return loadHistory(1)
}

const refresh = () => loadHistory(pagination.page)

watch(
  () => [props.initialKeyId, props.initialKeyName],
  ([nextKeyId, nextKeyName]) => {
    const normalized = nextKeyId || ''
    if (normalized !== filters.keyId) {
      filters.keyId = normalized
      focusedKeyLabel.value = nextKeyName || ''
      loadHistory(1)
    } else if (nextKeyName && !focusedKeyLabel.value) {
      focusedKeyLabel.value = nextKeyName
    }
  }
)

onMounted(() => {
  loadHistory(1)
})

onUnmounted(() => {
  if (activeController) {
    activeController.abort()
    activeController = null
  }
})

defineExpose({ refresh, focusKey })
</script>
