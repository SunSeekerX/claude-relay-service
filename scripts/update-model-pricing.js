#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import crypto from 'node:crypto'
import { pricingSource } from '../config/pricingSource.js'
/**
 * 手动更新模型价格数据脚本
 * 从价格镜像分支下载最新的模型价格和上下文窗口信息
 */

const isTty = Boolean(process.stdout.isTTY)

// 颜色输出（仅 TTY 启用 ANSI 转义）
const colors = isTty
  ? {
      reset: '\x1b[0m',
      bright: '\x1b[1m',
      red: '\x1b[31m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      blue: '\x1b[36m',
    }
  : {
      reset: '',
      bright: '',
      red: '',
      green: '',
      yellow: '',
      blue: '',
    }

const HELP_TEXT = `手动更新模型价格数据脚本

用法:
  pnpm run update:pricing [-- --allow-fallback]

选项:
  --allow-fallback   下载失败时允许覆盖为仓库内置兜底价表（默认保留现有备份并返回非 0）
  -h, --help         显示帮助信息
`

// 日志函数
const log = {
  info: (msg) => console.log(`${colors.blue}[信息]${colors.reset} ${msg}`),
  success: (msg) => console.log(`${colors.green}[成功]${colors.reset} ${msg}`),
  error: (msg) => console.error(`${colors.red}[错误]${colors.reset} ${msg}`),
  warn: (msg) => console.warn(`${colors.yellow}[注意]${colors.reset} ${msg}`),
}

// 配置
const config = {
  dataDir: path.join(process.cwd(), 'data'),
  pricingFile: path.join(process.cwd(), 'data', 'model_pricing.json'),
  hashFile: path.join(process.cwd(), 'data', 'model_pricing.sha256'),
  pricingUrl: pricingSource.pricingUrl,
  fallbackFile: path.join(process.cwd(), 'resources', 'model-pricing', 'model_prices_and_context_window.json'),
  backupFile: path.join(process.cwd(), 'data', 'model_pricing.backup.json'),
  timeout: 30000, // 30秒超时
}

// 创建数据目录
function ensureDataDir() {
  if (!fs.existsSync(config.dataDir)) {
    fs.mkdirSync(config.dataDir, { recursive: true })
    log.info('已创建 data 目录')
  }
}

// 备份现有文件
function backupExistingFile() {
  if (fs.existsSync(config.pricingFile)) {
    try {
      fs.copyFileSync(config.pricingFile, config.backupFile)
      log.info('已备份当前定价文件')
      return true
    } catch (error) {
      throw new Error(`备份当前定价文件失败，已中止更新，原文件未改动: ${error.message}`, { cause: error })
    }
  }
  return false
}

// 恢复备份
function restoreBackup() {
  if (fs.existsSync(config.backupFile)) {
    try {
      fs.copyFileSync(config.backupFile, config.pricingFile)
      fs.unlinkSync(config.backupFile)
      log.info('已恢复原有定价文件，未发生数据回退')
      return true
    } catch (error) {
      log.error(`恢复原有定价文件失败: ${error.message}`)
      return false
    }
  }
  return false
}

// 下载价格数据
function downloadPricingData() {
  return new Promise((resolve, reject) => {
    log.info('正在从价格镜像源拉取最新模型定价...')
    log.info(`拉取地址: ${config.pricingUrl}`)

    const request = https.get(config.pricingUrl, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`))
        return
      }

      let data = ''
      let downloadedBytes = 0

      response.on('data', (chunk) => {
        data += chunk
        downloadedBytes += chunk.length
        if (isTty) {
          process.stdout.write(`\r正在下载... ${Math.round(downloadedBytes / 1024)} KB`)
        }
      })

      response.on('end', () => {
        if (isTty) {
          process.stdout.write('\n')
        }
        try {
          const jsonData = JSON.parse(data)

          // 验证数据结构
          if (typeof jsonData !== 'object' || jsonData === null || Object.keys(jsonData).length === 0) {
            throw new Error('定价数据结构无效或为空')
          }

          // 保存到文件
          const formattedJson = JSON.stringify(jsonData, null, 2)
          fs.writeFileSync(config.pricingFile, formattedJson)

          const hash = crypto.createHash('sha256').update(formattedJson).digest('hex')
          fs.writeFileSync(config.hashFile, `${hash}\n`)

          const modelCount = Object.keys(jsonData).length
          const fileSize = Math.round(fs.statSync(config.pricingFile).size / 1024)

          log.success(`已更新 ${modelCount} 个模型的价格数据 (${fileSize} KB)`)

          const claudeModels = Object.keys(jsonData).filter((k) => k.includes('claude')).length
          const gptModels = Object.keys(jsonData).filter((k) => k.includes('gpt')).length
          const geminiModels = Object.keys(jsonData).filter((k) => k.includes('gemini')).length

          log.info(
            `模型分布: Claude ${claudeModels} / GPT ${gptModels} / Gemini ${geminiModels} / 其他 ${modelCount - claudeModels - gptModels - geminiModels}`,
          )

          resolve(jsonData)
        } catch (error) {
          reject(new Error(`解析定价数据失败: ${error.message}`))
        }
      })
    })

    request.on('error', (error) => {
      reject(new Error(`网络错误: ${error.message}`))
    })

    request.setTimeout(config.timeout, () => {
      request.destroy()
      reject(new Error(`下载超时（超过 ${config.timeout / 1000} 秒）`))
    })
  })
}

// 使用 fallback 文件
function useFallback() {
  log.warn('正在写入仓库内置兜底价表...')

  if (!fs.existsSync(config.fallbackFile)) {
    log.error(`内置兜底价表不存在: ${config.fallbackFile}`)
    return false
  }

  try {
    const fallbackData = fs.readFileSync(config.fallbackFile, 'utf8')
    const jsonData = JSON.parse(fallbackData)

    fs.writeFileSync(config.pricingFile, JSON.stringify(jsonData, null, 2))

    const modelCount = Object.keys(jsonData).length
    log.warn(
      `已写入内置兜底价表，共 ${modelCount} 个模型（数据可能偏旧，建议网络恢复后重新执行 pnpm run update:pricing）`,
    )

    return true
  } catch (error) {
    log.error(`写入兜底价表失败: ${error.message}`)
    return false
  }
}

// 显示当前状态
function showCurrentStatus() {
  if (fs.existsSync(config.pricingFile)) {
    const stats = fs.statSync(config.pricingFile)
    const fileAge = Date.now() - stats.mtime.getTime()
    const ageInHours = Math.round(fileAge / (60 * 60 * 1000))
    const ageInDays = Math.floor(ageInHours / 24)

    const ageString = ageInDays > 0 ? `${ageInDays} 天 ${ageInHours % 24} 小时` : `${ageInHours} 小时`

    log.info(`当前定价文件距上次更新: ${ageString}`)

    try {
      const data = JSON.parse(fs.readFileSync(config.pricingFile, 'utf8'))
      log.info(`当前定价文件包含 ${Object.keys(data).length} 个模型`)
    } catch (error) {
      log.warn('当前定价文件存在但解析失败')
    }
  } else {
    log.info('当前尚未存在本地定价文件 data/model_pricing.json')
  }
}

// 主函数
async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP_TEXT)
    return
  }
  const allowFallback = args.includes('--allow-fallback')
  const startedAt = Date.now()

  console.log(`${colors.bright}${colors.blue}模型价格更新工具${colors.reset}\n`)

  showCurrentStatus()
  console.log('')

  ensureDataDir()

  const hasBackup = backupExistingFile()

  try {
    await downloadPricingData()

    if (hasBackup && fs.existsSync(config.backupFile)) {
      fs.unlinkSync(config.backupFile)
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    log.success(`模型定价更新完成（耗时 ${elapsedSec} 秒，产物: data/model_pricing.json）`)
    log.info('下一步: 若后端服务正在运行，请重启服务或通过管理后台刷新以加载最新定价。')
  } catch (error) {
    log.error(`远端拉取失败: ${error.message}`)

    if (hasBackup && !allowFallback) {
      if (restoreBackup()) {
        log.warn('已保留原有 data/model_pricing.json，未覆盖为内置旧版兜底价表。')
      } else {
        log.error(`恢复原有价表失败，请使用备份文件恢复: ${config.backupFile}`)
      }
      log.info('处理建议: 检查网络/代理后重试；若确需强制使用内置兜底价表，请附加 --allow-fallback。')
      process.exitCode = 1
      return
    }

    if (useFallback()) {
      if (hasBackup && fs.existsSync(config.backupFile)) {
        fs.unlinkSync(config.backupFile)
      }
      log.warn(
        hasBackup ? '已按 --allow-fallback 写入内置兜底价表' : '因本地无既有定价文件，已使用内置兜底价表完成初始化',
      )
      if (!allowFallback) {
        process.exitCode = 1
      }
    } else {
      if (hasBackup) {
        restoreBackup()
      }
      log.error('模型定价更新失败')
      process.exitCode = 1
    }
  }
}

// 处理未捕获的错误
process.on('unhandledRejection', (error) => {
  log.error(`未处理异常: ${error?.message || error}`)
  process.exitCode = 1
})

// 运行主函数
main().catch((error) => {
  log.error(`执行失败: ${error?.message || error}`)
  process.exitCode = 1
})
