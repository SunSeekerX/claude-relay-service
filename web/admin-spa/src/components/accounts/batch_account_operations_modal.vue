<template>
  <AppDialog
    :closable="!running"
    :close-on-esc="!running"
    :close-on-mask="!running"
    :description="dialogSubtitle"
    fixed-height
    icon="i-lucide-sliders-horizontal"
    icon-tone="blue"
    :model-value="show"
    size="xl"
    :title="`批量运维账户 (${displayAccountCount} 个)`"
    @close="handleClose"
    @update:model-value="onDialogToggle"
  >
    <div class="flex min-h-0 flex-col gap-4 text-sm">
      <!-- 选中账户平台分布概览 -->
      <div
        class="flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-gray-50/80 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/50"
      >
        <span class="font-medium text-gray-700 dark:text-gray-300">已选分布:</span>
        <span
          v-for="item in platformSummary"
          :key="item.platform"
          class="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-0.5 text-sm font-medium text-gray-700 shadow-sm ring-1 ring-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:ring-gray-700"
        >
          <span>{{ item.label }}</span>
          <span class="tabular-nums text-blue-600 dark:text-blue-400">{{ item.count }}</span>
        </span>
      </div>

      <!-- 操作类型切换 -->
      <SegmentedTabs
        v-model="activeOperation"
        :disabled="running"
        :tabs="OPERATION_TABS"
        variant="pill"
      />

      <!-- 1. 批量调度控制 -->
      <div
        v-if="activeOperation === 'schedulable'"
        class="space-y-3 rounded-xl border border-gray-200 bg-white p-3.5 dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="font-semibold text-gray-800 dark:text-gray-200">选择目标调度状态</div>
        <CuteOptionCards
          v-model="schedulableAction"
          :columns="2"
          :disabled="running"
          :options="SCHEDULABLE_OPTIONS"
          size="md"
        />
        <p class="text-sm text-gray-600 dark:text-gray-400">
          预计变更
          <span class="font-semibold tabular-nums text-blue-600 dark:text-blue-400">{{
            schedulablePreview.needChange
          }}</span>
          个账户，跳过
          <span class="font-semibold tabular-nums text-gray-800 dark:text-gray-200">{{
            schedulablePreview.alreadyTarget
          }}</span>
          个已处于目标状态的账户。
        </p>
      </div>

      <!-- 2. 批量代理配置 -->
      <div
        v-else-if="activeOperation === 'proxy'"
        class="space-y-3 rounded-xl border border-gray-200 bg-white p-3.5 dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold text-gray-800 dark:text-gray-200">选择目标代理配置</span>
          <button
            class="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2.5 py-1 text-sm text-gray-700 transition hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            :disabled="running || proxyPoolLoading"
            type="button"
            @click="loadProxyPoolData"
          >
            <i
              :class="
                proxyPoolLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'
              "
            />
            <span>刷新代理池</span>
          </button>
        </div>

        <CuteOptionCards
          v-model="proxyMode"
          :columns="2"
          :disabled="running"
          :options="PROXY_MODE_OPTIONS"
          size="sm"
        />

        <div v-if="proxyMode === 'pool_group'" class="space-y-1.5">
          <label class="block font-medium text-gray-700 dark:text-gray-300">选择代理分组</label>
          <CustomDropdown
            v-model="selectedProxyGroupId"
            accent="blue"
            :disabled="running || proxyPoolLoading"
            icon="i-lucide-layers"
            :options="proxyGroupOptions"
            placeholder="请选择代理分组"
            searchable
          />
          <p v-if="!proxyPoolLoading && proxyGroups.length === 0" class="text-sm text-amber-600">
            代理池暂无可用代理分组，请先在代理池管理中创建。
          </p>
        </div>

        <div v-else-if="proxyMode === 'pool_proxy'" class="space-y-1.5">
          <label class="block font-medium text-gray-700 dark:text-gray-300">选择指定代理</label>
          <CustomDropdown
            v-model="selectedProxyId"
            accent="blue"
            :disabled="running || proxyPoolLoading"
            icon="i-lucide-server"
            :options="proxyItemOptions"
            placeholder="请选择代理"
            searchable
          />
          <p v-if="!proxyPoolLoading && proxyItems.length === 0" class="text-sm text-amber-600">
            代理池暂无可用代理，请先在代理池管理中添加。
          </p>
        </div>

        <p
          v-if="proxyMode === 'pool_group' || proxyMode === 'pool_proxy'"
          class="text-sm text-gray-600 dark:text-gray-400"
        >
          将为支持代理池的账户绑定所选目标并清空原静态代理。
          <template v-if="proxyPoolIncompatibleCount > 0">
            其中
            <span class="font-semibold text-amber-600 dark:text-amber-400"
              >{{ proxyPoolIncompatibleCount }} 个</span
            >
            暂未接入代理池的账户将自动跳过。
          </template>
        </p>
        <p v-else-if="proxyMode === 'direct'" class="text-sm text-gray-600 dark:text-gray-400">
          将清空所选账户的静态代理与代理池绑定，改为直连上游。
        </p>
        <p v-else class="text-sm text-gray-500 dark:text-gray-400">
          当前选择为「保持不变」，请切换到「直连无代理」或「代理池」选项后执行。
        </p>
      </div>

      <!-- 3. 批量分组调整 -->
      <div
        v-else-if="activeOperation === 'groups'"
        class="space-y-3 rounded-xl border border-gray-200 bg-white p-3.5 dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold text-gray-800 dark:text-gray-200">批量加入 / 移出分组</span>
          <button
            class="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2.5 py-1 text-sm text-gray-700 transition hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            :disabled="running || groupsLoading"
            type="button"
            @click="loadAccountGroupsData"
          >
            <i
              :class="groupsLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'"
            />
            <span>刷新分组</span>
          </button>
        </div>

        <CuteOptionCards
          v-model="groupAction"
          :columns="2"
          :disabled="running"
          :options="GROUP_ACTION_OPTIONS"
          size="sm"
        />

        <div class="space-y-1.5">
          <label class="block font-medium text-gray-700 dark:text-gray-300">目标账户分组</label>
          <CustomDropdown
            v-model="selectedAccountGroupId"
            accent="purple"
            :disabled="running || groupsLoading"
            icon="i-lucide-layers"
            :options="accountGroupOptions"
            placeholder="请选择账户分组"
            searchable
          />
        </div>

        <p v-if="selectedAccountGroup" class="text-sm text-gray-600 dark:text-gray-400">
          目标分组平台:
          <strong class="text-gray-900 dark:text-gray-100">{{
            groupPlatformLabel(selectedAccountGroup.platform)
          }}</strong>
          · 预计兼容
          <span class="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">{{
            groupCompatibilityPreview.compatible
          }}</span>
          个，跳过
          <span class="font-semibold tabular-nums text-amber-600 dark:text-amber-400">{{
            groupCompatibilityPreview.incompatible
          }}</span>
          个不兼容或不支持分组的账户。
          <template v-if="groupAction === 'remove'">
            移出最后一个所属分组的账户将自动切回「共享」模式。
          </template>
        </p>
        <p v-else-if="!groupsLoading && localGroups.length === 0" class="text-sm text-amber-600">
          当前暂无账户分组，请先在「账户分组」页签中创建。
        </p>
      </div>

      <!-- 4. 批量连通性测试 -->
      <div
        v-else-if="activeOperation === 'test'"
        class="space-y-2.5 rounded-xl border border-gray-200 bg-white p-3.5 dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold text-gray-800 dark:text-gray-200">批量连通性测试</span>
          <span class="text-sm text-gray-500 dark:text-gray-400">
            并发上限 3 路 · 单账户超时 60 秒
          </span>
        </div>
        <p class="text-sm text-gray-600 dark:text-gray-400">
          将对支持连通性测试的
          <span class="font-semibold tabular-nums text-blue-600 dark:text-blue-400">{{
            testSupportPreview.supported
          }}</span>
          个账户使用后台默认测试模型发起真实测活请求。
          <template v-if="testSupportPreview.unsupported > 0">
            有
            <span class="font-semibold tabular-nums text-amber-600 dark:text-amber-400">{{
              testSupportPreview.unsupported
            }}</span>
            个暂不支持连通性测试的账户（如 OpenAI OAuth）将自动跳过。
          </template>
        </p>
        <div
          v-if="testDefaultsError"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-200"
        >
          <span>{{ testDefaultsError }}</span>
          <button
            class="rounded-md border border-amber-300 bg-white px-2.5 py-0.5 text-sm font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
            :disabled="running"
            type="button"
            @click="loadTestModelDefaults"
          >
            重试加载
          </button>
        </div>
      </div>

      <!-- 实时进度条与计数 -->
      <div
        v-if="executionRows.length > 0"
        class="space-y-2 rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-800/40"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-3 text-sm">
            <span class="font-semibold text-gray-900 dark:text-gray-100">
              进度: {{ progressStats.finished }} / {{ progressStats.total }} ({{ progressPercent }}%)
            </span>
            <span class="text-emerald-600 dark:text-emerald-400">
              成功 {{ progressStats.success }}
            </span>
            <span class="text-amber-600 dark:text-amber-400">
              跳过 {{ progressStats.skipped }}
            </span>
            <span class="text-red-600 dark:text-red-400"> 失败 {{ progressStats.failed }} </span>
          </div>
          <span v-if="running" class="inline-flex items-center gap-1 text-sm text-blue-600 dark:text-blue-400">
            <i class="i-lucide-loader-circle animate-spin" />
            <span>{{ stopRequested ? '正在停止...' : '并发执行中...' }}</span>
          </span>
          <span
            v-else-if="hasFinishedRun"
            class="text-sm font-medium text-gray-600 dark:text-gray-300"
          >
            {{ wasStopped ? '已手动中止' : '本轮执行完成' }}
          </span>
        </div>

        <div class="h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
          <div
            class="h-full rounded-full transition-all duration-200"
            :class="progressStats.failed > 0 ? 'bg-amber-500' : 'bg-blue-500'"
            :style="{ width: `${progressPercent}%` }"
          />
        </div>

        <!-- 逐条结果明细表 -->
        <div
          class="max-h-72 overflow-auto rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900"
        >
          <table class="min-w-full text-left text-sm text-gray-700 dark:text-gray-200">
            <thead
              class="sticky top-0 z-10 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300"
            >
              <tr>
                <th class="whitespace-nowrap px-3 py-2">账户</th>
                <th class="whitespace-nowrap px-3 py-2">状态</th>
                <th v-if="activeOperation === 'test'" class="whitespace-nowrap px-3 py-2">耗时</th>
                <th class="whitespace-nowrap px-3 py-2">结果 / 原因</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
              <tr v-for="row in executionRows" :key="row.account.id">
                <td class="whitespace-nowrap px-3 py-2">
                  <div class="flex items-center gap-1.5">
                    <span class="font-medium text-gray-900 dark:text-gray-100">{{
                      accountDisplayName(row.account)
                    }}</span>
                    <span
                      class="rounded bg-gray-100 px-1.5 py-0.5 text-sm text-gray-600 dark:bg-gray-800 dark:text-gray-300"
                    >
                      {{ platformLabel(row.account) }}
                    </span>
                  </div>
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-sm font-medium"
                    :class="rowStatusClass(row.status)"
                  >
                    <i :class="rowStatusIcon(row.status)" />
                    <span>{{ rowStatusLabel(row.status) }}</span>
                  </span>
                </td>
                <td
                  v-if="activeOperation === 'test'"
                  class="whitespace-nowrap px-3 py-2 tabular-nums text-gray-600 dark:text-gray-300"
                >
                  {{ formatDuration(row.durationMs) }}
                </td>
                <td class="break-all px-3 py-2 text-gray-600 dark:text-gray-300">
                  {{ row.message || '-' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-between gap-2">
        <span class="text-sm text-gray-500 dark:text-gray-400">
          受控并发 3 路执行，实时回报每条结果
        </span>
        <div class="flex flex-wrap items-center gap-2">
          <button
            class="btn btn-secondary"
            :disabled="running"
            type="button"
            @click="handleClose"
          >
            关闭
          </button>
          <button
            v-if="running"
            class="btn btn-danger"
            :disabled="stopRequested"
            type="button"
            @click="requestStop"
          >
            <i class="i-lucide-square mr-1" />
            <span>{{ stopRequested ? '停止中...' : '停止执行' }}</span>
          </button>
          <template v-else>
            <button
              v-if="failedAccountsFromRun.length > 0"
              class="btn btn-secondary border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200"
              :disabled="!canStartExecution"
              type="button"
              @click="retryFailed"
            >
              <i class="i-lucide-rotate-ccw mr-1" />
              <span>仅重试失败项 ({{ failedAccountsFromRun.length }})</span>
            </button>
            <button
              class="btn btn-primary"
              :disabled="!canStartExecution"
              type="button"
              @click="startExecution(targetAccounts)"
            >
              <i class="i-lucide-play mr-1" />
              <span>{{ executeButtonLabel }}</span>
            </button>
          </template>
        </div>
      </div>
    </template>
  </AppDialog>
</template>

<script setup>
import { computed, onUnmounted, ref, watch } from 'vue'

import AppDialog from '@/components/common/app_dialog.vue'
import CustomDropdown from '@/components/common/custom_dropdown.vue'
import CuteOptionCards from '@/components/common/cute_option_cards.vue'
import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import { createHttp } from '@/libs/http'
import * as httpApis from '@/libs/http_apis'
import { dataOf, isOk, msgOf } from '@/libs/http_envelope'
import { APP_CONFIG, showToast } from '@/libs/tools'

const CONCURRENCY_LIMIT = 3
const TEST_REQUEST_TIMEOUT_MS = 60000
const batchTestHttp = createHttp({ timeout: TEST_REQUEST_TIMEOUT_MS })

const props = defineProps({
  show: { type: Boolean, default: false },
  selectedAccounts: { type: Array, default: () => [] },
  accountGroups: { type: Array, default: () => [] }
})

const emit = defineEmits(['close', 'completed'])

const OPERATION_TABS = [
  { key: 'schedulable', label: '调度状态', icon: 'i-lucide-power' },
  { key: 'proxy', label: '代理配置', icon: 'i-lucide-network' },
  { key: 'groups', label: '账户分组', icon: 'i-lucide-layers' },
  { key: 'test', label: '连通性测试', icon: 'i-lucide-flask-conical' }
]

const SCHEDULABLE_OPTIONS = [
  {
    value: 'enable',
    label: '批量启用调度',
    description: '将当前暂停调度的所选账户恢复为可调度',
    icon: 'i-lucide-play'
  },
  {
    value: 'disable',
    label: '批量暂停调度',
    description: '暂停所选账户的调度，不再分配新请求',
    icon: 'i-lucide-pause'
  }
]

const PROXY_MODE_OPTIONS = [
  {
    value: 'keep',
    label: '保持不变',
    description: '不修改账户当前的代理配置',
    icon: 'i-lucide-minus-circle'
  },
  {
    value: 'direct',
    label: '直连无代理',
    description: '清空静态代理与代理池绑定，直连上游',
    icon: 'i-lucide-ban'
  },
  {
    value: 'pool_group',
    label: '代理池 · 代理分组',
    description: '绑定代理池分组，自动负载均衡与故障转移',
    icon: 'i-lucide-layers'
  },
  {
    value: 'pool_proxy',
    label: '代理池 · 指定代理',
    description: '固定绑定代理池中的单个代理节点',
    icon: 'i-lucide-server'
  }
]

const GROUP_ACTION_OPTIONS = [
  {
    value: 'add',
    label: '加入分组',
    description: '将平台匹配的账户加入所选分组（切为分组调度模式）',
    icon: 'i-lucide-folder-plus'
  },
  {
    value: 'remove',
    label: '移出分组',
    description: '将账户从所选分组移除；无剩余分组时切回共享模式',
    icon: 'i-lucide-folder-minus'
  }
]

const PLATFORM_LABELS = {
  claude: 'Claude OAuth',
  'claude-oauth': 'Claude OAuth',
  'claude-console': 'Claude Console',
  bedrock: 'AWS Bedrock',
  ccr: 'CCR Relay',
  openai: 'OpenAI OAuth',
  'openai-responses': 'OpenAI Responses',
  azure_openai: 'Azure OpenAI',
  'azure-openai': 'Azure OpenAI',
  gemini: 'Gemini OAuth',
  'gemini-api': 'Gemini API',
  droid: 'Droid',
  grok: 'Grok'
}

const GROUP_PLATFORM_LABELS = {
  claude: 'Claude',
  openai: 'OpenAI',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  droid: 'Droid',
  grok: 'Grok'
}

// 与 proxy_binding.vue 对齐：仅以下平台的 relay 已接入代理池解析
const POOL_SUPPORTED_PLATFORMS = new Set([
  'claude',
  'claude-oauth',
  'claude-console',
  'ccr',
  'droid',
  'openai-responses',
  'azure_openai',
  'azure-openai',
  'openai',
  'gemini',
  'gemini-antigravity',
  'gemini-api',
  'bedrock'
])

// 各平台既有更新接口
const ACCOUNT_UPDATE_ENDPOINT_MAP = {
  claude: (id) => `/admin/claude-accounts/${id}`,
  'claude-oauth': (id) => `/admin/claude-accounts/${id}`,
  'claude-console': (id) => `/admin/claude-console-accounts/${id}`,
  bedrock: (id) => `/admin/bedrock-accounts/${id}`,
  ccr: (id) => `/admin/ccr-accounts/${id}`,
  openai: (id) => `/admin/openai-accounts/${id}`,
  'openai-responses': (id) => `/admin/openai-responses-accounts/${id}`,
  azure_openai: (id) => `/admin/azure-openai-accounts/${id}`,
  'azure-openai': (id) => `/admin/azure-openai-accounts/${id}`,
  gemini: (id) => `/admin/gemini-accounts/${id}`,
  'gemini-api': (id) => `/admin/gemini-api-accounts/${id}`,
  droid: (id) => `/admin/droid-accounts/${id}`,
  grok: (id) => `/admin/grok-accounts/${id}`
}

// 各平台既有调度切换接口
const TOGGLE_SCHEDULABLE_ENDPOINT_MAP = {
  claude: (id) => `/admin/claude-accounts/${id}/toggle-schedulable`,
  'claude-oauth': (id) => `/admin/claude-accounts/${id}/toggle-schedulable`,
  'claude-console': (id) => `/admin/claude-console-accounts/${id}/toggle-schedulable`,
  bedrock: (id) => `/admin/bedrock-accounts/${id}/toggle-schedulable`,
  ccr: (id) => `/admin/ccr-accounts/${id}/toggle-schedulable`,
  openai: (id) => `/admin/openai-accounts/${id}/toggle-schedulable`,
  'openai-responses': (id) => `/admin/openai-responses-accounts/${id}/toggle-schedulable`,
  azure_openai: (id) => `/admin/azure-openai-accounts/${id}/toggle-schedulable`,
  'azure-openai': (id) => `/admin/azure-openai-accounts/${id}/toggle-schedulable`,
  gemini: (id) => `/admin/gemini-accounts/${id}/toggle-schedulable`,
  'gemini-api': (id) => `/admin/gemini-api-accounts/${id}/toggle-schedulable`,
  droid: (id) => `/admin/droid-accounts/${id}/toggle-schedulable`,
  grok: (id) => `/admin/grok-accounts/${id}/toggle-schedulable`
}

// 各平台既有连通性测试接口及响应模式
const TEST_ENDPOINT_CONFIG_MAP = {
  claude: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/claude-accounts/${id}/test`,
    useSSE: true,
    defaultModelKey: 'claude'
  },
  'claude-oauth': {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/claude-accounts/${id}/test`,
    useSSE: true,
    defaultModelKey: 'claude'
  },
  'claude-console': {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/claude-console-accounts/${id}/test`,
    useSSE: true,
    defaultModelKey: 'claude-console',
    requiresModel: true
  },
  bedrock: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/bedrock-accounts/${id}/test`,
    useSSE: true,
    defaultModelKey: 'bedrock'
  },
  'gemini-api': {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/gemini-api-accounts/${id}/test`,
    useSSE: true,
    defaultModelKey: 'gemini-api'
  },
  gemini: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/gemini-accounts/${id}/test`,
    useSSE: false,
    defaultModelKey: 'gemini'
  },
  'openai-responses': {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/openai-responses-accounts/${id}/test`,
    useSSE: false,
    defaultModelKey: 'openai-responses'
  },
  azure_openai: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/azure-openai-accounts/${id}/test`,
    useSSE: false,
    useDeploymentName: true
  },
  'azure-openai': {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/azure-openai-accounts/${id}/test`,
    useSSE: false,
    useDeploymentName: true
  },
  droid: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/droid-accounts/${id}/test`,
    useSSE: false,
    defaultModelKey: 'droid'
  },
  ccr: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/ccr-accounts/${id}/test`,
    useSSE: false,
    defaultModelKey: 'ccr'
  },
  grok: {
    buildUrl: (id) => `${APP_CONFIG.apiPrefix}/admin/grok-accounts/${id}/test`,
    useSSE: false,
    defaultModelKey: 'grok'
  }
}

const activeOperation = ref('schedulable')

// 1. 调度参数
const schedulableAction = ref('enable')

// 2. 代理参数
const proxyMode = ref('keep')
const selectedProxyGroupId = ref('')
const selectedProxyId = ref('')
const proxyPoolLoading = ref(false)
const proxyGroups = ref([])
const proxyItems = ref([])

// 3. 分组参数
const groupAction = ref('add')
const selectedAccountGroupId = ref('')
const groupsLoading = ref(false)
const localGroups = ref([])

// 4. 测试默认模型缓存
const testModelDefaults = ref(null)
const testDefaultsError = ref('')

// 执行状态
const running = ref(false)
const stopRequested = ref(false)
const wasStopped = ref(false)
const hasFinishedRun = ref(false)
const executionRows = ref([])
const activeAbortControllers = new Set()

const targetAccounts = computed(() =>
  Array.isArray(props.selectedAccounts) ? props.selectedAccounts.filter(Boolean) : []
)

const displayAccountCount = computed(() =>
  targetAccounts.value.length > 0 ? targetAccounts.value.length : executionRows.value.length
)

const platformLabel = (account) => {
  if (account?.platform === 'gemini' && account?.oauthProvider === 'antigravity') {
    return 'Antigravity OAuth'
  }
  return PLATFORM_LABELS[account?.platform] || account?.platform || '未知平台'
}

const accountDisplayName = (account) =>
  account?.name || account?.email || account?.accountName || account?.id || '未知账户'

const groupPlatformLabel = (platform) => GROUP_PLATFORM_LABELS[platform] || platform || '未知'

// 账户是否支持在 PUT /:id 中调整分组，并返回对应的分组 platform；不支持返回 ''
const resolveAccountGroupPlatform = (account) => {
  const platform = account?.platform
  if (platform === 'claude' || platform === 'claude-oauth' || platform === 'claude-console' || platform === 'ccr') {
    return 'claude'
  }
  if (platform === 'openai' || platform === 'openai-responses') {
    return 'openai'
  }
  if (platform === 'gemini') {
    return account?.oauthProvider === 'antigravity' ? 'antigravity' : 'gemini'
  }
  if (platform === 'gemini-api') {
    return 'gemini'
  }
  if (platform === 'droid') {
    return 'droid'
  }
  return ''
}

const platformSummary = computed(() => {
  const counts = new Map()
  for (const account of targetAccounts.value) {
    const label = platformLabel(account)
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  return Array.from(counts.entries()).map(([label, count]) => ({
    platform: label,
    label,
    count
  }))
})

const dialogSubtitle = computed(() => {
  if (displayAccountCount.value === 0) return '请先在账户列表中勾选要操作的账户'
  if (targetAccounts.value.length === 0 && hasFinishedRun.value) {
    return `已完成 ${executionRows.value.length} 个账户的批量运维操作`
  }
  return `已选 ${targetAccounts.value.length} 个跨平台账户 · 支持调度、代理、分组与连通性批量运维`
})

const isAccountSchedulable = (account) => account?.schedulable !== false

const schedulablePreview = computed(() => {
  const target = schedulableAction.value === 'enable'
  let needChange = 0
  let alreadyTarget = 0
  for (const account of targetAccounts.value) {
    if (isAccountSchedulable(account) === target) {
      alreadyTarget += 1
    } else {
      needChange += 1
    }
  }
  return { needChange, alreadyTarget }
})

const proxyGroupOptions = computed(() =>
  proxyGroups.value.map((group) => ({
    value: String(group.id),
    label: `${group.name} (${group.memberCount ?? 0} 个代理)`
  }))
)

const proxyItemOptions = computed(() =>
  proxyItems.value.map((proxy) => ({
    value: String(proxy.id),
    label: `${proxy.name} — ${proxy.url || `${proxy.type || ''}://${proxy.host || ''}:${proxy.port || ''}`}`
  }))
)

const proxyPoolIncompatibleCount = computed(
  () =>
    targetAccounts.value.filter((account) => !POOL_SUPPORTED_PLATFORMS.has(account.platform)).length
)

const accountGroupOptions = computed(() =>
  localGroups.value.map((group) => ({
    value: String(group.id),
    label: `${group.name} (${groupPlatformLabel(group.platform)} · ${group.memberCount || 0} 成员)`
  }))
)

const selectedAccountGroup = computed(
  () => localGroups.value.find((group) => String(group.id) === selectedAccountGroupId.value) || null
)

const groupCompatibilityPreview = computed(() => {
  const targetGroup = selectedAccountGroup.value
  if (!targetGroup) return { compatible: 0, incompatible: 0 }
  let compatible = 0
  let incompatible = 0
  for (const account of targetAccounts.value) {
    const accGroupPlatform = resolveAccountGroupPlatform(account)
    if (accGroupPlatform && accGroupPlatform === targetGroup.platform) {
      compatible += 1
    } else {
      incompatible += 1
    }
  }
  return { compatible, incompatible }
})

const testSupportPreview = computed(() => {
  let supported = 0
  let unsupported = 0
  for (const account of targetAccounts.value) {
    if (TEST_ENDPOINT_CONFIG_MAP[account.platform]) {
      supported += 1
    } else {
      unsupported += 1
    }
  }
  return { supported, unsupported }
})

const progressStats = computed(() => {
  const total = executionRows.value.length
  let success = 0
  let skipped = 0
  let failed = 0
  for (const row of executionRows.value) {
    if (row.status === 'success') success += 1
    else if (row.status === 'skipped') skipped += 1
    else if (row.status === 'failed') failed += 1
  }
  return {
    total,
    finished: success + skipped + failed,
    success,
    skipped,
    failed
  }
})

const progressPercent = computed(() => {
  if (progressStats.value.total === 0) return 0
  return Math.round((progressStats.value.finished / progressStats.value.total) * 100)
})

const failedAccountsFromRun = computed(() =>
  executionRows.value.filter((row) => row.status === 'failed').map((row) => row.account)
)

const canStartExecution = computed(() => {
  if (running.value || targetAccounts.value.length === 0) return false
  if (activeOperation.value === 'schedulable') return true
  if (activeOperation.value === 'proxy') {
    if (proxyMode.value === 'keep') return false
    if (proxyMode.value === 'pool_group') return Boolean(selectedProxyGroupId.value)
    if (proxyMode.value === 'pool_proxy') return Boolean(selectedProxyId.value)
    return proxyMode.value === 'direct'
  }
  if (activeOperation.value === 'groups') {
    return Boolean(selectedAccountGroupId.value)
  }
  if (activeOperation.value === 'test') {
    return testSupportPreview.value.supported > 0
  }
  return false
})

const executeButtonLabel = computed(() => {
  if (activeOperation.value === 'schedulable') {
    return schedulableAction.value === 'enable' ? '开始批量启用' : '开始批量暂停'
  }
  if (activeOperation.value === 'proxy') {
    return '应用代理配置'
  }
  if (activeOperation.value === 'groups') {
    return groupAction.value === 'add' ? '批量加入分组' : '批量移出分组'
  }
  return '开始批量测活'
})

const rowStatusLabel = (status) => {
  const map = {
    pending: '等待中',
    running: '执行中',
    success: '成功',
    skipped: '已跳过',
    failed: '失败'
  }
  return map[status] || status
}

const rowStatusIcon = (status) => {
  const map = {
    pending: 'i-lucide-clock',
    running: 'i-lucide-loader-circle animate-spin',
    success: 'i-lucide-circle-check',
    skipped: 'i-lucide-skip-forward',
    failed: 'i-lucide-circle-alert'
  }
  return map[status] || 'i-lucide-circle'
}

const rowStatusClass = (status) => {
  const map = {
    pending: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
    running: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
    success: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    skipped: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    failed: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  }
  return map[status] || map.pending
}

const formatDuration = (durationMs) => {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '-'
  if (durationMs >= 1000) return `${(durationMs / 1000).toFixed(2)}s`
  return `${Math.round(durationMs)}ms`
}

const loadProxyPoolData = async () => {
  proxyPoolLoading.value = true
  try {
    const [groupRes, proxyRes] = await Promise.all([
      httpApis.getProxyGroupsApi(),
      httpApis.getProxiesApi()
    ])
    if (isOk(groupRes)) {
      proxyGroups.value = Array.isArray(groupRes.data) ? groupRes.data : []
    }
    if (isOk(proxyRes)) {
      proxyItems.value = Array.isArray(proxyRes.data) ? proxyRes.data : []
    }
  } catch (error) {
    showToast(error?.message || '加载代理池列表失败', 'error')
  } finally {
    proxyPoolLoading.value = false
  }
}

const loadAccountGroupsData = async () => {
  groupsLoading.value = true
  try {
    const res = await httpApis.getAccountGroupsApi()
    if (isOk(res)) {
      localGroups.value = Array.isArray(res.data) ? res.data : []
    }
  } catch (error) {
    showToast(error?.message || '加载账户分组失败', 'error')
  } finally {
    groupsLoading.value = false
  }
}

const loadTestModelDefaults = async () => {
  testDefaultsError.value = ''
  try {
    const res = await httpApis.getTestModelDefaultsApi()
    if (isOk(res) && res.data) {
      testModelDefaults.value = res.data
    } else {
      testDefaultsError.value = msgOf(res, '加载默认测试模型配置失败')
    }
  } catch (error) {
    testDefaultsError.value = error?.message || '加载默认测试模型配置失败'
  }
}

const executeSchedulableForAccount = async (account) => {
  const target = schedulableAction.value === 'enable'
  if (isAccountSchedulable(account) === target) {
    return {
      status: 'skipped',
      changed: false,
      message: target ? '当前已启用调度，无需变更' : '当前已暂停调度，无需变更'
    }
  }

  const endpointBuilder = TOGGLE_SCHEDULABLE_ENDPOINT_MAP[account.platform]
  if (!endpointBuilder) {
    return {
      status: 'skipped',
      changed: false,
      message: `平台 ${platformLabel(account)} 暂不支持调度切换`
    }
  }

  const res = await httpApis.toggleAccountStatusApi(endpointBuilder(account.id))
  if (!isOk(res)) {
    return {
      status: 'failed',
      changed: false,
      message: msgOf(res, '切换调度状态失败')
    }
  }
  const payload = dataOf(res)
  const actual = payload?.schedulable
  return {
    status: 'success',
    changed: true,
    message: actual === false ? '已暂停调度' : '已启用调度'
  }
}

const executeProxyForAccount = async (account) => {
  const endpointBuilder = ACCOUNT_UPDATE_ENDPOINT_MAP[account.platform]
  if (!endpointBuilder) {
    return {
      status: 'skipped',
      changed: false,
      message: `平台 ${platformLabel(account)} 暂不支持更新代理`
    }
  }

  const clearStaticProxyValue = account.platform === 'bedrock' ? null : ''

  if (proxyMode.value === 'direct') {
    const res = await httpApis.updateAccountByEndpointApi(endpointBuilder(account.id), {
      proxy: clearStaticProxyValue,
      proxyGroupId: '',
      proxyId: ''
    })
    if (!isOk(res)) {
      return { status: 'failed', changed: false, message: msgOf(res, '切换直连失败') }
    }
    return { status: 'success', changed: true, message: '已切换为直连无代理' }
  }

  if (!POOL_SUPPORTED_PLATFORMS.has(account.platform)) {
    return {
      status: 'skipped',
      changed: false,
      message: `平台 ${platformLabel(account)} 暂未接入代理池绑定`
    }
  }

  if (proxyMode.value === 'pool_group') {
    const group = proxyGroups.value.find((g) => String(g.id) === selectedProxyGroupId.value)
    const res = await httpApis.updateAccountByEndpointApi(endpointBuilder(account.id), {
      proxy: clearStaticProxyValue,
      proxyGroupId: selectedProxyGroupId.value,
      proxyId: ''
    })
    if (!isOk(res)) {
      return { status: 'failed', changed: false, message: msgOf(res, '绑定代理分组失败') }
    }
    return {
      status: 'success',
      changed: true,
      message: `已绑定代理分组「${group?.name || selectedProxyGroupId.value}」`
    }
  }

  if (proxyMode.value === 'pool_proxy') {
    const proxy = proxyItems.value.find((p) => String(p.id) === selectedProxyId.value)
    const res = await httpApis.updateAccountByEndpointApi(endpointBuilder(account.id), {
      proxy: clearStaticProxyValue,
      proxyGroupId: '',
      proxyId: selectedProxyId.value
    })
    if (!isOk(res)) {
      return { status: 'failed', changed: false, message: msgOf(res, '绑定代理节点失败') }
    }
    return {
      status: 'success',
      changed: true,
      message: `已绑定代理「${proxy?.name || selectedProxyId.value}」`
    }
  }

  return { status: 'skipped', changed: false, message: '保持不变' }
}

const executeGroupForAccount = async (account) => {
  const targetGroup = selectedAccountGroup.value
  if (!targetGroup) {
    return { status: 'failed', changed: false, message: '未选择目标分组' }
  }

  const accGroupPlatform = resolveAccountGroupPlatform(account)
  if (!accGroupPlatform) {
    return {
      status: 'skipped',
      changed: false,
      message: `平台 ${platformLabel(account)} 不支持分组调度`
    }
  }
  if (accGroupPlatform !== targetGroup.platform) {
    return {
      status: 'skipped',
      changed: false,
      message: `平台不匹配（账户属于 ${groupPlatformLabel(accGroupPlatform)}，分组属于 ${groupPlatformLabel(targetGroup.platform)}）`
    }
  }

  const endpointBuilder = ACCOUNT_UPDATE_ENDPOINT_MAP[account.platform]
  if (!endpointBuilder) {
    return { status: 'skipped', changed: false, message: '不支持的账户更新端点' }
  }

  const currentGroupIds = Array.isArray(account.groupInfos)
    ? account.groupInfos.map((g) => g.id).filter(Boolean)
    : []

  if (groupAction.value === 'add') {
    if (account.accountType === 'group' && currentGroupIds.includes(targetGroup.id)) {
      return {
        status: 'skipped',
        changed: false,
        message: `已在分组「${targetGroup.name}」中`
      }
    }
    const nextGroupIds = Array.from(new Set([...currentGroupIds, targetGroup.id]))
    const res = await httpApis.updateAccountByEndpointApi(endpointBuilder(account.id), {
      accountType: 'group',
      groupId: nextGroupIds[0],
      groupIds: nextGroupIds
    })
    if (!isOk(res)) {
      return { status: 'failed', changed: false, message: msgOf(res, '加入分组失败') }
    }
    return {
      status: 'success',
      changed: true,
      message: `已加入分组「${targetGroup.name}」`
    }
  }

  // 移出分组
  if (!currentGroupIds.includes(targetGroup.id)) {
    return {
      status: 'skipped',
      changed: false,
      message: `不在分组「${targetGroup.name}」中`
    }
  }

  const remainingGroupIds = currentGroupIds.filter((id) => id !== targetGroup.id)
  const payload =
    remainingGroupIds.length > 0
      ? {
          accountType: 'group',
          groupId: remainingGroupIds[0],
          groupIds: remainingGroupIds
        }
      : {
          accountType: 'shared'
        }

  const res = await httpApis.updateAccountByEndpointApi(endpointBuilder(account.id), payload)
  if (!isOk(res)) {
    return { status: 'failed', changed: false, message: msgOf(res, '移出分组失败') }
  }
  return {
    status: 'success',
    changed: true,
    message:
      remainingGroupIds.length > 0
        ? `已移出分组「${targetGroup.name}」`
        : `已移出分组「${targetGroup.name}」并切换为共享模式`
  }
}

const resolveTestModelForAccount = async (account, config) => {
  if (config.useDeploymentName) {
    return account.deploymentName || ''
  }
  const configured = testModelDefaults.value?.account?.[config.defaultModelKey] || ''
  if (configured) {
    return configured
  }
  if (config.requiresModel) {
    const res = await httpApis.getAccountSupportedModelsApi(account.platform, account.id)
    if (isOk(res) && Array.isArray(res.data?.models) && res.data.models.length > 0) {
      return res.data.models[0].id || ''
    }
  }
  return ''
}

const parseSSETestResponse = async (response) => {
  const reader = response.body?.getReader()
  if (!reader) {
    return { success: false, message: '未收到测试响应流' }
  }
  const decoder = new TextDecoder()
  let buffer = ''
  let completed = false
  let success = false
  let errorMsg = ''
  let contentPreview = ''

  const processLine = (line) => {
    if (!line.startsWith('data: ')) return
    try {
      const event = JSON.parse(line.slice(6))
      if (event.type === 'content' && typeof event.text === 'string') {
        if (contentPreview.length < 100) {
          contentPreview += event.text
        }
      } else if (event.type === 'test_complete') {
        completed = true
        success = Boolean(event.success)
        if (!success) {
          errorMsg = event.error || '连通性测试失败'
        }
      } else if (event.type === 'error') {
        completed = true
        success = false
        errorMsg = event.error || '连通性测试出错'
      }
    } catch {
      // 忽略无法解析的 SSE 行
    }
  }

  try {
    let streamDone = false
    while (!streamDone) {
      const { done, value } = await reader.read()
      if (done) {
        streamDone = true
        if (buffer.trim()) {
          processLine(buffer)
        }
        break
      }
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        processLine(line)
      }
    }
  } finally {
    reader.releaseLock()
  }

  if (completed) {
    return {
      success,
      message: success
        ? contentPreview.trim()
          ? `连通正常（响应: ${contentPreview.trim().slice(0, 60)}）`
          : '连通正常'
        : errorMsg
    }
  }
  if (contentPreview.trim()) {
    return {
      success: true,
      message: `连通正常（响应: ${contentPreview.trim().slice(0, 60)}）`
    }
  }
  return { success: false, message: errorMsg || '测试流异常中断' }
}

const executeTestForAccount = async (account) => {
  const config = TEST_ENDPOINT_CONFIG_MAP[account.platform]
  if (!config) {
    return {
      status: 'skipped',
      changed: false,
      durationMs: 0,
      message: `平台 ${platformLabel(account)} 暂不支持连通性测试`
    }
  }

  const model = await resolveTestModelForAccount(account, config)
  if (config.requiresModel && !model) {
    return {
      status: 'failed',
      changed: false,
      durationMs: 0,
      message: '未获取到可用的测试模型，请先检查测试模型配置'
    }
  }

  const controller = new AbortController()
  activeAbortControllers.add(controller)
  const startedAt = Date.now()

  try {
    const authToken = localStorage.getItem('authToken')
    const payload = model ? { model } : {}
    const response = await batchTestHttp({
      url: config.buildUrl(account.id),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
      },
      data: payload,
      responseType: 'response',
      signal: controller.signal
    })

    if (!response.ok) {
      const errJson = await response.json().catch(() => ({}))
      const errText =
        (typeof errJson.msg === 'string' && errJson.msg) ||
        (typeof errJson.message === 'string' && errJson.message) ||
        (typeof errJson.error === 'string' && errJson.error) ||
        `HTTP ${response.status}`
      return {
        status: 'failed',
        changed: false,
        durationMs: Date.now() - startedAt,
        message: errText
      }
    }

    if (config.useSSE) {
      const parsed = await parseSSETestResponse(response)
      return {
        status: parsed.success ? 'success' : 'failed',
        changed: false,
        durationMs: Date.now() - startedAt,
        message: model ? `[${model}] ${parsed.message}` : parsed.message
      }
    }

    const json = await response.json().catch(() => null)
    const durationMs =
      Number(json?.data?.latency) || Number(json?.data?.latencyMs) || Date.now() - startedAt
    if (isOk(json)) {
      const usedModel = json?.data?.model || model
      const textPreview = json?.data?.responseText
        ? ` · ${String(json.data.responseText).replace(/\s+/g, ' ').trim().slice(0, 50)}`
        : ''
      return {
        status: 'success',
        changed: false,
        durationMs,
        message: usedModel ? `[${usedModel}] 连通正常${textPreview}` : `连通正常${textPreview}`
      }
    }

    return {
      status: 'failed',
      changed: false,
      durationMs,
      message: msgOf(json, '连通性测试失败')
    }
  } catch (error) {
    if (error?.name === 'AbortError' || stopRequested.value) {
      return {
        status: 'skipped',
        changed: false,
        durationMs: Date.now() - startedAt,
        message: '已中止测试'
      }
    }
    return {
      status: 'failed',
      changed: false,
      durationMs: Date.now() - startedAt,
      message: error?.message || '测试请求异常'
    }
  } finally {
    activeAbortControllers.delete(controller)
  }
}

const runSingleAccount = async (account) => {
  if (activeOperation.value === 'schedulable') {
    return executeSchedulableForAccount(account)
  }
  if (activeOperation.value === 'proxy') {
    return executeProxyForAccount(account)
  }
  if (activeOperation.value === 'groups') {
    return executeGroupForAccount(account)
  }
  return executeTestForAccount(account)
}

const startExecution = async (accountsToRun) => {
  const list = Array.isArray(accountsToRun) ? accountsToRun.filter(Boolean) : []
  if (running.value || list.length === 0) return

  if (activeOperation.value === 'test' && !testModelDefaults.value) {
    await loadTestModelDefaults()
  }

  running.value = true
  stopRequested.value = false
  wasStopped.value = false
  hasFinishedRun.value = false

  executionRows.value = list.map((account) => ({
    account,
    status: 'pending',
    durationMs: 0,
    message: '等待执行...'
  }))

  let cursor = 0
  let anyChanged = false
  const succeededIds = []
  const failedIds = []
  const skippedIds = []

  const worker = async () => {
    while (cursor < executionRows.value.length) {
      if (stopRequested.value) {
        return
      }
      const row = executionRows.value[cursor]
      cursor += 1
      row.status = 'running'
      row.message = activeOperation.value === 'test' ? '正在测试连通性...' : '正在执行...'
      const startedAt = Date.now()
      try {
        const result = await runSingleAccount(row.account)
        row.status = result.status
        row.durationMs = result.durationMs ?? Date.now() - startedAt
        row.message = result.message
        if (result.changed) {
          anyChanged = true
        }
        if (result.status === 'success') {
          succeededIds.push(row.account.id)
        } else if (result.status === 'failed') {
          failedIds.push(row.account.id)
        } else {
          skippedIds.push(row.account.id)
        }
      } catch (error) {
        row.status = 'failed'
        row.durationMs = Date.now() - startedAt
        row.message = error?.message || '执行失败'
        failedIds.push(row.account.id)
      }
    }
  }

  const workerCount = Math.min(CONCURRENCY_LIMIT, executionRows.value.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  // 将尚未启动的剩余项标记为已跳过
  for (const row of executionRows.value) {
    if (row.status === 'pending') {
      row.status = 'skipped'
      row.message = '已中止，未执行'
      skippedIds.push(row.account.id)
    }
  }

  running.value = false
  wasStopped.value = stopRequested.value
  stopRequested.value = false
  hasFinishedRun.value = true

  const summaryMsg = `批量操作结束：成功 ${succeededIds.length}，跳过 ${skippedIds.length}，失败 ${failedIds.length}`
  showToast(summaryMsg, failedIds.length > 0 ? 'warning' : 'success')

  emit('completed', {
    operation: activeOperation.value,
    succeededIds,
    failedIds,
    skippedIds,
    changed: anyChanged
  })
}

const retryFailed = () => {
  if (failedAccountsFromRun.value.length === 0) return
  startExecution(failedAccountsFromRun.value)
}

const requestStop = () => {
  if (!running.value) return
  stopRequested.value = true
  for (const controller of activeAbortControllers) {
    controller.abort()
  }
}

const handleClose = () => {
  if (running.value) return
  emit('close')
}

const onDialogToggle = (visible) => {
  if (!visible && !running.value) {
    emit('close')
  }
}

watch(
  () => props.accountGroups,
  (nextGroups) => {
    if (Array.isArray(nextGroups) && nextGroups.length > 0) {
      localGroups.value = [...nextGroups]
    }
  },
  { immediate: true }
)

watch(
  () => props.show,
  (visible) => {
    if (!visible) return
    executionRows.value = []
    hasFinishedRun.value = false
    wasStopped.value = false
    stopRequested.value = false
    proxyMode.value = 'keep'
    selectedProxyGroupId.value = ''
    selectedProxyId.value = ''
    loadProxyPoolData()
    if (!localGroups.value.length) {
      loadAccountGroupsData()
    }
    if (!testModelDefaults.value) {
      loadTestModelDefaults()
    }
  }
)

watch(activeOperation, () => {
  if (!running.value) {
    executionRows.value = []
    hasFinishedRun.value = false
    wasStopped.value = false
  }
})

onUnmounted(() => {
  for (const controller of activeAbortControllers) {
    controller.abort()
  }
  activeAbortControllers.clear()
})
</script>
