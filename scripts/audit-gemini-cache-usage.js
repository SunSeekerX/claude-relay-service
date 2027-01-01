import { createReadStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { normalizeGeminiTokenUsage } from '../src/modules/relay/relay_request_detail_helper.js'

export const reconcileGeminiCacheUsage = (record) => {
  const usage = record.upstreamUsage
  const originalUsageAvailable =
    usage &&
    [usage.promptTokenCount, usage.cachedContentTokenCount, record.inputTokens, record.cacheReadTokens].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    )
  const result = {
    requestId: record.requestId ?? null,
    apiKeyId: record.apiKeyId ?? null,
    timestamp: record.timestamp,
    model: record.model,
    recordedInputTokens: record.inputTokens,
    recordedCacheReadTokens: record.cacheReadTokens,
    recordedCost: record.cost,
    recordedBaseCost: record.baseCost ?? record.realCost,
    expectedInputTokens: null,
    expectedCacheReadTokens: null,
    inputTokenDifference: null,
    cacheReadTokenDifference: null,
    monetaryDifference: null,
    refundReady: false,
    status: 'missing_raw_usage',
  }
  if (!originalUsageAvailable) {
    return result
  }
  const expected = normalizeGeminiTokenUsage(usage)
  result.expectedInputTokens = expected.inputTokens
  result.expectedCacheReadTokens = expected.cacheReadTokens
  result.inputTokenDifference = record.inputTokens - expected.inputTokens
  result.cacheReadTokenDifference = expected.cacheReadTokens - record.cacheReadTokens
  result.status =
    result.inputTokenDifference === 0 && result.cacheReadTokenDifference === 0
      ? 'matched'
      : 'token_difference_requires_historical_pricing'
  return result
}

export const auditGeminiCacheFile = async (inputPath) => {
  const report = {
    source: inputPath,
    generatedAt: new Date().toISOString(),
    coverage: [],
    rows: [],
  }
  const lines = createInterface({ input: createReadStream(inputPath), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) {
      continue
    }
    const entry = JSON.parse(line)
    if (entry.kind === 'coverage') {
      report.coverage.push(entry)
    } else if (entry.kind === 'geminiUsage') {
      report.rows.push({ instance: entry.instance, ...reconcileGeminiCacheUsage(entry.value) })
    }
  }
  report.summary = {
    records: report.rows.length,
    missingRawUsage: report.rows.filter((row) => row.status === 'missing_raw_usage').length,
    tokenDifferences: report.rows.filter((row) => row.status === 'token_difference_requires_historical_pricing').length,
    matched: report.rows.filter((row) => row.status === 'matched').length,
    monetaryDifference: null,
    refundReady: false,
  }
  return report
}

const HELP_TEXT = `Gemini 缓存用量对账脚本（只读输入 JSONL，输出 JSON 报告）

用法:
  node scripts/audit-gemini-cache-usage.js --input=<sanitized.jsonl> --output=<report.json> [--json]

选项:
  --input <path>   脱敏后的 JSONL 输入文件路径（必填）
  --output <path>  对账报告输出路径，目标文件不得已存在（必填）
  --json           标准输出仅打印摘要 JSON，方便脚本解析
  -h, --help       显示帮助信息
`

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const startedAt = Date.now()
  try {
    const { values } = parseArgs({
      options: {
        input: { type: 'string' },
        output: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
    if (values.help) {
      process.stdout.write(HELP_TEXT)
    } else if (!values.input || !values.output) {
      console.error(
        '[参数错误] 缺少必填参数 --input 或 --output。\n用法: node scripts/audit-gemini-cache-usage.js --input=<sanitized.jsonl> --output=<report.json>',
      )
      process.exitCode = 2
    } else {
      const report = await auditGeminiCacheFile(values.input)
      await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`, {
        flag: 'wx',
        mode: 0o600,
      })
      if (values.json) {
        console.log(JSON.stringify(report.summary))
      } else {
        const s = report.summary
        console.log('Gemini 缓存用量对账完成')
        console.log(`  输入文件: ${values.input}`)
        console.log(`  报告产物: ${values.output}`)
        console.log(
          `  总记录数: ${s.records} | 匹配: ${s.matched} | 缺原始用量: ${s.missingRawUsage} | Token 差异: ${s.tokenDifferences}`,
        )
        console.log(`  耗时: ${Date.now() - startedAt} ms`)
      }
    }
  } catch (error) {
    console.error(`[对账失败] ${error?.message || error}`)
    process.exitCode = 1
  }
}
