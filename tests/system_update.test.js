import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs, { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { RedisLua } from '../src/infra/redis_lua.js'
import { RedisKeys } from '../src/infra/redis_key.js'
import { buildSelfUpdateConfig } from '../config/self_update.js'

const execFileAsync = promisify(execFile)
import { packageRuntimeBundle } from '../scripts/package_runtime_bundle.js'
import { runSupervisor } from '../scripts/runtime_supervisor.js'
import {
  createSystemUpdateService,
  evaluateSelfUpdateCapability,
} from '../src/modules/system_update/system_update_service.js'
import {
  listInstalledReleases,
  prepareReleaseRuntimeLinks,
  pruneOldReleases,
  readRuntimeState,
  recordRuntimeBootResult,
  releaseDirFor,
  resolveBootTarget,
  writeRuntimeStateAtomic,
} from '../src/modules/system_update/system_update_store.js'
import {
  bundleAssetName,
  compareVersions,
  detectBreakingHints,
  evaluateCompatibility,
  normalizeVersion,
  parseSha256Sums,
  validateTarEntries,
} from '../src/modules/system_update/system_update_version.js'

let workDir

const createMiniAppTree = async (dir, version, extra = {}) => {
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(dir, 'config'), { recursive: true })
  await fsp.mkdir(path.join(dir, 'resources'), { recursive: true })
  await fsp.mkdir(path.join(dir, 'scripts'), { recursive: true })
  await fsp.mkdir(path.join(dir, 'web', 'admin-spa', 'dist'), { recursive: true })
  await fsp.mkdir(path.join(dir, 'node_modules'), { recursive: true })

  await fsp.writeFile(path.join(dir, 'VERSION'), `${version}\n`, 'utf8')
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture-crs', version }), 'utf8')
  await fsp.writeFile(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8')
  await fsp.writeFile(path.join(dir, 'src', 'app.js'), 'export const booted = true\n', 'utf8')
  await fsp.writeFile(path.join(dir, 'config', 'config.example.js'), 'export const config = {}\n', 'utf8')
  await fsp.writeFile(
    path.join(dir, 'web', 'admin-spa', 'dist', 'index.html'),
    '<!doctype html><html></html>\n',
    'utf8',
  )
  if (extra.withSensitiveFiles) {
    await fsp.writeFile(path.join(dir, 'config', 'config.js'), 'export const secret = "must-not-pack"\n', 'utf8')
    await fsp.mkdir(path.join(dir, 'data'), { recursive: true })
    await fsp.writeFile(path.join(dir, 'data', 'init.json'), '{"secret":1}\n', 'utf8')
  }
  if (extra.manifest) {
    await fsp.writeFile(path.join(dir, 'runtime-manifest.json'), JSON.stringify(extra.manifest), 'utf8')
  }
}

const createMemoryRedis = () => {
  const store = new Map()
  return {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value, ...args) => {
      if (args.includes('NX') && store.has(key)) {
        return null
      }
      store.set(key, value)
      return 'OK'
    },
    eval: async (_script, _numKeys, key, expected, replacement) => {
      if (store.get(key) !== expected) {
        return 0
      }
      if (_script === RedisLua.systemUpdate.compareTaskAndSet) {
        store.set(key, replacement)
        return 1
      }
      if (_script.includes('EXPIRE')) {
        return 1
      }
      store.delete(key)
      return 1
    },
    _store: store,
  }
}

beforeEach(async () => {
  const base = path.resolve('.agent_tmp/20261201_system_update_tests')
  await fsp.mkdir(base, { recursive: true })
  workDir = await fsp.mkdtemp(path.join(base, 'case-'))
})

afterEach(async () => {
  if (workDir) {
    await fsp.rm(workDir, { recursive: true, force: true })
  }
})

describe('system_update_version pure helpers', () => {
  test('normalizes and compares semver versions accurately', () => {
    expect(normalizeVersion('v1.12.3')).toBe('1.12.3')
    expect(normalizeVersion('1.2.0')).toBe('1.2.0')
    expect(normalizeVersion('1.2.3-beta.1')).toBeNull()
    expect(normalizeVersion('../1.2.3')).toBeNull()
    expect(compareVersions('1.2.3', '1.10.0')).toBeLessThan(0)
    expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0)
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0)
    expect(bundleAssetName('v1.2.3', 'linux', 'amd64')).toBe('claude-relay-service-v1.2.3-linux-amd64.tar.gz')
  })

  test('parses SHA256SUMS, checks ABI/Node compatibility and blocks tar slip', () => {
    const hash = 'a'.repeat(64)
    const parsed = parseSha256Sums(`# comment\n${hash}  claude-relay-service-v1.2.3-linux-amd64.tar.gz\n`)
    expect(parsed.get('claude-relay-service-v1.2.3-linux-amd64.tar.gz')).toBe(hash)

    const validManifest = { schemaVersion: 1, platform: 'linux', arch: 'amd64', nodeMajor: 24, runtimeAbi: 1 }
    expect(
      evaluateCompatibility({ manifest: validManifest, platform: 'linux', arch: 'amd64', nodeMajor: 24, runtimeAbi: 1 })
        .compatible,
    ).toBe(true)
    expect(
      evaluateCompatibility({
        manifest: { ...validManifest, nodeMajor: 26 },
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 24,
        runtimeAbi: 1,
      }).compatible,
    ).toBe(false)
    expect(
      evaluateCompatibility({
        manifest: { ...validManifest, runtimeAbi: 2 },
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 24,
        runtimeAbi: 1,
      }).compatible,
    ).toBe(false)
    expect(
      evaluateCompatibility({ manifest: validManifest, platform: 'linux', arch: 'arm64', nodeMajor: 24, runtimeAbi: 1 })
        .compatible,
    ).toBe(false)

    expect(validateTarEntries(['VERSION', 'src/app.js', 'web/admin-spa/dist/index.html'])).toBe(true)
    expect(() => validateTarEntries(['/etc/passwd'])).toThrow('绝对路径')
    expect(() => validateTarEntries(['src/../../escape.js'])).toThrow('路径穿越')
    expect(detectBreakingHints('新增环境变量 MY_NEW_FLAG 且含破坏性变更').length).toBe(2)
  })
})

