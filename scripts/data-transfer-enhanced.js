#!/usr/bin/env node
import _fs_ns from 'node:fs'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { redis } from '../src/infra/redis.js'
import { RedisKeys } from '../src/infra/redis_key.js'
import { importWebBackup } from '../src/modules/admin/admin_backup_import_service.js'
import { validateWebBackup } from '../src/modules/admin/admin_backup_schema.js'
import { logger } from '../src/common/logger.js'
import readline from 'node:readline'
import { config } from '../config/config.js'
/**
 * 增强版数据导出/导入工具
 * 支持加密数据的处理
 */

const fs = _fs_ns.promises
const SCAN_COUNT = 200

const serializeHashValue = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))

const writeHashToPipeline = (pipeline, redisKey, obj) => {
  for (const [field, value] of Object.entries(obj)) {
    if (value === undefined || value === null) {
      continue
    }
    pipeline.hset(redisKey, field, serializeHashValue(value))
  }
}

export const validateBackupArchive = (importDataObj) => {
  if (!importDataObj || typeof importDataObj !== 'object') {
    return { valid: false, reason: '备份文件不是有效的 JSON 对象' }
  }
  if (!importDataObj.metadata || typeof importDataObj.metadata !== 'object') {
    return { valid: false, reason: '备份文件格式无效（缺少 metadata 字段）' }
  }
  if (!importDataObj.data || typeof importDataObj.data !== 'object') {
    return { valid: false, reason: '备份文件格式无效（缺少 data 字段）' }
  }
  if (importDataObj.metadata.format === 'admin-web-backup') {
    try {
      validateWebBackup(importDataObj)
    } catch (error) {
      return { valid: false, reason: error.message }
    }
  }
  return { valid: true }
}

const shouldImportOnConflict = async ({ exists, forceOverwrite, skipConflicts, label, confirmFn, stats }) => {
  if (!exists || forceOverwrite) {
    return true
  }
  if (skipConflicts) {
    logger.warn(`跳过已存在的 ${label}`)
    stats.skipped++
    return false
  }
  const overwrite = await confirmFn(`${label} 已存在，是否覆盖？`)
  if (!overwrite) {
    stats.skipped++
    return false
  }
  return true
}

// 解析布尔标志（正确处理 --decrypt=false / --decrypt=0 / --decrypt=true）
const parseBooleanFlag = (value, defaultValue) => {
  if (value === undefined) {
    return defaultValue
  }
  if (typeof value === 'boolean') {
    return value
  }
  const normalized = String(value).trim().toLowerCase()
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false
  }
  if (['true', '1', 'yes', 'on', ''].includes(normalized)) {
    return true
  }
  throw new Error(`布尔参数值无效: ${value}（仅支持 true/false）`)
}

export const parseTransferArgs = (argv = process.argv.slice(2)) => {
  const command = argv[0]
  const params = {}

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      params.help = true
      continue
    }
    if (!arg.startsWith('--')) {
      continue
    }
    const eqIndex = arg.indexOf('=')
    if (eqIndex !== -1) {
      const key = arg.slice(2, eqIndex)
      const value = arg.slice(eqIndex + 1)
      params[key] = value
    } else {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        params[key] = next
        i++
      } else {
        params[key] = true
      }
    }
  }

  return {
    command,
    params,
    shouldSanitize: parseBooleanFlag(params.sanitize, false),
    shouldDecrypt: parseBooleanFlag(params.decrypt, true),
    forceOverwrite: parseBooleanFlag(params.force, false),
    skipConflicts: parseBooleanFlag(params['skip-conflicts'], false),
  }
}

// 延迟创建 readline 接口，避免 --help 或非交互场景挂住事件循环
let rl = null
const getReadline = () => {
  if (!rl) {
    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    })
  }
  return rl
}

const closeReadline = () => {
  if (rl) {
    rl.close()
    rl = null
  }
}

const scanKeys = async (pattern) => {
  let cursor = '0'
  const keys = []
  do {
    const [nextCursor, batch] = await redis.client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT)
    cursor = nextCursor
    if (Array.isArray(batch) && batch.length > 0) {
      keys.push(...batch)
    }
  } while (cursor !== '0')
  return keys
}

const formatFileSize = (bytes) => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(2)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function askConfirmation(question) {
  return new Promise((resolve) => {
    getReadline().question(`${question} (yes/no): `, (answer) => {
      resolve(answer.toLowerCase() === 'yes' || answer.toLowerCase() === 'y')
    })
  })
}

// Claude 账户解密函数
function decryptClaudeData(encryptedData) {
  if (!encryptedData || !config.security.encryptionKey) {
    return encryptedData
  }

  try {
    if (encryptedData.includes(':')) {
      const parts = encryptedData.split(':')
      const key = crypto.scryptSync(config.security.encryptionKey, 'salt', 32)
      const iv = Buffer.from(parts[0], 'hex')
      const encrypted = parts[1]

      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)
      let decrypted = decipher.update(encrypted, 'hex', 'utf8')
      decrypted += decipher.final('utf8')
      return decrypted
    }
    return encryptedData
  } catch (error) {
    logger.warn(`解密 Claude 字段失败: ${error.message}`)
    return encryptedData
  }
}

// Gemini 账户解密函数
function decryptGeminiData(encryptedData) {
  if (!encryptedData || !config.security.encryptionKey) {
    return encryptedData
  }

  try {
    if (encryptedData.includes(':')) {
      const parts = encryptedData.split(':')
      const key = crypto.scryptSync(config.security.encryptionKey, 'gemini-account-salt', 32)
      const iv = Buffer.from(parts[0], 'hex')
      const encrypted = parts[1]

      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)
      let decrypted = decipher.update(encrypted, 'hex', 'utf8')
      decrypted += decipher.final('utf8')
      return decrypted
    }
    return encryptedData
  } catch (error) {
    logger.warn(`解密 Gemini 字段失败: ${error.message}`)
    return encryptedData
  }
}

