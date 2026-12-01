<template>
  <section class="su-panel flex min-w-0 flex-col gap-3 text-sm">
    <!-- 自动回滚警示条 -->
    <div v-if="status.lastRollback" class="su-banner su-banner--danger" role="alert">
      <div class="su-banner-main">
        <i class="i-lucide-triangle-alert su-banner-icon" />
        <div class="min-w-0">
          <p class="su-banner-title">
            版本 v{{ status.lastRollback.fromVersion }} 启动异常，已自动回滚至
            {{ status.lastRollback.toMode === 'image' ? '基础镜像' : '版本' }} v{{
              status.lastRollback.toVersion
            }}
          </p>
          <p class="su-banner-desc">
            {{ status.lastRollback.reason }} · {{ formatLocalDateTime(status.lastRollback.at) }}
          </p>
        </div>
      </div>
      <button
        class="btn btn-secondary su-btn-sm"
        :disabled="dismissingRollback || isBusy"
        type="button"
        @click="dismissRollback"
      >
        知道了
      </button>
    </div>

    <!-- 错误提示 -->
    <div v-if="error" class="su-banner su-banner--danger" role="alert">
      <div class="su-banner-main">
        <i class="i-lucide-circle-alert su-banner-icon" />
        <span>{{ error }}</span>
      </div>
    </div>

    <!-- 顶部概览卡片 -->
    <article class="su-card">
      <div class="su-card-head">
        <div class="su-title-group">
          <div class="su-title-row">
            <h3 class="su-title">系统版本与在线更新</h3>
            <span
              class="su-pill"
              :class="status.activeSource === 'runtime' ? 'su-pill--blue' : 'su-pill--neutral'"
            >
              {{ status.activeSource === 'runtime' ? '在线热更运行中' : '基础镜像运行中' }}
            </span>
            <span
              v-if="status.hasUpdate"
              class="su-pill su-pill--green"
            >
              发现新版本 v{{ status.latestVersion }}
            </span>
            <span v-else-if="loaded && !status.releaseCheckError" class="su-pill su-pill--neutral">
              已是最新版本
            </span>
            <span v-if="status.pending" class="su-pill su-pill--amber">
              稳定观察中（{{ status.stableWindowSeconds }}s 异常自动回滚）
            </span>
          </div>
          <p class="su-subtitle">
            从 GitHub Releases 下载并校验 SHA256 后在容器持久卷内热切换，支持崩溃自动回滚与历史版本切换。
          </p>
        </div>

        <div class="su-head-actions">
          <button
            class="btn btn-secondary su-btn"
            :disabled="loading || isBusy"
            type="button"
            @click="loadStatus(true)"
          >
            <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
            检查更新
          </button>
          <button
            v-if="status.hasUpdate && latestInstallableRelease"
            class="btn btn-primary su-btn"
            :disabled="!status.canSelfUpdate || isBusy"
            type="button"
            @click="openInstallConfirm(latestInstallableRelease)"
          >
            <i class="i-lucide-download" />
            更新到 v{{ latestInstallableRelease.version }}
          </button>
          <button
            v-if="status.activeSource === 'runtime'"
            class="btn btn-secondary su-btn"
            :disabled="!status.canSelfUpdate || isBusy"
            type="button"
            @click="confirmRestoreImage"
          >
            <i class="i-lucide-rotate-ccw" />
            恢复镜像版
          </button>
        </div>
      </div>

      <div class="su-kpi-grid">
        <div class="su-kpi">
          <span class="su-kpi-label">当前运行版本</span>
          <strong class="su-kpi-value font-mono">v{{ status.currentVersion || '...' }}</strong>
        </div>
        <div class="su-kpi">
          <span class="su-kpi-label">容器基础镜像</span>
          <strong class="su-kpi-text font-mono">v{{ status.imageVersion || '...' }}</strong>
        </div>
        <div class="su-kpi">
          <span class="su-kpi-label">运行环境</span>
          <span class="su-kpi-text font-mono">
            {{ status.platform || '-' }}/{{ status.arch || '-' }} · {{ status.nodeVersion || '-' }}
          </span>
        </div>
        <div class="su-kpi">
          <span class="su-kpi-label">在线更新状态</span>
          <span
            class="su-pill su-kpi-pill"
            :class="status.canSelfUpdate ? 'su-pill--green' : 'su-pill--amber'"
          >
            {{ status.canSelfUpdate ? '支持在线更新与回滚' : '仅支持手动更新' }}
          </span>
        </div>
      </div>

      <!-- 非热更环境降级提示 -->
      <div v-if="loaded && !status.canSelfUpdate" class="su-notice su-notice--amber">
        <div class="su-notice-text">
          <i class="i-lucide-circle-alert" />
          <span>{{ status.disabledReason }}</span>
        </div>
        <div class="su-cmd-box">
          <code>docker compose pull && docker compose up -d</code>
          <button
            class="su-link"
            type="button"
            @click="copyText('docker compose pull && docker compose up -d')"
          >
            <i class="i-lucide-copy" />复制命令
          </button>
        </div>
      </div>

      <!-- GitHub 查询失败降级提示 -->
      <div v-if="status.releaseCheckError" class="su-notice su-notice--amber">
        <div class="su-notice-text">
          <i class="i-lucide-triangle-alert" />
          <span>
            无法获取 GitHub Releases（{{ status.releaseCheckError }}）；本地已保留版本的秒级回滚仍可正常使用。
          </span>
        </div>
      </div>
    </article>

    <!-- 任务进度卡片 -->
    <article v-if="activeTaskCard" aria-live="polite" class="su-card su-task-card">
      <div class="su-task-head">
        <div class="su-task-title-row">
          <span class="su-pill" :class="taskTone(activeTaskCard.state)">
            {{ taskStateLabel(activeTaskCard.state) }}
          </span>
          <strong class="su-task-title">
            {{ taskActionLabel(activeTaskCard) }}
          </strong>
          <span class="su-muted">
            v{{ activeTaskCard.fromVersion }} -> v{{ activeTaskCard.targetVersion }}
          </span>
        </div>
        <span v-if="activeTaskCard.totalBytes" class="su-muted font-mono">
          {{ formatBytes(activeTaskCard.downloadedBytes || 0) }} /
          {{ formatBytes(activeTaskCard.totalBytes) }}
        </span>
      </div>

      <div class="su-steps">
        <span
          v-for="step in taskSteps"
          :key="step.key"
          class="su-step"
          :class="stepStateClass(step.key, activeTaskCard)"
        >
          {{ step.label }}
        </span>
      </div>

      <progress
        v-if="['running', 'restarting', 'reconnecting'].includes(activeTaskCard.state)"
        class="su-progress"
        max="100"
        :value="activeTaskCard.percent ?? 0"
      />

      <div class="su-task-foot">
        <p
          class="su-task-msg"
          :class="{ 'su-task-msg--error': activeTaskCard.state === 'failed' }"
        >
          {{ activeTaskCard.message }}
        </p>
        <button
          v-if="reconnectedReady"
          class="btn btn-primary su-btn-sm"
          type="button"
          @click="reloadNow"
        >
          立即刷新页面
        </button>
      </div>
    </article>

    <!-- 本地已缓存版本与秒级回滚 -->
    <article class="su-card">
      <div class="su-section-head">
        <div>
          <h4 class="su-section-title">本地版本与秒级回滚</h4>
          <p class="su-subtitle">
            保留当前版本与最近 {{ status.maxHistory }} 个历史版本，切换无需重新下载。
          </p>
        </div>
      </div>

      <div class="su-local-list">
        <!-- 基础镜像版本条目 -->
        <div class="su-local-row">
          <div class="su-local-main">
            <span class="su-ver font-mono">v{{ status.imageVersion || '...' }}</span>
            <span class="su-pill su-pill--neutral">基础镜像</span>
            <span v-if="status.activeSource === 'image'" class="su-pill su-pill--green">
              当前运行
            </span>
          </div>
          <div class="su-local-actions">
            <span class="su-muted">随 Docker 镜像内置</span>
            <button
              v-if="status.activeSource !== 'image'"
              class="su-link"
              :disabled="!status.canSelfUpdate || isBusy"
              type="button"
              @click="confirmRestoreImage"
            >
              切回镜像版
            </button>
          </div>
        </div>

        <!-- 本地已缓存热更版本 -->
        <div
          v-for="item in status.installedReleases"
          :key="item.version"
          class="su-local-row"
        >
          <div class="su-local-main">
            <span class="su-ver font-mono">v{{ item.version }}</span>
            <span v-if="item.isCurrent" class="su-pill su-pill--green">当前运行</span>
            <span v-else-if="item.isPrevious" class="su-pill su-pill--blue">上一版本</span>
            <span v-if="!item.valid" class="su-pill su-pill--red">文件不完整</span>
            <span v-if="item.sizeBytes" class="su-muted">{{ formatBytes(item.sizeBytes) }}</span>
            <span v-if="item.installedAt" class="su-muted">
              安装于 {{ formatLocalDateTime(item.installedAt) }}
            </span>
          </div>
          <div class="su-local-actions">
            <button
              v-if="!item.isCurrent && item.valid"
              class="su-link su-link--strong"
              :disabled="!status.canSelfUpdate || isBusy"
              type="button"
              @click="confirmLocalRollback(item)"
            >
              秒级回滚
            </button>
            <span v-else-if="item.isCurrent" class="su-muted">运行中</span>
          </div>
        </div>

        <p v-if="!status.installedReleases.length" class="su-empty-inline">
          尚未通过在线更新缓存热更版本；首次在线升级后将自动保留历史版本用于秒级回滚。
        </p>
      </div>
    </article>

    <!-- GitHub Releases 历史版本列表 -->
    <article class="su-card">
      <div class="su-section-head">
        <div>
          <h4 class="su-section-title">发布历史（GitHub Releases）</h4>
          <p class="su-subtitle">
            默认展示最近 {{ status.releasesPerPage }} 个正式版本，可翻页加载更早记录或直接输入版本号安装。
          </p>
        </div>
        <div class="su-release-toolbar">
          <form class="su-custom-version-form" @submit.prevent="lookupAndOpenInstall">
            <input
              v-model.trim="customVersion"
              aria-label="指定历史版本号"
              class="su-version-input font-mono"
              :disabled="!status.canSelfUpdate || isBusy || lookingUpVersion"
              placeholder="输入版本号，如 1.2.3"
              type="text"
            />
            <button
              class="btn btn-secondary su-btn-sm"
              :disabled="!status.canSelfUpdate || isBusy || lookingUpVersion || !customVersion"
              type="submit"
            >
              <i v-if="lookingUpVersion" class="i-lucide-loader-circle animate-spin" />
              {{ lookingUpVersion ? '查询中…' : '指定版本安装' }}
            </button>
          </form>
          <a
            class="su-link"
            :href="`https://github.com/${status.githubRepo}/releases`"
            rel="noreferrer"
            target="_blank"
          >
            全部 Releases <i class="i-lucide-external-link" />
          </a>
        </div>
      </div>

      <p v-if="customVersionError" class="su-inline-error" role="alert">
        {{ customVersionError }}
      </p>

      <div v-if="status.releases.length" class="su-release-list">
        <div
          v-for="release in status.releases"
          :key="release.version"
          class="su-release-item"
        >
          <div class="su-release-row">
            <div class="su-release-info">
              <div class="su-release-title-row">
                <span class="su-ver font-mono">v{{ release.version }}</span>
                <span v-if="release.isCurrent" class="su-pill su-pill--green">当前运行</span>
                <span v-if="release.installedLocally" class="su-pill su-pill--blue">本地已缓存</span>
                <span v-if="release.hasBundle" class="su-pill su-pill--neutral">
                  在线包{{ release.bundleSizeBytes ? ` · ${formatBytes(release.bundleSizeBytes)}` : '' }}
                </span>
                <span v-else class="su-pill su-pill--neutral">仅 Docker 镜像</span>
              </div>
              <p class="su-release-meta">
                <span>{{ release.name }}</span>
                <span v-if="release.publishedAt">· {{ formatLocalDateTime(release.publishedAt) }}</span>
              </p>
            </div>

            <div class="su-release-actions">
              <button
                class="su-link su-link--muted"
                type="button"
                @click="toggleNotes(release.version)"
              >
                {{ expandedNotes[release.version] ? '收起日志' : '更新日志' }}
                <i
                  :class="
                    expandedNotes[release.version] ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'
                  "
                />
              </button>
              <a
                class="su-link su-link--muted"
                :href="release.htmlUrl"
                rel="noreferrer"
                target="_blank"
              >
                GitHub
              </a>
              <button
                v-if="!release.isCurrent && (release.hasBundle || release.installedLocally)"
                class="btn su-btn-sm"
                :class="
                  release.version === status.latestVersion && status.hasUpdate
                    ? 'btn-primary'
                    : 'btn-secondary'
                "
                :disabled="!status.canSelfUpdate || isBusy"
                type="button"
                @click="openInstallConfirm(release)"
              >
                {{ releaseActionText(release) }}
              </button>
              <span v-else-if="!release.isCurrent" class="su-muted">需镜像更新</span>
            </div>
          </div>

          <div v-if="expandedNotes[release.version]" class="su-notes-panel">
            <div v-if="release.breakingHints?.length" class="su-hints">
              <p v-for="hint in release.breakingHints" :key="hint" class="su-hint-line">
                <i class="i-lucide-triangle-alert" /> {{ hint }}
              </p>
            </div>
            <pre class="su-notes-pre">{{ release.body || '暂无更新说明' }}</pre>
          </div>
        </div>
      </div>
      <div v-else class="su-empty-inline">
        {{ loading ? '正在加载发布列表…' : '暂无可显示的正式版本记录' }}
      </div>

      <div v-if="status.hasMoreReleases" class="su-load-more">
        <button
          class="btn btn-secondary su-btn-sm"
          :disabled="loadingMoreReleases || loading"
          type="button"
          @click="loadMoreReleases"
        >
          <i v-if="loadingMoreReleases" class="i-lucide-loader-circle animate-spin" />
          {{ loadingMoreReleases ? '加载中…' : '加载更多历史版本' }}
        </button>
        <span class="su-muted">已展示 {{ status.releases.length }} 个正式版本</span>
      </div>
    </article>

    <!-- 安装 / 切换版本二次确认弹窗 -->
    <AppDialog
      :model-value="Boolean(pendingInstall)"
      size="lg"
      title="确认系统版本切换"
      @update:model-value="pendingInstall = null"
    >
      <template v-if="pendingInstall">
        <div class="su-confirm-summary">
          <div class="su-confirm-row">
            <span class="su-kpi-label">版本变更</span>
            <strong class="font-mono">
              v{{ status.currentVersion }} -> v{{ pendingInstall.version }}
            </strong>
          </div>
          <div class="su-confirm-row">
            <span class="su-kpi-label">切换方式</span>
            <span>
              {{
                pendingInstall.installedLocally
                  ? '本地缓存秒级切换（校验通过后优雅重启）'
                  : '下载运行包 -> SHA256 校验 -> 启动前自检 -> 优雅重启'
              }}
            </span>
          </div>
          <div class="su-confirm-row">
            <span class="su-kpi-label">安全保护</span>
            <span>
              启动 {{ status.healthTimeoutSeconds }} 秒内未通过健康检查，或就绪后
              {{ status.stableWindowSeconds }} 秒内异常崩溃，启动守护将自动回滚至当前版本。
            </span>
          </div>
        </div>

        <div v-if="pendingInstall.breakingHints?.length" class="su-hints mt-3">
          <p v-for="hint in pendingInstall.breakingHints" :key="hint" class="su-hint-line">
            <i class="i-lucide-triangle-alert" /> {{ hint }}
          </p>
        </div>

        <div class="mt-3">
          <p class="su-kpi-label mb-1">发布说明</p>
          <pre class="su-notes-pre su-notes-pre--dialog">{{ pendingInstall.body || '暂无更新说明' }}</pre>
        </div>

        <div class="su-dialog-footer">
          <button class="btn btn-secondary" type="button" @click="pendingInstall = null">取消</button>
          <button
            class="btn btn-primary"
            :disabled="submitting"
            type="button"
            @click="executeInstall"
          >
            {{ submitting ? '提交中…' : `确认切换至 v${pendingInstall.version}` }}
          </button>
        </div>
      </template>
    </AppDialog>

    <!-- 回滚 / 恢复镜像二次确认弹窗 -->
    <ConfirmModal
      :cancel-text="'取消'"
      :confirm-text="rollbackDialog.confirmText"
      :message="rollbackDialog.message"
      :show="rollbackDialog.show"
      :title="rollbackDialog.title"
      :type="'warning'"
      @cancel="rollbackDialog.show = false"
      @confirm="executeRollback"
    />
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import AppDialog from '@/components/common/app_dialog.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import {
  applySystemUpdateApi,
  dismissSystemRollbackNoticeApi,
  getSystemUpdateReleasesApi,
  getSystemUpdateStatusApi,
  getSystemUpdateTaskApi,
  lookupSystemUpdateReleaseApi,
  rollbackSystemUpdateApi
} from '@/libs/http_apis'
import { isOk } from '@/libs/http_envelope'
import { formatLocalDateTime } from '@/libs/time'
import { copyText, showToast } from '@/libs/tools'

