<template>
  <div class="data-backup-section max-w-5xl space-y-4 text-sm">
    <!-- 卡片 1：业务数据概览 -->
    <section class="backup-card">
      <header class="backup-card__head">
        <div class="min-w-0">
          <h3 class="backup-card__title">业务数据概览</h3>
          <p class="backup-card__desc">
            统计各业务域可备份的条目数。导出会检查数据完整性；期间数据变化或读取失败时不生成备份。
          </p>
        </div>
        <div class="backup-card__actions">
          <span v-if="summary.generatedAt" class="text-sm tabular-nums text-gray-500 dark:text-gray-400">
            更新于 {{ formatDateTime(summary.generatedAt) }}
          </span>
          <button
            class="btn btn-secondary h-9 px-3 text-sm"
            :disabled="summaryLoading"
            type="button"
            @click="loadSummary"
          >
            <i :class="summaryLoading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
            刷新
          </button>
        </div>
      </header>

      <div class="backup-card__body">
        <div
          v-if="summaryError"
          class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
          role="alert"
        >
          <span>{{ summaryError }}</span>
          <button
            class="rounded-md border border-red-300 bg-white px-2.5 py-1 text-sm font-medium text-red-700 hover:bg-red-100 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200"
            type="button"
            @click="loadSummary"
          >
            重试
          </button>
        </div>

        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <div v-for="metric in summaryMetrics" :key="metric.key" class="backup-metric">
            <div class="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
              <i class="text-base" :class="[metric.icon, metric.tone]" />
              <span>{{ metric.label }}</span>
            </div>
            <div class="mt-1.5 text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">
              {{ summaryLoading && !summaryLoaded ? '...' : metric.value }}
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 卡片 2：一键备份下载 -->
    <section class="backup-card">
      <header class="backup-card__head">
        <div class="min-w-0">
          <h3 class="backup-card__title">一键备份下载</h3>
          <p class="backup-card__desc">
            下载结构化 JSON 业务快照，涵盖 API Keys、上游账户、分组、代理、额度卡、支付记录、Key 资金及消费账本及系统配置；所有导出均记入操作审计日志。
          </p>
        </div>
      </header>

      <div class="backup-card__body">
        <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <!-- 选项 1：脱敏备份 -->
          <article
            class="flex flex-col justify-between rounded-xl border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-700 dark:bg-gray-800/40"
          >
            <div>
              <div class="flex items-center justify-between gap-2">
                <h4 class="flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-gray-100">
                  <i class="i-lucide-shield-check text-emerald-600 dark:text-emerald-400" />
                  <span>导出脱敏备份（JSON）</span>
                </h4>
                <span
                  class="rounded-full bg-emerald-100 px-2.5 py-0.5 text-sm font-medium text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                >
                  推荐日常
                </span>
              </div>
              <p class="mt-2 leading-relaxed text-gray-600 dark:text-gray-300">
                一键下载结构化快照，自动移除或遮蔽 API Key 密钥、账户 OAuth Token、代理密码、支付渠道密钥、Webhook 令牌与未兑换卡密，适合日常核查、问题排查与配置留档。
              </p>
            </div>

            <div class="mt-4 pt-3 border-t border-gray-200/80 dark:border-gray-700/80">
              <button
                class="btn btn-primary inline-flex h-10 w-full items-center justify-center gap-2 text-sm font-medium"
                :disabled="exportingMode !== ''"
                type="button"
                @click="downloadBackup('sanitized')"
              >
                <i
                  :class="
                    exportingMode === 'sanitized'
                      ? 'i-lucide-loader-circle animate-spin'
                      : 'i-lucide-download'
                  "
                />
                <span>{{ exportingMode === 'sanitized' ? '正在生成脱敏备份...' : '一键下载脱敏备份' }}</span>
              </button>
            </div>
          </article>

          <!-- 选项 2：完整备份 -->
          <article
            class="flex flex-col justify-between rounded-xl border border-amber-200 bg-amber-50/40 p-4 dark:border-amber-800/60 dark:bg-amber-900/10"
          >
            <div>
              <div class="flex items-center justify-between gap-2">
                <h4 class="flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-gray-100">
                  <i class="i-lucide-lock text-amber-600 dark:text-amber-400" />
                  <span>导出完整备份（JSON）</span>
                </h4>
                <span
                  class="rounded-full bg-amber-100 px-2.5 py-0.5 text-sm font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                >
                  需密码确认
                </span>
              </div>
              <p class="mt-2 leading-relaxed text-gray-600 dark:text-gray-300">
                包含业务数据、资金及消费账本、额度历史与配置快照（敏感凭据保留存储形态）。下载后请离线加密妥善保管，严禁上传至公开仓库或非受控环境。
              </p>

              <div class="mt-3">
                <label
                  class="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
                  for="backup-current-password"
                >
                  当前管理员密码
                </label>
                <div class="relative">
                  <input
                    id="backup-current-password"
                    v-model="fullBackupPassword"
                    autocomplete="current-password"
                    class="form-input w-full pr-10 text-sm"
                    :disabled="exportingMode !== ''"
                    placeholder="输入当前管理员密码以确认导出"
                    :type="showPassword ? 'text' : 'password'"
                    @keyup.enter="downloadBackup('full')"
                  />
                  <button
                    :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                    class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                    :title="showPassword ? '隐藏密码' : '显示密码'"
                    type="button"
                    @click="showPassword = !showPassword"
                  >
                    <i :class="showPassword ? 'i-lucide-eye-off' : 'i-lucide-eye'" />
                  </button>
                </div>
                <p v-if="fullBackupError" class="mt-1.5 text-sm text-red-600 dark:text-red-400" role="alert">
                  {{ fullBackupError }}
                </p>
              </div>
            </div>

            <div class="mt-4 pt-3 border-t border-amber-200/70 dark:border-amber-800/50">
              <button
                class="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50"
                :disabled="exportingMode !== '' || !fullBackupPassword.trim()"
                type="button"
                @click="downloadBackup('full')"
              >
                <i
                  :class="
                    exportingMode === 'full'
                      ? 'i-lucide-loader-circle animate-spin'
                      : 'i-lucide-file-down'
                  "
                />
                <span>{{ exportingMode === 'full' ? '正在校验并导出...' : '密码确认并下载完整备份' }}</span>
              </button>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 卡片 3：恢复说明（CLI） -->
    <section class="backup-card">
      <header class="backup-card__head">
        <div class="min-w-0">
          <h3 class="backup-card__title">数据恢复说明（仅支持服务器 CLI）</h3>
          <p class="backup-card__desc">
            为防止网页端误操作覆盖线上 Redis 数据，后台不提供在线恢复/导入功能；数据恢复与跨实例迁移统一通过服务器 CLI 执行。
          </p>
        </div>
      </header>

      <div class="backup-card__body space-y-3">
        <div
          class="flex items-start gap-2.5 rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-sm text-blue-800 dark:border-blue-800/60 dark:bg-blue-900/20 dark:text-blue-200"
        >
          <i class="i-lucide-terminal mt-0.5 shrink-0 text-base" />
          <p class="leading-relaxed">
            执行恢复前请先停止中转服务，并确认冲突策略（<code class="font-mono">--skip-conflicts</code> 或 <code class="font-mono">--force</code>），并核对目标环境的 <code class="font-mono">ENCRYPTION_KEY</code> 与导出环境一致（跨密钥迁移请使用增强导出工具）。用户资料、角色及启停状态一并恢复，被恢复用户须重新登录；用户名冲突或缺少 Key 所属用户资料时拒绝恢复。恢复会先预检，写入错误时立即停止并报告已完成项；修复后可在停机状态使用同一完整备份和 --force 重跑。
          </p>
        </div>

        <div class="space-y-2">
          <div
            v-for="cmd in cliCommands"
            :key="cmd.command"
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3.5 py-2.5 dark:border-gray-700 dark:bg-gray-800/60"
          >
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-gray-800 dark:text-gray-200">{{ cmd.label }}</div>
              <code class="mt-0.5 block break-all font-mono text-sm text-gray-600 dark:text-gray-300">
                {{ cmd.command }}
              </code>
            </div>
            <button
              class="btn btn-secondary h-8 shrink-0 px-3 text-sm"
              type="button"
              @click="copyText(cmd.command, `已复制「${cmd.label}」命令`)"
            >
              <i class="i-lucide-copy mr-1" />复制
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { exportAdminBackupApi, getAdminBackupSummaryApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { copyText, formatDateTime, showToast } from '@/libs/tools'

const controller = new AbortController()
const summaryLoading = ref(false)
const summaryLoaded = ref(false)
const summaryError = ref('')
const exportingMode = ref('')
const fullBackupPassword = ref('')
const fullBackupError = ref('')
const showPassword = ref(false)

const summary = reactive({
  apiKeys: 0,
  users: 0,
  accounts: 0,
  accountGroups: 0,
  proxyConfigs: 0,
  proxyGroups: 0,
  quotaCards: 0,
  redemptions: 0,
  paymentOrders: 0,
  paymentPlans: 0,
  paymentProviders: 0,
  prepaidLedgers: 0,
  changeHistoryCount: 0,
  systemConfigs: 0,
  generatedAt: ''
})

const summaryMetrics = computed(() => [
  { key: 'users', label: '用户档案', value: summary.users, icon: 'i-lucide-user-round', tone: 'text-slate-500' },
  { key: 'apiKeys', label: 'API Keys', value: summary.apiKeys, icon: 'i-lucide-key-round', tone: 'text-blue-500' },
  { key: 'accounts', label: '上游账户', value: summary.accounts, icon: 'i-lucide-users', tone: 'text-indigo-500' },
  { key: 'accountGroups', label: '账户分组', value: summary.accountGroups, icon: 'i-lucide-folder-tree', tone: 'text-violet-500' },
  { key: 'proxyConfigs', label: '代理节点', value: summary.proxyConfigs, icon: 'i-lucide-network', tone: 'text-teal-500' },
  { key: 'quotaCards', label: '额度卡', value: summary.quotaCards, icon: 'i-lucide-ticket', tone: 'text-emerald-500' },
  { key: 'redemptions', label: '兑换记录', value: summary.redemptions, icon: 'i-lucide-receipt', tone: 'text-green-500' },
  { key: 'paymentOrders', label: '支付订单', value: summary.paymentOrders, icon: 'i-lucide-credit-card', tone: 'text-amber-500' },
  { key: 'paymentPlans', label: '充值商品', value: summary.paymentPlans, icon: 'i-lucide-box', tone: 'text-orange-500' },
  { key: 'paymentProviders', label: '支付渠道', value: summary.paymentProviders, icon: 'i-lucide-plug', tone: 'text-cyan-500' },
  { key: 'prepaidLedgers', label: 'Key 计费账本', value: summary.prepaidLedgers, icon: 'i-lucide-wallet', tone: 'text-rose-500' },
  { key: 'changeHistoryCount', label: '额度变更流水', value: summary.changeHistoryCount, icon: 'i-lucide-history', tone: 'text-purple-500' },
  { key: 'systemConfigs', label: '系统配置项', value: summary.systemConfigs, icon: 'i-lucide-sliders-horizontal', tone: 'text-sky-500' }
])

const cliCommands = [
  {
    label: 'CLI 导入网页完整备份（跳过冲突，推荐）',
    command: 'pnpm run data:import -- --input=crs-backup-full.json --skip-conflicts'
  },
  {
    label: 'CLI 增强导入恢复（兼容网页备份及跨密钥/统计备份）',
    command: 'pnpm run data:import:enhanced -- --input=crs-backup-full.json --skip-conflicts'
  },
  { label: 'CLI 标准导出（支持 --sanitize 脱敏）', command: 'pnpm run data:export -- --output=backup.json' },
  {
    label: 'CLI 增强导出（含统计，支持跨密钥迁移）',
    command: 'pnpm run data:export:enhanced -- --output=backup-enhanced.json'
  }
]

const loadSummary = async () => {
  summaryLoading.value = true
  summaryError.value = ''
  try {
    const response = await getAdminBackupSummaryApi({ signal: controller.signal })
    if (controller.signal.aborted) return
    if (!isOk(response)) {
      throw new Error(msgOf(response, '加载数据概览失败'))
    }
    const data = response.data || {}
    summary.apiKeys = Number(data.apiKeys) || 0
    summary.users = Number(data.users) || 0
    summary.accounts = Number(data.accounts) || 0
    summary.accountGroups = Number(data.accountGroups) || 0
    summary.proxyConfigs = Number(data.proxyConfigs) || 0
    summary.proxyGroups = Number(data.proxyGroups) || 0
    summary.quotaCards = Number(data.quotaCards) || 0
    summary.redemptions = Number(data.redemptions) || 0
    summary.paymentOrders = Number(data.paymentOrders) || 0
    summary.paymentPlans = Number(data.paymentPlans) || 0
    summary.paymentProviders = Number(data.paymentProviders) || 0
    summary.prepaidLedgers = Number(data.prepaidLedgers) || 0
    summary.changeHistoryCount = Number(data.changeHistoryCount) || 0
    summary.systemConfigs = Number(data.systemConfigs) || 0
    summary.generatedAt = data.generatedAt || ''
    summaryLoaded.value = true
  } catch (error) {
    if (controller.signal.aborted) return
    summaryError.value = error?.message || '加载数据概览失败'
  } finally {
    summaryLoading.value = false
  }
}

const filenameFromDisposition = (response, fallback) => {
  const disposition = response.headers.get('content-disposition') || ''
  const match = disposition.match(/filename="?([^"]+)"?/i)
  return match ? decodeURIComponent(match[1]) : fallback
}