// API Key 哈希函数（与apiKeyService保持一致）
function hashApiKey(apiKey) {
  if (!apiKey || !config.security.encryptionKey) {
    return apiKey
  }

  return crypto
    .createHash('sha256')
    .update(apiKey + config.security.encryptionKey)
    .digest('hex')
}

// 检查是否为明文API Key（通过格式判断，不依赖前缀）
function isPlaintextApiKey(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') {
    return false
  }

  // SHA256哈希值固定为64个十六进制字符，如果是哈希值则返回false
  if (apiKey.length === 64 && /^[a-f0-9]+$/i.test(apiKey)) {
    return false // 已经是哈希值
  }

  // 其他情况都认为是明文API Key（包括sk-ant-、cr_、自定义前缀等）
  return true
}

// 数据加密函数（用于导入）
function encryptClaudeData(data) {
  if (!data || !config.security.encryptionKey) {
    return data
  }

  const key = crypto.scryptSync(config.security.encryptionKey, 'salt', 32)
  const iv = crypto.randomBytes(16)

  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
  let encrypted = cipher.update(data, 'utf8', 'hex')
  encrypted += cipher.final('hex')

  return `${iv.toString('hex')}:${encrypted}`
}

function encryptGeminiData(data) {
  if (!data || !config.security.encryptionKey) {
    return data
  }

  const key = crypto.scryptSync(config.security.encryptionKey, 'gemini-account-salt', 32)
  const iv = crypto.randomBytes(16)

  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
  let encrypted = cipher.update(data, 'utf8', 'hex')
  encrypted += cipher.final('hex')

  return `${iv.toString('hex')}:${encrypted}`
}

// 导出使用统计数据
async function exportUsageStats(keyId) {
  try {
    const stats = {
      total: {},
      daily: {},
      monthly: {},
      hourly: {},
      models: {},
      // 费用统计（String 类型）
      costTotal: null,
      costDaily: {},
      costMonthly: {},
      costHourly: {},
      opusTotal: null,
      opusWeekly: {},
    }

    // 导出总统计（Hash）
    const totalData = await redis.client.hgetall(`usage:${keyId}`)
    if (totalData && Object.keys(totalData).length > 0) {
      stats.total = totalData
    }

    // 导出费用总统计（String）
    const costTotal = await redis.client.get(`usage:cost:total:${keyId}`)
    if (costTotal) {
      stats.costTotal = costTotal
    }

    // 导出 Opus 费用总统计（String）
    const opusTotal = await redis.client.get(`usage:opus:total:${keyId}`)
    if (opusTotal) {
      stats.opusTotal = opusTotal
    }

    // 导出每日统计（扫描现有 key，避免时区问题）
    const dailyKeys = await scanKeys(`usage:daily:${keyId}:*`)
    for (const key of dailyKeys) {
      const date = key.split(':').pop()
      const data = await redis.client.hgetall(key)
      if (data && Object.keys(data).length > 0) {
        stats.daily[date] = data
      }
    }

    // 导出每日费用（扫描现有 key）
    const costDailyKeys = await scanKeys(`usage:cost:daily:${keyId}:*`)
    for (const key of costDailyKeys) {
      const date = key.split(':').pop()
      const value = await redis.client.get(key)
      if (value) {
        stats.costDaily[date] = value
      }
    }

    // 导出每月统计（扫描现有 key）
    const monthlyKeys = await scanKeys(`usage:monthly:${keyId}:*`)
    for (const key of monthlyKeys) {
      const month = key.split(':').pop()
      const data = await redis.client.hgetall(key)
      if (data && Object.keys(data).length > 0) {
        stats.monthly[month] = data
      }
    }

    // 导出每月费用（扫描现有 key）
    const costMonthlyKeys = await scanKeys(`usage:cost:monthly:${keyId}:*`)
    for (const key of costMonthlyKeys) {
      const month = key.split(':').pop()
      const value = await redis.client.get(key)
      if (value) {
        stats.costMonthly[month] = value
      }
    }

    // 导出 Opus 周费用（扫描现有 key）
    const opusWeeklyKeys = await scanKeys(`usage:opus:weekly:${keyId}:*`)
    for (const key of opusWeeklyKeys) {
      const week = key.split(':').pop()
      const value = await redis.client.get(key)
      if (value) {
        stats.opusWeekly[week] = value
      }
    }

    // 导出小时统计（扫描现有 key）
    // key 格式: usage:hourly:{keyId}:{YYYY-MM-DD}:{HH}
    const hourlyKeys = await scanKeys(`usage:hourly:${keyId}:*`)
    for (const key of hourlyKeys) {
      const parts = key.split(':')
      const hourKey = `${parts[parts.length - 2]}:${parts[parts.length - 1]}` // YYYY-MM-DD:HH
      const data = await redis.client.hgetall(key)
      if (data && Object.keys(data).length > 0) {
        stats.hourly[hourKey] = data
      }
    }

    // 导出小时费用（扫描现有 key）
    // key 格式: usage:cost:hourly:{keyId}:{YYYY-MM-DD}:{HH}
    const costHourlyKeys = await scanKeys(`usage:cost:hourly:${keyId}:*`)
    for (const key of costHourlyKeys) {
      const parts = key.split(':')
      const hourKey = `${parts[parts.length - 2]}:${parts[parts.length - 1]}` // YYYY-MM-DD:HH
      const value = await redis.client.get(key)
      if (value) {
        stats.costHourly[hourKey] = value
      }
    }

    // 导出模型统计（每日）
    const modelDailyKeys = await scanKeys(`usage:${keyId}:model:daily:*`)
    for (const key of modelDailyKeys) {
      const match = key.match(/usage:.+:model:daily:(.+):(\d{4}-\d{2}-\d{2})$/)
      if (match) {
        const model = match[1]
        const date = match[2]
        const data = await redis.client.hgetall(key)
        if (data && Object.keys(data).length > 0) {
          if (!stats.models[model]) {
            stats.models[model] = { daily: {}, monthly: {} }
          }
          stats.models[model].daily[date] = data
        }
      }
    }

    // 导出模型统计（每月）
    const modelMonthlyKeys = await scanKeys(`usage:${keyId}:model:monthly:*`)
    for (const key of modelMonthlyKeys) {
      const match = key.match(/usage:.+:model:monthly:(.+):(\d{4}-\d{2})$/)
      if (match) {
        const model = match[1]
        const month = match[2]
        const data = await redis.client.hgetall(key)
        if (data && Object.keys(data).length > 0) {
          if (!stats.models[model]) {
            stats.models[model] = { daily: {}, monthly: {} }
          }
          stats.models[model].monthly[month] = data
        }
      }
    }

    return stats
  } catch (error) {
    logger.warn(`导出 API Key ${keyId} 使用统计失败: ${error.message}`)
    return null
  }
}