describe('system_update_store persistence, boot resolution and pruning', () => {
  test('switches back to base image when image is manually upgraded while preserving explicit downgrades', async () => {
    const imageRoot = path.join(workDir, 'image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.5.0')
    await fsp.mkdir(dataDir, { recursive: true })
    await fsp.mkdir(logsDir, { recursive: true })

    const r140 = releaseDirFor(runtimeRoot, '1.4.0')
    await createMiniAppTree(r140, '1.4.0')

    // 同一个基础镜像（1.5.0）下主动降级到 1.4.0，不应被误切回基础镜像
    await writeRuntimeStateAtomic(runtimeRoot, {
      mode: 'runtime',
      activeVersion: '1.4.0',
      imageVersionAtSwitch: '1.5.0',
    })
    const keptDowngrade = await resolveBootTarget({
      imageRoot,
      imageVersion: '1.5.0',
      dataDir,
      logsDir,
      runtimeRoot,
    })
    expect(keptDowngrade.mode).toBe('runtime')
    expect(keptDowngrade.version).toBe('1.4.0')

    // 之后运维手动 pull 升级基础镜像到 1.6.0（高于 imageVersionAtSwitch 和 activeVersion），应自动切换为镜像版本
    await fsp.writeFile(path.join(imageRoot, 'VERSION'), '1.6.0\n')
    const upgradedImage = await resolveBootTarget({
      imageRoot,
      imageVersion: '1.6.0',
      dataDir,
      logsDir,
      runtimeRoot,
    })
    expect(upgradedImage.mode).toBe('image')
    expect(upgradedImage.version).toBe('1.6.0')
    expect(upgradedImage.reason).toBe('image-upgraded')
  })

  test('prunes older releases beyond active + maxHistory(2) while keeping active and previous', async () => {
    const runtimeRoot = path.join(workDir, 'runtime')
    for (const [idx, ver] of ['1.0.1', '1.0.2', '1.0.3', '1.0.4', '1.0.5'].entries()) {
      const dir = releaseDirFor(runtimeRoot, ver)
      await createMiniAppTree(dir, ver, {
        manifest: {
          version: ver,
          installedAt: new Date(Date.UTC(2026, 10, 1 + idx)).toISOString(),
        },
      })
    }
    await writeRuntimeStateAtomic(runtimeRoot, {
      mode: 'runtime',
      activeVersion: '1.0.5',
      previousVersion: '1.0.4',
    })

    const removed = await pruneOldReleases(runtimeRoot, { maxHistory: 2 })
    expect(removed.sort()).toEqual(['1.0.1', '1.0.2'])
    const remaining = (await listInstalledReleases(runtimeRoot)).map((item) => item.version)
    expect(remaining).toEqual(['1.0.5', '1.0.4', '1.0.3'])
  })
})

