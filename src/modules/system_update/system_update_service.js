import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { createWriteStream, promises as fsp } from 'node:fs'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import axios from 'axios'
import { selfUpdateConfig } from '../../../config/self_update.js'
import { badRequest, conflict } from '../../common/http_result.js'
import { logger } from '../../common/logger.js'
import { timedUpstreamRequest } from '../../common/request_timing.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { triggerGracefulRestart } from './system_update_lifecycle.js'
import {
  cleanupStaging,
  isReleaseDirectoryValid,
  listInstalledReleases,
  prepareReleaseRuntimeLinks,
  pruneOldReleases,
  readRuntimeState,
  releaseDirFor,
  stagingRoot,
  switchCurrentSymlink,
  writeRuntimeStateAtomic,
} from './system_update_store.js'
import {
  bundleAssetName,
  compareVersions,
  detectBreakingHints,
  evaluateCompatibility,
  isValidSha256,
  mapRuntimeArch,
  normalizeVersion,
  parseSha256Sums,
  validateTarEntries,
} from './system_update_version.js'

const execFileAsync = promisify(execFile)

const DEFAULT_RELEASES_PER_PAGE = 30
const MAX_RELEASES_PER_PAGE = 50

const GITHUB_HEADERS = {
  Accept: 'application/vnd.github.v3+json',
  'User-Agent': 'Claude-Relay-Service-Updater/1',
}

const isSafeHttpsUrl = (raw) => {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

const assertLocalReleaseCompatible = async ({ targetDir, version, platform, arch, nodeMajor, runtimeAbi }) => {
  let manifest
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(targetDir, 'runtime-manifest.json'), 'utf8'))
  } catch {
    throw new Error(
      `本地缓存版本 v${version} 缺少有效的 runtime-manifest.json 元数据，无法校验运行环境兼容性，请重新下载或通过镜像更新`,
    )
  }
  const compat = evaluateCompatibility({ manifest, platform, arch, nodeMajor, runtimeAbi })
  if (!compat.compatible) {
    throw new Error(compat.reason)
  }
  if (manifest.version && normalizeVersion(manifest.version) !== version) {
    throw new Error(`本地缓存版本 v${version} 的运行包清单版本号（${manifest.version}）不匹配`)
  }
  return manifest
}

const serializeReleaseItem = (release, { installedMap, currentVersion, imageVersion }) => ({
  version: release.version,
  tag: release.tag,
  name: release.name,
  body: release.body,
  publishedAt: release.publishedAt,
  htmlUrl: release.htmlUrl,
  breakingHints: release.breakingHints,
  hasBundle: release.hasBundle,
  bundleSizeBytes: release.bundleAsset?.sizeBytes ?? 0,
  installedLocally: installedMap.has(release.version),
  isCurrent: release.version === currentVersion,
  isImageVersion: release.version === imageVersion,
})

export const evaluateSelfUpdateCapability = ({
  cfg = selfUpdateConfig,
  platform = process.platform,
  arch = mapRuntimeArch(process.arch),
} = {}) => {
  if (!cfg.enabled) {
    return {
      canSelfUpdate: false,
      disabledReason: '环境变量 CRS_SELF_UPDATE_ENABLED 已关闭在线更新',
    }
  }
  if (!cfg.supervisorManaged) {
    return {
      canSelfUpdate: false,
      disabledReason:
        '当前实例未运行在容器内置启动守护（runtime_supervisor）下；请先通过 docker compose pull && docker compose up -d 升级到支持在线更新的镜像',
    }
  }
  if (platform !== cfg.supportedPlatform || arch !== cfg.supportedArch) {
    return {
      canSelfUpdate: false,
      disabledReason: `当前运行平台为 ${platform}/${arch}，在线热更运行包仅提供 ${cfg.supportedPlatform}/${cfg.supportedArch}，请改用 docker compose pull && docker compose up -d 更新`,
    }
  }
  return { canSelfUpdate: true, disabledReason: '' }
}

const formatGithubRelease = (release, cfg) => {
  const version = normalizeVersion(release?.tag_name)
  if (!version || release.draft || release.prerelease) {
    return null
  }
  const assets = Array.isArray(release.assets) ? release.assets : []
  const expectedAsset = bundleAssetName(version, cfg.supportedPlatform, cfg.supportedArch)
  const bundleAsset = assets.find((asset) => asset?.name === expectedAsset) ?? null
  const checksumAsset = assets.find((asset) => asset?.name === 'SHA256SUMS') ?? null
  const manifestAsset = assets.find((asset) => asset?.name === 'runtime-manifest.json') ?? null
  const hasChecksumSource = Boolean(
    checksumAsset ||
    manifestAsset ||
    (typeof bundleAsset?.digest === 'string' && bundleAsset.digest.startsWith('sha256:')),
  )

  return {
    version,
    tag: release.tag_name,
    name: release.name || `Release ${version}`,
    body: release.body || '',
    publishedAt: release.published_at || null,
    htmlUrl: release.html_url || `https://github.com/${cfg.githubRepo}/releases/tag/${release.tag_name}`,
    breakingHints: detectBreakingHints(release.body || ''),
    hasBundle: Boolean(bundleAsset && hasChecksumSource),
    bundleAsset: bundleAsset
      ? {
          name: bundleAsset.name,
          url: bundleAsset.browser_download_url,
          sizeBytes: Number(bundleAsset.size) || 0,
          digest: bundleAsset.digest || '',
        }
      : null,
    checksumAsset: checksumAsset ? { name: checksumAsset.name, url: checksumAsset.browser_download_url } : null,
    manifestAsset: manifestAsset ? { name: manifestAsset.name, url: manifestAsset.browser_download_url } : null,
  }
}

