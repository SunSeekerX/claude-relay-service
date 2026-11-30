import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

export const recoverLegacyGeminiInteractions = async (redis, { apply = false, onRecord = () => {} } = {}) => {
  let cursor = '0'
  let candidates = 0
  let requeued = 0
  do {
    const { cursor: nextCursor, records } = await redis.scanLegacyGeminiInteractions(cursor)
    cursor = nextCursor
    for (const record of records) {
      candidates++
      const restored = apply ? Number(await redis.requeueLegacyGeminiInteraction(record.key)) === 1 : false
      if (restored) {
        requeued++
      }
      onRecord({ ownerId: record.ownerId, interactionId: record.id, requeued: restored })
    }
  } while (cursor !== '0')
  return { apply, candidates, requeued }
}

const HELP_TEXT = `扫描并恢复历史遗留的 Gemini pending interactions 队列任务

用法:
  node scripts/migrate-gemini-interactions-pending.js [--apply] [--json]

选项:
  --apply     实际执行重新入队（默认仅只读预览候选记录数）
  --json      按 NDJSON 输出每条记录和汇总 JSON，方便脚本解析
  -h, --help  显示帮助信息
`

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const startedAt = Date.now()
  let redisModule = null
  try {
    const { values } = parseArgs({
      options: {
        apply: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
    if (values.help) {
      process.stdout.write(HELP_TEXT)
    } else {
      redisModule = await import('../src/infra/redis.js')
      await redisModule.redis.connect()
      const result = await recoverLegacyGeminiInteractions(redisModule.redis, {
        apply: values.apply,
        onRecord: (record) => {
          if (values.json) {
            console.log(JSON.stringify(record))
          }
        },
      })
      if (values.json) {
        console.log(JSON.stringify(result))
      } else {
        console.log(`Gemini 历史 pending interactions ${result.apply ? '恢复完成' : '预览完成'}`)
        console.log(`  运行模式: ${result.apply ? '执行写入 (--apply)' : '只读预览'}`)
        console.log(`  候选记录: ${result.candidates} 条 | 已重新入队: ${result.requeued} 条`)
        console.log(`  耗时: ${Date.now() - startedAt} ms`)
        if (!result.apply && result.candidates > 0) {
          console.log('  下一步: 确认无误后附加 --apply 执行实际恢复')
        }
      }
    }
  } catch (error) {
    console.error(`[迁移失败] ${error?.message || error}`)
    process.exitCode = 1
  } finally {
    if (redisModule?.redis) {
      await redisModule.redis.disconnect()
    }
  }
}
