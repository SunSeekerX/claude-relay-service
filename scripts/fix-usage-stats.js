#!/usr/bin/env node
import { redis } from '../src/infra/redis.js'
import { logger } from '../src/common/logger.js'

/**
 * 数据迁移脚本：修复历史使用统计数据
 *
 * 功能：
 * 1. 统一 totalTokens 和 allTokens 字段
 * 2. 确保 allTokens 包含所有类型的 tokens
 * 3. 修复历史数据的不一致性
 *
 * 使用方法：
 * node scripts/fix-usage-stats.js [--dry-run]
 */

// 解析命令行参数
const args = process.argv.slice(2)
const isDryRun = args.includes('--dry-run')
const showHelp = args.includes('--help') || args.includes('-h')
const SCAN_COUNT = 200

const HELP_TEXT = `修复历史使用统计数据的 allTokens 一致性

用法:
  pnpm run migrate:fix-usage-stats -- [--dry-run]

选项:
  --dry-run   仅预览需要修复的统计条目数量，不写入 Redis
  -h, --help  显示帮助信息
`

const scanKeys = async (client, pattern) => {
  let cursor = '0'
  const keys = []
  do {
    const [nextCursor, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT)
    cursor = nextCursor
    if (Array.isArray(batch) && batch.length > 0) {
      keys.push(...batch)
    }
  } while (cursor !== '0')
  return keys
}