// 导入使用统计数据
async function importUsageStats(keyId, stats) {
  try {
    if (!stats) {
      return
    }

    const pipeline = redis.client.pipeline()
    let importCount = 0

    // 导入总统计（Hash）
    if (stats.total && Object.keys(stats.total).length > 0) {
      for (const [field, value] of Object.entries(stats.total)) {
        pipeline.hset(`usage:${keyId}`, field, value)
      }
      importCount++
    }

    // 导入费用总统计（String）
    if (stats.costTotal) {
      pipeline.set(`usage:cost:total:${keyId}`, stats.costTotal)
      importCount++
    }

    // 导入 Opus 费用总统计（String）
    if (stats.opusTotal) {
      pipeline.set(`usage:opus:total:${keyId}`, stats.opusTotal)
      importCount++
    }

    // 导入每日统计（Hash）
    if (stats.daily) {
      for (const [date, data] of Object.entries(stats.daily)) {
        for (const [field, value] of Object.entries(data)) {
          pipeline.hset(`usage:daily:${keyId}:${date}`, field, value)
        }
        importCount++
      }
    }

    // 导入每日费用（String）
    if (stats.costDaily) {
      for (const [date, value] of Object.entries(stats.costDaily)) {
        pipeline.set(`usage:cost:daily:${keyId}:${date}`, value)
        importCount++
      }
    }

    // 导入每月统计（Hash）
    if (stats.monthly) {
      for (const [month, data] of Object.entries(stats.monthly)) {
        for (const [field, value] of Object.entries(data)) {
          pipeline.hset(`usage:monthly:${keyId}:${month}`, field, value)
        }
        importCount++
      }
    }

    // 导入每月费用（String）
    if (stats.costMonthly) {
      for (const [month, value] of Object.entries(stats.costMonthly)) {
        pipeline.set(`usage:cost:monthly:${keyId}:${month}`, value)
        importCount++
      }
    }

    // 导入 Opus 周费用（String，不加 TTL 保留历史全量）
    if (stats.opusWeekly) {
      for (const [week, value] of Object.entries(stats.opusWeekly)) {
        pipeline.set(`usage:opus:weekly:${keyId}:${week}`, value)
        importCount++
      }
    }

    // 导入小时统计（Hash）
    if (stats.hourly) {
      for (const [hour, data] of Object.entries(stats.hourly)) {
        for (const [field, value] of Object.entries(data)) {
          pipeline.hset(`usage:hourly:${keyId}:${hour}`, field, value)
        }
        importCount++
      }
    }

    // 导入小时费用（String）
    if (stats.costHourly) {
      for (const [hour, value] of Object.entries(stats.costHourly)) {
        pipeline.set(`usage:cost:hourly:${keyId}:${hour}`, value)
        importCount++
      }
    }

    // 导入模型统计（Hash）
    if (stats.models) {
      for (const [model, modelStats] of Object.entries(stats.models)) {
        if (modelStats.daily) {
          for (const [date, data] of Object.entries(modelStats.daily)) {
            for (const [field, value] of Object.entries(data)) {
              pipeline.hset(`usage:${keyId}:model:daily:${model}:${date}`, field, value)
            }
            importCount++
          }
        }

        if (modelStats.monthly) {
          for (const [month, data] of Object.entries(modelStats.monthly)) {
            for (const [field, value] of Object.entries(data)) {
              pipeline.hset(`usage:${keyId}:model:monthly:${model}:${month}`, field, value)
            }
            importCount++
          }
        }
      }
    }

    await pipeline.exec()
    logger.info(`已为 API Key ${keyId} 导入 ${importCount} 条使用统计`)
  } catch (error) {
    logger.warn(`导入 API Key ${keyId} 使用统计失败: ${error.message}`)
  }
}

// 数据脱敏函数
function sanitizeData(data, type) {
  const sanitized = { ...data }

  switch (type) {
    case 'apikey':
      if (sanitized.apiKey) {
        sanitized.apiKey = `${sanitized.apiKey.substring(0, 10)}...[REDACTED]`
      }
      break

    case 'claude_account':
      if (sanitized.email) {
        sanitized.email = '[REDACTED]'
      }
      if (sanitized.password) {
        sanitized.password = '[REDACTED]'
      }
      if (sanitized.accessToken) {
        sanitized.accessToken = '[REDACTED]'
      }
      if (sanitized.refreshToken) {
        sanitized.refreshToken = '[REDACTED]'
      }
      if (sanitized.claudeAiOauth) {
        sanitized.claudeAiOauth = '[REDACTED]'
      }
      if (sanitized.proxyPassword) {
        sanitized.proxyPassword = '[REDACTED]'
      }
      break

    case 'gemini_account':
      if (sanitized.geminiOauth) {
        sanitized.geminiOauth = '[REDACTED]'
      }
      if (sanitized.accessToken) {
        sanitized.accessToken = '[REDACTED]'
      }
      if (sanitized.refreshToken) {
        sanitized.refreshToken = '[REDACTED]'
      }
      if (sanitized.proxyPassword) {
        sanitized.proxyPassword = '[REDACTED]'
      }
      break

    case 'admin':
      if (sanitized.password) {
        sanitized.password = '[REDACTED]'
      }
      break
  }

  return sanitized
}

