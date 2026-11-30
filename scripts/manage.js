#!/usr/bin/env node
import { spawn, exec as execChild } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { once } from 'node:events'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getCliArgs } from '../src/common/cli_args.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const PID_FILE = path.join(__dirname, '..', 'claude-relay-service.pid')
const LOG_FILE = path.join(__dirname, '..', 'logs', 'service.log')
const ERROR_LOG_FILE = path.join(__dirname, '..', 'logs', 'service-error.log')
const APP_FILE = path.join(__dirname, '..', 'src', 'app.js')

export const findLogTail = async (file, lines) => {
  const { size } = await file.stat()
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let position = size
  let separators = 0
  let endsWithNewline = false
  while (position > 0) {
    const length = Math.min(position, buffer.length)
    position -= length
    const { bytesRead } = await file.read(buffer, 0, length, position)
    if (position + bytesRead === size) {
      endsWithNewline = buffer[bytesRead - 1] === 10
    }
    for (let index = bytesRead - 1; index >= 0; index--) {
      if (buffer[index] !== 10 || position + index === size - 1) {
        continue
      }
      separators++
      if (separators === lines) {
        return { start: position + index + 1, size, count: lines, endsWithNewline }
      }
    }
  }
  return { start: 0, size, count: size > 0 ? separators + 1 : 0, endsWithNewline }
}

const printLogRange = async (file, start, end) => {
  if (end < start) {
    return
  }
  const stream = file.createReadStream({ start, end, encoding: 'utf8', autoClose: false })
  for await (const chunk of stream) {
    if (!process.stdout.write(chunk)) {
      await once(process.stdout, 'drain')
    }
  }
}

export const followLog = (filename, initialPosition, initialIdentity) => {
  let position = initialPosition
  let identity = initialIdentity
  let reading = false
  let pending = false
  let stopped = false
  const stop = () => {
    stopped = true
    fs.unwatchFile(filename, readChanges)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  const readChanges = async () => {
    if (stopped) {
      return
    }
    if (reading) {
      pending = true
      return
    }
    reading = true
    try {
      do {
        pending = false
        const file = await fs.promises.open(filename, 'r')
        try {
          const stats = await file.stat()
          const nextIdentity = `${stats.dev}:${stats.ino}`
          if (nextIdentity !== identity || stats.size < position) {
            position = 0
          }
          await printLogRange(file, position, stats.size - 1)
          position = stats.size
          identity = nextIdentity
        } finally {
          await file.close()
        }
      } while (pending && !stopped)
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('跟踪日志失败:', error.message)
        process.exitCode = 1
        stop()
      }
    } finally {
      reading = false
    }
  }
  fs.watchFile(filename, { interval: 500 }, readChanges)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  void readChanges()
  return stop
}

export class ServiceManager {
  constructor() {
    this.ensureLogDir()
  }

