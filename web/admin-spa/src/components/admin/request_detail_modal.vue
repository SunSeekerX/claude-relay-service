<template>
  <ModalTransition>
    <div
      v-if="show"
      class="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/40 p-2 sm:p-3"
      @click.self="emitClose"
    >
      <div
        class="modal-content my-auto flex w-full flex-col overflow-hidden bg-white shadow-xl dark:bg-gray-900"
        :class="
          isMobileViewport
            ? 'min-h-[100dvh] max-w-none'
            : 'h-[min(88dvh,860px)] max-w-3xl rounded-xl'
        "
      >
        <!-- 顶栏 -->
        <div
          class="flex shrink-0 items-center gap-2 border-b border-gray-200 px-3 py-2 dark:border-gray-700"
        >
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <h3 class="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                {{ detail?.model || (loading ? '加载中...' : '请求详情') }}
              </h3>
              <span
                v-if="detail"
                class="rounded px-1.5 py-0.5 text-sm font-semibold text-white"
                :class="statusClass(detail.statusCode)"
              >
                {{ detail.statusCode || 200 }}
              </span>
              <span
                v-if="detail && Number(detail.statusCode) >= 400"
                class="text-sm font-medium text-red-600 dark:text-red-400"
              >
                失败
              </span>
              <span
                v-else-if="detail"
                class="text-sm font-medium text-green-600 dark:text-green-400"
              >
                成功
              </span>
              <span v-if="detail" class="text-sm text-gray-500 dark:text-gray-400">
                {{ formatDuration(detail.durationMs) }}
                <template v-if="detail.firstTokenMs != null">
                  · 首字 {{ formatDuration(detail.firstTokenMs) }}
                </template>
                · {{ detail.stream ? '流式' : '非流式' }}
              </span>
            </div>
            <p class="mt-0.5 truncate text-sm text-gray-500 dark:text-gray-400">
              {{ requestId || '-' }}
              <template v-if="detail?.upstreamRequestId">
                · 上游 {{ detail.upstreamRequestId }}
              </template>
              <template v-if="detail?.timestamp"> · {{ formatDate(detail.timestamp) }} </template>
            </p>
          </div>
          <button
            aria-label="关闭"
            class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 hover:text-gray-800 dark:text-gray-300 dark:hover:bg-gray-800 dark:hover:text-gray-100"
            type="button"
            @click="emitClose"
          >
            <i class="i-lucide-x text-base" />
          </button>
        </div>

        <!-- 内容 -->
        <div class="min-h-0 flex-1 overflow-y-auto px-3 py-2" :class="{ 'opacity-60': loading }">
          <div
            v-if="loading && !detail"
            class="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 text-sm text-gray-500 dark:text-gray-400"
          >
            <div class="loading-spinner" />
            <span>正在加载请求详情...</span>
          </div>

          <div
            v-else-if="!loading && !detail"
            class="py-8 text-center text-sm text-gray-500 dark:text-gray-400"
          >
            未找到该请求详情
          </div>

          <template v-else-if="detail">
            <!-- 概要键值 -->
            <dl class="divide-y divide-gray-100 text-sm dark:divide-gray-800">
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">接口</dt>
                <dd class="min-w-0 break-all text-gray-900 dark:text-gray-100">
                  <span class="font-medium">{{ detail.method || 'POST' }}</span>
                  {{ detail.endpoint || '-' }}
                </dd>
              </div>
              <div
                v-if="detail.upstreamRequestId"
                class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]"
              >
                <dt class="text-gray-500 dark:text-gray-400">上游ID</dt>
                <dd
                  class="min-w-0 cursor-pointer break-all text-gray-900 hover:text-blue-600 dark:text-gray-100 dark:hover:text-blue-400"
                  title="点击复制上游请求标识"
                  @click="copyText(detail.upstreamRequestId, '已复制上游ID')"
                >
                  {{ detail.upstreamRequestId }}
                </dd>
              </div>
              <div
                v-if="detail.errorMessage || detail.errorCode || Number(detail.statusCode) >= 400"
                class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]"
              >
                <dt class="text-gray-500 dark:text-gray-400">错误</dt>
                <dd class="min-w-0 break-words text-red-600 dark:text-red-400">
                  <span
                    v-if="detail.errorCode"
                    class="mr-1 rounded bg-red-100 px-1.5 py-0.5 text-sm font-medium text-red-700 dark:bg-red-900/40 dark:text-red-300"
                    >{{ detail.errorCode }}</span
                  >
                  {{ detail.errorMessage || '请求失败' }}
                </dd>
              </div>
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">API Key</dt>
                <dd class="min-w-0 text-gray-900 dark:text-gray-100">
                  <span class="font-medium">{{ detail.apiKeyName || detail.apiKeyId || '-' }}</span>
                  <span
                    v-if="detail.apiKeyId && detail.apiKeyName"
                    class="ml-1 break-all text-gray-500 dark:text-gray-400"
                    >{{ detail.apiKeyId }}</span
                  >
                </dd>
              </div>
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">账户</dt>
                <dd class="min-w-0 text-gray-900 dark:text-gray-100">
                  <span class="font-medium">{{
                    detail.accountName || detail.accountId || '-'
                  }}</span>
                  <span class="ml-1 text-gray-500 dark:text-gray-400">
                    {{ detail.accountTypeName || detail.accountType || '' }}
                  </span>
                </dd>
              </div>
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">上下文</dt>
                <dd class="text-gray-900 dark:text-gray-100">
                  {{ detail.isLongContextRequest ? '长上下文' : '标准' }}
                  <span class="mx-1 text-gray-300 dark:text-gray-600">·</span>
                  缓存命中
                  <span class="font-medium text-cyan-600 dark:text-cyan-400">
                    {{ formatPercent(detail.cacheHitRate) }}
                  </span>
                </dd>
              </div>
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">耗时</dt>
                <dd class="text-gray-900 dark:text-gray-100">
                  <span class="font-medium">{{ formatDuration(detail.durationMs) }}</span>
                  <template v-if="detail.firstTokenMs != null">
                    <span class="mx-1 text-gray-300 dark:text-gray-600">·</span>
                    首字
                    <span class="font-medium">{{ formatDuration(detail.firstTokenMs) }}</span>
                  </template>
                  <span class="ml-1 text-gray-500 dark:text-gray-400">
                    {{ detail.stream ? '流式' : '非流式' }}
                  </span>
                </dd>
              </div>
              <div
                v-for="field in timingFields"
                :key="field.key"
                class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]"
              >
                <dt class="text-gray-500 dark:text-gray-400" :title="field.description">
                  {{ field.label }}
                </dt>
                <dd class="text-gray-900 dark:text-gray-100">
                  {{ formatTiming(detail.timings?.[field.key]) }}
                </dd>
              </div>
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">上游尝试</dt>
                <dd class="text-gray-900 dark:text-gray-100">
                  {{ detail.timings?.upstreamAttempts ?? '-' }}
                </dd>
              </div>
              <div class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]">
                <dt class="text-gray-500 dark:text-gray-400">推理</dt>
                <dd class="text-gray-900 dark:text-gray-100">
                  <span class="font-medium">{{ formatReasoning(detail.reasoningDisplay) }}</span>
                  <span
                    v-if="detail.reasoningSource"
                    class="ml-1 text-gray-500 dark:text-gray-400"
                    :title="detail.reasoningSource"
                    >· {{ formatReasoningSource(detail.reasoningSource) }}</span
                  >
                </dd>
              </div>
              <div
                v-if="formatServiceTier(detail.serviceTier)"
                class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]"
              >
                <dt class="text-gray-500 dark:text-gray-400">档位</dt>
                <dd class="text-gray-900 dark:text-gray-100">
                  <span
                    class="inline-flex rounded-full px-2 py-0.5 text-sm font-medium"
                    :class="serviceTierClass(detail.serviceTier)"
                  >
                    {{ formatServiceTier(detail.serviceTier) }}
                  </span>
                  <span
                    v-if="showRawServiceTier"
                    class="ml-1 text-gray-500 dark:text-gray-400"
                    >{{ detail.serviceTier }}</span
                  >
                </dd>
              </div>
              <div
                v-if="protocolBridgeLabel || inferredBridgeLabel || detail.tokenCountEstimate"
                class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]"
              >
                <dt class="text-gray-500 dark:text-gray-400">协议</dt>
                <dd class="flex flex-wrap items-center gap-2 text-gray-900 dark:text-gray-100">
                  <span
                    v-if="protocolBridgeLabel || inferredBridgeLabel"
                    class="rounded-full bg-indigo-100 px-2 py-0.5 text-sm font-medium text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300"
                  >
                    桥接 {{ protocolBridgeLabel || inferredBridgeLabel }}
                  </span>
                  <span
                    v-if="detail.tokenCountEstimate"
                    class="rounded-full bg-amber-100 px-2 py-0.5 text-sm font-medium text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
                    :title="detail.tokenCountEstimateMethod || 'char_heuristic'"
                  >
                    Token 估算
                  </span>
                </dd>
              </div>
              <div
                v-if="detail.videoTaskId"
                class="grid grid-cols-[5.5rem_1fr] gap-x-2 py-1.5 sm:grid-cols-[6rem_1fr]"
              >
                <dt class="text-gray-500 dark:text-gray-400">视频任务</dt>
                <dd>
                  <button
                    class="font-mono text-sm text-blue-600 hover:underline dark:text-blue-400"
                    type="button"
                    @click="goVideoTasks"
                  >
                    {{ detail.videoTaskId }} · 查看任务
                  </button>
                </dd>
              </div>
            </dl>

            <!-- Token / 费用表 -->
            <div
              class="mt-2 overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700"
            >
              <table class="w-full text-sm">
                <thead
                  class="bg-gray-50 text-left text-gray-500 dark:bg-gray-800/80 dark:text-gray-400"
                >
                  <tr>
                    <th class="px-2.5 py-1.5 font-medium">项目</th>
                    <th class="px-2.5 py-1.5 text-right font-medium">Token</th>
                    <th class="px-2.5 py-1.5 text-right font-medium">费用</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
                  <tr>
                    <td class="px-2.5 py-1.5 text-gray-600 dark:text-gray-300">输入</td>
                    <td
                      class="px-2.5 py-1.5 text-right font-medium text-blue-600 dark:text-blue-400"
                    >
                      {{ formatNumber(detail.inputTokens) }}
                    </td>
                    <td class="px-2.5 py-1.5 text-right text-gray-900 dark:text-gray-100">
                      {{ formatCost(costBreakdown.input) }}
                    </td>
                  </tr>
                  <tr>
                    <td class="px-2.5 py-1.5 text-gray-600 dark:text-gray-300">输出</td>
                    <td
                      class="px-2.5 py-1.5 text-right font-medium text-green-600 dark:text-green-400"
                    >
                      {{ formatNumber(detail.outputTokens) }}
                    </td>
                    <td class="px-2.5 py-1.5 text-right text-gray-900 dark:text-gray-100">
                      {{ formatCost(costBreakdown.output) }}
                    </td>
                  </tr>
                  <tr>
                    <td class="px-2.5 py-1.5 text-gray-600 dark:text-gray-300">缓存读取</td>
                    <td
                      class="px-2.5 py-1.5 text-right font-medium text-cyan-600 dark:text-cyan-400"
                    >
                      {{ formatNumber(detail.cacheReadTokens) }}
                    </td>
                    <td class="px-2.5 py-1.5 text-right text-gray-900 dark:text-gray-100">
                      {{ formatCost(costBreakdown.cacheRead) }}
                    </td>
                  </tr>
                  <tr>
                    <td class="px-2.5 py-1.5 text-gray-600 dark:text-gray-300">缓存创建</td>
                    <td
                      class="px-2.5 py-1.5 text-right font-medium text-purple-600 dark:text-purple-400"
                    >
                      {{
                        formatCacheCreate(detail.cacheCreateTokens, detail.cacheCreateNotApplicable)
                      }}
                      <p
                        v-if="detail.cacheWrite12hTokens != null"
                        class="text-sm text-gray-500 dark:text-gray-400"
                      >
                        30m {{ formatNumber(detail.cacheWrite30mTokens) }} / 12h
                        {{ formatNumber(detail.cacheWrite12hTokens) }}
                      </p>
                    </td>
                    <td class="px-2.5 py-1.5 text-right text-gray-900 dark:text-gray-100">
                      {{
                        formatCacheCreateCost(
                          costBreakdown.cacheCreate,
                          detail.cacheCreateNotApplicable
                        )
                      }}
                    </td>
                  </tr>
                  <tr v-if="detail.accountType === 'grok'">
                    <td class="px-2.5 py-1.5 text-gray-600 dark:text-gray-300">服务端工具</td>
                    <td class="px-2.5 py-1.5 text-right">{{ toolUsageSummary }}</td>
                    <td class="px-2.5 py-1.5 text-right">{{ formatCost(costBreakdown.tools) }}</td>
                  </tr>
                  <tr class="bg-gray-50/80 dark:bg-gray-800/40">
                    <td class="px-2.5 py-1.5 font-semibold text-gray-800 dark:text-gray-100">
                      合计
                      <span class="ml-1 font-normal text-gray-500 dark:text-gray-400">
                        {{ detail.costRecomputed ? '估算' : '真实' }}
                        <template v-if="detail.usedFallbackPricing"> · 回退价表</template>
                      </span>
                    </td>
                    <td
                      class="px-2.5 py-1.5 text-right font-semibold text-gray-900 dark:text-gray-100"
                    >
                      {{ formatNumber(detail.totalTokens) }}
                    </td>
                    <td
                      class="px-2.5 py-1.5 text-right font-semibold text-amber-600 dark:text-amber-400"
                    >
                      {{ formatCost(detail.cost) }}
                      <template v-if="showRealCostBeside">
                        <span class="ml-1 font-normal text-gray-500 dark:text-gray-400">
                          ({{ formatCost(detail.realCost) }})
                        </span>
                      </template>
                    </td>
                  </tr>
                </tbody>
              </table>
              <p
                v-if="detail.accountType === 'grok'"
                class="mt-2 text-sm text-gray-500 dark:text-gray-400"
              >
                价表成本 {{ formatCost(detail.baseCost ?? costBreakdown.total) }} · 客户扣费
                {{ formatCost(detail.cost) }} ·
                {{ detail.realCostSource === 'upstream' ? '官方实付' : '估算真实成本' }}
                {{ formatCost(detail.realCost) }}
              </p>
            </div>

            <div class="mt-2 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <p class="text-sm font-medium text-gray-700 dark:text-gray-200">本次计费依据</p>
              <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                保存上游用量与本次单价，不包含请求或响应正文。
              </p>
              <template v-if="detail.billingAudit">
                <div
                  v-if="billingAuditSummary.length > 0"
                  class="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 rounded-lg bg-gray-50 px-3 py-2 text-sm dark:bg-gray-800/60 sm:grid-cols-2"
                >
                  <div
                    v-for="item in billingAuditSummary"
                    :key="item.label"
                    class="flex items-center justify-between gap-2"
                  >
                    <span class="text-gray-500 dark:text-gray-400">{{ item.label }}</span>
                    <span class="truncate font-mono text-gray-900 dark:text-gray-100">{{
                      item.value
                    }}</span>
                  </div>
                </div>
                <details class="mt-2">
                  <summary
                    class="cursor-pointer select-none text-sm text-blue-600 hover:underline dark:text-blue-400"
                  >
                    展开原始计费 JSON
                  </summary>
                  <pre
                    class="mt-2 max-h-[35vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-900 p-2.5 text-sm text-slate-200"
                    >{{ JSON.stringify(detail.billingAudit, null, 2) }}</pre
                  >
                </details>
              </template>
              <p v-else class="mt-2 text-sm text-gray-500 dark:text-gray-400">
                此记录未保存计费依据。
              </p>
            </div>

            <!-- Request Body -->
            <div class="mt-2">
              <div class="mb-1 flex items-center justify-between gap-2">
                <p class="text-sm font-medium text-gray-700 dark:text-gray-200">
                  完整 Request Body
                  <span class="ml-1 text-sm font-normal text-gray-500 dark:text-gray-400"
                    >敏感字段已脱敏</span
                  >
                </p>
                <button
                  v-if="hasRequestBodySnapshot"
                  class="rounded border border-gray-200 px-1.5 py-0.5 text-sm text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  type="button"
                  @click="copySnapshot"
                >
                  复制
                </button>
              </div>
              <div
                v-if="hasRequestBodySnapshot"
                class="max-h-[40vh] overflow-auto rounded-lg bg-slate-900 p-2.5"
              >
                <pre
                  class="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-200"
                  >{{ formattedSnapshot }}</pre>
              </div>
              <p
                v-else-if="!bodyPreviewEnabled"
                class="rounded-lg border border-dashed border-amber-300 bg-amber-50/70 px-2.5 py-2 text-sm text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300"
              >
                请求体预览已关闭，仅保留摘要字段。
              </p>
              <p
                v-else
                class="rounded-lg border border-dashed border-gray-300 px-2.5 py-2 text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400"
              >
                未保存请求体快照
              </p>
            </div>
            <div class="mt-2">
              <div class="mb-1 flex items-center justify-between gap-2">
                <p class="text-sm font-medium text-gray-700 dark:text-gray-200">
                  完整 Response Body
                  <span class="ml-1 text-sm font-normal text-gray-500 dark:text-gray-400"
                    >敏感字段已脱敏</span
                  >
                </p>
                <button
                  v-if="detail.responseBodySnapshot"
                  class="rounded border border-gray-200 px-1.5 py-0.5 text-sm text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
                  type="button"
                  @click="copyResponseSnapshot"
                >
                  复制
                </button>
              </div>
              <pre
                v-if="detail.responseBodySnapshot"
                class="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-900 p-2.5 text-sm leading-relaxed text-slate-200"
                >{{ formattedResponseSnapshot }}</pre>
              <p
                v-else
                class="rounded-lg border border-dashed border-gray-300 px-2.5 py-2 text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400"
              >
                未保存响应体快照
              </p>
            </div>
          </template>
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import ModalTransition from '@/components/common/modal_transition.vue'
import { getRequestDetailApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { registerModalEscape } from '@/libs/modal_escape'
import { showToast, formatNumber, copyText } from '@/libs/tools'
import { formatLocalDateTime } from '@/libs/time'

const props = defineProps({
  show: {
    type: Boolean,
    default: false
  },
  requestId: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['close'])
const router = useRouter()

const loading = ref(false)
const timingFields = [
  { key: 'authenticationMs', label: '鉴权与限流', description: 'API Key 鉴权、额度及并发检查' },
  { key: 'schedulingMs', label: '账户调度', description: '本请求所有已观测账户选择的累计耗时' },
  {
    key: 'localPreparationMs',
    label: '本地准备',
    description: '最后一次调度结束至上游发送，含排队和请求准备'
  },
  { key: 'upstreamHeadersMs', label: '上游响应头', description: '最近一次上游发送至收到响应头' },
  {
    key: 'firstContentWaitMs',
    label: '头后首正文',
    description: '收到上游响应头至首次正文写出，含解析和背压等待'
  },
  {
    key: 'upstreamResponseMs',
    label: '上游响应',
    description: '非流式最近一次发送至完整响应接收；不能当成响应头等待'
  }
]
const detail = ref(null)
const bodyPreviewEnabled = ref(false)
const isMobileViewport = ref(false)
const toolUsageSummary = computed(() => {
  const labels = {
    web_search_calls: '网页搜索',
    x_posts_fetched: 'X 帖子',
    x_users_fetched: 'X 用户资料',
    code_interpreter_calls: '代码执行',
    file_search_calls: '集合搜索',
    document_search_calls: '附件搜索'
  }
  return (
    Object.entries(detail.value?.toolUsage || {})
      .map(([unit, count]) => `${labels[unit] || unit} ${formatNumber(count)}`)
      .join('，') || '0'
  )
})

const costBreakdown = computed(() => {
  const breakdown = detail.value?.costBreakdown ?? detail.value?.realCostBreakdown ?? {}
  return {
    input: breakdown.input || 0,
    output: breakdown.output || 0,
    cacheCreate: breakdown.cacheCreate || breakdown.cacheWrite || 0,
    cacheRead: breakdown.cacheRead || 0,
    tools: breakdown.tools ?? 0,
    total:
      breakdown.total ?? detail.value?.baseCost ?? detail.value?.realCost ?? detail.value?.cost ?? 0
  }
})

// 计费与真实成本数值不同时，合计列旁再标真实成本
const showRealCostBeside = computed(() => {
  if (!detail.value) return false
  const billed = Number(detail.value.cost || 0)
  const real = Number(detail.value.realCost || 0)
  return Number.isFinite(billed) && Number.isFinite(real) && Math.abs(billed - real) > 1e-9
})

// 后端写入的跨协议桥标记
const protocolBridgeLabel = computed(() => {
  const value = detail.value?.protocolBridge
  return typeof value === 'string' && value.trim() ? value.trim() : ''
})

// 无显式标记时：/v1/messages 打到 openai/grok 账户则推断为桥接
const inferredBridgeLabel = computed(() => {
  if (protocolBridgeLabel.value) return ''
  const endpoint = String(detail.value?.endpoint || '')
  const accountType = String(detail.value?.accountType || '').toLowerCase()
  if (!endpoint.includes('/v1/messages') && !endpoint.endsWith('/messages')) {
    return ''
  }
  if (accountType === 'openai' || accountType === 'openai-responses') {
    return 'claude-messages→openai'
  }
  if (accountType === 'grok') {
    return 'claude-messages→grok'
  }
  return ''
})

const previewSuffixPattern = /\.\.\.\[\d+ chars\]$/

const tryFormatJsonString = (value) => {
  if (typeof value !== 'string') {
    return null
  }

  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch (_error) {
    return null
  }
}

const formatJsonLikeText = (value) => {
  if (typeof value !== 'string') {
    return ''
  }

  const suffix = value.match(previewSuffixPattern)?.[0] || ''
  const source = suffix ? value.slice(0, -suffix.length) : value
  let formatted = ''
  let indent = 0
  let inString = false
  let escaping = false

  const appendIndent = () => {
    formatted += '  '.repeat(Math.max(0, indent))
  }

  for (const char of source) {
    if (escaping) {
      formatted += char
      escaping = false
      continue
    }

    if (char === '\\') {
      formatted += char
      escaping = inString
      continue
    }

    if (char === '"') {
      inString = !inString
      formatted += char
      continue
    }

    if (inString) {
      formatted += char
      continue
    }

    if (char === '{' || char === '[') {
      formatted += `${char}\n`
      indent += 1
      appendIndent()
      continue
    }

    if (char === '}' || char === ']') {
      formatted = formatted.replace(/[ \t]+$/g, '')
      formatted = formatted.replace(/\n?$/, '\n')
      indent = Math.max(0, indent - 1)
      appendIndent()
      formatted += char
      continue
    }

    if (char === ',') {
      formatted += ',\n'
      appendIndent()
      continue
    }

    if (char === ':') {
      formatted += ': '
      continue
    }

    formatted += char
  }

  const trimmed = formatted.trim()
  if (!trimmed) {
    return suffix
  }

  return suffix ? `${trimmed}\n${suffix}` : trimmed
}

const extractSnapshotDisplaySource = (snapshot) => {
  if (!snapshot) {
    return ''
  }

  if (
    typeof snapshot === 'object' &&
    !Array.isArray(snapshot) &&
    typeof snapshot.preview === 'string'
  ) {
    return snapshot.preview
  }

  return snapshot
}

const hasRequestBodySnapshot = computed(() => Boolean(detail.value?.requestBodySnapshot))

const formattedSnapshot = computed(() => {
  if (!detail.value?.requestBodySnapshot) {
    return ''
  }

  const snapshotSource = extractSnapshotDisplaySource(detail.value.requestBodySnapshot)

  if (typeof snapshotSource === 'string') {
    return tryFormatJsonString(snapshotSource) || formatJsonLikeText(snapshotSource)
  }

  return JSON.stringify(snapshotSource, null, 2)
})

const formattedResponseSnapshot = computed(() => {
  const snapshot = detail.value?.responseBodySnapshot
  if (!snapshot) return ''
  const source = extractSnapshotDisplaySource(snapshot)
  if (typeof source === 'string') return tryFormatJsonString(source) || formatJsonLikeText(source)
  return JSON.stringify(source, null, 2)
})

const emitClose = () => emit('close')

const goVideoTasks = () => {
  emitClose()
  router.push('/grok-video-tasks')
}

const billingAuditSummary = computed(() => {
  const audit = detail.value?.billingAudit
  if (!audit || typeof audit !== 'object') return []
  const rows = []
  if (audit.model || audit.pricingModel) {
    rows.push({ label: '计费模型', value: audit.pricingModel || audit.model })
  }
  if (audit.pricingSource || audit.source) {
    const source = audit.pricingSource || audit.source
    const label = {
      'official-ultrafast': 'Ultrafast 官方兜底价',
      'mixed-ultrafast': 'Ultrafast 配置价与官方兜底价',
      'ultrafast-unpriced': 'Ultrafast 缺价，未扣款，待人工核实'
    }
    rows.push({ label: '价表来源', value: label[source] ?? source })
  }
  if (audit.multiplier != null) {
    rows.push({ label: '计费倍率', value: `${audit.multiplier}x` })
  }
  if (audit.serviceTier) {
    rows.push({ label: '服务档位', value: formatServiceTier(audit.serviceTier) || audit.serviceTier })
  }
  if (audit.baseCost != null) {
    rows.push({ label: '基础价表费用', value: formatCost(audit.baseCost) })
  }
  if (audit.billedCost != null || audit.cost != null) {
    rows.push({ label: '客户扣费', value: formatCost(audit.billedCost ?? audit.cost) })
  }
  if (audit.realCost != null) {
    rows.push({ label: '上游实付/成本', value: formatCost(audit.realCost) })
  }
  if (audit.currency) {
    rows.push({ label: '币种', value: audit.currency })
  }
  return rows
})

const showRawServiceTier = computed(() => {
  const raw = detail.value?.serviceTier
  if (typeof raw !== 'string' || !raw.trim()) return false
  const formatted = formatServiceTier(raw)
  return formatted && formatted.toLowerCase() !== raw.trim().toLowerCase()
})

const REASONING_SOURCE_LABELS = {
  request: '请求参数',
  body: '请求体',
  header: '请求头',
  model: '模型默认',
  response: '上游响应',
  usage: '用量字段',
  inferred: '自动推断',
  default: '默认配置'
}

const formatReasoningSource = (source) =>
  REASONING_SOURCE_LABELS[String(source || '').trim().toLowerCase()] || source

const fetchDetail = async () => {
  if (!props.show || !props.requestId) {
    return
  }

  const targetRequestId = props.requestId

  loading.value = true
  detail.value = null
  try {
    const response = await getRequestDetailApi(targetRequestId)
    if (targetRequestId !== props.requestId || !props.show) return
    if (!isOk(response)) {
      showToast(msgOf(response, '加载请求详情失败'), 'error')
      return
    }
    bodyPreviewEnabled.value = response.data?.bodyPreviewEnabled === true
    detail.value = response.data?.record || null
  } catch (error) {
    if (targetRequestId !== props.requestId || !props.show) return
    detail.value = null
    bodyPreviewEnabled.value = false
    showToast(`加载请求详情失败：${error.message || '未知错误'}`, 'error')
  } finally {
    if (targetRequestId === props.requestId) {
      loading.value = false
    }
  }
}

const copySnapshot = async () => {
  if (!formattedSnapshot.value) {
    showToast('没有可复制的快照', 'info')
    return
  }
  await copyText(formattedSnapshot.value, '已复制请求快照')
}

const copyResponseSnapshot = async () => {
  if (!formattedResponseSnapshot.value) {
    showToast('没有可复制的响应快照', 'info')
    return
  }
  await copyText(formattedResponseSnapshot.value, '已复制响应快照')
}

const formatDate = (value) => formatLocalDateTime(value) || '-'
const formatDuration = (value) => `${Number(value || 0)}ms`
const formatTiming = (value) =>
  value === null || value === undefined ? '-' : formatDuration(value)
const formatPercent = (value) => `${Number(value || 0).toFixed(2)}%`
const formatCacheCreate = (value, notApplicable = false) =>
  notApplicable ? '-' : formatNumber(value)
const formatReasoning = (value) => value || '-'
// OpenAI service_tier：fast/priority 同溢价档，ultrafast/flex 单独标
const formatServiceTier = (tier) => {
  if (typeof tier !== 'string' || !tier.trim()) return ''
  const normalized = tier.trim().toLowerCase()
  if (normalized === 'fast' || normalized === 'priority') return 'Fast'
  if (normalized === 'ultrafast') return 'Ultrafast'
  if (normalized === 'flex') return 'Flex'
  if (normalized === 'default' || normalized === 'auto') return 'Default'
  return tier
}
const serviceTierClass = (tier) => {
  const normalized = typeof tier === 'string' ? tier.trim().toLowerCase() : ''
  if (normalized === 'fast' || normalized === 'priority' || normalized === 'ultrafast') {
    return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
  }
  if (normalized === 'flex') {
    return 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300'
  }
  return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'
}
const formatCost = (value) => {
  const num = Number(value || 0)
  if (num >= 1) return `$${num.toFixed(2)}`
  if (num >= 0.001) return `$${num.toFixed(4)}`
  return `$${num.toFixed(6)}`
}
const formatCacheCreateCost = (value, notApplicable = false) =>
  notApplicable ? '-' : formatCost(value)

const statusClass = (statusCode) => {
  if (statusCode >= 500) return 'bg-red-600'
  if (statusCode >= 400) return 'bg-amber-500'
  return 'bg-green-600'
}

const syncViewportState = () => {
  if (typeof window === 'undefined') {
    return
  }
  isMobileViewport.value = window.innerWidth < 768
}

watch(
  () => [props.show, props.requestId],
  () => {
    fetchDetail()
  },
  { immediate: true }
)

let releaseEsc = null
watch(
  () => props.show,
  (visible) => {
    if (visible) {
      if (!releaseEsc) releaseEsc = registerModalEscape(emitClose)
    } else {
      if (releaseEsc) {
        releaseEsc()
        releaseEsc = null
      }
      detail.value = null
      bodyPreviewEnabled.value = false
    }
  },
  { immediate: true }
)

onMounted(() => {
  syncViewportState()
  window.addEventListener('resize', syncViewportState)
})

onBeforeUnmount(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
  window.removeEventListener('resize', syncViewportState)
})
</script>