const defaultSmokeTest = async (releaseDir) => {
  await execFileAsync(process.execPath, ['--check', path.join(releaseDir, 'src', 'app.js')], {
    cwd: releaseDir,
    timeout: 20000,
    maxBuffer: 4 * 1024 * 1024,
  })
  await execFileAsync(process.execPath, ['--check', path.join(releaseDir, 'config', 'config.js')], {
    cwd: releaseDir,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  })
}

const defaultExtractTarGz = async (archivePath, destinationDir) => {
  const { stdout } = await execFileAsync('tar', ['-tzf', archivePath], {
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  })
  const entries = stdout.split(/\r?\n/).filter(Boolean)
  validateTarEntries(entries)
  await fsp.mkdir(destinationDir, { recursive: true })
  await execFileAsync('tar', ['-xzf', archivePath, '-C', destinationDir], {
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  })
}

export const createSystemUpdateService = (deps = {}) => {
  const getCfg = () => deps.config ?? selfUpdateConfig
  const getRedisClient = () => deps.redisClient ?? redis.getClientSafe()
  const httpClient = deps.httpClient ?? axios
  const runSmokeTest = deps.smokeTest ?? defaultSmokeTest
  const extractTarGz = deps.extractTarGz ?? defaultExtractTarGz
  const requestRestart = deps.requestRestart ?? triggerGracefulRestart
  const getPlatform = () => deps.platform ?? process.platform
  const getArch = () => deps.arch ?? mapRuntimeArch(process.arch)
  const getNodeMajor = () => deps.nodeMajor ?? Number(process.versions.node.split('.')[0])
  const restartDelayMs = deps.restartDelayMs ?? 400
  const bootId = deps.bootId ?? crypto.randomUUID()

  let activePromise = null

  const saveTaskState = async (task) => {
    const client = getRedisClient()
    await client.set(RedisKeys.systemUpdate.taskState, JSON.stringify(task), 'EX', TTL.systemUpdateTaskState)
    return task
  }

  const reconcileTask = async (task, state) => {
    const cfg = getCfg()
    const currentVersion = normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion
    const targetVersion = normalizeVersion(task.targetVersion) ?? task.targetVersion
    const targetMode = task.targetMode === 'image' ? 'image' : 'runtime'
    const pending = state.pending?.taskId === task.id ? state.pending : null
    const transition = state.lastTransition?.taskId === task.id ? state.lastTransition : null
    const rollback = transition?.rollback ?? (state.lastRollback?.taskId === task.id ? state.lastRollback : null)
    const runningTarget = cfg.activeSource === targetMode && currentVersion === targetVersion

    if (rollback) {
      return {
        ...task,
        state: 'failed',
        stage: 'failed',
        error: rollback.reason,
        message: `版本 v${targetVersion} 启动异常，已自动回滚至 ${
          rollback.toMode === 'image' ? '基础镜像' : '版本'
        } v${rollback.toVersion}`,
        finishedAt: rollback.at,
      }
    }
    if (transition?.status === 'complete' || (pending && runningTarget && task.bootId !== bootId)) {
      return {
        ...task,
        state: 'complete',
        stage: 'complete',
        percent: 100,
        error: null,
        message: `${targetMode === 'image' ? '已恢复至基础镜像' : '已切换至'} v${targetVersion}${
          pending ? '，正在后台观察稳定性' : '，已通过稳定观察'
        }`,
        finishedAt: transition?.finishedAt ?? task.finishedAt ?? new Date().toISOString(),
      }
    }
    if (pending) {
      return {
        ...task,
        state: 'restarting',
        stage: 'restarting',
        percent: 100,
        error: null,
        message: `已保存 v${targetVersion} 切换记录，等待服务重启...`,
        finishedAt: null,
      }
    }
    if (['queued', 'running'].includes(task.state)) {
      const owner = await getRedisClient().get(RedisKeys.systemUpdate.taskLock)
      if (owner === task.id) {
        return task
      }
    } else if (task.state !== 'restarting' || task.bootId === bootId) {
      return task
    }
    return {
      ...task,
      state: 'interrupted',
      stage: 'interrupted',
      message: `切换未完成（当前版本 v${currentVersion}），可重试此任务`,
      finishedAt: task.finishedAt ?? new Date().toISOString(),
    }
  }

  const getTaskState = async (preloadedState = null) => {
    try {
      const client = getRedisClient()
      const raw = await client.get(RedisKeys.systemUpdate.taskState)
      if (!raw) {
        return null
      }
      const task = JSON.parse(raw)
      const state = preloadedState ?? (await readRuntimeState(getCfg().runtimeRoot))
      const nextTask = await reconcileTask(task, state)
      const encoded = JSON.stringify(nextTask)
      if (encoded !== raw) {
        try {
          const updated = await client.eval(
            RedisLua.systemUpdate.compareTaskAndSet,
            1,
            RedisKeys.systemUpdate.taskState,
            raw,
            encoded,
            TTL.systemUpdateTaskState,
          )
          // 状态查询不能把期间新建的任务覆盖回旧任务。
          if (Number(updated) === 0) {
            const latest = await client.get(RedisKeys.systemUpdate.taskState)
            return latest ? JSON.parse(latest) : null
          }
        } catch (error) {
          logger.warn('Failed to persist reconciled system update task', { error: error?.message, taskId: task.id })
        }
      }
      return nextTask
    } catch {
      return null
    }
  }

  const getRuntimeStatus = async () => {
    const cfg = getCfg()
    const state = await readRuntimeState(cfg.runtimeRoot)
    return {
      currentVersion: normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion,
      imageVersion: normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion,
      activeSource: cfg.activeSource,
      pending: state.pending,
      lastRollback: state.lastRollback,
      previousVersion: state.previousVersion,
      task: await getTaskState(state),
    }
  }

  const fetchReleases = async ({ force = false, page = 1, perPage = DEFAULT_RELEASES_PER_PAGE } = {}) => {
    const cfg = getCfg()
    const client = getRedisClient()
    const safePage = Math.max(1, Math.min(100, Number.parseInt(String(page), 10) || 1))
    const safePerPage = Math.max(
      1,
      Math.min(MAX_RELEASES_PER_PAGE, Number.parseInt(String(perPage), 10) || DEFAULT_RELEASES_PER_PAGE),
    )
    const useCache = safePage === 1 && safePerPage === DEFAULT_RELEASES_PER_PAGE

    if (useCache && !force) {
      try {
        const cachedRaw = await client.get(RedisKeys.systemUpdate.releasesCache)
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw)
          if (Array.isArray(cached.releases)) {
            const hasMore =
              typeof cached.hasMore === 'boolean' ? cached.hasMore : cached.releases.length >= DEFAULT_RELEASES_PER_PAGE
            return {
              releases: cached.releases,
              cached: true,
              checkedAt: cached.checkedAt,
              page: 1,
              perPage: DEFAULT_RELEASES_PER_PAGE,
              hasMore,
            }
          }
        }
      } catch {
        // 缓存读取失败不影响实时拉取
      }
    }

    const url = `https://api.github.com/repos/${cfg.githubRepo}/releases?per_page=${safePerPage}&page=${safePage}`
    const response = await timedUpstreamRequest(null, () =>
      httpClient.get(url, { headers: GITHUB_HEADERS, timeout: 15000, maxContentLength: 4 * 1024 * 1024 }),
    )
    const rawList = Array.isArray(response.data) ? response.data : []
    const releases = rawList.map((item) => formatGithubRelease(item, cfg)).filter(Boolean)
    const hasMore = rawList.length >= safePerPage
    const checkedAt = new Date().toISOString()

    if (useCache) {
      try {
        await client.set(
          RedisKeys.systemUpdate.releasesCache,
          JSON.stringify({ releases, checkedAt, hasMore }),
          'EX',
          TTL.systemUpdateReleasesCache,
        )
      } catch {
        // ignore cache write failure
      }
    }
    return { releases, cached: false, checkedAt, page: safePage, perPage: safePerPage, hasMore }
  }

  const fetchReleaseByTag = async (version) => {
    const normalized = normalizeVersion(version)
    if (!normalized) {
      return null
    }
    const cfg = getCfg()
    const candidateTags = [`v${normalized}`, normalized]
    for (const tag of candidateTags) {
      const url = `https://api.github.com/repos/${cfg.githubRepo}/releases/tags/${encodeURIComponent(tag)}`
      try {
        const response = await timedUpstreamRequest(null, () =>
          httpClient.get(url, { headers: GITHUB_HEADERS, timeout: 15000, maxContentLength: 2 * 1024 * 1024 }),
        )
        const formatted = formatGithubRelease(response.data, cfg)
        if (formatted && formatted.version === normalized) {
          return formatted
        }
      } catch (error) {
        const status = error?.response?.status
        if (status === 404) {
          continue
        }
        throw error
      }
    }
    return null
  }

  const fetchTextAsset = async (url, maxBytes = 1024 * 1024) => {
    if (!isSafeHttpsUrl(url)) {
      throw new Error('更新资源地址必须使用 HTTPS')
    }
    const response = await timedUpstreamRequest(null, () =>
      httpClient.get(url, {
        responseType: 'text',
        timeout: 20000,
        maxContentLength: maxBytes,
        headers: { 'User-Agent': GITHUB_HEADERS['User-Agent'] },
      }),
    )
    if (
      String(response.headers?.['content-type'] ?? '')
        .toLowerCase()
        .includes('text/html')
    ) {
      throw new Error('更新资源返回了 HTML 页面，下载被拦截或地址无效')
    }
    return typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
  }

  const downloadBundleWithHash = async ({ url, destination, maxBytes, onProgress }) => {
    if (!isSafeHttpsUrl(url)) {
      throw new Error('运行包下载地址必须使用 HTTPS')
    }
    const response = await timedUpstreamRequest(null, () =>
      httpClient.get(url, {
        responseType: 'stream',
        timeout: 120000,
        headers: { 'User-Agent': GITHUB_HEADERS['User-Agent'] },
      }),
    )
    if (
      String(response.headers?.['content-type'] ?? '')
        .toLowerCase()
        .includes('text/html')
    ) {
      response.data.destroy?.()
      throw new Error('运行包下载地址返回 HTML 页面而非压缩包')
    }
    const totalBytes = Number(response.headers?.['content-length']) || 0
    const hash = crypto.createHash('sha256')
    let downloadedBytes = 0
    let lastReportAt = 0

    const reportProgressSafely = (payload) => {
      if (!onProgress) {
        return
      }
      Promise.resolve()
        .then(() => onProgress(payload))
        .catch((error) => {
          logger.warn('System update download progress write failed', { error: error?.message || String(error) })
        })
    }

    const inspector = new Transform({
      transform(chunk, _encoding, callback) {
        downloadedBytes += chunk.length
        if (downloadedBytes > maxBytes) {
          callback(new Error(`运行包大小超过上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`))
          return
        }
        hash.update(chunk)
        const now = Date.now()
        if (onProgress && now - lastReportAt >= 200) {
          lastReportAt = now
          reportProgressSafely({ downloadedBytes, totalBytes })
        }
        callback(null, chunk)
      },
    })

    await pipeline(response.data, inspector, createWriteStream(destination, { flags: 'wx' }))
    if (onProgress) {
      try {
        await onProgress({ downloadedBytes, totalBytes: totalBytes || downloadedBytes })
      } catch (error) {
        logger.warn('System update final progress write failed', { error: error?.message || String(error) })
      }
    }
    return { sha256: hash.digest('hex'), sizeBytes: downloadedBytes }
  }

  const getStatus = async ({ force = false } = {}) => {
    const cfg = getCfg()
    const platform = getPlatform()
    const arch = getArch()
    const nodeMajor = getNodeMajor()
    const capability = evaluateSelfUpdateCapability({ cfg, platform, arch })
    const [runtime, installed] = await Promise.all([getRuntimeStatus(), listInstalledReleases(cfg.runtimeRoot)])
    const { task } = runtime

    let releases = []
    let releaseCheckError = ''
    let checkedAt = null
    let cached = false
    let hasMoreReleases = false
    try {
      const fetched = await fetchReleases({ force, page: 1, perPage: DEFAULT_RELEASES_PER_PAGE })
      ;({ releases, checkedAt, cached, hasMore: hasMoreReleases } = fetched)
    } catch (error) {
      releaseCheckError = error?.message || '无法连接 GitHub Releases'
      logger.warn('Failed to fetch GitHub releases for self-update status', { error: releaseCheckError })
    }

    const installedMap = new Map(installed.filter((item) => item.valid).map((item) => [item.version, item]))
    const currentVersion = normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion
    const imageVersion = normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion
    const latestRelease = releases[0] ?? null
    const hasUpdate = Boolean(latestRelease && compareVersions(currentVersion, latestRelease.version) < 0)

    return {
      currentVersion,
      imageVersion,
      activeSource: runtime.activeSource,
      platform,
      arch,
      nodeVersion: process.version,
      nodeMajor,
      runtimeAbi: cfg.runtimeAbi,
      canSelfUpdate: capability.canSelfUpdate,
      disabledReason: capability.disabledReason,
      githubRepo: cfg.githubRepo,
      maxHistory: cfg.maxHistory,
      healthTimeoutSeconds: Math.round(cfg.healthTimeoutMs / 1000),
      stableWindowSeconds: Math.round(cfg.stableWindowMs / 1000),
      hasUpdate,
      latestVersion: latestRelease?.version ?? currentVersion,
      checkedAt,
      cached,
      releaseCheckError,
      releasesPage: 1,
      releasesPerPage: DEFAULT_RELEASES_PER_PAGE,
      hasMoreReleases,
      lastRollback: runtime.lastRollback,
      pending: runtime.pending,
      previousVersion: runtime.previousVersion,
      installedReleases: installed.map((item) => ({
        version: item.version,
        valid: item.valid,
        installedAt: item.installedAt,
        sizeBytes: item.sizeBytes,
        commit: item.commit,
        builtAt: item.builtAt,
        isCurrent: cfg.activeSource === 'runtime' && item.version === currentVersion,
        isPrevious: item.version === runtime.previousVersion,
      })),
      releases: releases.map((release) =>
        serializeReleaseItem(release, { installedMap, currentVersion, imageVersion }),
      ),
      task,
    }
  }

  const getReleasesPage = async ({ page = 1, perPage = DEFAULT_RELEASES_PER_PAGE, force = false } = {}) => {
    const cfg = getCfg()
    const [installed, fetched] = await Promise.all([
      listInstalledReleases(cfg.runtimeRoot),
      fetchReleases({ force, page, perPage }),
    ])
    const installedMap = new Map(installed.filter((item) => item.valid).map((item) => [item.version, item]))
    const currentVersion = normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion
    const imageVersion = normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion
    return {
      page: fetched.page,
      perPage: fetched.perPage,
      hasMore: fetched.hasMore,
      checkedAt: fetched.checkedAt,
      cached: fetched.cached,
      releases: fetched.releases.map((release) =>
        serializeReleaseItem(release, { installedMap, currentVersion, imageVersion }),
      ),
    }
  }

  const lookupRelease = async (version) => {
    const cfg = getCfg()
    const normalized = normalizeVersion(version)
    if (!normalized) {
      throw badRequest('请提供有效的语义化版本号（如 1.2.3）')
    }
    const [installed, cachedFirstPage] = await Promise.all([
      listInstalledReleases(cfg.runtimeRoot),
      fetchReleases({ force: false, page: 1, perPage: DEFAULT_RELEASES_PER_PAGE }).catch(() => ({ releases: [] })),
    ])
    const installedMap = new Map(installed.filter((item) => item.valid).map((item) => [item.version, item]))
    const currentVersion = normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion
    const imageVersion = normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion

    let release = cachedFirstPage.releases.find((item) => item.version === normalized) ?? null
    if (!release) {
      try {
        release = await fetchReleaseByTag(normalized)
      } catch (error) {
        if (!installedMap.has(normalized)) {
          throw error
        }
      }
    }
    if (!release) {
      const localItem = installedMap.get(normalized)
      if (!localItem) {
        throw badRequest(`未在 GitHub Releases 中找到版本 v${normalized}`)
      }
      return {
        version: normalized,
        tag: `v${normalized}`,
        name: `本地已缓存版本 v${normalized}`,
        body: '',
        publishedAt: localItem.installedAt || null,
        htmlUrl: `https://github.com/${cfg.githubRepo}/releases/tag/v${normalized}`,
        breakingHints: [],
        hasBundle: false,
        bundleSizeBytes: localItem.sizeBytes ?? 0,
        installedLocally: true,
        isCurrent: normalized === currentVersion,
        isImageVersion: normalized === imageVersion,
      }
    }
    return serializeReleaseItem(release, { installedMap, currentVersion, imageVersion })
  }

  const acquireTaskLock = async (taskId) => {
    const client = getRedisClient()
    const ok = await client.set(RedisKeys.systemUpdate.taskLock, taskId, 'EX', TTL.systemUpdateTaskLock, 'NX')
    if (ok !== 'OK') {
      throw conflict('已有系统更新或回滚任务正在执行，请等待完成')
    }
  }

  const releaseTaskLock = async (taskId) => {
    try {
      await getRedisClient().eval(RedisLua.lock.compareAndDel, 1, RedisKeys.systemUpdate.taskLock, taskId)
    } catch (error) {
      logger.warn('Failed to release system update task lock', { error: error?.message, taskId })
    }
  }

  const executeTaskWithLock = async ({ action, targetVersion, targetMode, actor, worker }) => {
    const cfg = getCfg()
    const capability = evaluateSelfUpdateCapability({ cfg, platform: getPlatform(), arch: getArch() })
    if (!capability.canSelfUpdate) {
      throw badRequest(capability.disabledReason)
    }
    const taskId = crypto.randomUUID()
    await acquireTaskLock(taskId)
    const task = {
      id: taskId,
      bootId,
      action,
      targetVersion,
      targetMode,
      fromVersion: cfg.currentVersion,
      fromSource: cfg.activeSource,
      actor: actor || 'admin',
      state: 'running',
      stage: 'checking',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      message: '正在准备更新任务...',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    }
    try {
      await saveTaskState(task)
    } catch (error) {
      await releaseTaskLock(taskId)
      throw error
    }

    const updateProgress = async (patch) => {
      Object.assign(task, patch)
      await saveTaskState(task)
    }

    const run = async () => {
      const client = getRedisClient()
      const renewTimer = setInterval(() => {
        client
          .eval(RedisLua.tokenizer.renewLock, 1, RedisKeys.systemUpdate.taskLock, taskId, TTL.systemUpdateTaskLock)
          .catch(() => {})
      }, 30000)
      renewTimer.unref?.()

      let shouldRestart = false
      try {
        await worker({ task, updateProgress, cfg })
        shouldRestart = true
        try {
          await updateProgress({
            state: 'restarting',
            stage: 'restarting',
            percent: 100,
            message: `已切换至 v${targetVersion}，正在优雅重启服务...`,
            finishedAt: new Date().toISOString(),
          })
        } catch (progressError) {
          logger.warn('Failed to write restarting state before restart', {
            error: progressError?.message,
            taskId,
          })
        }
      } catch (error) {
        logger.error('System update task failed', { error, taskId, action, targetVersion })
        try {
          await updateProgress({
            state: 'failed',
            stage: 'failed',
            error: error?.message || '更新执行失败',
            message: error?.message || '更新执行失败',
            finishedAt: new Date().toISOString(),
          })
        } catch (progressError) {
          logger.warn('Failed to persist failed task state', { error: progressError?.message, taskId })
        }
      } finally {
        clearInterval(renewTimer)
        await releaseTaskLock(taskId)
        if (shouldRestart) {
          const timer = setTimeout(() => {
            try {
              requestRestart()
            } catch (error) {
              logger.error('Failed to trigger graceful restart after self-update', { error })
            }
          }, restartDelayMs)
          timer.unref?.()
        }
      }
    }

    activePromise = run().catch((error) => {
      logger.error('System update background task unexpected error', { error, taskId })
    })
    return { ...task }
  }

  const startInstallVersion = async ({ version, actor = 'admin' }) => {
    const cfg = getCfg()
    const normalized = normalizeVersion(version)
    if (!normalized) {
      throw badRequest('请提供有效的语义化版本号（如 1.2.3）')
    }
    const currentVersion = normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion
    if (normalized === currentVersion && cfg.activeSource === 'runtime') {
      throw badRequest(`当前已在运行热更版本 v${normalized}`)
    }
    if (normalized === currentVersion && cfg.activeSource === 'image') {
      throw badRequest(`当前已在运行基础镜像版本 v${normalized}`)
    }

    return executeTaskWithLock({
      action: 'install',
      targetVersion: normalized,
      targetMode: 'runtime',
      actor,
      worker: async ({ task, updateProgress }) => {
        const platform = getPlatform()
        const arch = getArch()
        const nodeMajor = getNodeMajor()
        const targetDir = releaseDirFor(cfg.runtimeRoot, normalized)

        // 若本地已保留完整目标版本，直接复检兼容性后秒级切换，避免重复下载
        if (await isReleaseDirectoryValid(targetDir)) {
          await updateProgress({
            stage: 'checking',
            percent: 25,
            message: `检测到本地已缓存 v${normalized}，正在核验兼容性...`,
          })
          await assertLocalReleaseCompatible({
            targetDir,
            version: normalized,
            platform,
            arch,
            nodeMajor,
            runtimeAbi: cfg.runtimeAbi,
          })
          await updateProgress({
            stage: 'smoke_testing',
            percent: 65,
            message: `正在对本地 v${normalized} 执行启动前自检...`,
          })
          await prepareReleaseRuntimeLinks(targetDir, {
            imageRoot: cfg.imageRoot,
            dataDir: cfg.dataDir,
            logsDir: cfg.logsDir,
          })
          await runSmokeTest(targetDir)
        } else {
          await updateProgress({ stage: 'checking', percent: 5, message: `正在获取 v${normalized} 发布清单...` })
          const { releases } = await fetchReleases({ force: false, page: 1, perPage: DEFAULT_RELEASES_PER_PAGE }).catch(
            () => ({ releases: [] }),
          )
          let release = releases.find((item) => item.version === normalized) ?? null
          if (!release || !release.hasBundle) {
            const exact = await fetchReleaseByTag(normalized)
            if (exact) {
              release = exact
            }
          }
          if (!release) {
            throw new Error(`未在 GitHub Releases 中找到版本 v${normalized}`)
          }
          if (!release.hasBundle || !release.bundleAsset) {
            throw new Error(
              `版本 v${normalized} 未附带 ${cfg.supportedPlatform}/${cfg.supportedArch} 在线运行包，请使用 docker compose pull 切换`,
            )
          }

          let remoteManifest = null
          if (release.manifestAsset) {
            const manifestText = await fetchTextAsset(release.manifestAsset.url)
            remoteManifest = JSON.parse(manifestText)
            const compat = evaluateCompatibility({
              manifest: remoteManifest,
              platform,
              arch,
              nodeMajor,
              runtimeAbi: cfg.runtimeAbi,
            })
            if (!compat.compatible) {
              throw new Error(compat.reason)
            }
          }

          let expectedSha256 = ''
          if (release.checksumAsset) {
            const sums = parseSha256Sums(await fetchTextAsset(release.checksumAsset.url))
            expectedSha256 = sums.get(release.bundleAsset.name) ?? ''
          }
          if (!expectedSha256 && isValidSha256(remoteManifest?.sha256)) {
            expectedSha256 = remoteManifest.sha256.toLowerCase()
          }
          if (!expectedSha256 && release.bundleAsset.digest?.startsWith('sha256:')) {
            expectedSha256 = release.bundleAsset.digest.slice(7).toLowerCase()
          }
          if (!isValidSha256(expectedSha256)) {
            throw new Error('发布资源缺少有效的 SHA256 校验和，已拒绝下载安装')
          }

          const stageDir = stagingRoot(cfg.runtimeRoot)
          await fsp.mkdir(stageDir, { recursive: true })
          const archivePath = path.join(stageDir, `${task.id}.tar.gz`)
          const extractDir = path.join(stageDir, `extract-${task.id}`)

          try {
            await updateProgress({
              stage: 'downloading',
              percent: 10,
              totalBytes: release.bundleAsset.sizeBytes,
              message: `正在下载 ${release.bundleAsset.name}...`,
            })
            const downloaded = await downloadBundleWithHash({
              url: release.bundleAsset.url,
              destination: archivePath,
              maxBytes: cfg.maxBundleBytes,
              onProgress: async ({ downloadedBytes, totalBytes }) => {
                const ratio = totalBytes > 0 ? Math.min(1, downloadedBytes / totalBytes) : 0
                await updateProgress({
                  stage: 'downloading',
                  downloadedBytes,
                  totalBytes,
                  percent: 10 + Math.round(ratio * 55),
                  message: `正在下载 ${release.bundleAsset.name} (${Math.round(ratio * 100)}%)`,
                })
              },
            })

            await updateProgress({ stage: 'verifying', percent: 70, message: '正在校验运行包 SHA256...' })
            if (downloaded.sha256 !== expectedSha256) {
              throw new Error('运行包 SHA256 校验不匹配，已中止安装')
            }

            await updateProgress({ stage: 'extracting', percent: 76, message: '正在校验压缩包路径并解压...' })
            await extractTarGz(archivePath, extractDir)

            if (!(await isReleaseDirectoryValid(extractDir))) {
              throw new Error('解压后的运行包缺少关键入口文件（VERSION / src/app.js / 前端 dist）')
            }

            const embeddedVersion = normalizeVersion(
              (await fsp.readFile(path.join(extractDir, 'VERSION'), 'utf8')).trim(),
            )
            if (embeddedVersion !== normalized) {
              throw new Error(`运行包内部 VERSION (${embeddedVersion}) 与目标版本 (${normalized}) 不一致`)
            }

            const embeddedManifest = JSON.parse(
              await fsp.readFile(path.join(extractDir, 'runtime-manifest.json'), 'utf8'),
            )
            const compat = evaluateCompatibility({
              manifest: embeddedManifest,
              platform,
              arch,
              nodeMajor,
              runtimeAbi: cfg.runtimeAbi,
            })
            if (!compat.compatible) {
              throw new Error(compat.reason)
            }
            if (embeddedManifest.version !== normalized) {
              throw new Error('运行包内 runtime-manifest.json 版本号不匹配')
            }

            await fsp.writeFile(
              path.join(extractDir, 'runtime-manifest.json'),
              `${JSON.stringify(
                {
                  ...embeddedManifest,
                  sha256: downloaded.sha256,
                  sizeBytes: downloaded.sizeBytes,
                  installedAt: new Date().toISOString(),
                },
                null,
                2,
              )}\n`,
              'utf8',
            )

            await updateProgress({ stage: 'smoke_testing', percent: 84, message: '正在执行启动前语法与配置自检...' })
            await prepareReleaseRuntimeLinks(extractDir, {
              imageRoot: cfg.imageRoot,
              dataDir: cfg.dataDir,
              logsDir: cfg.logsDir,
            })
            await runSmokeTest(extractDir)

            await updateProgress({ stage: 'switching', percent: 92, message: '正在原子写入版本目录...' })
            await fsp.mkdir(path.dirname(targetDir), { recursive: true })
            await fsp.rm(targetDir, { recursive: true, force: true })
            await fsp.rename(extractDir, targetDir)
          } finally {
            await fsp.rm(archivePath, { force: true }).catch(() => {})
            await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {})
          }
        }

        await updateProgress({ stage: 'switching', percent: 95, message: '正在原子切换活动版本并配置崩溃回滚锚点...' })
        const previousState = await readRuntimeState(cfg.runtimeRoot)
        const fallback =
          cfg.activeSource === 'runtime'
            ? { mode: 'runtime', version: currentVersion }
            : { mode: 'image', version: normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion }

        await switchCurrentSymlink(cfg.runtimeRoot, targetDir)
        await writeRuntimeStateAtomic(cfg.runtimeRoot, {
          ...previousState,
          mode: 'runtime',
          activeVersion: normalized,
          previousVersion: cfg.activeSource === 'runtime' ? currentVersion : previousState.previousVersion,
          imageVersionAtSwitch: normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion,
          pending: {
            taskId: task.id,
            mode: 'runtime',
            version: normalized,
            fallback,
            startedAt: new Date().toISOString(),
          },
        })
        try {
          await pruneOldReleases(cfg.runtimeRoot, {
            keepVersions: [normalized, fallback.mode === 'runtime' ? fallback.version : null].filter(Boolean),
            maxHistory: cfg.maxHistory,
          })
          await cleanupStaging(cfg.runtimeRoot)
        } catch (error) {
          logger.warn('Version switch committed, but old runtime files could not be cleaned up', {
            taskId: task.id,
            version: normalized,
            error: error?.message,
          })
        }
      },
    })
  }

  const startRollback = async ({ version = '', target = 'runtime', actor = 'admin' }) => {
    const cfg = getCfg()
    const currentVersion = normalizeVersion(cfg.currentVersion) ?? cfg.currentVersion
    const imageVersion = normalizeVersion(cfg.imageVersion) ?? cfg.imageVersion

    if (target === 'image') {
      if (cfg.activeSource === 'image') {
        throw badRequest('当前已在运行基础镜像版本，无需恢复')
      }
      return executeTaskWithLock({
        action: 'restore-image',
        targetVersion: imageVersion,
        targetMode: 'image',
        actor,
        worker: async ({ task, updateProgress }) => {
          await updateProgress({ stage: 'switching', percent: 70, message: `正在切回基础镜像版本 v${imageVersion}...` })
          const previousState = await readRuntimeState(cfg.runtimeRoot)
          await writeRuntimeStateAtomic(cfg.runtimeRoot, {
            ...previousState,
            mode: 'image',
            activeVersion: null,
            previousVersion: currentVersion,
            imageVersionAtSwitch: imageVersion,
            pending: {
              taskId: task.id,
              mode: 'image',
              version: imageVersion,
              fallback: { mode: 'runtime', version: currentVersion },
              startedAt: new Date().toISOString(),
            },
          })
        },
      })
    }

    const state = await readRuntimeState(cfg.runtimeRoot)
    const targetVersion = normalizeVersion(version || state.previousVersion)
    if (!targetVersion) {
      throw badRequest('没有可回滚的历史版本')
    }
    if (cfg.activeSource === 'runtime' && targetVersion === currentVersion) {
      throw badRequest(`当前已在运行版本 v${targetVersion}`)
    }
    const targetDir = releaseDirFor(cfg.runtimeRoot, targetVersion)
    if (!(await isReleaseDirectoryValid(targetDir))) {
      throw badRequest(`本地历史版本 v${targetVersion} 不存在或文件不完整，可从 Release 列表重新下载安装`)
    }

    const platform = getPlatform()
    const arch = getArch()
    const nodeMajor = getNodeMajor()
    try {
      await assertLocalReleaseCompatible({
        targetDir,
        version: targetVersion,
        platform,
        arch,
        nodeMajor,
        runtimeAbi: cfg.runtimeAbi,
      })
    } catch (error) {
      throw badRequest(error?.message || `本地历史版本 v${targetVersion} 与当前运行环境不兼容`)
    }

    return executeTaskWithLock({
      action: 'rollback',
      targetVersion,
      targetMode: 'runtime',
      actor,
      worker: async ({ task, updateProgress }) => {
        await updateProgress({
          stage: 'checking',
          percent: 25,
          message: `正在核验历史版本 v${targetVersion} 兼容性...`,
        })
        await assertLocalReleaseCompatible({
          targetDir,
          version: targetVersion,
          platform,
          arch,
          nodeMajor,
          runtimeAbi: cfg.runtimeAbi,
        })
        await updateProgress({ stage: 'smoke_testing', percent: 50, message: `正在校验历史版本 v${targetVersion}...` })
        await prepareReleaseRuntimeLinks(targetDir, {
          imageRoot: cfg.imageRoot,
          dataDir: cfg.dataDir,
          logsDir: cfg.logsDir,
        })
        await runSmokeTest(targetDir)

        await updateProgress({ stage: 'switching', percent: 80, message: `正在切换至历史版本 v${targetVersion}...` })
        const previousState = await readRuntimeState(cfg.runtimeRoot)
        const fallback =
          cfg.activeSource === 'runtime'
            ? { mode: 'runtime', version: currentVersion }
            : { mode: 'image', version: imageVersion }
        await switchCurrentSymlink(cfg.runtimeRoot, targetDir)
        await writeRuntimeStateAtomic(cfg.runtimeRoot, {
          ...previousState,
          mode: 'runtime',
          activeVersion: targetVersion,
          previousVersion: cfg.activeSource === 'runtime' ? currentVersion : previousState.previousVersion,
          imageVersionAtSwitch: imageVersion,
          pending: {
            taskId: task.id,
            mode: 'runtime',
            version: targetVersion,
            fallback,
            startedAt: new Date().toISOString(),
          },
        })
      },
    })
  }

  const dismissRollbackNotice = async () => {
    const cfg = getCfg()
    const lockId = crypto.randomUUID()
    await acquireTaskLock(lockId)
    try {
      const state = await readRuntimeState(cfg.runtimeRoot)
      await writeRuntimeStateAtomic(cfg.runtimeRoot, { ...state, lastRollback: null })
      return { dismissed: true }
    } finally {
      await releaseTaskLock(lockId)
    }
  }

  const waitForActiveTask = async () => {
    if (activePromise) {
      await activePromise
    }
  }

  return {
    getStatus,
    getRuntimeStatus,
    getReleasesPage,
    lookupRelease,
    getTaskState,
    startInstallVersion,
    startRollback,
    dismissRollbackNotice,
    waitForActiveTask,
  }
}

export const systemUpdateService = createSystemUpdateService()