  ensureLogDir() {
    const logDir = path.dirname(LOG_FILE)
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true })
    }
  }

  getPid() {
    try {
      if (fs.existsSync(PID_FILE)) {
        const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim())
        return pid
      }
    } catch (error) {
      console.error('读取PID文件失败:', error.message)
    }
    return null
  }

  isProcessRunning(pid) {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return false
    }
  }

  writePid(pid) {
    try {
      fs.writeFileSync(PID_FILE, pid.toString())
      console.log(`PID ${pid} 已保存到 ${PID_FILE}`)
    } catch (error) {
      console.error('写入PID文件失败:', error.message)
    }
  }

  removePidFile() {
    try {
      if (fs.existsSync(PID_FILE)) {
        fs.unlinkSync(PID_FILE)
        console.log('已清理PID文件')
      }
    } catch (error) {
      console.error('清理PID文件失败:', error.message)
    }
  }

  getStatus() {
    const pid = this.getPid()
    if (pid && this.isProcessRunning(pid)) {
      return { running: true, pid }
    }
    return { running: false, pid: null }
  }

  start(daemon = false) {
    const status = this.getStatus()
    if (status.running) {
      console.log(`服务已在运行中 (PID: ${status.pid})`)
      return false
    }

    console.log('启动 Claude Relay Service...')

    if (daemon) {
      let outFd = null
      let errFd = null
      try {
        outFd = fs.openSync(LOG_FILE, 'a')
        errFd = fs.openSync(ERROR_LOG_FILE, 'a')
        const child = spawn(process.execPath, [APP_FILE], {
          detached: true,
          stdio: ['ignore', outFd, errFd],
          windowsHide: true,
        })
        if (!child.pid) {
          throw new Error('未能获取后台进程 PID')
        }
        child.unref()
        this.writePid(child.pid)
        console.log(`服务已在后台启动 (PID: ${child.pid})`)
        console.log(`日志文件: ${LOG_FILE}`)
        console.log(`错误日志: ${ERROR_LOG_FILE}`)
        console.log('终端现在可以安全关闭；查看日志请运行 pnpm run service:logs')
      } catch (error) {
        console.error('后台启动失败:', error.message)
        process.exitCode = 1
        return false
      } finally {
        if (outFd !== null) {
          fs.closeSync(outFd)
        }
        if (errFd !== null) {
          fs.closeSync(errFd)
        }
      }
      return true
    }

    // 前台运行模式
    const child = spawn(process.execPath, [APP_FILE], {
      stdio: 'inherit',
    })

    console.log(`服务已启动 (PID: ${child.pid})`)

    this.writePid(child.pid)

    child.on('exit', (code, signal) => {
      this.removePidFile()
      if (code !== 0) {
        console.log(`进程退出 (代码: ${code}, 信号: ${signal})`)
        process.exitCode = code ?? 1
      }
    })

    child.on('error', (error) => {
      console.error('启动失败:', error.message)
      this.removePidFile()
      process.exitCode = 1
    })

    return true
  }

  stop() {
    return new Promise((resolve) => {
      const status = this.getStatus()
      if (!status.running) {
        console.log('服务未在运行')
        this.removePidFile() // 清理可能存在的过期PID文件
        resolve(false)
        return
      }

      console.log(`停止服务 (PID: ${status.pid})...`)

      try {
        // 优雅关闭：先发送 SIGTERM
        process.kill(status.pid, 'SIGTERM')

        let attempts = 0
        const maxAttempts = 30 // 30秒超时

        const checkExit = setInterval(() => {
          attempts++
          if (!this.isProcessRunning(status.pid)) {
            clearInterval(checkExit)
            console.log('服务已停止')
            this.removePidFile()
            resolve(true)
            return
          }

          if (attempts >= maxAttempts) {
            clearInterval(checkExit)
            console.log('优雅关闭超时（30 秒），强制终止进程...')
            try {
              process.kill(status.pid, 'SIGKILL')
              console.log('服务已强制停止')
            } catch (error) {
              console.error('强制停止失败:', error.message)
            }
            this.removePidFile()
            resolve(true)
          }
        }, 1000)
      } catch (error) {
        console.error('停止服务失败:', error.message)
        this.removePidFile()
        process.exitCode = 1
        resolve(false)
      }
    })
  }

  async restart(daemon = false) {
    console.log('重启服务...')
    await this.stop()
    return this.start(daemon)
  }

  status() {
    const status = this.getStatus()
    if (status.running) {
      console.log(`服务正在运行 (PID: ${status.pid})`)

      if (process.platform === 'win32') {
        console.log(`日志文件: ${LOG_FILE}`)
        console.log(`错误日志: ${ERROR_LOG_FILE}`)
      } else {
        execChild(`ps -p ${status.pid} -o pid,ppid,pcpu,pmem,etime,cmd --no-headers`, (error, stdout) => {
          if (!error && stdout.trim()) {
            console.log('\n进程信息:')
            console.log('PID\tPPID\tCPU%\tMEM%\tTIME\t\tCOMMAND')
            console.log(stdout.trim())
          }
        })
      }
    } else {
      console.log('服务未运行')
    }
    return status.running
  }

  async logs(lines = 50, follow = false) {
    if (!fs.existsSync(LOG_FILE)) {
      console.error(`日志文件不存在: ${LOG_FILE}`)
      console.error('提示: 仅通过 service:start:daemon 启动时会写入该文件；查结构化日志请用 pnpm run logs')
      process.exitCode = 1
      return
    }

    const file = await fs.promises.open(LOG_FILE, 'r')
    let tail
    let identity
    try {
      const stats = await file.stat()
      identity = `${stats.dev}:${stats.ino}`
      tail = await findLogTail(file, lines)
      console.log(`最近 ${tail.count} 行日志 (${LOG_FILE}):\n`)
      await printLogRange(file, tail.start, tail.size - 1)
      if (tail.size > 0 && !tail.endsWithNewline) {
        process.stdout.write('\n')
      }
    } finally {
      await file.close()
    }
    if (follow) {
      console.log('\n--- 正在实时跟踪日志（按 Ctrl+C 退出） ---')
      return followLog(LOG_FILE, tail.size, identity)
    }
  }

  help() {
    console.log(`
Claude Relay Service 进程管理器

用法: pnpm run service <command> [options]

命令:
  start [-d|--daemon]         启动服务（-d: 后台运行）
  stop                        停止服务
  restart [-d|--daemon]       重启服务（-d: 后台运行）
  status                      查看服务状态
  logs [lines] [-f|--follow]  查看服务日志（默认 50 行，-f 实时跟踪）
  help                        显示帮助信息

快捷命令（推荐，无需 -- 分隔符）:
  pnpm run service:start          前台启动
  pnpm run service:start:daemon   后台启动
  pnpm run service:stop           停止服务
  pnpm run service:restart        重启服务
  pnpm run service:status         查看状态
  pnpm run service:logs           查看最近 50 行日志
  pnpm run service:logs:follow    实时跟踪日志
  pnpm run logs                   结构化检索主日志（支持 --level/--since/--request-id）

文件位置:
  PID 文件: ${PID_FILE}
  标准日志: ${LOG_FILE}
  错误日志: ${ERROR_LOG_FILE}
`)
  }
}

// 主程序
async function main() {
  const manager = new ServiceManager()
  const args = getCliArgs()
  const command = args[0]
  const isDaemon = args.includes('-d') || args.includes('--daemon')

  switch (command) {
    case 'start':
    case 's':
      manager.start(isDaemon)
      break
    case 'stop':
    case 'halt':
      await manager.stop()
      break
    case 'restart':
    case 'r':
      await manager.restart(isDaemon)
      break
    case 'status':
    case 'st':
      manager.status()
      break
    case 'logs':
    case 'log':
    case 'l': {
      const follow = args.includes('-f') || args.includes('--follow')
      const lineArg = args.slice(1).find((arg) => !arg.startsWith('-'))
      let lines = 50
      if (lineArg !== undefined) {
        if (!/^\d+$/.test(lineArg) || Number.parseInt(lineArg, 10) < 1) {
          console.error(`日志行数必须为正整数，当前参数: ${lineArg}`)
          process.exitCode = 2
          return
        }
        lines = Number.parseInt(lineArg, 10)
      }
      await manager.logs(lines, follow)
      break
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
    case 'h':
      manager.help()
      break
    default:
      console.error('未知命令:', command)
      manager.help()
      process.exitCode = 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('执行异常:', error?.message || error)
    process.exitCode = 1
  })
}