async function fixUsageStats() {
  if (showHelp) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const startedAt = Date.now()
  try {
    logger.info('开始修复使用统计数据...')
    if (isDryRun) {
      logger.info('运行模式: DRY RUN（预览模式，不会实际修改 Redis 数据）')
    }

    // 连接到 Redis
    await redis.connect()
    logger.success('已连接到 Redis')

    const client = redis.getClientSafe()

    // 统计信息
    const stats = {
      totalKeys: 0,
      fixedTotalKeys: 0,
      fixedDailyKeys: 0,
      fixedMonthlyKeys: 0,
      fixedModelKeys: 0,
      errors: 0,
    }

    // 1. 修复 API Key 级别的总统计
    logger.info('\n[1/4] 检查 API Key 总统计数据...')
    const rawApiKeys = await scanKeys(client, 'apikey:*')
    const apiKeys = []
    for (const key of rawApiKeys) {
      if (key === 'apikey:hash_map' || key.split(':').length !== 2) {
        continue
      }
      if ((await client.type(key)) === 'hash') {
        apiKeys.push(key)
      }
    }
    stats.totalKeys = apiKeys.length

    for (const apiKeyKey of apiKeys) {
      const keyId = apiKeyKey.replace('apikey:', '')
      const usageKey = `usage:${keyId}`

      try {
        if ((await client.type(usageKey)) !== 'hash') {
          continue
        }
        const usageData = await client.hgetall(usageKey)
        if (usageData && Object.keys(usageData).length > 0) {
          const inputTokens = parseInt(usageData.totalInputTokens) || 0
          const outputTokens = parseInt(usageData.totalOutputTokens) || 0
          const cacheCreateTokens = parseInt(usageData.totalCacheCreateTokens) || 0
          const cacheReadTokens = parseInt(usageData.totalCacheReadTokens) || 0
          const currentAllTokens = parseInt(usageData.totalAllTokens) || 0

          // 计算正确的 allTokens
          const correctAllTokens = inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens

          if (currentAllTokens !== correctAllTokens && correctAllTokens > 0) {
            logger.info(`  修复 ${keyId}: ${currentAllTokens} -> ${correctAllTokens}`)

            if (!isDryRun) {
              await client.hset(usageKey, 'totalAllTokens', correctAllTokens)
            }
            stats.fixedTotalKeys++
          }
        }
      } catch (error) {
        logger.error(`  处理 ${keyId} 失败: ${error.message}`)
        stats.errors++
      }
    }

    // 2. 修复每日统计数据
    logger.info('\n[2/4] 检查每日统计数据...')
    const dailyKeys = await scanKeys(client, 'usage:daily:*')

    for (const dailyKey of dailyKeys) {
      try {
        if ((await client.type(dailyKey)) !== 'hash') {
          continue
        }
        const data = await client.hgetall(dailyKey)
        if (data && Object.keys(data).length > 0) {
          const inputTokens = parseInt(data.inputTokens) || 0
          const outputTokens = parseInt(data.outputTokens) || 0
          const cacheCreateTokens = parseInt(data.cacheCreateTokens) || 0
          const cacheReadTokens = parseInt(data.cacheReadTokens) || 0
          const currentAllTokens = parseInt(data.allTokens) || 0

          const correctAllTokens = inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens

          if (currentAllTokens !== correctAllTokens && correctAllTokens > 0) {
            if (!isDryRun) {
              await client.hset(dailyKey, 'allTokens', correctAllTokens)
            }
            stats.fixedDailyKeys++
          }
        }
      } catch (error) {
        logger.error(`  处理 ${dailyKey} 失败: ${error.message}`)
        stats.errors++
      }
    }

    // 3. 修复每月统计数据
    logger.info('\n[3/4] 检查每月统计数据...')
    const monthlyKeys = await scanKeys(client, 'usage:monthly:*')

    for (const monthlyKey of monthlyKeys) {
      try {
        if ((await client.type(monthlyKey)) !== 'hash') {
          continue
        }
        const data = await client.hgetall(monthlyKey)
        if (data && Object.keys(data).length > 0) {
          const inputTokens = parseInt(data.inputTokens) || 0
          const outputTokens = parseInt(data.outputTokens) || 0
          const cacheCreateTokens = parseInt(data.cacheCreateTokens) || 0
          const cacheReadTokens = parseInt(data.cacheReadTokens) || 0
          const currentAllTokens = parseInt(data.allTokens) || 0

          const correctAllTokens = inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens

          if (currentAllTokens !== correctAllTokens && correctAllTokens > 0) {
            if (!isDryRun) {
              await client.hset(monthlyKey, 'allTokens', correctAllTokens)
            }
            stats.fixedMonthlyKeys++
          }
        }
      } catch (error) {
        logger.error(`  处理 ${monthlyKey} 失败: ${error.message}`)
        stats.errors++
      }
    }

    // 4. 修复模型级别的统计数据
    logger.info('\n[4/4] 检查模型级别统计数据...')
    const modelPatterns = [
      'usage:model:daily:*',
      'usage:model:monthly:*',
      'usage:*:model:daily:*',
      'usage:*:model:monthly:*',
    ]

    for (const pattern of modelPatterns) {
      const modelKeys = await scanKeys(client, pattern)

      for (const modelKey of modelKeys) {
        try {
          if ((await client.type(modelKey)) !== 'hash') {
            continue
          }
          const data = await client.hgetall(modelKey)
          if (data && Object.keys(data).length > 0) {
            const inputTokens = parseInt(data.inputTokens) || 0
            const outputTokens = parseInt(data.outputTokens) || 0
            const cacheCreateTokens = parseInt(data.cacheCreateTokens) || 0
            const cacheReadTokens = parseInt(data.cacheReadTokens) || 0
            const currentAllTokens = parseInt(data.allTokens) || 0

            const correctAllTokens = inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens

            if (currentAllTokens !== correctAllTokens && correctAllTokens > 0) {
              if (!isDryRun) {
                await client.hset(modelKey, 'allTokens', correctAllTokens)
              }
              stats.fixedModelKeys++
            }
          }
        } catch (error) {
          logger.error(`  处理 ${modelKey} 失败: ${error.message}`)
          stats.errors++
        }
      }
    }

    // 5. 验证修复结果
    if (!isDryRun && apiKeys.length > 0) {
      logger.info('\n抽样验证修复结果...')

      const sampleSize = Math.min(5, apiKeys.length)
      for (let i = 0; i < sampleSize; i++) {
        const randomIndex = Math.floor(Math.random() * apiKeys.length)
        const keyId = apiKeys[randomIndex].replace('apikey:', '')
        const usage = await redis.getUsageStats(keyId)
        const consistent = usage.total.tokens === usage.total.allTokens

        logger.info(
          `  样本 ${keyId}: Total=${usage.total.tokens}, All=${usage.total.allTokens}, 一致性=${consistent ? '一致' : '不一致'}`,
        )
      }
    }

    // 打印统计结果
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    logger.info('\n修复统计：')
    logger.info(`  总 API Keys: ${stats.totalKeys}`)
    logger.info(`  ${isDryRun ? '预计修复' : '已修复'}总统计: ${stats.fixedTotalKeys}`)
    logger.info(`  ${isDryRun ? '预计修复' : '已修复'}日统计: ${stats.fixedDailyKeys}`)
    logger.info(`  ${isDryRun ? '预计修复' : '已修复'}月统计: ${stats.fixedMonthlyKeys}`)
    logger.info(`  ${isDryRun ? '预计修复' : '已修复'}模型统计: ${stats.fixedModelKeys}`)
    logger.info(`  错误数: ${stats.errors}`)
    logger.info(`  耗时: ${elapsedSec} 秒`)

    if (isDryRun) {
      logger.info('\n当前为预览模式（--dry-run），未修改 Redis 数据；去掉 --dry-run 后再次运行即可执行修复。')
    } else if (stats.errors > 0) {
      logger.warn('\n数据修复完成，但存在部分错误，请检查上方日志。')
      process.exitCode = 1
    } else {
      logger.success('\n数据修复完成！')
    }
  } catch (error) {
    logger.error('修复过程出错:', error)
    process.exitCode = 1
  } finally {
    await redis.disconnect()
  }
}

// 执行修复
fixUsageStats().catch((error) => {
  logger.error('未处理的错误:', error)
  process.exitCode = 1
})