describe('package_runtime_bundle and system_update_service end-to-end', () => {
  test('packages a valid bundle excluding config.js/data, installs via service, verifies SHA256, and triggers restart', async () => {
    const sourceDir = path.join(workDir, 'bundle-src')
    const outDir = path.join(workDir, 'bundle-out')
    await createMiniAppTree(sourceDir, '1.2.0', { withSensitiveFiles: true })

    const packed = await packageRuntimeBundle({
      sourceDir,
      outputDir: outDir,
      version: '1.2.0',
      platform: 'linux',
      arch: 'amd64',
      commit: 'abc1234',
      nodeMajor: 24,
    })
    expect(packed.assetName).toBe('claude-relay-service-v1.2.0-linux-amd64.tar.gz')
    const archiveBytes = await fsp.readFile(packed.archivePath)
    const checksumText = await fsp.readFile(packed.checksumPath, 'utf8')
    const manifestText = await fsp.readFile(packed.releaseManifestPath, 'utf8')
    expect(checksumText).toContain(packed.sha256)

    const imageRoot = path.join(workDir, 'live-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.1.0')
    await fsp.mkdir(dataDir, { recursive: true })
    await fsp.mkdir(logsDir, { recursive: true })

    const cfg = buildSelfUpdateConfig({
      projectRoot: imageRoot,
      imageRoot,
      dataDir,
      logsDir,
      runtimeRoot,
      currentVersion: '1.1.0',
      imageVersion: '1.1.0',
      supervisorManaged: true,
      activeSource: 'image',
    })
    const memoryRedis = createMemoryRedis()
    const requestRestart = jest.fn()

    const releasePayload = [
      {
        tag_name: 'v1.2.0',
        name: 'Release 1.2.0',
        body: 'Bug fixes and improvements',
        published_at: '2026-12-01T08:00:00Z',
        html_url: 'https://github.com/SunSeekerX/claude-relay-service/releases/tag/v1.2.0',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: packed.assetName,
            browser_download_url: 'https://objects.example.test/bundle.tar.gz',
            size: archiveBytes.length,
          },
          {
            name: 'SHA256SUMS',
            browser_download_url: 'https://objects.example.test/SHA256SUMS',
          },
          {
            name: 'runtime-manifest.json',
            browser_download_url: 'https://objects.example.test/runtime-manifest.json',
          },
        ],
      },
    ]

    const httpClient = {
      get: jest.fn(async (url) => {
        if (url.includes('/releases?')) {
          return { data: releasePayload, headers: {} }
        }
        if (url.endsWith('runtime-manifest.json')) {
          return { data: manifestText, headers: { 'content-type': 'application/json' } }
        }
        if (url.endsWith('SHA256SUMS')) {
          return { data: checksumText, headers: { 'content-type': 'text/plain' } }
        }
        if (url.endsWith('bundle.tar.gz')) {
          return {
            data: Readable.from([archiveBytes]),
            headers: { 'content-type': 'application/gzip', 'content-length': String(archiveBytes.length) },
          }
        }
        throw new Error(`unexpected url ${url}`)
      }),
    }

    const service = createSystemUpdateService({
      config: cfg,
      redisClient: memoryRedis,
      httpClient,
      requestRestart,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      restartDelayMs: 10,
    })

    const status = await service.getStatus({ force: true })
    expect(status.canSelfUpdate).toBe(true)
    expect(status.hasUpdate).toBe(true)
    expect(status.releases[0].hasBundle).toBe(true)

    const task = await service.startInstallVersion({ version: '1.2.0', actor: 'ssx' })
    expect(task.targetVersion).toBe('1.2.0')
    await service.waitForActiveTask()
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(requestRestart).toHaveBeenCalledTimes(1)
    const state = await readRuntimeState(runtimeRoot)
    expect(state.mode).toBe('runtime')
    expect(state.activeVersion).toBe('1.2.0')
    expect(state.pending).toMatchObject({
      mode: 'runtime',
      version: '1.2.0',
      fallback: { mode: 'image', version: '1.1.0' },
    })

    // 确认敏感文件未被打包进解压目录，但 config.js 已从模板补齐且 data/logs 软链已建立
    const installedDir = releaseDirFor(runtimeRoot, '1.2.0')
    const cfgContent = await fsp.readFile(path.join(installedDir, 'config', 'config.js'), 'utf8')
    expect(cfgContent).not.toContain('must-not-pack')
    expect((await fsp.lstat(path.join(installedDir, 'data'))).isSymbolicLink()).toBe(true)
  })

  test('rejects tampered SHA256 and never mutates state or restarts', async () => {
    const imageRoot = path.join(workDir, 'tamper-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.1.0')

    const cfg = buildSelfUpdateConfig({
      projectRoot: imageRoot,
      imageRoot,
      dataDir,
      logsDir,
      runtimeRoot,
      currentVersion: '1.1.0',
      imageVersion: '1.1.0',
      supervisorManaged: true,
      activeSource: 'image',
    })
    const memoryRedis = createMemoryRedis()
    const requestRestart = jest.fn()

    const httpClient = {
      get: jest.fn(async (url) => {
        if (url.includes('/releases?')) {
          return {
            data: [
              {
                tag_name: 'v1.2.1',
                name: 'Release 1.2.1',
                draft: false,
                prerelease: false,
                assets: [
                  {
                    name: 'claude-relay-service-v1.2.1-linux-amd64.tar.gz',
                    browser_download_url: 'https://objects.example.test/bad.tar.gz',
                    size: 16,
                  },
                  { name: 'SHA256SUMS', browser_download_url: 'https://objects.example.test/SHA256SUMS' },
                ],
              },
            ],
            headers: {},
          }
        }
        if (url.endsWith('SHA256SUMS')) {
          return {
            data: `${'f'.repeat(64)}  claude-relay-service-v1.2.1-linux-amd64.tar.gz\n`,
            headers: {},
          }
        }
        return { data: Readable.from([Buffer.from('corrupted-archive')]), headers: {} }
      }),
    }

    const service = createSystemUpdateService({
      config: cfg,
      redisClient: memoryRedis,
      httpClient,
      requestRestart,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      restartDelayMs: 10,
    })

    await service.startInstallVersion({ version: '1.2.1' })
    await service.waitForActiveTask()

    const taskState = await service.getTaskState()
    expect(taskState.state).toBe('failed')
    expect(taskState.error).toContain('SHA256')
    expect(requestRestart).not.toHaveBeenCalled()
    expect((await readRuntimeState(runtimeRoot)).mode).toBe('image')
  })

  test('supports instant rollback to cached local release and restore to base image without network', async () => {
    const imageRoot = path.join(workDir, 'rollback-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.0.0')
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.1.0'), '1.1.0', {
      manifest: {
        schemaVersion: 1,
        version: '1.1.0',
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 24,
        runtimeAbi: 1,
      },
    })
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.2.0'), '1.2.0', {
      manifest: {
        schemaVersion: 1,
        version: '1.2.0',
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 24,
        runtimeAbi: 1,
      },
    })
    await prepareReleaseRuntimeLinks(releaseDirFor(runtimeRoot, '1.1.0'), { imageRoot, dataDir, logsDir })

    const cfg = buildSelfUpdateConfig({
      projectRoot: releaseDirFor(runtimeRoot, '1.2.0'),
      imageRoot,
      dataDir,
      logsDir,
      runtimeRoot,
      currentVersion: '1.2.0',
      imageVersion: '1.0.0',
      supervisorManaged: true,
      activeSource: 'runtime',
      activeRelease: '1.2.0',
    })
    const memoryRedis = createMemoryRedis()
    const requestRestart = jest.fn()
    const httpClient = { get: jest.fn() }

    const service = createSystemUpdateService({
      config: cfg,
      redisClient: memoryRedis,
      httpClient,
      requestRestart,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      restartDelayMs: 10,
    })

    await service.startRollback({ target: 'runtime', version: '1.1.0' })
    await service.waitForActiveTask()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(httpClient.get).not.toHaveBeenCalled()
    expect(requestRestart).toHaveBeenCalledTimes(1)
    expect((await readRuntimeState(runtimeRoot)).activeVersion).toBe('1.1.0')

    // 恢复基础镜像版本
    await service.startRollback({ target: 'image' })
    await service.waitForActiveTask()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect((await readRuntimeState(runtimeRoot)).mode).toBe('image')
    expect(requestRestart).toHaveBeenCalledTimes(2)
  })

  test('disables self-update cleanly on unmanaged or non-amd64 hosts', () => {
    const unmanaged = evaluateSelfUpdateCapability({
      cfg: buildSelfUpdateConfig({ supervisorManaged: false }),
      platform: 'linux',
      arch: 'amd64',
    })
    expect(unmanaged.canSelfUpdate).toBe(false)
    expect(unmanaged.disabledReason).toContain('runtime_supervisor')

    const arm64 = evaluateSelfUpdateCapability({
      cfg: buildSelfUpdateConfig({ supervisorManaged: true }),
      platform: 'linux',
      arch: 'arm64',
    })
    expect(arm64.canSelfUpdate).toBe(false)
    expect(arm64.disabledReason).toContain('linux/arm64')
  })

  test('package_runtime_bundle CLI runs cleanly without node_modules or dotenv in an isolated directory', async () => {
    const isolatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'crs-clean-bundle-'))
    try {
      await fsp.mkdir(path.join(isolatedRoot, 'scripts'), { recursive: true })
      await fsp.mkdir(path.join(isolatedRoot, 'src', 'modules', 'system_update'), { recursive: true })
      await fsp.writeFile(path.join(isolatedRoot, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
      await fsp.copyFile(
        path.resolve('scripts/package_runtime_bundle.js'),
        path.join(isolatedRoot, 'scripts/package_runtime_bundle.js'),
      )
      await fsp.copyFile(
        path.resolve('src/modules/system_update/system_update_version.js'),
        path.join(isolatedRoot, 'src/modules/system_update/system_update_version.js'),
      )

      const sourceDir = path.join(isolatedRoot, 'stage')
      const outDir = path.join(isolatedRoot, 'out')
      await createMiniAppTree(sourceDir, '2.0.0')

      const { stdout } = await execFileAsync(
        process.execPath,
        [
          path.join(isolatedRoot, 'scripts/package_runtime_bundle.js'),
          '--version',
          '2.0.0',
          '--source-dir',
          sourceDir,
          '--output-dir',
          outDir,
          '--platform',
          'linux',
          '--arch',
          'amd64',
          '--commit',
          'deadbeef',
          '--node-major',
          '24',
        ],
        { cwd: isolatedRoot, timeout: 30000 },
      )
      expect(stdout).toContain('打包完成 v2.0.0')
      const manifest = JSON.parse(await fsp.readFile(path.join(outDir, 'runtime-manifest.json'), 'utf8'))
      expect(manifest.version).toBe('2.0.0')
      expect(manifest.runtimeAbi).toBe(1)
    } finally {
      await fsp.rm(isolatedRoot, { recursive: true, force: true })
    }
  })

  test('reconciles restarting task state after process restarts into target version, rollback, or unexpected version', async () => {
    const imageRoot = path.join(workDir, 'reconcile-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.1.0')
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.2.0'), '1.2.0', {
      manifest: {
        schemaVersion: 1,
        version: '1.2.0',
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 24,
        runtimeAbi: 1,
      },
    })
    const memoryRedis = createMemoryRedis()
    const requestRestart = jest.fn()

    // 1) 旧进程发起安装并停留在 restarting（带 old-boot）
    const oldService = createSystemUpdateService({
      config: buildSelfUpdateConfig({
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        currentVersion: '1.1.0',
        imageVersion: '1.1.0',
        supervisorManaged: true,
        activeSource: 'image',
      }),
      redisClient: memoryRedis,
      httpClient: { get: jest.fn() },
      requestRestart,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      restartDelayMs: 10,
      bootId: 'boot-old',
    })
    await oldService.startInstallVersion({ version: '1.2.0', actor: 'ssx' })
    await oldService.waitForActiveTask()
    expect((await oldService.getTaskState()).state).toBe('restarting')

    // 2) 新进程（boot-new）已运行在 runtime v1.2.0：读取 status 自动将任务收敛为 complete
    const newService = createSystemUpdateService({
      config: buildSelfUpdateConfig({
        projectRoot: releaseDirFor(runtimeRoot, '1.2.0'),
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        currentVersion: '1.2.0',
        imageVersion: '1.1.0',
        supervisorManaged: true,
        activeSource: 'runtime',
        activeRelease: '1.2.0',
      }),
      redisClient: memoryRedis,
      httpClient: { get: jest.fn(async () => ({ data: [], headers: {} })) },
      requestRestart,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      bootId: 'boot-new',
    })
    const statusAfterBoot = await newService.getStatus()
    expect(statusAfterBoot.task.state).toBe('complete')
    expect(statusAfterBoot.task.stage).toBe('complete')
    expect(statusAfterBoot.task.message).toContain('1.2.0')
    expect((await newService.getTaskState()).state).toBe('complete')

    // 3) 若新版本崩溃触发了自动回滚，新进程读取后应收敛为 failed
    await memoryRedis.set(
      'system_update:task_state',
      JSON.stringify({
        id: 't-rollback',
        bootId: 'boot-old',
        action: 'install',
        targetVersion: '1.3.0',
        targetMode: 'runtime',
        fromVersion: '1.2.0',
        state: 'restarting',
        stage: 'restarting',
        startedAt: new Date(Date.now() - 1000).toISOString(),
      }),
    )
    await writeRuntimeStateAtomic(runtimeRoot, {
      mode: 'runtime',
      activeVersion: '1.2.0',
      pending: null,
      lastRollback: {
        taskId: 't-rollback',
        fromVersion: '1.3.0',
        toVersion: '1.2.0',
        toMode: 'runtime',
        reason: '新版本启动阶段异常退出',
        at: new Date().toISOString(),
      },
    })
    const rolledBackTask = await newService.getTaskState()
    expect(rolledBackTask.state).toBe('failed')
    expect(rolledBackTask.message).toContain('自动回滚')
  })

  test('swallows transient Redis failures during download progress reporting without unhandledRejection', async () => {
    const sourceDir = path.join(workDir, 'progress-src')
    const outDir = path.join(workDir, 'progress-out')
    await createMiniAppTree(sourceDir, '1.2.5')
    const packed = await packageRuntimeBundle({
      sourceDir,
      outputDir: outDir,
      version: '1.2.5',
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
    })
    const archiveBytes = await fsp.readFile(packed.archivePath)
    const checksumText = await fsp.readFile(packed.checksumPath, 'utf8')
    const manifestText = await fsp.readFile(packed.releaseManifestPath, 'utf8')

    const imageRoot = path.join(workDir, 'progress-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.1.0')

    const baseRedis = createMemoryRedis()
    let progressWritesFailed = 0
    const flakyRedis = {
      ...baseRedis,
      set: async (key, value, ...args) => {
        if (
          key === 'system_update:task_state' &&
          String(value).includes('"stage":"downloading"') &&
          String(value).includes('(')
        ) {
          progressWritesFailed += 1
          throw new Error('simulated redis timeout during progress write')
        }
        return baseRedis.set(key, value, ...args)
      },
    }

    const rejections = []
    const onUnhandled = (reason) => rejections.push(reason)
    process.on('unhandledRejection', onUnhandled)

    try {
      const requestRestart = jest.fn()
      const httpClient = {
        get: jest.fn(async (url) => {
          if (url.includes('/releases?')) {
            return {
              data: [
                {
                  tag_name: 'v1.2.5',
                  name: 'Release 1.2.5',
                  draft: false,
                  prerelease: false,
                  assets: [
                    {
                      name: packed.assetName,
                      browser_download_url: 'https://objects.example.test/p.tar.gz',
                      size: archiveBytes.length,
                    },
                    { name: 'SHA256SUMS', browser_download_url: 'https://objects.example.test/SHA256SUMS' },
                    {
                      name: 'runtime-manifest.json',
                      browser_download_url: 'https://objects.example.test/runtime-manifest.json',
                    },
                  ],
                },
              ],
              headers: {},
            }
          }
          if (url.endsWith('runtime-manifest.json')) {
            return { data: manifestText, headers: {} }
          }
          if (url.endsWith('SHA256SUMS')) {
            return { data: checksumText, headers: {} }
          }
          const mid = Math.max(1, Math.floor(archiveBytes.length / 2))
          return {
            data: Readable.from([archiveBytes.subarray(0, mid), archiveBytes.subarray(mid)]),
            headers: { 'content-type': 'application/gzip', 'content-length': String(archiveBytes.length) },
          }
        }),
      }

      const service = createSystemUpdateService({
        config: buildSelfUpdateConfig({
          projectRoot: imageRoot,
          imageRoot,
          dataDir,
          logsDir,
          runtimeRoot,
          currentVersion: '1.1.0',
          imageVersion: '1.1.0',
          supervisorManaged: true,
          activeSource: 'image',
        }),
        redisClient: flakyRedis,
        httpClient,
        requestRestart,
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 24,
        restartDelayMs: 10,
      })

      await service.startInstallVersion({ version: '1.2.5' })
      await service.waitForActiveTask()
      await new Promise((resolve) => setTimeout(resolve, 40))

      expect(progressWritesFailed).toBeGreaterThan(0)
      expect(rejections).toHaveLength(0)
      expect(requestRestart).toHaveBeenCalledTimes(1)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('rejects local rollback when cached release has incompatible Node/ABI or missing manifest', async () => {
    const imageRoot = path.join(workDir, 'compat-rollback-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.0.0')
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.1.0'), '1.1.0', {
      manifest: {
        schemaVersion: 1,
        version: '1.1.0',
        platform: 'linux',
        arch: 'amd64',
        nodeMajor: 26,
        runtimeAbi: 1,
      },
    })
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.0.9'), '1.0.9')

    const service = createSystemUpdateService({
      config: buildSelfUpdateConfig({
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        currentVersion: '1.2.0',
        imageVersion: '1.0.0',
        supervisorManaged: true,
        activeSource: 'runtime',
        activeRelease: '1.2.0',
      }),
      redisClient: createMemoryRedis(),
      httpClient: { get: jest.fn() },
      requestRestart: jest.fn(),
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
    })

    await expect(service.startRollback({ target: 'runtime', version: '1.1.0' })).rejects.toThrow('Node.js 26.x')
    await expect(service.startRollback({ target: 'runtime', version: '1.0.9' })).rejects.toThrow(
      'runtime-manifest.json',
    )
    expect((await readRuntimeState(runtimeRoot)).activeVersion).toBeNull()
  })

  test('installs and looks up historical release beyond first page via tag endpoint fallback', async () => {
    const sourceDir = path.join(workDir, 'old-rel-src')
    const outDir = path.join(workDir, 'old-rel-out')
    await createMiniAppTree(sourceDir, '0.9.0')
    const packed = await packageRuntimeBundle({
      sourceDir,
      outputDir: outDir,
      version: '0.9.0',
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
    })
    const archiveBytes = await fsp.readFile(packed.archivePath)
    const checksumText = await fsp.readFile(packed.checksumPath, 'utf8')
    const manifestText = await fsp.readFile(packed.releaseManifestPath, 'utf8')

    const imageRoot = path.join(workDir, 'old-rel-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.5.0')

    const firstPage = Array.from({ length: 30 }, (_, idx) => ({
      tag_name: `v1.5.${30 - idx}`,
      name: `Release 1.5.${30 - idx}`,
      draft: false,
      prerelease: false,
      assets: [],
    }))
    const oldRelease = {
      tag_name: 'v0.9.0',
      name: 'Legacy Release 0.9.0',
      body: 'Historical LTS release',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: packed.assetName,
          browser_download_url: 'https://objects.example.test/old.tar.gz',
          size: archiveBytes.length,
        },
        { name: 'SHA256SUMS', browser_download_url: 'https://objects.example.test/SHA256SUMS' },
        {
          name: 'runtime-manifest.json',
          browser_download_url: 'https://objects.example.test/runtime-manifest.json',
        },
      ],
    }

    const httpClient = {
      get: jest.fn(async (url) => {
        if (url.includes('/releases?per_page=30&page=1')) {
          return { data: firstPage, headers: {} }
        }
        if (url.includes('/releases?per_page=30&page=2')) {
          return { data: [oldRelease], headers: {} }
        }
        if (url.endsWith('/releases/tags/v0.9.0')) {
          return { data: oldRelease, headers: {} }
        }
        if (url.endsWith('runtime-manifest.json')) {
          return { data: manifestText, headers: {} }
        }
        if (url.endsWith('SHA256SUMS')) {
          return { data: checksumText, headers: {} }
        }
        if (url.endsWith('old.tar.gz')) {
          return {
            data: Readable.from([archiveBytes]),
            headers: { 'content-type': 'application/gzip', 'content-length': String(archiveBytes.length) },
          }
        }
        throw new Error(`unexpected url ${url}`)
      }),
    }

    const requestRestart = jest.fn()
    const service = createSystemUpdateService({
      config: buildSelfUpdateConfig({
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        currentVersion: '1.5.0',
        imageVersion: '1.5.0',
        supervisorManaged: true,
        activeSource: 'image',
      }),
      redisClient: createMemoryRedis(),
      httpClient,
      requestRestart,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      restartDelayMs: 10,
    })

    const status = await service.getStatus({ force: true })
    expect(status.hasMoreReleases).toBe(true)
    const page2 = await service.getReleasesPage({ page: 2, perPage: 30 })
    expect(page2.releases.map((item) => item.version)).toEqual(['0.9.0'])
    expect(page2.hasMore).toBe(false)

    const lookedUp = await service.lookupRelease('0.9.0')
    expect(lookedUp.version).toBe('0.9.0')
    expect(lookedUp.hasBundle).toBe(true)

    await service.startInstallVersion({ version: '0.9.0', actor: 'ssx' })
    await service.waitForActiveTask()
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(requestRestart).toHaveBeenCalledTimes(1)
    expect((await readRuntimeState(runtimeRoot)).activeVersion).toBe('0.9.0')
  })
})

