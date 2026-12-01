import crypto from 'node:crypto'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { compareVersions, normalizeVersion } from './system_update_version.js'

const STATE_FILE = 'state.json'
const PREVIOUS_STATE_FILE = '.previous-state.json'
const BOOT_RESULT_FILE = 'boot-result.json'
const RELEASES_DIR = 'releases'
const STAGING_DIR = 'staging'
const CURRENT_LINK = 'current'

export const createDefaultState = () => ({
  schemaVersion: 1,
  mode: 'image',
  activeVersion: null,
  previousVersion: null,
  imageVersionAtSwitch: null,
  pending: null,
  lastRollback: null,
  lastTransition: null,
  updatedAt: null,
})

export const runtimeStatePath = (runtimeRoot) => path.join(runtimeRoot, STATE_FILE)
export const releasesRoot = (runtimeRoot) => path.join(runtimeRoot, RELEASES_DIR)
export const stagingRoot = (runtimeRoot) => path.join(runtimeRoot, STAGING_DIR)
export const currentLinkPath = (runtimeRoot) => path.join(runtimeRoot, CURRENT_LINK)

export const releaseDirFor = (runtimeRoot, version) => {
  const normalized = normalizeVersion(version)
  if (!normalized) {
    throw new Error(`无效版本号: ${version}`)
  }
  const base = path.resolve(releasesRoot(runtimeRoot))
  const target = path.resolve(base, `v${normalized}`)
  const rel = path.relative(base, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('版本目录越界')
  }
  return target
}

const rollbackRuntimeState = (state, fallback, reason, at = new Date().toISOString()) => {
  const { pending } = state
  const failedVersion = pending?.version ?? state.activeVersion
  const rollback = {
    taskId: pending?.taskId,
    fromVersion: failedVersion,
    toVersion: fallback.version,
    toMode: fallback.mode,
    reason,
    at,
  }
  return {
    ...state,
    mode: fallback.mode,
    activeVersion: fallback.mode === 'runtime' ? fallback.version : null,
    previousVersion: state.previousVersion === failedVersion ? null : state.previousVersion,
    pending: null,
    lastRollback: rollback,
    lastTransition: pending?.taskId
      ? {
          taskId: pending.taskId,
          mode: pending.mode,
          version: pending.version,
          status: 'failed',
          finishedAt: at,
          rollback,
        }
      : state.lastTransition,
  }
}

const applyBootResult = (state, result) => {
  const { pending } = state
  if (!pending?.taskId || result?.taskId !== pending.taskId) {
    return state
  }
  if (result.status === 'complete') {
    return {
      ...state,
      pending: null,
      lastTransition: {
        taskId: pending.taskId,
        mode: pending.mode,
        version: pending.version,
        status: 'complete',
        finishedAt: result.at,
      },
    }
  }
  if (result.status === 'failed') {
    return rollbackRuntimeState(state, result.fallback ?? pending.fallback, result.reason, result.at)
  }
  return state
}

export const readRuntimeState = async (runtimeRoot) => {
  let state
  try {
    const parsed = JSON.parse(await fsp.readFile(runtimeStatePath(runtimeRoot), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) {
      return createDefaultState()
    }
    state = { ...createDefaultState(), ...parsed }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return createDefaultState()
    }
    throw error
  }
  if (!state.pending?.taskId) {
    return state
  }
  try {
    const result = JSON.parse(await fsp.readFile(path.join(runtimeRoot, BOOT_RESULT_FILE), 'utf8'))
    return applyBootResult(state, result)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return state
    }
    throw error
  }
}

const writeJsonAtomic = async (runtimeRoot, filename, document, backup = false) => {
  await fsp.mkdir(runtimeRoot, { recursive: true })
  const target = path.join(runtimeRoot, filename)
  const staged = path.join(runtimeRoot, `.${crypto.randomUUID()}.${filename}`)
  await fsp.writeFile(staged, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' })
  try {
    if (backup) {
      try {
        await fsp.copyFile(target, path.join(runtimeRoot, PREVIOUS_STATE_FILE))
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error
        }
      }
    }
    await fsp.rename(staged, target)
  } finally {
    await fsp.rm(staged, { force: true }).catch(() => {})
  }
  return document
}

export const writeRuntimeStateAtomic = async (runtimeRoot, state) =>
  writeJsonAtomic(
    runtimeRoot,
    STATE_FILE,
    {
      ...createDefaultState(),
      ...state,
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
    },
    true,
  )