const props = defineProps({ active: { type: Boolean, default: true } })

const status = reactive({
  currentVersion: '',
  imageVersion: '',
  activeSource: 'image',
  platform: '',
  arch: '',
  nodeVersion: '',
  nodeMajor: 0,
  runtimeAbi: 1,
  canSelfUpdate: false,
  disabledReason: '',
  githubRepo: 'SunSeekerX/claude-relay-service',
  maxHistory: 2,
  healthTimeoutSeconds: 45,
  stableWindowSeconds: 30,
  hasUpdate: false,
  latestVersion: '',
  checkedAt: null,
  releaseCheckError: '',
  releasesPage: 1,
  releasesPerPage: 30,
  hasMoreReleases: false,
  lastRollback: null,
  pending: null,
  previousVersion: null,
  installedReleases: [],
  releases: [],
  task: null
})

const loaded = ref(false)
const loading = ref(false)
const loadingMoreReleases = ref(false)
const lookingUpVersion = ref(false)
const customVersion = ref('')
const customVersionError = ref('')
const submitting = ref(false)
const dismissingRollback = ref(false)
const error = ref('')
const expandedNotes = reactive({})
const pendingInstall = ref(null)
const reconnectingState = ref(null)
const reconnectedReady = ref(false)

const rollbackDialog = reactive({
  show: false,
  title: '',
  message: '',
  confirmText: '确认回滚',
  payload: null
})