describe('runtime_supervisor auto-rollback and hot restart loop', () => {
  test('automatically rolls back pending release when new version crashes on boot', async () => {
    const imageRoot = path.join(workDir, 'sup-image')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.0.0')
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.1.0'), '1.1.0')
    await writeRuntimeStateAtomic(runtimeRoot, {
      mode: 'runtime',
      activeVersion: '1.1.0',
      imageVersionAtSwitch: '1.0.0',
      pending: {
        taskId: crypto.randomUUID(),
        mode: 'runtime',
        version: '1.1.0',
        fallback: { mode: 'image', version: '1.0.0' },
        startedAt: new Date().toISOString(),
      },
    })

    const launched = []
    const spawnChild = (_exec, _args, opts) => {
      const child = new EventEmitter()
      child.exitCode = null
      child.signalCode = null
      child.kill = () => {
        if (child.exitCode === null) {
          child.exitCode = 0
          child.emit('exit', 0, null)
        }
      }
      launched.push({ source: opts.env.CRS_ACTIVE_SOURCE, release: opts.env.CRS_ACTIVE_RELEASE, cwd: opts.cwd })
      if (launched.length === 1) {
        // 第一次（待验证的 1.1.0）启动即崩溃
        setTimeout(() => {
          child.exitCode = 1
          child.emit('exit', 1, null)
        }, 20)
      } else {
        // 回滚后的基础镜像正常跑完后退出
        setTimeout(() => {
          child.exitCode = 0
          child.emit('exit', 0, null)
        }, 30)
      }
      return child
    }

    const exitCode = await runSupervisor({
      configOverrides: {
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        imageVersion: '1.0.0',
        healthTimeoutMs: 500,
        stableWindowMs: 50,
      },
      spawnChild,
      probeHealth: async () => false,
      pollIntervalMs: 20,
      registerSignals: false,
      log: () => {},
    })

    expect(exitCode).toBe(0)
    expect(launched).toHaveLength(2)
    expect(launched[0].source).toBe('runtime')
    expect(launched[0].release).toBe('1.1.0')
    expect(launched[1].source).toBe('image')
    expect(fs.realpathSync(launched[1].cwd)).toBe(fs.realpathSync(imageRoot))

    const finalState = await readRuntimeState(runtimeRoot)
    expect(finalState.mode).toBe('image')
    expect(finalState.pending).toBeNull()
    expect(finalState.lastRollback).toMatchObject({
      fromVersion: '1.1.0',
      toVersion: '1.0.0',
      toMode: 'image',
    })
  })

  test('confirms pending release after health check passes and immediately relaunches on restart exit code 75', async () => {
    const imageRoot = path.join(workDir, 'sup-restart')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.0.0')
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.1.0'), '1.1.0')

    const launched = []
    const spawnChild = (_exec, _args, opts) => {
      const child = new EventEmitter()
      child.exitCode = null
      child.signalCode = null
      child.kill = () => {}
      launched.push({ source: opts.env.CRS_ACTIVE_SOURCE, release: opts.env.CRS_ACTIVE_RELEASE })

      if (launched.length === 1) {
        // 模拟旧进程写入 state.pending 并以退出码 75 请求热切换
        setTimeout(async () => {
          await writeRuntimeStateAtomic(runtimeRoot, {
            mode: 'runtime',
            activeVersion: '1.1.0',
            imageVersionAtSwitch: '1.0.0',
            pending: {
              taskId: crypto.randomUUID(),
              mode: 'runtime',
              version: '1.1.0',
              fallback: { mode: 'image', version: '1.0.0' },
              startedAt: new Date().toISOString(),
            },
          })
          child.exitCode = 75
          child.emit('exit', 75, null)
        }, 20)
      } else {
        // 1.1.0 健康确认通过后正常退出
        setTimeout(() => {
          child.exitCode = 0
          child.emit('exit', 0, null)
        }, 180)
      }
      return child
    }

    await runSupervisor({
      configOverrides: {
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        imageVersion: '1.0.0',
        healthTimeoutMs: 1000,
        stableWindowMs: 40,
      },
      spawnChild,
      probeHealth: async () => true,
      pollIntervalMs: 15,
      registerSignals: false,
      log: () => {},
    })

    expect(launched).toEqual([
      { source: 'image', release: '' },
      { source: 'runtime', release: '1.1.0' },
    ])
    const finalState = await readRuntimeState(runtimeRoot)
    expect(finalState.mode).toBe('runtime')
    expect(finalState.activeVersion).toBe('1.1.0')
    expect(finalState.pending).toBeNull()
    expect(finalState.lastRollback).toBeNull()
  })

  test('rolls back if child crashes after initial /health before stability window ends, and tolerates slow readiness + full stability window', async () => {
    const imageRoot = path.join(workDir, 'sup-stability')
    const dataDir = path.join(imageRoot, 'data')
    const logsDir = path.join(imageRoot, 'logs')
    const runtimeRoot = path.join(dataDir, 'runtime')
    await createMiniAppTree(imageRoot, '1.0.0')
    await createMiniAppTree(releaseDirFor(runtimeRoot, '1.1.0'), '1.1.0')
    await writeRuntimeStateAtomic(runtimeRoot, {
      mode: 'runtime',
      activeVersion: '1.1.0',
      imageVersionAtSwitch: '1.0.0',
      pending: {
        taskId: crypto.randomUUID(),
        mode: 'runtime',
        version: '1.1.0',
        fallback: { mode: 'image', version: '1.0.0' },
        startedAt: new Date().toISOString(),
      },
    })

    // 场景 A：子进程立即通过 /health，但在 180ms 稳定观察期尚未结束时（70ms 处）崩溃 -> 必须自动回滚
    const launchedA = []
    const spawnCrashDuringStability = (_exec, _args, opts) => {
      const child = new EventEmitter()
      child.exitCode = null
      child.signalCode = null
      child.kill = () => {}
      launchedA.push({ source: opts.env.CRS_ACTIVE_SOURCE, release: opts.env.CRS_ACTIVE_RELEASE })
      if (launchedA.length === 1) {
        setTimeout(() => {
          child.exitCode = 1
          child.emit('exit', 1, null)
        }, 70)
      } else {
        setTimeout(() => {
          child.exitCode = 0
          child.emit('exit', 0, null)
        }, 30)
      }
      return child
    }

    await runSupervisor({
      configOverrides: {
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        imageVersion: '1.0.0',
        healthTimeoutMs: 400,
        stableWindowMs: 180,
      },
      spawnChild: spawnCrashDuringStability,
      probeHealth: async () => true,
      pollIntervalMs: 15,
      registerSignals: false,
      log: () => {},
    })

    expect(launchedA).toEqual([
      { source: 'runtime', release: '1.1.0' },
      { source: 'image', release: '' },
    ])
    const stateAfterA = await readRuntimeState(runtimeRoot)
    expect(stateAfterA.mode).toBe('image')
    expect(stateAfterA.lastRollback?.fromVersion).toBe('1.1.0')

    // 场景 B：子进程在第 120ms 才首次通过 /health，healthTimeoutMs=180ms、stableWindowMs=120ms（总耗时 240ms > 180ms）仍应成功确认而不误回滚
    await writeRuntimeStateAtomic(runtimeRoot, {
      mode: 'runtime',
      activeVersion: '1.1.0',
      imageVersionAtSwitch: '1.0.0',
      pending: {
        taskId: crypto.randomUUID(),
        mode: 'runtime',
        version: '1.1.0',
        fallback: { mode: 'image', version: '1.0.0' },
        startedAt: new Date().toISOString(),
      },
      lastRollback: null,
    })

    const bootStartedAt = Date.now()
    const spawnSlowHealthy = () => {
      const child = new EventEmitter()
      child.exitCode = null
      child.signalCode = null
      child.kill = () => {}
      setTimeout(() => {
        child.exitCode = 0
        child.emit('exit', 0, null)
      }, 360)
      return child
    }

    await runSupervisor({
      configOverrides: {
        projectRoot: imageRoot,
        imageRoot,
        dataDir,
        logsDir,
        runtimeRoot,
        imageVersion: '1.0.0',
        healthTimeoutMs: 180,
        stableWindowMs: 120,
      },
      spawnChild: spawnSlowHealthy,
      probeHealth: async () => Date.now() - bootStartedAt >= 100,
      pollIntervalMs: 15,
      registerSignals: false,
      log: () => {},
    })

    const stateAfterB = await readRuntimeState(runtimeRoot)
    expect(stateAfterB.mode).toBe('runtime')
    expect(stateAfterB.activeVersion).toBe('1.1.0')
    expect(stateAfterB.pending).toBeNull()
    expect(stateAfterB.lastRollback).toBeNull()
  })
})