// 守护进程只写观察结果，不与应用争写版本选择；读取时按任务 ID 合并。
export const recordRuntimeBootResult = async (runtimeRoot, pending, result) => {
  if (!pending?.taskId) {
    throw new Error('版本切换记录缺少任务 ID，无法确认启动结果')
  }
  await writeJsonAtomic(runtimeRoot, BOOT_RESULT_FILE, {
    ...result,
    taskId: pending.taskId,
    at: new Date().toISOString(),
  })
  return readRuntimeState(runtimeRoot)
}

const replaceSymlink = async (target, linkPath) => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await fsp.mkdir(path.dirname(linkPath), { recursive: true })
  if (process.platform === 'win32') {
    await fsp.rm(linkPath, { recursive: true, force: true })
    await fsp.symlink(target, linkPath, linkType)
    return
  }
  const staged = `${linkPath}.${crypto.randomUUID()}.tmp`
  await fsp.symlink(target, staged, linkType)
  try {
    await fsp.rename(staged, linkPath)
  } catch (error) {
    await fsp.rm(staged, { force: true }).catch(() => {})
    throw error
  }
}

export const switchCurrentSymlink = async (runtimeRoot, targetDir) => {
  await replaceSymlink(path.resolve(targetDir), currentLinkPath(runtimeRoot))
}

export const prepareReleaseRuntimeLinks = async (releaseDir, { imageRoot, dataDir, logsDir }) => {
  await fsp.mkdir(dataDir, { recursive: true })
  await fsp.mkdir(logsDir, { recursive: true })

  for (const [name, target] of [
    ['data', path.resolve(dataDir)],
    ['logs', path.resolve(logsDir)],
  ]) {
    const linkPath = path.join(releaseDir, name)
    let needsLink = true
    try {
      const stat = await fsp.lstat(linkPath)
      if (stat.isSymbolicLink()) {
        const existing = await fsp.readlink(linkPath)
        if (path.resolve(path.dirname(linkPath), existing) === target) {
          needsLink = false
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error
      }
    }
    if (needsLink) {
      await fsp.rm(linkPath, { recursive: true, force: true })
      await replaceSymlink(target, linkPath)
    }
  }

  // 确保 config/config.js 就绪：优先沿用基础镜像内已有 config.js，否则复制新版本 config.example.js
  const releaseConfigFile = path.join(releaseDir, 'config', 'config.js')
  const releaseExampleFile = path.join(releaseDir, 'config', 'config.example.js')
  const imageConfigFile = path.join(imageRoot, 'config', 'config.js')
  try {
    await fsp.access(releaseConfigFile)
  } catch {
    try {
      await fsp.copyFile(imageConfigFile, releaseConfigFile)
    } catch {
      await fsp.copyFile(releaseExampleFile, releaseConfigFile)
    }
  }
}

export const isReleaseDirectoryValid = async (releaseDir) => {
  for (const rel of ['VERSION', 'src/app.js', 'web/admin-spa/dist/index.html', 'package.json']) {
    try {
      const stat = await fsp.stat(path.join(releaseDir, rel))
      if (!stat.isFile()) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

export const listInstalledReleases = async (runtimeRoot) => {
  const root = releasesRoot(runtimeRoot)
  let entries
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  }
  const items = []
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const version = normalizeVersion(entry.name)
    if (!version) {
      continue
    }
    const dir = path.join(root, entry.name)
    const valid = await isReleaseDirectoryValid(dir)
    let manifest
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(dir, 'runtime-manifest.json'), 'utf8'))
    } catch {
      manifest = null
    }
    let installedAt = manifest?.installedAt ?? null
    try {
      const stat = await fsp.stat(dir)
      if (!installedAt) {
        installedAt = stat.mtime.toISOString()
      }
    } catch {
      // ignore
    }
    items.push({
      version,
      dir,
      valid,
      installedAt,
      sizeBytes: manifest?.sizeBytes ?? null,
      commit: manifest?.commit ?? '',
      builtAt: manifest?.builtAt ?? null,
      manifest,
    })
  }
  return items.sort((left, right) => compareVersions(right.version, left.version))
}