// 导出数据
async function exportData(cliOptions) {
  const startedAt = Date.now()
  try {
    const { params, shouldSanitize, shouldDecrypt } = cliOptions
    const outputFile = params.output || `backup-${new Date().toISOString().split('T')[0]}.json`
    const types = params.types
      ? params.types
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : ['all']

    logger.info('开始导出增强版数据...')
    logger.info(`输出文件: ${outputFile}`)
    logger.info(`数据类型: ${types.join(', ')}`)
    logger.info(`敏感数据脱敏: ${shouldSanitize ? '是' : '否'}`)
    logger.info(`解密导出: ${shouldDecrypt ? '是（跨环境迁移）' : '否（保持原密文）'}`)

    await redis.connect()
    logger.success('已连接 Redis')

    const exportDataObj = {
      metadata: {
        version: '2.0',
        exportDate: new Date().toISOString(),
        sanitized: shouldSanitize,
        decrypted: shouldDecrypt,
        types,
      },
      data: {},
    }

    // 导出 API Keys
    if (types.includes('all') || types.includes('apikeys')) {
      logger.info('正在导出 API Keys...')
      const keys = await scanKeys('apikey:*')
      const apiKeys = []

      for (const key of keys) {
        if (key === 'apikey:hash_map' || key.split(':').length !== 2) {
          continue
        }
        const keyType = await redis.client.type(key)
        if (keyType !== 'hash') {
          continue
        }

        const data = await redis.client.hgetall(key)
        if (data && Object.keys(data).length > 0 && data.id) {
          // 获取该 API Key 的 ID
          const keyId = data.id

          // 导出使用统计数据
          if (keyId && (types.includes('all') || types.includes('stats'))) {
            data.usageStats = await exportUsageStats(keyId)
          }

          apiKeys.push(shouldSanitize ? sanitizeData(data, 'apikey') : data)
        }
      }

      exportDataObj.data.apiKeys = apiKeys
      logger.success(`已导出 ${apiKeys.length} 个 API Keys`)
    }

    // 导出 Claude 账户
    if (types.includes('all') || types.includes('accounts')) {
      logger.info('正在导出 Claude 账户...')
      const keys = await scanKeys('claude:account:*')
      logger.info(`扫描到 ${keys.length} 个 Claude 账户键`)
      const accounts = []

      for (const key of keys) {
        if ((await redis.client.type(key)) !== 'hash') {
          continue
        }
        const data = await redis.client.hgetall(key)

        if (data && Object.keys(data).length > 0) {
          // 解密敏感字段
          if (shouldDecrypt && !shouldSanitize) {
            if (data.email) {
              data.email = decryptClaudeData(data.email)
            }
            if (data.password) {
              data.password = decryptClaudeData(data.password)
            }
            if (data.accessToken) {
              data.accessToken = decryptClaudeData(data.accessToken)
            }
            if (data.refreshToken) {
              data.refreshToken = decryptClaudeData(data.refreshToken)
            }
            if (data.claudeAiOauth) {
              const decrypted = decryptClaudeData(data.claudeAiOauth)
              try {
                data.claudeAiOauth = JSON.parse(decrypted)
              } catch (e) {
                data.claudeAiOauth = decrypted
              }
            }
          }

          accounts.push(shouldSanitize ? sanitizeData(data, 'claude_account') : data)
        }
      }

      exportDataObj.data.claudeAccounts = accounts
      logger.success(`已导出 ${accounts.length} 个 Claude 账户`)

      // 导出 Gemini 账户
      logger.info('正在导出 Gemini 账户...')
      const geminiKeys = await scanKeys('gemini_account:*')
      logger.info(`扫描到 ${geminiKeys.length} 个 Gemini 账户键`)
      const geminiAccounts = []

      for (const key of geminiKeys) {
        if ((await redis.client.type(key)) !== 'hash') {
          continue
        }
        const data = await redis.client.hgetall(key)

        if (data && Object.keys(data).length > 0) {
          // 解密敏感字段
          if (shouldDecrypt && !shouldSanitize) {
            if (data.geminiOauth) {
              const decrypted = decryptGeminiData(data.geminiOauth)
              try {
                data.geminiOauth = JSON.parse(decrypted)
              } catch (e) {
                data.geminiOauth = decrypted
              }
            }
            if (data.accessToken) {
              data.accessToken = decryptGeminiData(data.accessToken)
            }
            if (data.refreshToken) {
              data.refreshToken = decryptGeminiData(data.refreshToken)
            }
          }

          geminiAccounts.push(shouldSanitize ? sanitizeData(data, 'gemini_account') : data)
        }
      }

      exportDataObj.data.geminiAccounts = geminiAccounts
      logger.success(`已导出 ${geminiAccounts.length} 个 Gemini 账户`)
    }

    // 导出管理员
    if (types.includes('all') || types.includes('admins')) {
      logger.info('正在导出管理员账户...')
      const keys = await scanKeys('admin:*')
      const admins = []

      for (const key of keys) {
        if (key.includes('admin_username:') || (await redis.client.type(key)) !== 'hash') {
          continue
        }

        const data = await redis.client.hgetall(key)
        if (data && Object.keys(data).length > 0) {
          admins.push(shouldSanitize ? sanitizeData(data, 'admin') : data)
        }
      }

      exportDataObj.data.admins = admins
      logger.success(`已导出 ${admins.length} 个管理员账户`)
    }

    // 导出全局模型统计（如果需要）
    if (types.includes('all') || types.includes('stats')) {
      logger.info('正在导出全局模型统计...')
      const globalStats = {
        daily: {},
        monthly: {},
        hourly: {},
        // 新增：索引和全局统计
        monthlyMonths: [], // usage:model:monthly:months Set
        globalTotal: null, // usage:global:total Hash
        globalDaily: {}, // usage:global:daily:* Hash
        globalMonthly: {}, // usage:global:monthly:* Hash
      }

      // 导出月份索引
      const monthlyMonths = await redis.client.smembers('usage:model:monthly:months')
      if (monthlyMonths && monthlyMonths.length > 0) {
        globalStats.monthlyMonths = monthlyMonths
        logger.info(`月份索引: ${monthlyMonths.length} 个月`)
      }

      // 导出全局统计
      const globalTotal = await redis.client.hgetall('usage:global:total')
      if (globalTotal && Object.keys(globalTotal).length > 0) {
        globalStats.globalTotal = globalTotal
      }

      // 导出全局每日统计
      const globalDailyKeys = await scanKeys('usage:global:daily:*')
      for (const key of globalDailyKeys) {
        const date = key.replace('usage:global:daily:', '')
        const data = await redis.client.hgetall(key)
        if (data && Object.keys(data).length > 0) {
          globalStats.globalDaily[date] = data
        }
      }
      logger.info(`全局每日统计: ${Object.keys(globalStats.globalDaily).length} 天`)

      // 导出全局每月统计
      const globalMonthlyKeys = await scanKeys('usage:global:monthly:*')
      for (const key of globalMonthlyKeys) {
        const month = key.replace('usage:global:monthly:', '')
        const data = await redis.client.hgetall(key)
        if (data && Object.keys(data).length > 0) {
          globalStats.globalMonthly[month] = data
        }
      }
      logger.info(`全局每月统计: ${Object.keys(globalStats.globalMonthly).length} 月`)

      // 导出全局每日模型统计
      const modelDailyKeys = await scanKeys('usage:model:daily:*')
      for (const key of modelDailyKeys) {
        const match = key.match(/usage:model:daily:(.+):(\d{4}-\d{2}-\d{2})$/)
        if (match) {
          const model = match[1]
          const date = match[2]
          const data = await redis.client.hgetall(key)
          if (data && Object.keys(data).length > 0) {
            if (!globalStats.daily[date]) {
              globalStats.daily[date] = {}
            }
            globalStats.daily[date][model] = data
          }
        }
      }

      // 导出全局每月模型统计
      const modelMonthlyKeys = await scanKeys('usage:model:monthly:*')
      for (const key of modelMonthlyKeys) {
        const match = key.match(/usage:model:monthly:(.+):(\d{4}-\d{2})$/)
        if (match) {
          const model = match[1]
          const month = match[2]
          const data = await redis.client.hgetall(key)
          if (data && Object.keys(data).length > 0) {
            if (!globalStats.monthly[month]) {
              globalStats.monthly[month] = {}
            }
            globalStats.monthly[month][model] = data
          }
        }
      }

      // 导出全局每小时模型统计
      const globalHourlyKeys = await scanKeys('usage:model:hourly:*')
      for (const key of globalHourlyKeys) {
        const match = key.match(/usage:model:hourly:(.+):(\d{4}-\d{2}-\d{2}:\d{2})$/)
        if (match) {
          const model = match[1]
          const hour = match[2]
          const data = await redis.client.hgetall(key)
          if (data && Object.keys(data).length > 0) {
            if (!globalStats.hourly[hour]) {
              globalStats.hourly[hour] = {}
            }
            globalStats.hourly[hour][model] = data
          }
        }
      }

      exportDataObj.data.globalModelStats = globalStats
      logger.success('全局模型统计导出完成')
    }

    // 写入文件
    await fs.writeFile(outputFile, JSON.stringify(exportDataObj, null, 2))

    // 显示导出摘要
    const fileSize = (await fs.stat(outputFile)).size
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    console.log(`\n${'='.repeat(60)}`)
    console.log('数据导出完成')
    console.log('='.repeat(60))
    console.log(`输出文件: ${outputFile} (${formatFileSize(fileSize)})`)
    console.log(`耗时: ${elapsedSec} 秒`)

    if (exportDataObj.data.apiKeys) {
      console.log(`API Keys: ${exportDataObj.data.apiKeys.length}`)
    }
    if (exportDataObj.data.claudeAccounts) {
      console.log(`Claude 账户: ${exportDataObj.data.claudeAccounts.length}`)
    }
    if (exportDataObj.data.geminiAccounts) {
      console.log(`Gemini 账户: ${exportDataObj.data.geminiAccounts.length}`)
    }
    if (exportDataObj.data.admins) {
      console.log(`管理员账户: ${exportDataObj.data.admins.length}`)
    }
    console.log('='.repeat(60))

    if (shouldSanitize) {
      logger.warn('本次导出已脱敏敏感字段，仅适合查看，不能用于完整恢复')
    } else if (shouldDecrypt) {
      logger.info('本次导出已解密凭据以便跨环境迁移，请妥善保管导出文件')
    } else {
      logger.info('本次导出保留了原始加密密文，导入目标环境需配置相同 ENCRYPTION_KEY')
    }
  } catch (error) {
    logger.error('导出失败:', error)
    process.exitCode = 1
  } finally {
    await redis.disconnect()
    closeReadline()
  }
}

