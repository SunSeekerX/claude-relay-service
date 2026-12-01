#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { buildSelfUpdateConfig } from '../config/self_update.js'
import { recordRuntimeBootResult, resolveBootTarget } from '../src/modules/system_update/system_update_store.js'

const defaultHealthProbe = (port, timeoutMs = 2000) =>
  new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(res.statusCode >= 200 && res.statusCode < 300)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
  })

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const terminateChild = async (child, timeoutMs = 5000) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  await new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve()
      }
    }
    child.once('exit', done)
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      done()
    }, timeoutMs)
    try {
      child.kill('SIGTERM')
    } catch {
      done()
    }
  })
}

const monitorPendingBoot = async ({
  child,
  port,
  healthTimeoutMs,
  stableWindowMs,
  pollIntervalMs,
  probeHealth,
  isStopped,
}) => {
  const readyDeadline = Date.now() + healthTimeoutMs
  let firstHealthyAt = null
  let healthySince = null
  let stabilityDeadline = null

  while (!isStopped()) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { ok: false, reason: `新版本进程提前退出（code=${child.exitCode}, signal=${child.signalCode}）` }
    }
    const ok = await probeHealth(port)
    const now = Date.now()
    if (ok) {
      if (firstHealthyAt === null) {
        firstHealthyAt = now
        // 首次就绪后进入稳定观察期；允许轻微抖动但不得无限延迟
        stabilityDeadline = firstHealthyAt + stableWindowMs + Math.min(healthTimeoutMs, 15000)
      }
      if (healthySince === null) {
        healthySince = now
      }
      if (now - healthySince >= stableWindowMs) {
        return { ok: true, reason: '' }
      }
    } else {
      healthySince = null
    }

    if (firstHealthyAt === null) {
      if (now >= readyDeadline) {
        return { ok: false, reason: `新版本在 ${Math.round(healthTimeoutMs / 1000)} 秒内未通过 /health 健康检查` }
      }
    } else if (now >= stabilityDeadline) {
      return {
        ok: false,
        reason: `新版本就绪后在 ${Math.round(stableWindowMs / 1000)} 秒稳定观察期内健康检查异常`,
      }
    }
    await delay(pollIntervalMs)
  }
  return { ok: false, reason: 'stopped' }
}

export const runSupervisor = async (options = {}) => {
  const cfg = buildSelfUpdateConfig(options.configOverrides ?? {})
  const spawnChild = options.spawnChild ?? spawn
  const probeHealth = options.probeHealth ?? defaultHealthProbe
  const pollIntervalMs = options.pollIntervalMs ?? 500
  const maxCycles = options.maxCycles ?? Number.POSITIVE_INFINITY
  const log = options.log ?? ((msg) => console.log(`[Supervisor] ${msg}`))

  let shuttingDown = false
  let activeChild = null
  let cycles = 0

  const handleSignal = (signal) => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    log(`收到 ${signal}，正在优雅停止子进程...`)
    if (activeChild && activeChild.exitCode === null) {
      try {
        activeChild.kill(signal)
      } catch {
        // ignore
      }
    }
  }

  const registerSignals = options.registerSignals ?? true
  if (registerSignals) {
    process.on('SIGTERM', handleSignal)
    process.on('SIGINT', handleSignal)
  }

  try {
    while (!shuttingDown && cycles < maxCycles) {
      cycles += 1
      const boot = await resolveBootTarget({
        imageRoot: cfg.imageRoot,
        imageVersion: cfg.imageVersion,
        dataDir: cfg.dataDir,
        logsDir: cfg.logsDir,
        runtimeRoot: cfg.runtimeRoot,
      })

      const entryScript = path.join(boot.dir, 'src', 'app.js')
      log(`启动应用（来源: ${boot.mode}, 版本: v${boot.version}, 目录: ${boot.dir}, 原因: ${boot.reason}）`)

      const childEnv = {
        ...process.env,
        CRS_SUPERVISOR_MANAGED: '1',
        CRS_IMAGE_ROOT: cfg.imageRoot,
        CRS_IMAGE_VERSION: cfg.imageVersion,
        CRS_RUNTIME_ROOT: cfg.runtimeRoot,
        CRS_ACTIVE_SOURCE: boot.mode,
        CRS_ACTIVE_RELEASE: boot.mode === 'runtime' ? boot.version : '',
        CRS_RESTART_EXIT_CODE: String(cfg.restartExitCode),
      }

      const child = spawnChild(process.execPath, [entryScript], {
        cwd: boot.dir,
        env: childEnv,
        stdio: 'inherit',
      })
      activeChild = child

      const exitPromise = new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }))
      })

      const { pending } = boot.state
      const isPendingTarget =
        Boolean(pending) &&
        ((boot.mode === 'runtime' && pending.version === boot.version) ||
          (boot.mode === 'image' && pending.mode === 'image'))

      if (isPendingTarget) {
        const monitorResult = await Promise.race([
          monitorPendingBoot({
            child,
            port: cfg.port,
            healthTimeoutMs: cfg.healthTimeoutMs,
            stableWindowMs: cfg.stableWindowMs,
            pollIntervalMs,
            probeHealth,
            isStopped: () => shuttingDown,
          }),
          exitPromise.then(({ code, signal }) => ({
            ok: false,
            earlyExit: true,
            code,
            signal,
            reason: `新版本启动阶段异常退出（code=${code}, signal=${signal}）`,
          })),
        ])

        if (shuttingDown) {
          await terminateChild(child)
          return 0
        }

        if (monitorResult.ok) {
          await recordRuntimeBootResult(cfg.runtimeRoot, pending, { status: 'complete' })
          log(`版本 v${boot.version} 已通过健康检查并确认稳定`)
        } else {
          if (monitorResult.earlyExit && monitorResult.code === cfg.restartExitCode) {
            log('检测到主动重启退出码，立即切换新版本...')
            activeChild = null
            continue
          }
          log(`版本 v${boot.version} 启动异常（${monitorResult.reason}），触发自动回滚...`)
          await terminateChild(child)
          const next = await recordRuntimeBootResult(cfg.runtimeRoot, pending, {
            status: 'failed',
            reason: monitorResult.reason,
            fallback:
              pending.fallback.mode === 'runtime' ? pending.fallback : { mode: 'image', version: cfg.imageVersion },
          })
          log(`启动结果已记录，将启动当前目标 ${next.mode} v${next.activeVersion ?? cfg.imageVersion}`)
          activeChild = null
          continue
        }
      }

      const { code, signal } = await exitPromise
      activeChild = null

      if (shuttingDown) {
        return 0
      }

      if (code === cfg.restartExitCode) {
        log(`子进程请求热切换重启（exit=${code}），立即拉起目标版本...`)
        continue
      }

      log(`子进程退出（code=${code}, signal=${signal}），交由容器重启策略接管`)
      return typeof code === 'number' ? code : 1
    }
    return 0
  } finally {
    if (registerSignals) {
      process.off('SIGTERM', handleSignal)
      process.off('SIGINT', handleSignal)
    }
    if (activeChild && activeChild.exitCode === null) {
      await terminateChild(activeChild)
    }
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) {
    return false
  }
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
})()

if (isDirectRun) {
  runSupervisor()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error('[Supervisor] 启动守护异常退出:', error)
      process.exit(1)
    })
}
