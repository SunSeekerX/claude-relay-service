#!/usr/bin/env node
import readline from 'node:readline'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import Redis from 'ioredis'
import { env } from '../config/env.js'
import { getCliArgs } from '../src/common/cli_args.js'

// .env 由 config/env.js 在 import 时加载
const CONFIG_KEY = 'claude_relay_config'
const REQUEST_DETAIL_KEY_PATTERN = 'request_detail:*'
const DEFAULT_RETENTION_HOURS = 6
const MAX_RETENTION_HOURS = 720
const SCAN_COUNT = 200

const HELP_TEXT = `重置请求详情保留时长，并清理现有 request_detail:* 缓存键

用法:
  pnpm run migrate:request-detail-retention-hours [--hours <1-720>] [--dry-run] [--yes]

选项:
  --hours <整数>   保留时长（小时，1 到 720，默认: 6）
  --dry-run        仅预览将要清理的键数量和配置变更，不写入 Redis
  -y, --yes        跳过交互确认直接执行清理（非交互环境下必填，或改用 --dry-run）
  -h, --help       显示帮助信息
`

export const parseRetentionArgs = (argv = process.argv.slice(2)) => {
  const { values } = parseArgs({
    args: getCliArgs(argv),
    options: {
      hours: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', short: 'y', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help) {
    return { help: true, isDryRun: false, yes: false, targetHours: DEFAULT_RETENTION_HOURS }
  }

  let targetHours = DEFAULT_RETENTION_HOURS
  if (values.hours !== undefined) {
    const raw = values.hours.trim()
    if (!/^\d+$/.test(raw)) {
      throw new Error(`--hours 参数无效: "${values.hours}"，必须是 1 到 ${MAX_RETENTION_HOURS} 的正整数`)
    }
    targetHours = Number.parseInt(raw, 10)
  }

  if (!Number.isInteger(targetHours) || targetHours < 1 || targetHours > MAX_RETENTION_HOURS) {
    throw new Error(`--hours 必须是 1 到 ${MAX_RETENTION_HOURS} 之间的整数，当前值: ${targetHours}`)
  }

  return {
    help: false,
    isDryRun: Boolean(values['dry-run']),
    yes: Boolean(values.yes),
    targetHours,
  }
}

const askConfirmation = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`${question} (yes/no): `, (answer) => {
      rl.close()
      resolve(answer.trim().toLowerCase() === 'yes' || answer.trim().toLowerCase() === 'y')
    })
  })

async function scanRequestDetailKeys(client) {
  let cursor = '0'
  const keys = []

  do {
    const [nextCursor, batch] = await client.scan(cursor, 'MATCH', REQUEST_DETAIL_KEY_PATTERN, 'COUNT', SCAN_COUNT)
    cursor = nextCursor
    if (Array.isArray(batch) && batch.length > 0) {
      keys.push(...batch)
    }
  } while (cursor !== '0')

  return keys
}

export async function resetRequestDetailRetentionHours(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseRetentionArgs(argv)
  } catch (error) {
    console.error(`[参数错误] ${error.message}\n提示: 运行 --help 查看完整用法`)
    process.exitCode = 2
    return
  }

  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const { isDryRun, yes, targetHours } = options
  const startedAt = Date.now()
  let client = null

  try {
    console.log('开始检查请求详情保留时长配置...')
    console.log(`目标保留时长: ${targetHours} 小时`)
    if (isDryRun) {
      console.log('运行模式: 预览 (--dry-run)，不会修改或删除任何 Redis 数据')
    }

    client = new Redis({
      host: env.REDIS_HOST || '127.0.0.1',
      port: Number.parseInt(env.REDIS_PORT, 10) || 6379,
      password: env.REDIS_PASSWORD || undefined,
      db: Number.parseInt(env.REDIS_DB, 10) || 0,
      tls: env.REDIS_ENABLE_TLS === 'true' || env.REDIS_TLS === 'true' ? {} : false,
      lazyConnect: true,
    })
    await client.connect()

    const rawConfig = await client.get(CONFIG_KEY)
    const currentConfig = rawConfig ? JSON.parse(rawConfig) : {}
    const requestDetailKeys = await scanRequestDetailKeys(client)

    console.log(`扫描到 ${requestDetailKeys.length} 个 request_detail:* 键`)
    console.log(
      `当前配置: requestDetailRetentionDays=${currentConfig.requestDetailRetentionDays ?? '未设置'}, requestDetailRetentionHours=${currentConfig.requestDetailRetentionHours ?? '未设置'}`,
    )

    const nextConfig = {
      ...currentConfig,
      requestDetailRetentionHours: targetHours,
      updatedAt: new Date().toISOString(),
      updatedBy: 'request-detail-retention-hours-reset-script',
    }
    delete nextConfig.requestDetailRetentionDays

    if (!isDryRun) {
      if (!yes) {
        if (!process.stdin.isTTY) {
          console.error('[已中止] 非交互环境下执行清理需显式添加 --yes 参数，或先使用 --dry-run 预览影响范围。')
          process.exitCode = 2
          return
        }
        const confirmed = await askConfirmation(
          `确认清理 ${requestDetailKeys.length} 个 request_detail:* 键并将保留时长更新为 ${targetHours} 小时吗？`,
        )
        if (!confirmed) {
          console.log('已取消操作，未修改 Redis 数据。')
          return
        }
      }

      if (requestDetailKeys.length > 0) {
        for (let index = 0; index < requestDetailKeys.length; index += SCAN_COUNT) {
          const batch = requestDetailKeys.slice(index, index + SCAN_COUNT)
          // Use UNLINK to avoid blocking Redis with a large DEL.
          await client.unlink(...batch)
        }
      }

      await client.set(CONFIG_KEY, JSON.stringify(nextConfig))
    }

    const elapsedMs = Date.now() - startedAt
    console.log(`${isDryRun ? '预计清理' : '已清理'} ${requestDetailKeys.length} 个 request_detail:* 键`)
    console.log(
      `${isDryRun ? '预计写入' : '已写入'} requestDetailRetentionHours=${targetHours} 并移除旧字段 requestDetailRetentionDays（耗时 ${elapsedMs}ms）`,
    )
  } catch (error) {
    console.error(`重置请求详情保留时长失败: ${error?.message || error}`)
    process.exitCode = 1
  } finally {
    if (client) {
      await client.quit()
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  resetRequestDetailRetentionHours()
}
