#!/usr/bin/env node
import _fs_ns from 'node:fs'
import { pathToFileURL } from 'node:url'
import { redis } from '../src/infra/redis.js'
import { RedisKeys } from '../src/infra/redis_key.js'
import { importWebBackup } from '../src/modules/admin/admin_backup_import_service.js'
import { validateWebBackup } from '../src/modules/admin/admin_backup_schema.js'
import { logger } from '../src/common/logger.js'
import readline from 'node:readline'

/**
 * 数据导出/导入工具
 *
 * 使用方法：
 * 导出: node scripts/data-transfer.js export --output=backup.json [options]
 * 导入: node scripts/data-transfer.js import --input=backup.json [options]
 *
 * 选项：
 * --types: 要导出/导入的数据类型（apikeys,accounts,admins,all）
 * --sanitize: 导出时脱敏敏感数据
 * --force: 导入时强制覆盖已存在的数据
 * --skip-conflicts: 导入时跳过冲突的数据
 */

const fs = _fs_ns.promises
const SCAN_COUNT = 200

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
      params[arg.slice(2, eqIndex)] = arg.slice(eqIndex + 1)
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

  return { command, params }
}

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

// 数据脱敏函数
function sanitizeData(data, type) {
  const sanitized = { ...data }

  switch (type) {
    case 'apikey':
      // 隐藏 API Key 的大部分内容
      if (sanitized.apiKey) {
        sanitized.apiKey = `${sanitized.apiKey.substring(0, 10)}...[REDACTED]`
      }
      break

    case 'claude_account':
    case 'gemini_account':
      // 隐藏 OAuth tokens
      if (sanitized.accessToken) {
        sanitized.accessToken = '[REDACTED]'
      }
      if (sanitized.refreshToken) {
        sanitized.refreshToken = '[REDACTED]'
      }
      if (sanitized.claudeAiOauth) {
        sanitized.claudeAiOauth = '[REDACTED]'
      }
      // 隐藏代理密码
      if (sanitized.proxyPassword) {
        sanitized.proxyPassword = '[REDACTED]'
      }
      break

    case 'admin':
      // 隐藏管理员密码
      if (sanitized.password) {
        sanitized.password = '[REDACTED]'
      }
      break
  }

  return sanitized
}

// CSV 字段映射配置
const CSV_FIELD_MAPPING = {
  // 基本信息
  id: 'ID',
  name: '名称',
  description: '描述',
  isActive: '状态',
  createdAt: '创建时间',
  lastUsedAt: '最后使用时间',
  createdBy: '创建者',

  // API Key 信息
  apiKey: 'API密钥',
  tokenLimit: '令牌限制',

  // 过期设置
  expirationMode: '过期模式',
  expiresAt: '过期时间',
  activationDays: '激活天数',
  activationUnit: '激活单位',
  isActivated: '已激活',
  activatedAt: '激活时间',

  // 权限设置
  permissions: '服务权限',

  // 限制设置
  rateLimitWindow: '速率窗口(分钟)',
  rateLimitRequests: '请求次数限制',
  rateLimitCost: '费用限制(美元)',
  concurrencyLimit: '并发限制',
  dailyCostLimit: '日费用限制(美元)',
  totalCostLimit: '总费用限制(美元)',
  weeklyOpusCostLimit: '周Claude费用限制(美元)',

  // 账户绑定
  claudeAccountId: 'Claude专属账户',
  claudeConsoleAccountId: 'Claude控制台账户',
  geminiAccountId: 'Gemini专属账户',
  openaiAccountId: 'OpenAI专属账户',
  azureOpenaiAccountId: 'Azure OpenAI专属账户',
  bedrockAccountId: 'Bedrock专属账户',

  // 限制配置
  enableModelRestriction: '启用模型限制',
  restrictedModels: '限制的模型',
  enableClientRestriction: '启用客户端限制',
  allowedClients: '允许的客户端',

  // 标签和用户
  tags: '标签',
  userId: '用户ID',
  userUsername: '用户名',

  // 其他信息
  icon: '图标',
}