const downloadBackup = async (mode) => {
  if (exportingMode.value) return
  fullBackupError.value = ''

  if (mode === 'full' && !fullBackupPassword.value.trim()) {
    fullBackupError.value = '请输入当前管理员密码'
    return
  }

  exportingMode.value = mode
  try {
    const payload =
      mode === 'full' ? { mode: 'full', currentPassword: fullBackupPassword.value } : { mode: 'sanitized' }
    const response = await exportAdminBackupApi(payload)
    if (!response || !response.ok) {
      const text = response ? await response.text().catch(() => '') : ''
      let message = text
      try {
        const parsed = JSON.parse(text)
        message = parsed.msg || parsed.message || parsed.error || text
      } catch {
        // 非 JSON 响应，保留原文本
      }
      const errText = message || '导出备份失败'
      if (mode === 'full') {
        fullBackupError.value = errText
      }
      showToast(errText, 'error')
      return
    }

    const blob = await response.blob()
    const filename = filenameFromDisposition(response, `crs-backup-${mode}.json`)
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)

    if (mode === 'full') {
      fullBackupPassword.value = ''
      showPassword.value = false
    }
    showToast(mode === 'full' ? '完整备份已开始下载' : '脱敏备份已开始下载', 'success')
  } catch (error) {
    const errText = error?.message || '导出备份失败'
    if (mode === 'full') {
      fullBackupError.value = errText
    }
    showToast(errText, 'error')
  } finally {
    exportingMode.value = ''
  }
}

onMounted(() => {
  loadSummary()
})

onBeforeUnmount(() => {
  controller.abort()
})
</script>

<style scoped>
.backup-card {
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.backup-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--divider-color);
  background: var(--surface-muted);
}
.backup-card__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}
.backup-card__desc {
  margin: 4px 0 0;
  font-size: 14px;
  color: var(--text-secondary);
}
.backup-card__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.backup-card__body {
  padding: 16px;
}
.backup-metric {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
}
</style>