// 显示帮助信息
function showHelp() {
  console.log(`
增强版数据导出/导入工具（支持跨环境加解密与使用统计迁移）

用法:
  node scripts/data-transfer-enhanced.js <export|import> [选项]

命令:
  export               从 Redis 导出数据到 JSON 文件
  import               从 JSON 文件导入数据到 Redis

导出选项:
  --output=FILE        输出文件路径（默认: backup-YYYY-MM-DD.json）
  --types=TYPE,...     数据类型: apikeys,accounts,admins,stats,all（默认: all）
  --sanitize           导出时脱敏敏感凭据
  --decrypt=false      保留加密密文（默认: true，解密导出便于跨环境迁移）

导入选项:
  --input=FILE         输入文件路径（必填）
  --force              遇到冲突直接覆盖，不逐条询问
  --skip-conflicts     遇到冲突自动跳过，不逐条询问

示例:
  pnpm run data:export:enhanced -- --output=migration.json
  pnpm run data:export:encrypted -- --output=backup-encrypted.json
  pnpm run data:import:enhanced -- --input=migration.json --skip-conflicts
`)
}

export const importBackupPayload = async (
  importDataObj,
  { forceOverwrite = false, skipConflicts = false, confirmFn = askConfirmation } = {},
) => {
  if (importDataObj?.metadata?.format === 'admin-web-backup') {
    return importWebBackup(importDataObj, { forceOverwrite, skipConflicts, confirmFn })
  }
  const validation = validateBackupArchive(importDataObj)
  if (!validation.valid) {
    throw new Error(validation.reason)
  }

  const stats = {
    imported: 0,
    skipped: 0,
    errors: 0,
  }
  const isSanitized = Boolean(importDataObj.metadata.sanitized)
  const isDecrypted = Boolean(importDataObj.metadata.decrypted)
  const { data } = importDataObj

  // 导入 API Keys
  if (Array.isArray(data.apiKeys)) {
    logger.info('\n正在导入 API Keys...')
    for (const apiKey of data.apiKeys) {
      if (!apiKey || !apiKey.id) {
        continue
      }
      try {
        const exists = await redis.client.exists(`apikey:${apiKey.id}`)
        const allowed = await shouldImportOnConflict({
          exists,
          forceOverwrite,
          skipConflicts,
          label: `API Key "${apiKey.name || apiKey.id}" (${apiKey.id})`,
          confirmFn,
          stats,
        })
        if (!allowed) {
          continue
        }

        const { usageStats } = apiKey
        const apiKeyData = { ...apiKey }
        delete apiKeyData.usageStats

        let hashedApiKey = null
        if (apiKeyData.apiKey && isPlaintextApiKey(apiKeyData.apiKey)) {
          hashedApiKey = hashApiKey(apiKeyData.apiKey)
          logger.info(`检测到明文 API Key，已自动计算哈希: ${apiKey.name} (${apiKey.id})`)
        } else if (apiKeyData.apiKey) {
          hashedApiKey = apiKeyData.apiKey
        }

        if (hashedApiKey) {
          apiKeyData.apiKey = hashedApiKey
        }

        const pipeline = redis.client.pipeline()
        writeHashToPipeline(pipeline, `apikey:${apiKey.id}`, apiKeyData)
        await pipeline.exec()

        if (!isSanitized && hashedApiKey) {
          await redis.client.hset('apikey:hash_map', hashedApiKey, apiKey.id)
        }

        if (usageStats) {
          await importUsageStats(apiKey.id, usageStats)
        }

        logger.success(`已导入 API Key: ${apiKey.name} (${apiKey.id})`)
        stats.imported++
      } catch (error) {
        logger.error(`导入 API Key ${apiKey.id} 失败:`, error.message)
        stats.errors++
      }
    }
  }

  // 导入 Claude 账户
  const importedClaudeIds = new Set()
  if (Array.isArray(data.claudeAccounts)) {
    logger.info('\n正在导入 Claude 账户...')
    for (const account of data.claudeAccounts) {
      if (!account || !account.id) {
        continue
      }
      importedClaudeIds.add(account.id)
      try {
        const exists = await redis.client.exists(`claude:account:${account.id}`)
        const allowed = await shouldImportOnConflict({
          exists,
          forceOverwrite,
          skipConflicts,
          label: `Claude 账户 "${account.name || account.id}" (${account.id})`,
          confirmFn,
          stats,
        })
        if (!allowed) {
          continue
        }

        const accountData = { ...account }
        if (isDecrypted && !isSanitized) {
          if (accountData.email) {
            accountData.email = encryptClaudeData(accountData.email)
          }
          if (accountData.password) {
            accountData.password = encryptClaudeData(accountData.password)
          }
          if (accountData.accessToken) {
            accountData.accessToken = encryptClaudeData(accountData.accessToken)
          }
          if (accountData.refreshToken) {
            accountData.refreshToken = encryptClaudeData(accountData.refreshToken)
          }
          if (accountData.claudeAiOauth) {
            const oauthStr =
              typeof accountData.claudeAiOauth === 'object'
                ? JSON.stringify(accountData.claudeAiOauth)
                : accountData.claudeAiOauth
            accountData.claudeAiOauth = encryptClaudeData(oauthStr)
          }
        }

        if (typeof accountData.claudeAiOauth === 'object' && accountData.claudeAiOauth !== null) {
          accountData.claudeAiOauth = JSON.stringify(accountData.claudeAiOauth)
        }
        const modelSettings = Object.fromEntries(
          ['modelCatalog', 'supportedModels', 'modelIdentityVersion']
            .filter((field) => Object.hasOwn(accountData, field))
            .map((field) => [field, accountData[field]]),
        )
        await redis.setClaudeAccount(account.id, accountData, modelSettings)

        logger.success(`已导入 Claude 账户: ${account.name} (${account.id})`)
        stats.imported++
      } catch (error) {
        logger.error(`导入 Claude 账户 ${account.id} 失败:`, error.message)
        stats.errors++
      }
    }
  }

  // 导入 Gemini 账户
  const importedGeminiIds = new Set()
  if (Array.isArray(data.geminiAccounts)) {
    logger.info('\n正在导入 Gemini 账户...')
    for (const account of data.geminiAccounts) {
      if (!account || !account.id) {
        continue
      }
      importedGeminiIds.add(account.id)
      try {
        const exists = await redis.client.exists(`gemini_account:${account.id}`)
        const allowed = await shouldImportOnConflict({
          exists,
          forceOverwrite,
          skipConflicts,
          label: `Gemini 账户 "${account.name || account.id}" (${account.id})`,
          confirmFn,
          stats,
        })
        if (!allowed) {
          continue
        }

        const accountData = { ...account }
        if (isDecrypted && !isSanitized) {
          if (accountData.geminiOauth) {
            const oauthStr =
              typeof accountData.geminiOauth === 'object'
                ? JSON.stringify(accountData.geminiOauth)
                : accountData.geminiOauth
            accountData.geminiOauth = encryptGeminiData(oauthStr)
          }
          if (accountData.accessToken) {
            accountData.accessToken = encryptGeminiData(accountData.accessToken)
          }
          if (accountData.refreshToken) {
            accountData.refreshToken = encryptGeminiData(accountData.refreshToken)
          }
        }

        const pipeline = redis.client.pipeline()
        writeHashToPipeline(pipeline, `gemini_account:${account.id}`, accountData)
        await pipeline.exec()
        if (typeof redis.client.sadd === 'function') {
          await redis.client.sadd(RedisKeys.accounts.geminiIndex, account.id)
          await redis.client.del(RedisKeys.emptyMarker(RedisKeys.accounts.geminiIndex))
        }

        logger.success(`已导入 Gemini 账户: ${account.name} (${account.id})`)
        stats.imported++
      } catch (error) {
        logger.error(`导入 Gemini 账户 ${account.id} 失败:`, error.message)
        stats.errors++
      }
    }
  }

  // 导入管理员账户
  if (Array.isArray(data.admins)) {
    logger.info('\n正在导入管理员账户...')
    for (const admin of data.admins) {
      if (!admin || !admin.id) {
        continue
      }
      try {
        const exists = await redis.client.exists(`admin:${admin.id}`)
        const allowed = await shouldImportOnConflict({
          exists,
          forceOverwrite,
          skipConflicts,
          label: `管理员 "${admin.username || admin.id}" (${admin.id})`,
          confirmFn,
          stats,
        })
        if (!allowed) {
          continue
        }

        const pipeline = redis.client.pipeline()
        writeHashToPipeline(pipeline, `admin:${admin.id}`, admin)
        await pipeline.exec()

        if (admin.username) {
          await redis.client.set(`admin_username:${admin.username}`, admin.id)
        }

        logger.success(`已导入管理员: ${admin.username} (${admin.id})`)
        stats.imported++
      } catch (error) {
        logger.error(`导入管理员 ${admin.id} 失败:`, error.message)
        stats.errors++
      }
    }
  }

  // 导入全局模型统计
  if (data.globalModelStats) {
    logger.info('\n正在导入全局模型统计...')
    try {
      const globalStats = data.globalModelStats
      const pipeline = redis.client.pipeline()
      let globalStatCount = 0

      if (globalStats.monthlyMonths && globalStats.monthlyMonths.length > 0) {
        for (const month of globalStats.monthlyMonths) {
          pipeline.sadd('usage:model:monthly:months', month)
        }
      }

      if (globalStats.globalTotal) {
        for (const [field, value] of Object.entries(globalStats.globalTotal)) {
          pipeline.hset('usage:global:total', field, value)
        }
      }

      if (globalStats.globalDaily) {
        for (const [date, dailyData] of Object.entries(globalStats.globalDaily)) {
          for (const [field, value] of Object.entries(dailyData)) {
            pipeline.hset(`usage:global:daily:${date}`, field, value)
          }
        }
      }

      if (globalStats.globalMonthly) {
        for (const [month, monthlyData] of Object.entries(globalStats.globalMonthly)) {
          for (const [field, value] of Object.entries(monthlyData)) {
            pipeline.hset(`usage:global:monthly:${month}`, field, value)
          }
        }
      }

      if (globalStats.daily) {
        for (const [date, models] of Object.entries(globalStats.daily)) {
          for (const [model, modelData] of Object.entries(models)) {
            for (const [field, value] of Object.entries(modelData)) {
              pipeline.hset(`usage:model:daily:${model}:${date}`, field, value)
            }
            globalStatCount++
          }
        }
      }

      if (globalStats.monthly) {
        for (const [month, models] of Object.entries(globalStats.monthly)) {
          for (const [model, modelData] of Object.entries(models)) {
            for (const [field, value] of Object.entries(modelData)) {
              pipeline.hset(`usage:model:monthly:${model}:${month}`, field, value)
            }
            globalStatCount++
          }
          pipeline.sadd('usage:model:monthly:months', month)
        }
      }

      if (globalStats.hourly) {
        for (const [hour, models] of Object.entries(globalStats.hourly)) {
          for (const [model, modelData] of Object.entries(models)) {
            for (const [field, value] of Object.entries(modelData)) {
              pipeline.hset(`usage:model:hourly:${model}:${hour}`, field, value)
            }
            globalStatCount++
          }
        }
      }

      await pipeline.exec()
      logger.success(`已导入 ${globalStatCount} 条全局模型统计`)
      stats.imported += globalStatCount
    } catch (error) {
      logger.error('导入全局模型统计失败:', error.message)
      stats.errors++
    }
  }

  return stats
}