// 数据格式化函数
function formatCSVValue(key, value, shouldSanitize = false) {
  if (!value || value === '' || value === 'null' || value === 'undefined') {
    return ''
  }

  switch (key) {
    case 'apiKey':
      if (shouldSanitize && value.length > 10) {
        return `${value.substring(0, 10)}...[已脱敏]`
      }
      return value

    case 'isActive':
    case 'isActivated':
    case 'enableModelRestriction':
    case 'enableClientRestriction':
      return value === 'true' ? '是' : '否'

    case 'expirationMode':
      return value === 'activation' ? '首次使用后激活' : value === 'fixed' ? '固定时间' : value

    case 'activationUnit':
      return value === 'hours' ? '小时' : value === 'days' ? '天' : value

    case 'permissions':
      switch (value) {
        case 'all':
          return '全部服务'
        case 'claude':
          return '仅Claude'
        case 'gemini':
          return '仅Gemini'
        case 'openai':
          return '仅OpenAI'
        default:
          return value
      }

    case 'restrictedModels':
    case 'allowedClients':
    case 'tags':
      try {
        const parsed = JSON.parse(value)
        return Array.isArray(parsed) ? parsed.join('; ') : value
      } catch {
        return value
      }

    case 'createdAt':
    case 'lastUsedAt':
    case 'activatedAt':
    case 'expiresAt':
      if (value) {
        try {
          return new Date(value).toLocaleString('zh-CN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        } catch {
          return value
        }
      }
      return ''

    case 'rateLimitWindow':
    case 'rateLimitRequests':
    case 'concurrencyLimit':
    case 'activationDays':
    case 'tokenLimit':
      return value === '0' || value === 0 ? '无限制' : value

    case 'rateLimitCost':
    case 'dailyCostLimit':
    case 'totalCostLimit':
    case 'weeklyOpusCostLimit':
      return value === '0' || value === 0 ? '无限制' : `$${value}`

    default:
      return value
  }
}

// 转义 CSV 字段
function escapeCSVField(field) {
  if (field === null || field === undefined) {
    return ''
  }

  const str = String(field)

  // 如果包含逗号、引号或换行符，需要用引号包围
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    // 先转义引号（双引号变成两个双引号）
    const escaped = str.replace(/"/g, '""')
    return `"${escaped}"`
  }

  return str
}

// 转换数据为 CSV 格式
function convertToCSV(exportDataObj, shouldSanitize = false) {
  if (!exportDataObj.data.apiKeys || exportDataObj.data.apiKeys.length === 0) {
    throw new Error('CSV format only supports API Keys export. Please use --types=apikeys')
  }

  const { apiKeys } = exportDataObj.data
  const fields = Object.keys(CSV_FIELD_MAPPING)
  const headers = Object.values(CSV_FIELD_MAPPING)

  // 生成标题行
  const csvLines = [headers.map(escapeCSVField).join(',')]

  // 生成数据行
  for (const apiKey of apiKeys) {
    const row = fields.map((field) => {
      const value = formatCSVValue(field, apiKey[field], shouldSanitize)
      return escapeCSVField(value)
    })
    csvLines.push(row.join(','))
  }

  return csvLines.join('\n')
}

// 导出数据
async function exportData(params) {
  const startedAt = Date.now()
  try {
    const format = params.format || 'json'
    const fileExtension = format === 'csv' ? '.csv' : '.json'
    const defaultFileName = `backup-${new Date().toISOString().split('T')[0]}${fileExtension}`
    const outputFile = params.output || defaultFileName
    const types = params.types
      ? params.types
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : ['all']
    const shouldSanitize = params.sanitize === true || params.sanitize === 'true'

    // CSV 格式验证
    if (format === 'csv' && !types.includes('apikeys') && !types.includes('all')) {
      logger.error('CSV 格式仅支持导出 API Keys，请使用 --types=apikeys')
      process.exitCode = 2
      return
    }

    logger.info('开始导出数据...')
    logger.info(`输出文件: ${outputFile}`)
    logger.info(`数据类型: ${types.join(', ')}`)
    logger.info(`输出格式: ${format.toUpperCase()}`)
    logger.info(`敏感数据脱敏: ${shouldSanitize ? '是' : '否'}`)

    // 连接 Redis
    await redis.connect()
    logger.success('已连接 Redis')

    const exportDataObj = {
      metadata: {
        version: '1.0',
        exportDate: new Date().toISOString(),
        sanitized: shouldSanitize,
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
        if ((await redis.client.type(key)) !== 'hash') {
          continue
        }

        // 数据在哈希表中，用 hgetall 读取
        const data = await redis.client.hgetall(key)

        if (data && Object.keys(data).length > 0 && data.id) {
          apiKeys.push(shouldSanitize ? sanitizeData(data, 'apikey') : data)
        }
      }

      exportDataObj.data.apiKeys = apiKeys
      logger.success(`已导出 ${apiKeys.length} 个 API Keys`)
    }

    // 导出 Claude 账户
    if (types.includes('all') || types.includes('accounts')) {
      logger.info('正在导出 Claude 账户...')
      // 注意：Claude 账户使用 claude:account: 前缀，不是 claude_account:
      const keys = await scanKeys('claude:account:*')
      logger.info(`扫描到 ${keys.length} 个 Claude 账户键`)
      const accounts = []

      for (const key of keys) {
        if ((await redis.client.type(key)) !== 'hash') {
          continue
        }
        // 数据在哈希表中，用 hgetall 读取
        const data = await redis.client.hgetall(key)

        if (data && Object.keys(data).length > 0) {
          // 解析 JSON 字段（如果存在）
          if (data.claudeAiOauth) {
            try {
              data.claudeAiOauth = JSON.parse(data.claudeAiOauth)
            } catch (e) {
              // 保持原样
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
        // 数据在哈希表中，用 hgetall 读取
        const data = await redis.client.hgetall(key)

        if (data && Object.keys(data).length > 0) {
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

        // 数据在哈希表中，用 hgetall 读取
        const data = await redis.client.hgetall(key)

        if (data && Object.keys(data).length > 0) {
          admins.push(shouldSanitize ? sanitizeData(data, 'admin') : data)
        }
      }

      exportDataObj.data.admins = admins
      logger.success(`已导出 ${admins.length} 个管理员账户`)
    }

    // 根据格式写入文件
    let fileContent
    if (format === 'csv') {
      fileContent = convertToCSV(exportDataObj, shouldSanitize)
      // 添加 UTF-8 BOM 以便 Excel 正确识别中文
      fileContent = `\ufeff${fileContent}`
      await fs.writeFile(outputFile, fileContent, 'utf8')
    } else {
      await fs.writeFile(outputFile, JSON.stringify(exportDataObj, null, 2))
    }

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
    }
  } catch (error) {
    logger.error('导出失败:', error)
    process.exitCode = 1
  } finally {
    await redis.disconnect()
    closeReadline()
  }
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

        const pipeline = redis.client.pipeline()
        writeHashToPipeline(pipeline, `apikey:${apiKey.id}`, apiKey)
        await pipeline.exec()

        // 更新哈希映射
        if (apiKey.apiKey && !isSanitized) {
          await redis.client.hset('apikey:hash_map', apiKey.apiKey, apiKey.id)
        }

        logger.success(`已导入 API Key: ${apiKey.name} (${apiKey.id})`)
        stats.imported++
      } catch (error) {
        logger.error(`导入 API Key ${apiKey.id} 失败:`, error.message)
        stats.errors++
      }
    }
  }

  // 导入 Claude 账户（对齐真实前缀 claude:account:）
  const importedClaudeIds = new Set()
  if (Array.isArray(data.claudeAccounts)) {
    logger.info('\n正在导入 Claude 账户...')
    for (const account of data.claudeAccounts) {
      if (!account || !account.id) {
        continue
      }
      importedClaudeIds.add(account.id)
      try {
        const redisKey = `claude:account:${account.id}`
        const exists = await redis.client.exists(redisKey)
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

        const pipeline = redis.client.pipeline()
        writeHashToPipeline(pipeline, `gemini_account:${account.id}`, account)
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

  return stats
}

// 导入数据
async function importData(params) {
  const startedAt = Date.now()
  try {
    const inputFile = params.input
    if (!inputFile) {
      logger.error('请通过 --input=filename.json 指定待导入文件')
      process.exitCode = 2
      return
    }

    const forceOverwrite = params.force === true || params.force === 'true'
    const skipConflicts = params['skip-conflicts'] === true || params['skip-conflicts'] === 'true'

    logger.info('开始导入数据...')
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

    if (importDataObj.metadata.sanitized) {
      logger.warn('该备份文件已脱敏，敏感字段缺失')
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

// 显示帮助信息
function showHelp() {
  console.log(`
基础数据导出/导入工具

用法:
  node scripts/data-transfer.js <export|import> [选项]

命令:
  export               从 Redis 导出数据到 JSON / CSV 文件
  import               从 JSON 文件导入数据到 Redis

导出选项:
  --output=FILE        输出文件路径（默认: backup-YYYY-MM-DD.json/.csv）
  --types=TYPE,...     数据类型: apikeys,accounts,admins,all（默认: all）
  --format=FORMAT      输出格式: json 或 csv（默认: json，csv 仅支持 apikeys）
  --sanitize           导出时脱敏敏感凭据

导入选项:
  --input=FILE         输入文件路径（必填）
  --force              遇到冲突直接覆盖，不逐条询问
  --skip-conflicts     遇到冲突自动跳过，不逐条询问

示例:
  pnpm run data:export -- --output=backup.json
  pnpm run data:export:sanitized -- --types=apikeys --format=csv --output=api-keys.csv
  pnpm run data:import -- --input=backup.json --skip-conflicts
`)
}

// 主函数
async function main() {
  const { command, params } = parseTransferArgs(process.argv.slice(2))
  if (!command || command === '--help' || command === '-h' || command === 'help' || params.help) {
    showHelp()
    return
  }

  switch (command) {
    case 'export':
      await exportData(params)
      break

    case 'import':
      await importData(params)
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
