#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { getCliArgs } from '../src/common/cli_args.js'
import { redis } from '../src/infra/redis.js'
import { logger } from '../src/common/logger.js'
/**
 * Redis 键调试工具（只读 SCAN，不阻塞 Redis）
 * 用于查看 Redis 中存储的键分类与数据结构抽样
 */

const SCAN_COUNT = 500
const HELP_TEXT = `Redis 键分布只读诊断工具（基于 SCAN）

用法:
  pnpm run data:debug [--pattern <匹配模式>] [--limit <抽样条数>]

选项:
  --pattern <glob>  键匹配模式（默认: *）
  --limit <整数>    每类最多展示键条数（默认: 10）
  -h, --help        显示帮助信息
`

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

async function debugRedisKeys() {
  const { values } = parseArgs({
    args: getCliArgs(),
    options: {
      pattern: { type: 'string', default: '*' },
      limit: { type: 'string', default: '10' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help) {
    process.stdout.write(HELP_TEXT)
    return
  }
  const sampleLimit = Number.parseInt(values.limit, 10)
  if (!Number.isInteger(sampleLimit) || sampleLimit < 1) {
    console.error('[参数错误] --limit 必须是正整数')
    process.exitCode = 2
    return
  }

  const startedAt = Date.now()
  try {
    logger.info('正在连接 Redis...')
    await redis.connect()
    logger.success('已连接 Redis')

    const allKeys = await scanKeys(values.pattern)
    logger.info(`\n匹配 "${values.pattern}" 的键总数: ${allKeys.length}\n`)

    const keysByType = {
      apiKeys: [],
      claudeAccounts: [],
      geminiAccounts: [],
      otherAccounts: [],
      admins: [],
      sessions: [],
      usage: [],
      payment: [],
      other: [],
    }

    for (const key of allKeys) {
      if (key.startsWith('apikey:')) {
        keysByType.apiKeys.push(key)
      } else if (key.startsWith('claude:account:') || key.startsWith('claude_account:')) {
        keysByType.claudeAccounts.push(key)
      } else if (key.startsWith('gemini_account:') || key.startsWith('gemini:account:')) {
        keysByType.geminiAccounts.push(key)
      } else if (key.includes('_account:') || key.includes(':account:')) {
        keysByType.otherAccounts.push(key)
      } else if (key.startsWith('admin:') || key.startsWith('admin_username:')) {
        keysByType.admins.push(key)
      } else if (key.startsWith('session:')) {
        keysByType.sessions.push(key)
      } else if (key.startsWith('payment:')) {
        keysByType.payment.push(key)
      } else if (key.includes('usage') || key.includes('rate_limit') || key.includes('concurrency')) {
        keysByType.usage.push(key)
      } else {
        keysByType.other.push(key)
      }
    }

    console.log('='.repeat(60))
    console.log('Redis 键分类统计')
    console.log('='.repeat(60))
    console.log(`API Keys:        ${keysByType.apiKeys.length}`)
    console.log(`Claude 账户:     ${keysByType.claudeAccounts.length}`)
    console.log(`Gemini 账户:     ${keysByType.geminiAccounts.length}`)
    console.log(`其他平台账户:    ${keysByType.otherAccounts.length}`)
    console.log(`管理员:          ${keysByType.admins.length}`)
    console.log(`会话:            ${keysByType.sessions.length}`)
    console.log(`支付相关:        ${keysByType.payment.length}`)
    console.log(`用量与限流:      ${keysByType.usage.length}`)
    console.log(`其他键:          ${keysByType.other.length}`)
    console.log('='.repeat(60))

    const printSample = (label, list) => {
      if (list.length === 0) {
        return
      }
      console.log(`\n${label}:`)
      for (const key of list.slice(0, sampleLimit)) {
        console.log(`  - ${key}`)
      }
      if (list.length > sampleLimit) {
        console.log(`  ... 其余 ${list.length - sampleLimit} 个未展开`)
      }
    }

    printSample('API Keys 示例', keysByType.apiKeys)
    printSample('Claude 账户示例', keysByType.claudeAccounts)
    printSample('Gemini 账户示例', keysByType.geminiAccounts)
    printSample('其他键示例', keysByType.other)

    console.log(`\n${'='.repeat(60)}`)
    console.log('数据类型抽样')
    console.log('='.repeat(60))

    const sampleKeys = allKeys.slice(0, Math.min(sampleLimit, allKeys.length))
    for (const key of sampleKeys) {
      const type = await redis.client.type(key)
      console.log(`${key} => ${type}`)
    }
    console.log(`\n扫描完成，耗时 ${Date.now() - startedAt} ms`)
  } catch (error) {
    logger.error('Redis 键诊断失败:', error)
    process.exitCode = 1
  } finally {
    await redis.disconnect()
  }
}

debugRedisKeys().catch((error) => {
  logger.error('执行异常:', error)
  process.exitCode = 1
})