describe('system update task ownership and observation results', () => {
  const setup = async () => {
    const imageRoot = path.join(workDir, 'task-image')
    await createMiniAppTree(imageRoot, '1.0.0')
    const cfg = buildSelfUpdateConfig({
      imageRoot,
      projectRoot: imageRoot,
      currentVersion: '1.0.0',
      imageVersion: '1.0.0',
      supervisorManaged: true,
      activeSource: 'image',
    })
    for (const version of ['1.1.0', '1.2.0']) {
      await createMiniAppTree(releaseDirFor(cfg.runtimeRoot, version), version, {
        manifest: {
          schemaVersion: 1,
          version,
          platform: 'linux',
          arch: 'amd64',
          nodeMajor: 24,
          runtimeAbi: 1,
        },
      })
    }
    const client = createMemoryRedis()
    const deps = {
      config: cfg,
      redisClient: client,
      platform: 'linux',
      arch: 'amd64',
      nodeMajor: 24,
      bootId: 'image-boot',
      restartDelayMs: 1,
      requestRestart: jest.fn(),
      smokeTest: async () => {},
      httpClient: { get: jest.fn(async () => ({ data: [] })) },
    }
    const running = (version, bootId = `boot-${version}`) =>
      createSystemUpdateService({
        ...deps,
        bootId,
        config: { ...cfg, currentVersion: version, activeSource: 'runtime', activeRelease: version },
      })
    return { cfg, client, deps, running, service: createSystemUpdateService(deps) }
  }

  test.each(['complete', 'failed'])('an old %s observation cannot change a newer selection', async (outcome) => {
    const { cfg, service, running } = await setup()
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    const first = (await readRuntimeState(cfg.runtimeRoot)).pending
    const current = running('1.1.0')
    await current.startInstallVersion({ version: '1.2.0' })
    await current.waitForActiveTask()
    const before = await fsp.readFile(path.join(cfg.runtimeRoot, 'state.json'), 'utf8')
    const second = (await readRuntimeState(cfg.runtimeRoot)).pending

    await recordRuntimeBootResult(cfg.runtimeRoot, first, { status: outcome, reason: 'old observation' })
    const after = await readRuntimeState(cfg.runtimeRoot)
    expect(after.activeVersion).toBe('1.2.0')
    expect(after.pending.taskId).toBe(second.taskId)
    expect(await fsp.readFile(path.join(cfg.runtimeRoot, 'state.json'), 'utf8')).toBe(before)

    await recordRuntimeBootResult(cfg.runtimeRoot, second, { status: 'failed', reason: 'new version failed' })
    expect(await readRuntimeState(cfg.runtimeRoot)).toMatchObject({
      activeVersion: '1.1.0',
      pending: null,
      lastRollback: { taskId: second.taskId, fromVersion: '1.2.0', toVersion: '1.1.0' },
    })
  })

  test('a ready task becomes failed after observation rollback and a fast retry has a new identity', async () => {
    const { cfg, service, deps, running } = await setup()
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    const { pending } = await readRuntimeState(cfg.runtimeRoot)
    const ready = await running('1.1.0').getRuntimeStatus()
    expect(ready.task.state).toBe('complete')
    expect(ready.pending.taskId).toBe(pending.taskId)

    await recordRuntimeBootResult(cfg.runtimeRoot, pending, { status: 'failed', reason: 'crashed after readiness' })
    const fallback = createSystemUpdateService({ ...deps, bootId: 'fallback-boot' })
    expect((await fallback.getRuntimeStatus()).task).toMatchObject({
      state: 'failed',
      error: 'crashed after readiness',
    })

    await fallback.startInstallVersion({ version: '1.1.0' })
    await fallback.waitForActiveTask()
    const retry = (await readRuntimeState(cfg.runtimeRoot)).pending
    expect(retry.taskId).not.toBe(pending.taskId)
    const retryProcess = running('1.1.0', 'retry-boot')
    expect((await retryProcess.getRuntimeStatus()).task.state).toBe('complete')
    expect((await readRuntimeState(cfg.runtimeRoot)).lastRollback.taskId).toBe(pending.taskId)
    await recordRuntimeBootResult(cfg.runtimeRoot, retry, { status: 'complete' })
    expect(await retryProcess.getRuntimeStatus()).toMatchObject({
      pending: null,
      task: { state: 'complete', id: retry.taskId, message: expect.stringContaining('已通过稳定观察') },
    })
  })

  test('dismissing a rollback notice does not erase its task outcome', async () => {
    const { cfg, service, deps } = await setup()
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    const { pending } = await readRuntimeState(cfg.runtimeRoot)
    await recordRuntimeBootResult(cfg.runtimeRoot, pending, { status: 'failed', reason: 'fixture failure' })
    const fallback = createSystemUpdateService({ ...deps, bootId: 'fallback-boot' })
    await fallback.dismissRollbackNotice()
    expect(await fallback.getRuntimeStatus()).toMatchObject({
      pending: null,
      lastRollback: null,
      task: { id: pending.taskId, state: 'failed', error: 'fixture failure' },
    })
  })

  test('a missing restarting SET is recovered from the committed switch before and after reboot', async () => {
    const { cfg, client, service, running } = await setup()
    const originalSet = client.set
    let finalWriteFailed = false
    client.set = async (key, value, ...args) => {
      if (key === RedisKeys.systemUpdate.taskState && !finalWriteFailed && JSON.parse(value).state === 'restarting') {
        finalWriteFailed = true
        throw new Error('fixture restarting SET timeout')
      }
      return originalSet(key, value, ...args)
    }
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    expect(finalWriteFailed).toBe(true)
    const staleRecord = client._store.get(RedisKeys.systemUpdate.taskState)
    expect(JSON.parse(staleRecord).state).toBe('running')
    expect((await service.getTaskState()).state).toBe('restarting')
    client._store.set(RedisKeys.systemUpdate.taskState, staleRecord)
    const ready = await running('1.1.0').getRuntimeStatus()
    expect(ready.task.state).toBe('complete')
    expect(JSON.parse(client._store.get(RedisKeys.systemUpdate.taskState)).state).toBe('complete')
    await recordRuntimeBootResult(cfg.runtimeRoot, ready.pending, { status: 'failed', reason: 'late failure' })
    expect((await service.getTaskState()).state).toBe('failed')
  })

  test('a delayed status read cannot overwrite a newer Redis task', async () => {
    const { service, client, running } = await setup()
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    const originalEval = client.eval
    const newerTask = { id: 'newer-task', state: 'running', targetVersion: '1.2.0' }
    client.eval = async (script, ...args) => {
      if (script === RedisLua.systemUpdate.compareTaskAndSet) {
        client._store.set(RedisKeys.systemUpdate.taskState, JSON.stringify(newerTask))
      }
      return originalEval(script, ...args)
    }
    expect(await running('1.1.0').getTaskState()).toEqual(newerTask)
    expect(JSON.parse(client._store.get(RedisKeys.systemUpdate.taskState))).toEqual(newerTask)
  })

  test('post-commit cleanup failure does not cancel a persisted switch or its restart', async () => {
    const { cfg, service, deps } = await setup()
    await fsp.writeFile(path.join(cfg.runtimeRoot, 'staging'), 'fixture: staging is not a directory')
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const task = await service.getTaskState()
    expect(task.state).toBe('restarting')
    expect((await readRuntimeState(cfg.runtimeRoot)).pending.taskId).toBe(task.id)
    expect(deps.requestRestart).toHaveBeenCalledTimes(1)
  })

  test('restore-image and boot-time corrupt-release fallback retain task ownership', async () => {
    const { cfg, service, deps, running } = await setup()
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    const active = running('1.1.0')
    await active.startRollback({ target: 'image' })
    await active.waitForActiveTask()
    const restore = (await readRuntimeState(cfg.runtimeRoot)).pending
    expect(restore.taskId).toBe((await active.getTaskState()).id)
    await recordRuntimeBootResult(cfg.runtimeRoot, restore, { status: 'complete' })
    const image = createSystemUpdateService({ ...deps, bootId: 'restored-image' })
    expect((await image.getTaskState()).state).toBe('complete')
    await image.startInstallVersion({ version: '1.2.0' })
    await image.waitForActiveTask()
    const corrupt = (await readRuntimeState(cfg.runtimeRoot)).pending
    await fsp.rm(path.join(releaseDirFor(cfg.runtimeRoot, '1.2.0'), 'src', 'app.js'))
    await resolveBootTarget(cfg)
    expect((await image.getTaskState()).state).toBe('failed')
    expect((await readRuntimeState(cfg.runtimeRoot)).lastRollback.taskId).toBe(corrupt.taskId)
  })

  test('supervisor keeps the second switch protected when the first stability window ends', async () => {
    const { cfg, service, deps } = await setup()
    await service.startInstallVersion({ version: '1.1.0' })
    await service.waitForActiveTask()
    const launched = []
    let firstChild
    let healthCalls = 0
    let secondTaskId
    const current = createSystemUpdateService({
      ...deps,
      config: { ...cfg, activeSource: 'runtime', currentVersion: '1.1.0' },
      bootId: 'boot-A',
      restartDelayMs: 200,
      requestRestart: () => {
        firstChild.exitCode = 75
        firstChild.emit('exit', 75, null)
      },
    })
    const exitCode = await runSupervisor({
      configOverrides: { ...cfg, healthTimeoutMs: 1000, stableWindowMs: 40 },
      registerSignals: false,
      pollIntervalMs: 5,
      maxCycles: 3,
      log: () => {},
      spawnChild: (_exec, _args, options) => {
        const child = new EventEmitter()
        child.exitCode = child.signalCode = null
        const keepAlive = setInterval(() => {}, 1000)
        child.once('exit', () => clearInterval(keepAlive))
        child.kill = () => {
          if (child.exitCode === null) {
            child.exitCode = 0
            child.emit('exit', 0, null)
          }
        }
        launched.push(options.env.CRS_ACTIVE_RELEASE)
        if (launched.length === 1) {
          firstChild = child
        } else {
          setTimeout(() => {
            if (child.exitCode === null) {
              child.exitCode = launched.length === 2 ? 1 : 0
              child.emit('exit', child.exitCode, null)
            }
          }, 15)
        }
        return child
      },
      probeHealth: async () => {
        healthCalls++
        if (healthCalls === 2) {
          await current.startInstallVersion({ version: '1.2.0' })
          await current.waitForActiveTask()
          secondTaskId = (await readRuntimeState(cfg.runtimeRoot)).pending.taskId
          await new Promise((resolve) => setTimeout(resolve, 60))
        }
        return launched.length === 1
      },
    })
    expect(exitCode).toBe(0)
    expect(launched).toEqual(['1.1.0', '1.2.0', '1.1.0'])
    expect(await readRuntimeState(cfg.runtimeRoot)).toMatchObject({
      activeVersion: '1.1.0',
      pending: null,
      lastRollback: { taskId: secondTaskId, fromVersion: '1.2.0', toVersion: '1.1.0' },
    })
    expect((await current.getTaskState()).state).toBe('failed')
  })
})