let pollTimer = null
let reconnectTimer = null
let disposed = false

const taskSteps = [
  { key: 'checking', label: '版本与兼容性检查' },
  { key: 'downloading', label: '下载运行包' },
  { key: 'verifying', label: 'SHA256 校验' },
  { key: 'extracting', label: '安全解压' },
  { key: 'smoke_testing', label: '启动前自检' },
  { key: 'switching', label: '切换与重启' }
]
const stepOrder = ['checking', 'downloading', 'verifying', 'extracting', 'smoke_testing', 'switching', 'restarting']

const isTaskAlreadyActiveOnServer = (task) => {
  if (!task || !task.targetVersion) return false
  const targetMode = task.targetMode === 'image' ? 'image' : 'runtime'
  return status.activeSource === targetMode && status.currentVersion === task.targetVersion
}

const activeTaskCard = computed(() => {
  if (reconnectingState.value) return reconnectingState.value
  return status.task
})

const isBusy = computed(() =>
  Boolean(
    submitting.value ||
      reconnectingState.value ||
      ['queued', 'running'].includes(status.task?.state) ||
      (status.task?.state === 'restarting' && !isTaskAlreadyActiveOnServer(status.task))
  )
)

const latestInstallableRelease = computed(() => {
  if (!status.releases.length) return null
  const first = status.releases[0]
  return first.hasBundle || first.installedLocally ? first : null
})