export const pruneOldReleases = async (runtimeRoot, { keepVersions = [], maxHistory = 2 } = {}) => {
  const state = await readRuntimeState(runtimeRoot)
  const installed = await listInstalledReleases(runtimeRoot)
  const protectedSet = new Set(
    [
      state.activeVersion,
      state.previousVersion,
      state.pending?.version,
      state.pending?.fallback?.version,
      ...keepVersions,
    ]
      .map((item) => normalizeVersion(item))
      .filter(Boolean),
  )

  const candidates = installed
    .filter((item) => !protectedSet.has(item.version))
    .sort((left, right) => {
      const leftTime = left.installedAt ? Date.parse(left.installedAt) : 0
      const rightTime = right.installedAt ? Date.parse(right.installedAt) : 0
      return rightTime - leftTime || compareVersions(right.version, left.version)
    })

  // 计算除 active 外还需保留多少个历史版本：protected 中非 active 的版本已计入历史配额
  const nonActiveProtectedCount = [...protectedSet].filter(
    (version) => version !== normalizeVersion(state.activeVersion),
  ).length
  const remainingSlots = Math.max(0, maxHistory - nonActiveProtectedCount)
  const toRemove = candidates.slice(remainingSlots)
  const removed = []
  for (const item of toRemove) {
    await fsp.rm(item.dir, { recursive: true, force: true })
    removed.push(item.version)
  }
  return removed
}

export const cleanupStaging = async (runtimeRoot) => {
  const dir = stagingRoot(runtimeRoot)
  try {
    const entries = await fsp.readdir(dir)
    await Promise.all(entries.map((entry) => fsp.rm(path.join(dir, entry), { recursive: true, force: true })))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
  }
}

export const resolveBootTarget = async ({ imageRoot, imageVersion, dataDir, logsDir, runtimeRoot }) => {
  const normalizedImageVersion = normalizeVersion(imageVersion) ?? '1.0.0'
  const state = await readRuntimeState(runtimeRoot)

  // 防旧包盖新镜像：如果基础镜像本身被运维手动 pull 升级到了更新版本，且不低于当前热更版本，自动切回基础镜像
  if (
    state.mode === 'runtime' &&
    state.activeVersion &&
    state.imageVersionAtSwitch &&
    compareVersions(normalizedImageVersion, state.imageVersionAtSwitch) > 0 &&
    compareVersions(normalizedImageVersion, state.activeVersion) >= 0
  ) {
    const nextState = await writeRuntimeStateAtomic(runtimeRoot, {
      ...state,
      mode: 'image',
      previousVersion: state.activeVersion,
      activeVersion: null,
      imageVersionAtSwitch: normalizedImageVersion,
      pending: null,
    })
    return {
      mode: 'image',
      version: normalizedImageVersion,
      dir: fs.realpathSync(imageRoot),
      state: nextState,
      reason: 'image-upgraded',
    }
  }

  if (state.mode === 'runtime' && state.activeVersion) {
    const dir = releaseDirFor(runtimeRoot, state.activeVersion)
    if (await isReleaseDirectoryValid(dir)) {
      await prepareReleaseRuntimeLinks(dir, { imageRoot, dataDir, logsDir })
      await switchCurrentSymlink(runtimeRoot, dir).catch(() => {})
      return {
        mode: 'runtime',
        version: state.activeVersion,
        dir: fs.realpathSync(dir),
        state,
        reason: 'runtime-active',
      }
    }
    // 当前激活版本目录损坏，优先回退到 previousVersion，其次基础镜像
    if (state.previousVersion) {
      const fallbackDir = releaseDirFor(runtimeRoot, state.previousVersion)
      if (await isReleaseDirectoryValid(fallbackDir)) {
        await prepareReleaseRuntimeLinks(fallbackDir, { imageRoot, dataDir, logsDir })
        await switchCurrentSymlink(runtimeRoot, fallbackDir).catch(() => {})
        const nextState = await writeRuntimeStateAtomic(runtimeRoot, {
          ...rollbackRuntimeState(
            state,
            { mode: 'runtime', version: state.previousVersion },
            `版本 v${state.activeVersion} 运行目录不完整，启动前已自动回退`,
          ),
          previousVersion: null,
        })
        return {
          mode: 'runtime',
          version: state.previousVersion,
          dir: fs.realpathSync(fallbackDir),
          state: nextState,
          reason: 'corrupt-fallback-runtime',
        }
      }
    }
    const nextState = await writeRuntimeStateAtomic(
      runtimeRoot,
      rollbackRuntimeState(
        state,
        { mode: 'image', version: normalizedImageVersion },
        `版本 v${state.activeVersion} 运行目录不完整，启动前已自动回退到基础镜像`,
      ),
    )
    return {
      mode: 'image',
      version: normalizedImageVersion,
      dir: fs.realpathSync(imageRoot),
      state: nextState,
      reason: 'corrupt-fallback-image',
    }
  }

  return {
    mode: 'image',
    version: normalizedImageVersion,
    dir: fs.realpathSync(imageRoot),
    state,
    reason: 'image-default',
  }
}
