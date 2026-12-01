import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RESTART_EXIT_CODE,
  RUNTIME_ABI,
  SUPPORTED_BUNDLE_ARCH,
  SUPPORTED_BUNDLE_PLATFORM,
} from '../src/modules/system_update/system_update_version.js'
import { env } from './env.js'

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const readVersionFile = (root) => {
  try {
    return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim() || '1.0.0'
  } catch {
    return '1.0.0'
  }
}

const parsePositiveInt = (value, fallback, max = 100) => {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback
  }
  return Math.min(parsed, max)
}

export { RESTART_EXIT_CODE, RUNTIME_ABI, SUPPORTED_BUNDLE_ARCH, SUPPORTED_BUNDLE_PLATFORM }

export const buildSelfUpdateConfig = (overrides = {}) => {
  const projectRoot = overrides.projectRoot ?? defaultProjectRoot
  const imageRoot = overrides.imageRoot ?? env.get('CRS_IMAGE_ROOT', projectRoot)
  const dataDir = overrides.dataDir ?? path.join(imageRoot, 'data')
  const logsDir = overrides.logsDir ?? path.join(imageRoot, 'logs')
  const runtimeRoot = overrides.runtimeRoot ?? env.get('CRS_RUNTIME_ROOT', path.join(dataDir, 'runtime'))
  const currentVersion = overrides.currentVersion ?? readVersionFile(projectRoot)
  const imageVersion = overrides.imageVersion ?? env.get('CRS_IMAGE_VERSION', readVersionFile(imageRoot))
  const supervisorManaged = overrides.supervisorManaged ?? env.get('CRS_SUPERVISOR_MANAGED', '') === '1'
  const activeSource =
    overrides.activeSource ?? (env.get('CRS_ACTIVE_SOURCE', 'image') === 'runtime' ? 'runtime' : 'image')
  const activeRelease = overrides.activeRelease ?? env.get('CRS_ACTIVE_RELEASE', '')

  return {
    githubRepo: overrides.githubRepo ?? env.get('CRS_GITHUB_REPO', 'SunSeekerX/claude-relay-service'),
    projectRoot,
    imageRoot,
    dataDir,
    logsDir,
    runtimeRoot,
    currentVersion,
    imageVersion,
    supervisorManaged,
    activeSource,
    activeRelease,
    enabled: overrides.enabled ?? env.get('CRS_SELF_UPDATE_ENABLED', 'true') !== 'false',
    // DEC_20261201_165758 本地保留最近 2 个历史版本做秒级回滚
    maxHistory: overrides.maxHistory ?? parsePositiveInt(env.get('CRS_SELF_UPDATE_MAX_HISTORY'), 2, 10),
    runtimeAbi: overrides.runtimeAbi ?? RUNTIME_ABI,
    restartExitCode:
      overrides.restartExitCode ?? parsePositiveInt(env.get('CRS_RESTART_EXIT_CODE'), RESTART_EXIT_CODE, 254),
    maxBundleBytes: overrides.maxBundleBytes ?? 300 * 1024 * 1024,
    supportedPlatform: overrides.supportedPlatform ?? SUPPORTED_BUNDLE_PLATFORM,
    supportedArch: overrides.supportedArch ?? SUPPORTED_BUNDLE_ARCH,
    healthTimeoutMs:
      overrides.healthTimeoutMs ?? parsePositiveInt(env.get('CRS_SELF_UPDATE_HEALTH_TIMEOUT_MS'), 45000, 300000),
    // 启动通过 /health 后再持续稳定观察 30 秒才撤掉崩溃自动回滚锚点
    stableWindowMs:
      overrides.stableWindowMs ?? parsePositiveInt(env.get('CRS_SELF_UPDATE_STABLE_WINDOW_MS'), 30000, 300000),
    port: overrides.port ?? parsePositiveInt(env.get('PORT'), 3000, 65535),
  }
}

export const selfUpdateConfig = buildSelfUpdateConfig()