const formatBytes = (value) => {
  const num = Number(value) || 0
  if (num >= 1048576) return `${(num / 1048576).toFixed(1)} MiB`
  if (num >= 1024) return `${Math.ceil(num / 1024)} KiB`
  return `${num} B`
}

const compareSemver = (left, right) => {
  const a = String(left || '').replace(/^v/, '').split('.').map(Number)
  const b = String(right || '').replace(/^v/, '').split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] || 0) - (b[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

const releaseActionText = (release) => {
  if (release.installedLocally) return '秒级切换'
  return compareSemver(release.version, status.currentVersion) > 0 ? '更新到此版本' : '降级至此版本'
}

const taskStateLabel = (state) =>
  ({
    queued: '等待执行',
    running: '执行中',
    restarting: '正在重启',
    reconnecting: '等待恢复',
    complete: '已生效',
    failed: '失败',
    interrupted: '中断'
  })[state] ?? state

const taskTone = (state) => {
  if (state === 'complete') return 'su-pill--green'
  if (state === 'failed' || state === 'interrupted') return 'su-pill--red'
  return 'su-pill--blue'
}

const taskActionLabel = (task) =>
  ({
    install: '在线安装版本',
    rollback: '回滚历史版本',
    'restore-image': '恢复基础镜像版本'
  })[task.action] ?? '系统版本切换'

const stepStateClass = (stepKey, task) => {
  const currentIdx = stepOrder.indexOf(task.stage)
  const idx = stepOrder.indexOf(stepKey)
  if (task.state === 'complete') return 'is-done'
  if (task.state === 'reconnecting' || task.state === 'restarting') {
    return stepKey === 'switching' ? 'is-active' : 'is-done'
  }
  if (currentIdx < 0) return ''
  if (idx < currentIdx) return 'is-done'
  if (idx === currentIdx) return task.state === 'failed' ? 'is-failed' : 'is-active'
  return ''
}

const toggleNotes = (version) => {
  expandedNotes[version] = !expandedNotes[version]
}

const clearTimers = () => {
  clearTimeout(pollTimer)
  clearTimeout(reconnectTimer)
  pollTimer = null
  reconnectTimer = null
}

const reloadNow = () => {
  window.location.reload()
}

const startHealthReconnect = (targetVersion, fromVersion) => {
  clearTimers()
  const startedAt = Date.now()
  reconnectedReady.value = false
  reconnectingState.value = {
    action: status.task?.action || 'install',
    fromVersion,
    targetVersion,
    state: 'reconnecting',
    stage: 'restarting',
    percent: 98,
    message: `服务正在重启切换至 v${targetVersion}，等待健康检查恢复...`
  }

  const probe = async () => {
    if (disposed) return
    try {
      const resp = await fetch('/health', { cache: 'no-store' })
      if (resp.ok) {
        const body = await resp.json()
        const liveVersion = String(body?.version || '').replace(/^v/, '')
        if (liveVersion && (liveVersion === targetVersion || Date.now() - startedAt > 8000)) {
          reconnectedReady.value = true
          reconnectingState.value = {
            ...reconnectingState.value,
            state: 'complete',
            stage: 'restarting',
            percent: 100,
            message:
              liveVersion === targetVersion
                ? `已成功切换至 v${liveVersion}，即将自动刷新页面...`
                : `服务已恢复运行（当前版本 v${liveVersion}），如触发自动回滚请刷新查看详情。`
          }
          showToast(`服务已恢复（v${liveVersion}）`, 'success')
          reconnectTimer = setTimeout(() => {
            if (!disposed) window.location.reload()
          }, 1500)
          return
        }
      }
    } catch {
      // 重启切换瞬间短暂连接断开属正常现象
    }

    if (Date.now() - startedAt > 90000) {
      reconnectingState.value = {
        ...reconnectingState.value,
        state: 'failed',
        message: '等待服务恢复超时（90 秒），请手动刷新页面或检查容器日志。'
      }
      return
    }
    reconnectTimer = setTimeout(probe, 1500)
  }

  reconnectTimer = setTimeout(probe, 1800)
}

const scheduleTaskPoll = () => {
  clearTimeout(pollTimer)
  if (disposed || !props.active) return
  if (status.pending || (status.task && ['queued', 'running'].includes(status.task.state))) {
    pollTimer = setTimeout(pollTask, 1000)
  }
}

const pollTask = async () => {
  try {
    const resp = await getSystemUpdateTaskApi()
    if (!isOk(resp)) throw new Error(resp.msg)
    const previousTask = status.task
    const runtimeChanged =
      resp.data?.currentVersion &&
      status.currentVersion &&
      (resp.data.currentVersion !== status.currentVersion || resp.data.activeSource !== status.activeSource)
    Object.assign(status, resp.data)
    if (runtimeChanged) {
      window.location.reload()
      return
    }
    if (status.task?.state === 'restarting' && !isTaskAlreadyActiveOnServer(status.task)) {
      startHealthReconnect(status.task.targetVersion, status.task.fromVersion)
      return
    }
    if (
      status.task?.state === 'failed' &&
      (previousTask?.id !== status.task.id || previousTask?.state !== 'failed')
    ) {
      showToast(status.task.message || '系统更新失败', 'error')
    }
  } catch {
    if (status.task && ['running', 'restarting'].includes(status.task.state)) {
      startHealthReconnect(status.task.targetVersion, status.task.fromVersion)
      return
    }
  }
  scheduleTaskPoll()
}

const loadStatus = async (force = false) => {
  loading.value = true
  error.value = ''
  try {
    const resp = await getSystemUpdateStatusApi(force)
    if (!isOk(resp)) throw new Error(resp.msg)
    Object.assign(status, resp.data)
    loaded.value = true
    if (force) {
      showToast(
        status.hasUpdate ? `发现新版本 v${status.latestVersion}` : '当前已是最新版本',
        'success'
      )
    }
    if (status.task?.state === 'restarting' && !isTaskAlreadyActiveOnServer(status.task)) {
      startHealthReconnect(status.task.targetVersion, status.task.fromVersion)
    } else {
      scheduleTaskPoll()
    }
  } catch (cause) {
    error.value = cause.message || '加载系统更新状态失败'
  } finally {
    loading.value = false
  }
}

const loadMoreReleases = async () => {
  if (loadingMoreReleases.value || !status.hasMoreReleases) return
  loadingMoreReleases.value = true
  error.value = ''
  try {
    const nextPage = (status.releasesPage || 1) + 1
    const resp = await getSystemUpdateReleasesApi(nextPage, status.releasesPerPage || 30)
    if (!isOk(resp)) throw new Error(resp.msg)
    const incoming = Array.isArray(resp.data?.releases) ? resp.data.releases : []
    const existing = new Set(status.releases.map((item) => item.version))
    for (const item of incoming) {
      if (!existing.has(item.version)) {
        status.releases.push(item)
        existing.add(item.version)
      }
    }
    status.releasesPage = resp.data?.page ?? nextPage
    status.hasMoreReleases = Boolean(resp.data?.hasMore)
  } catch (cause) {
    error.value = cause.message || '加载更多历史版本失败'
  } finally {
    loadingMoreReleases.value = false
  }
}

const lookupAndOpenInstall = async () => {
  customVersionError.value = ''
  const raw = customVersion.value.trim()
  if (!/^v?\d+\.\d+\.\d+$/.test(raw)) {
    customVersionError.value = '请输入有效的语义化版本号，例如 1.2.3'
    return
  }
  lookingUpVersion.value = true
  try {
    const resp = await lookupSystemUpdateReleaseApi(raw)
    if (!isOk(resp)) throw new Error(resp.msg)
    const release = resp.data
    if (release.isCurrent) {
      customVersionError.value = `当前已在运行版本 v${release.version}`
      return
    }
    if (!release.hasBundle && !release.installedLocally) {
      customVersionError.value = `版本 v${release.version} 未附带在线运行包，请使用 docker compose pull 切换`
      return
    }
    customVersion.value = ''
    openInstallConfirm(release)
  } catch (cause) {
    customVersionError.value = cause.message || '查询指定版本失败'
  } finally {
    lookingUpVersion.value = false
  }
}

const openInstallConfirm = (release) => {
  pendingInstall.value = release
}

const executeInstall = async () => {
  if (!pendingInstall.value) return
  submitting.value = true
  error.value = ''
  try {
    const version = pendingInstall.value.version
    const resp = await applySystemUpdateApi(version)
    if (!isOk(resp)) throw new Error(resp.msg)
    status.task = resp.data
    pendingInstall.value = null
    showToast(`已启动版本 v${version} 切换任务`, 'success')
    scheduleTaskPoll()
  } catch (cause) {
    error.value = cause.message || '启动系统更新失败'
  } finally {
    submitting.value = false
  }
}

const confirmLocalRollback = (item) => {
  rollbackDialog.title = `确认回滚至 v${item.version}`
  rollbackDialog.message = `将把当前版本（v${status.currentVersion}）切换回本地保留的 v${item.version}，并优雅重启服务（预计中断 2-5 秒）。`
  rollbackDialog.confirmText = `回滚至 v${item.version}`
  rollbackDialog.payload = { target: 'runtime', version: item.version }
  rollbackDialog.show = true
}

const confirmRestoreImage = () => {
  rollbackDialog.title = `确认恢复至基础镜像 v${status.imageVersion}`
  rollbackDialog.message = `将放弃当前在线热更版本（v${status.currentVersion}），切回 Docker 容器内置的基础镜像版本 v${status.imageVersion} 并优雅重启服务。`
  rollbackDialog.confirmText = '恢复基础镜像版本'
  rollbackDialog.payload = { target: 'image' }
  rollbackDialog.show = true
}

const executeRollback = async () => {
  if (!rollbackDialog.payload) return
  rollbackDialog.show = false
  submitting.value = true
  error.value = ''
  try {
    const resp = await rollbackSystemUpdateApi(rollbackDialog.payload)
    if (!isOk(resp)) throw new Error(resp.msg)
    status.task = resp.data
    showToast('已启动版本回滚任务', 'success')
    scheduleTaskPoll()
  } catch (cause) {
    error.value = cause.message || '启动回滚失败'
  } finally {
    submitting.value = false
  }
}

const dismissRollback = async () => {
  dismissingRollback.value = true
  try {
    const resp = await dismissSystemRollbackNoticeApi()
    if (!isOk(resp)) throw new Error(resp.msg)
    status.lastRollback = null
  } catch (cause) {
    error.value = cause.message || '关闭提示失败'
  } finally {
    dismissingRollback.value = false
  }
}

watch(
  () => props.active,
  (active) => {
    if (active) {
      if (!loaded.value) {
        loadStatus(false)
      } else {
        scheduleTaskPoll()
      }
    } else {
      clearTimeout(pollTimer)
    }
  }
)

onMounted(() => {
  loadStatus(false)
})

onBeforeUnmount(() => {
  disposed = true
  clearTimers()
})
</script>

<style scoped>
.su-panel {
  max-width: 100%;
}

.su-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--surface-color, transparent);
}

