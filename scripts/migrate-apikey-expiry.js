#!/usr/bin/env node
import { parseArgs } from 'node:util'
import readline from 'node:readline'
import { getCliArgs } from '../src/common/cli_args.js'

const HELP_TEXT = `为未设置过期时间的存量 API Key 批量补齐默认有效期

用法:
  pnpm run migrate:apikey-expiry [--days <天数>] [--dry-run]

选项:
  --days <正整数>   默认有效期天数（默认: 30）
  --dry-run         预览将受影响的 API Key 数量，不写入 Redis
  -h, --help        显示帮助信息

示例:
  pnpm run migrate:apikey-expiry:dry
  pnpm run migrate:apikey-expiry --days=90
`

const askConfirmation = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`${question} (yes/no): `, (answer) => {
      rl.close()
      resolve(answer.trim().toLowerCase() === 'yes' || answer.trim().toLowerCase() === 'y')
    })
  })

async function migrateApiKeys() {
  const { values } = parseArgs({
    args: getCliArgs(),
    options: {
      days: { type: 'string', default: '30' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help) {
    process.stdout.write(HELP_TEXT)
    return
  }

  if (!/^\d+$/.test(values.days.trim())) {
    console.error(`[参数错误] --days 必须为正整数，当前值: "${values.days}"`)
    process.exitCode = 2
    return
  }
  const defaultDays = Number.parseInt(values.days, 10)
  if (defaultDays < 1 || defaultDays > 3650) {
    console.error(`[参数错误] --days 必须在 1 到 3650 之间，当前值: ${defaultDays}`)
    process.exitCode = 2
    return
  }
  const dryRun = Boolean(values['dry-run'])
  const startedAt = Date.now()

  const [{ redis }, { apiKeyService }, { logger }] = await Promise.all([
    import('../src/infra/redis.js'),
    import('../src/modules/apikey/apikey_service.js'),
    import('../src/common/logger.js'),
  ])

  try {
    logger.info('开始执行 API Key 有效期迁移...')
    logger.info(`默认有效期: ${defaultDays} 天`)
    logger.info(`运行模式: ${dryRun ? '预览 (--dry-run，不写入 Redis)' : '实际写入'}`)

    await redis.connect()
    logger.success('已连接 Redis')

    const apiKeys = await apiKeyService.getAllApiKeysFast()
    logger.info(`共读取 ${apiKeys.length} 个 API Keys`)

    const stats = {
      total: apiKeys.length,
      needsMigration: 0,
      alreadyHasExpiry: 0,
      migrated: 0,
      errors: 0,
    }

    const keysToMigrate = []

    for (const key of apiKeys) {
      if (!key.expiresAt || key.expiresAt === 'null' || key.expiresAt === '') {
        keysToMigrate.push(key)
        stats.needsMigration++
      } else {
        stats.alreadyHasExpiry++
      }
    }

    if (keysToMigrate.length === 0) {
      logger.success('所有 API Key 均已有有效期，无需迁移。')
      return
    }

    console.log(`\n${'='.repeat(60)}`)
    console.log('迁移影响范围摘要')
    console.log('='.repeat(60))
    console.log(`API Key 总数:     ${stats.total}`)
    console.log(`已有有效期:       ${stats.alreadyHasExpiry}`)
    console.log(`待补齐有效期:     ${stats.needsMigration}`)
    console.log(`目标默认有效期:   自当前起 ${defaultDays} 天`)
    console.log(`${'='.repeat(60)}\n`)

    if (!dryRun) {
      const confirmed = await askConfirmation(
        `确认给 ${keysToMigrate.length} 个 API Key 设置 ${defaultDays} 天有效期吗？`,
      )

      if (!confirmed) {
        logger.warn('已取消迁移，未修改 Redis 数据')
        return
      }
    }

    const newExpiryDate = new Date()
    newExpiryDate.setDate(newExpiryDate.getDate() + defaultDays)
    const newExpiryISO = newExpiryDate.toISOString()

    logger.info(`目标过期时间: ${newExpiryDate.toLocaleString()}`)

    for (const key of keysToMigrate) {
      try {
        if (!dryRun) {
          await redis.client.hset(`apikey:${key.id}`, 'expiresAt', newExpiryISO)
          logger.success(`已迁移: "${key.name}" (${key.id})`)
        } else {
          logger.info(`[预览] 将迁移: "${key.name}" (${key.id})`)
        }
        stats.migrated++
      } catch (error) {
        logger.error(`迁移 "${key.name}" (${key.id}) 失败:`, error.message)
        stats.errors++
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    console.log(`\n${'='.repeat(60)}`)
    console.log('迁移完成')
    console.log('='.repeat(60))
    console.log(`${dryRun ? '预计迁移' : '成功迁移'}: ${stats.migrated}`)
    console.log(`失败数量: ${stats.errors}`)
    console.log(`目标过期时间: ${newExpiryDate.toLocaleString()}`)
    console.log(`耗时: ${elapsedSec} 秒`)
    console.log(`${'='.repeat(60)}\n`)

    if (dryRun) {
      logger.warn('当前为预览模式（--dry-run），未实际修改任何数据。')
      logger.info('确认无误后去掉 --dry-run 再次运行即可写入。')
    } else if (stats.errors > 0) {
      process.exitCode = 1
    }
  } catch (error) {
    logger.error('迁移失败:', error)
    process.exitCode = 1
  } finally {
    await redis.disconnect()
  }
  // apiKeyService 内部清理定时器会保活事件循环，完成后显式退出
  process.exit(process.exitCode || 0)
}

migrateApiKeys().catch((error) => {
  console.error('执行异常:', error?.message || error)
  process.exit(1)
})