// 导入数据
async function importData(cliOptions) {
  const startedAt = Date.now()
  try {
    const { params, forceOverwrite, skipConflicts } = cliOptions
    const inputFile = params.input
    if (!inputFile) {
      logger.error('请通过 --input=filename.json 指定待导入文件')
      process.exitCode = 2
      return
    }

    logger.info('开始导入增强版数据...')
    logger.info(`输入文件: ${inputFile}`)
    logger.info(`冲突策略: ${forceOverwrite ? '强制覆盖' : skipConflicts ? '跳过冲突' : '逐条询问'}`)

    // 读取文件
    const fileContent = await fs.readFile(inputFile, 'utf8')
    const importDataObj = JSON.parse(fileContent)

    // 验证文件格式
    const validation = validateBackupArchive(importDataObj)
    if (!validation.valid) {
      logger.error(validation.reason)
      process.exitCode = 1
      return
    }

    logger.info(`备份时间: ${importDataObj.metadata.exportDate}`)
    logger.info(`已脱敏: ${importDataObj.metadata.sanitized ? '是' : '否'}`)
    logger.info(`已解密: ${importDataObj.metadata.decrypted ? '是' : '否'}`)

    if (importDataObj.metadata.sanitized) {
      logger.warn('该备份文件已脱敏，敏感字段缺失，导入后无法正常鉴权')
      const proceed = await askConfirmation('确认继续导入脱敏备份吗？')
      if (!proceed) {
        logger.info('已取消导入')
        return
      }
    }

    // 显示导入摘要
    console.log(`\n${'='.repeat(60)}`)
    console.log('待导入数据摘要')
    console.log('='.repeat(60))
    if (importDataObj.data.apiKeys) {
      console.log(`API Keys: ${importDataObj.data.apiKeys.length}`)
    }
    if (importDataObj.data.claudeAccounts) {
      console.log(`Claude 账户: ${importDataObj.data.claudeAccounts.length}`)
    }
    if (importDataObj.data.geminiAccounts) {
      console.log(`Gemini 账户: ${importDataObj.data.geminiAccounts.length}`)
    }
    if (importDataObj.data.accounts && typeof importDataObj.data.accounts === 'object') {
      const otherAccounts = Object.entries(importDataObj.data.accounts)
        .filter(([k]) => k !== 'claude' && k !== 'gemini')
        .reduce((sum, [, list]) => sum + (Array.isArray(list) ? list.length : 0), 0)
      if (otherAccounts > 0) {
        console.log(`其他平台账户: ${otherAccounts}`)
      }
    }
    if (Array.isArray(importDataObj.data.accountGroups) && importDataObj.data.accountGroups.length > 0) {
      console.log(`账户分组: ${importDataObj.data.accountGroups.length}`)
    }
    if (Array.isArray(importDataObj.data.users)) {
      console.log(`用户档案: ${importDataObj.data.users.length}（恢复后须重新登录）`)
    }
    if (Array.isArray(importDataObj.data.paymentBalanceLedger) && importDataObj.data.paymentBalanceLedger.length > 0) {
      console.log(`预付费资金账本: ${importDataObj.data.paymentBalanceLedger.length}`)
    }
    if (Array.isArray(importDataObj.data.paymentPlans) && importDataObj.data.paymentPlans.length > 0) {
      console.log(`充值商品: ${importDataObj.data.paymentPlans.length}`)
    }
    if (Array.isArray(importDataObj.data.paymentProviders) && importDataObj.data.paymentProviders.length > 0) {
      console.log(`支付渠道: ${importDataObj.data.paymentProviders.length}`)
    }
    if (Array.isArray(importDataObj.data.paymentOrders) && importDataObj.data.paymentOrders.length > 0) {
      console.log(`支付订单: ${importDataObj.data.paymentOrders.length}`)
    }
    if (Array.isArray(importDataObj.data.quotaCards) && importDataObj.data.quotaCards.length > 0) {
      console.log(`额度卡: ${importDataObj.data.quotaCards.length}`)
    }
    if (Array.isArray(importDataObj.data.redemptions) && importDataObj.data.redemptions.length > 0) {
      console.log(`兑换记录: ${importDataObj.data.redemptions.length}`)
    }
    if (importDataObj.data.systemConfigs && typeof importDataObj.data.systemConfigs === 'object') {
      console.log(`系统配置项: ${Object.keys(importDataObj.data.systemConfigs).length}`)
    }
    if (importDataObj.data.admins) {
      console.log(`管理员账户: ${importDataObj.data.admins.length}`)
    }
    console.log(`${'='.repeat(60)}\n`)

    // 确认导入
    const confirmed = await askConfirmation('确认开始写入 Redis 吗？')
    if (!confirmed) {
      logger.info('已取消导入')
      return
    }

    // 连接 Redis
    await redis.connect()
    logger.success('已连接 Redis')

    const stats = await importBackupPayload(importDataObj, {
      forceOverwrite,
      skipConflicts,
      confirmFn: askConfirmation,
    })

    // 显示导入结果
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    console.log(`\n${'='.repeat(60)}`)
    console.log('数据导入完成')
    console.log('='.repeat(60))
    console.log(`成功导入: ${stats.imported}`)
    console.log(`跳过冲突: ${stats.skipped}`)
    console.log(`失败数量: ${stats.errors}`)
    console.log(`耗时: ${elapsedSec} 秒`)
    console.log('='.repeat(60))
    if (stats.errors > 0) {
      process.exitCode = 1
    }
  } catch (error) {
    logger.error('导入失败:', error)
    if (error.progress) {
      console.error(`已完成对象：${error.progress.completed.join('、')}；失败对象：${error.progress.failedEntity}`)
    }
    process.exitCode = 1
  } finally {
    await redis.disconnect()
    closeReadline()
  }
}

// 主函数
async function main() {
  const cliOptions = parseTransferArgs(process.argv.slice(2))
  const { command, params } = cliOptions

  if (!command || command === '--help' || command === '-h' || command === 'help' || params.help) {
    showHelp()
    return
  }

  switch (command) {
    case 'export':
      await exportData(cliOptions)
      break

    case 'import':
      await importData(cliOptions)
      break

    default:
      logger.error(`未知命令: ${command}`)
      showHelp()
      process.exitCode = 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    logger.error('执行异常:', error)
    process.exitCode = 1
  })
}