.su-card-head,
.su-section-head,
.su-task-head,
.su-task-foot,
.su-local-row,
.su-release-row,
.su-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.su-title-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.su-title-row,
.su-head-actions,
.su-task-title-row,
.su-local-main,
.su-local-actions,
.su-release-title-row,
.su-release-actions,
.su-banner-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.su-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.su-section-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.su-subtitle,
.su-muted,
.su-release-meta {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.su-btn {
  min-height: 32px;
  height: 32px;
  padding: 0 12px;
}

.su-btn-sm {
  min-height: 28px;
  height: 28px;
  padding: 0 10px;
  font-size: 13px;
}

.su-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.su-kpi {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-muted);
  min-width: 0;
}

.su-kpi-label {
  font-size: 12px;
  color: var(--text-secondary);
}

.su-kpi-value {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary);
}

.su-kpi-text {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  word-break: break-word;
}

.su-kpi-pill {
  align-self: flex-start;
}

.su-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.su-pill--green {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}

.su-pill--amber {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}

.su-pill--blue {
  background: rgba(59, 130, 246, 0.12);
  color: #1d4ed8;
}

.su-pill--red {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.su-pill--neutral {
  background: var(--surface-muted);
  color: var(--text-secondary);
}

html.dark .su-pill--green {
  background: rgba(16, 185, 129, 0.2);
  color: #34d399;
}

html.dark .su-pill--amber {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}

html.dark .su-pill--blue {
  background: rgba(59, 130, 246, 0.2);
  color: #60a5fa;
}

html.dark .su-pill--red {
  background: rgba(239, 68, 68, 0.2);
  color: #f87171;
}

.su-banner {
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid rgba(220, 38, 38, 0.28);
  background: rgba(220, 38, 38, 0.06);
  color: var(--danger-color, #dc2626);
}

html.dark .su-banner--danger {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(248, 113, 113, 0.35);
  color: #fca5a5;
}

.su-banner-icon {
  font-size: 18px;
  flex-shrink: 0;
}

.su-banner-title {
  margin: 0;
  font-weight: 600;
}

.su-banner-desc {
  margin: 2px 0 0;
  font-size: 13px;
  opacity: 0.9;
}

.su-notice {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid rgba(245, 158, 11, 0.3);
  background: rgba(245, 158, 11, 0.07);
}

html.dark .su-notice--amber {
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(251, 191, 36, 0.3);
}

.su-notice-text {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #b45309;
  font-size: 13px;
}

html.dark .su-notice-text {
  color: #fbbf24;
}

.su-cmd-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--surface-muted);
  font-family: var(--font-code, monospace);
  font-size: 13px;
}

.su-task-card {
  border-color: rgba(59, 130, 246, 0.35);
}

.su-task-title {
  font-weight: 600;
  color: var(--text-primary);
}

.su-steps {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.su-step {
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 12px;
  background: var(--surface-muted);
  color: var(--text-secondary);
}

.su-step.is-done {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}

.su-step.is-active {
  background: rgba(59, 130, 246, 0.16);
  color: #1d4ed8;
  font-weight: 600;
}

.su-step.is-failed {
  background: rgba(239, 68, 68, 0.14);
  color: #dc2626;
  font-weight: 600;
}

html.dark .su-step.is-done {
  background: rgba(16, 185, 129, 0.2);
  color: #34d399;
}

html.dark .su-step.is-active {
  background: rgba(59, 130, 246, 0.24);
  color: #60a5fa;
}

html.dark .su-step.is-failed {
  background: rgba(239, 68, 68, 0.24);
  color: #f87171;
}

.su-progress {
  width: 100%;
  height: 6px;
  accent-color: var(--primary-color, #2563eb);
}

.su-task-msg {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.su-task-msg--error {
  color: var(--danger-color, #dc2626);
}

html.dark .su-task-msg--error {
  color: #f87171;
}

.su-local-list,
.su-release-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.su-local-row,
.su-release-item {
  padding: 10px 12px;
  border: 1px solid var(--divider-color, var(--border-color));
  border-radius: 8px;
}

.su-release-item {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.su-ver {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.su-release-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.su-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: #2563eb;
  font-size: 13px;
  white-space: nowrap;
}

.su-link--strong {
  font-weight: 600;
}

.su-link--muted {
  color: var(--text-secondary);
}

html.dark .su-link {
  color: #60a5fa;
}

html.dark .su-link--muted {
  color: var(--text-secondary);
}

.su-link:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.su-empty-inline {
  margin: 0;
  padding: 12px;
  border-radius: 8px;
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 13px;
}

.su-release-toolbar,
.su-custom-version-form,
.su-load-more {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.su-version-input {
  width: 176px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: var(--surface-color, transparent);
  color: var(--text-primary);
  font-size: 13px;
}

.su-version-input:focus {
  outline: none;
  border-color: var(--primary-color, #2563eb);
}

html.dark .su-version-input {
  background: rgba(15, 23, 42, 0.45);
}

.su-inline-error {
  margin: -4px 0 0;
  font-size: 13px;
  color: var(--danger-color, #dc2626);
}

html.dark .su-inline-error {
  color: #f87171;
}

.su-notes-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--divider-color, var(--border-color));
}

.su-hints {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(245, 158, 11, 0.1);
}

.su-hint-line {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #b45309;
}

html.dark .su-hint-line {
  color: #fbbf24;
}

.su-notes-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--surface-muted);
  font-family: var(--font-code, monospace);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
  color: var(--text-primary);
}

.su-notes-pre--dialog {
  max-height: 260px;
}

.su-confirm-summary {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-muted);
}

.su-confirm-row {
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr);
  gap: 4px 12px;
  align-items: baseline;
}

.su-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

@media (max-width: 1024px) {
  .su-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .su-kpi-grid {
    grid-template-columns: 1fr;
  }
  .su-confirm-row {
    grid-template-columns: 1fr;
  }
}
</style>
