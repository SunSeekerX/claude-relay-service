import express from 'express'
import { apiKeyService } from '../apikey/apikey_service.js'
import { getApiKeyStatus } from '../apikey/apikey_status.js'
import { claudeAccountService } from '../account/account_claude_service.js'
import { claudeConsoleAccountService } from '../account/account_claude_console_service.js'
import { bedrockAccountService } from '../account/account_bedrock_service.js'
import { ccrAccountService } from '../account/account_ccr_service.js'
import * as geminiAccountService from '../account/account_gemini_service.js'
import { droidAccountService } from '../account/account_droid_service.js'
import { grokAccountService } from '../account/account_grok_service.js'
import { openaiResponsesAccountService } from '../account/account_openai_responses_service.js'
import * as azureOpenaiAccountService from '../account/account_azure_openai_service.js'
import { redis } from '../../infra/redis.js'
import { TTL } from '../../infra/redis_key.js'
import { authenticateAdmin } from '../../infra/middleware_auth.js'
import { logger } from '../../common/logger.js'
import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import * as upstreamErrorHelper from '../relay/relay_upstream_error_helper.js'
import { config } from '../../../config/config.js'
import { asyncRoute } from '../../common/route_handler.js'
import { ok, badRequest } from '../../common/http_result.js'
import { normalizeModelName } from '../../common/common_helper.js'
import { resolveUsageDayRange, resolveUsageHourRange } from './admin_usage_range.js'
import { getGlobalModelUsageByBuckets, getKeyUsageByBuckets } from './admin_usage_index_service.js'
export const router = express.Router()

// 系统统计

// 获取系统概览
router.get(
  '/dashboard',
  authenticateAdmin,
  asyncRoute('Failed to get dashboard data', async () => {
    // 先检查是否有全局预聚合数据
    const globalStats = await redis.getGlobalStats()

    // 根据是否有全局统计决定查询策略
    let apiKeys = null
    let apiKeyCount = null

    const [
      claudeAccounts,
      claudeConsoleAccounts,
      geminiAccounts,
      bedrockAccountsResult,
      openaiAccounts,
      ccrAccounts,
      openaiResponsesAccounts,
      droidAccounts,
      grokAccounts,
      azureOpenaiAccounts,
      todayStats,
      systemAverages,
      realtimeMetrics,
    ] = await Promise.all([
      claudeAccountService.getAllAccounts(),
      claudeConsoleAccountService.getAllAccounts(),
      geminiAccountService.getAllAccounts(),
      bedrockAccountService.getAllAccounts(),
      redis.getAllOpenAIAccounts(),
      ccrAccountService.getAllAccounts(),
      openaiResponsesAccountService.getAllAccounts(true),
      droidAccountService.getAllAccounts(),
      grokAccountService.getAllAccounts(),
      azureOpenaiAccountService.getAllAccounts(),
      redis.getTodayStats(),
      redis.getSystemAverages(),
      redis.getRealtimeSystemMetrics(),
    ])

    // 有全局统计时只获取计数，否则拉全量
    if (globalStats) {
      apiKeyCount = await redis.getApiKeyCount()
    } else {
      apiKeys = await apiKeyService.getAllApiKeysFast()
    }

    // 处理Bedrock账户数据
    const bedrockAccounts = bedrockAccountsResult.success ? bedrockAccountsResult.data : []
    const normalizeBoolean = (value) => value === true || value === 'true'
    const isRateLimitedFlag = (status) => {
      if (!status) {
        return false
      }
      if (typeof status === 'string') {
        return status === 'limited'
      }
      if (typeof status === 'object') {
        return status.isRateLimited === true
      }
      return false
    }

    // 通用账户统计函数 - 单次遍历完成所有统计
    const countAccountStats = (accounts, opts = {}) => {
      const { isStringType = false, checkGeminiRateLimit = false } = opts
      let normal = 0,
        abnormal = 0,
        paused = 0,
        rateLimited = 0

      for (const acc of accounts) {
        const isActive = isStringType
          ? acc.isActive === 'true' ||
            acc.isActive === true ||
            (!acc.isActive && acc.isActive !== 'false' && acc.isActive !== false)
          : acc.isActive
        const isBlocked = acc.status === 'blocked' || acc.status === 'unauthorized'
        const isSchedulable = isStringType
          ? acc.schedulable !== 'false' && acc.schedulable !== false
          : acc.schedulable !== false
        const isRateLimited = checkGeminiRateLimit
          ? acc.rateLimitStatus === 'limited' || (acc.rateLimitStatus && acc.rateLimitStatus.isRateLimited)
          : acc.rateLimitStatus && acc.rateLimitStatus.isRateLimited

        if (!isActive || isBlocked) {
          abnormal++
        } else if (!isSchedulable) {
          paused++
        } else if (isRateLimited) {
          rateLimited++
        } else {
          normal++
        }
      }
      return { normal, abnormal, paused, rateLimited }
    }

    // Droid 账户统计（特殊逻辑）
    let normalDroidAccounts = 0,
      abnormalDroidAccounts = 0,
      pausedDroidAccounts = 0,
      rateLimitedDroidAccounts = 0
    for (const acc of droidAccounts) {
      const isActive = normalizeBoolean(acc.isActive)
      const isBlocked = acc.status === 'blocked' || acc.status === 'unauthorized'
      const isSchedulable = normalizeBoolean(acc.schedulable)
      const isRateLimited = isRateLimitedFlag(acc.rateLimitStatus)

      if (!isActive || isBlocked) {
        abnormalDroidAccounts++
      } else if (!isSchedulable) {
        pausedDroidAccounts++
      } else if (isRateLimited) {
        rateLimitedDroidAccounts++
      } else {
        normalDroidAccounts++
      }
    }

    // Grok 账户统计
    let normalGrokAccounts = 0,
      abnormalGrokAccounts = 0,
      pausedGrokAccounts = 0,
      rateLimitedGrokAccounts = 0
    for (const acc of grokAccounts) {
      const isActive = normalizeBoolean(acc.isActive)
      const isBlocked = acc.status === 'blocked' || acc.status === 'unauthorized'
      const isSchedulable = normalizeBoolean(acc.schedulable)
      const isRateLimited = isRateLimitedFlag(acc.rateLimitStatus)

      if (!isActive || isBlocked) {
        abnormalGrokAccounts++
      } else if (!isSchedulable) {
        pausedGrokAccounts++
      } else if (isRateLimited) {
        rateLimitedGrokAccounts++
      } else {
        normalGrokAccounts++
      }
    }

    // 计算使用统计
    let totalTokensUsed = 0,
      totalRequestsUsed = 0,
      totalInputTokensUsed = 0,
      totalOutputTokensUsed = 0,
      totalCacheCreateTokensUsed = 0,
      totalCacheReadTokensUsed = 0,
      totalAllTokensUsed = 0,
      activeApiKeys = 0

    let totalApiKeys
    if (globalStats) {
      // 使用预聚合数据（快速路径）
      totalRequestsUsed = globalStats.requests
      totalInputTokensUsed = globalStats.inputTokens
      totalOutputTokensUsed = globalStats.outputTokens
      totalCacheCreateTokensUsed = globalStats.cacheCreateTokens
      totalCacheReadTokensUsed = globalStats.cacheReadTokens
      totalAllTokensUsed = globalStats.allTokens
      totalTokensUsed = totalAllTokensUsed
      totalApiKeys = apiKeyCount.total
      activeApiKeys = apiKeyCount.active
    } else {
      // 回退到遍历（兼容旧数据）
      totalApiKeys = apiKeys.length
      for (const key of apiKeys) {
        const usage = key.usage?.total
        if (usage) {
          totalTokensUsed += usage.allTokens || 0
          totalRequestsUsed += usage.requests || 0
          totalInputTokensUsed += usage.inputTokens || 0
          totalOutputTokensUsed += usage.outputTokens || 0
          totalCacheCreateTokensUsed += usage.cacheCreateTokens || 0
          totalCacheReadTokensUsed += usage.cacheReadTokens || 0
          totalAllTokensUsed += usage.allTokens || 0
        }
        if (getApiKeyStatus(key) === 'active') {
          activeApiKeys++
        }
      }
    }

    // 各平台账户统计（单次遍历）
    const claudeStats = countAccountStats(claudeAccounts)
    const claudeConsoleStats = countAccountStats(claudeConsoleAccounts)
    const geminiStats = countAccountStats(geminiAccounts, { checkGeminiRateLimit: true })
    const bedrockStats = countAccountStats(bedrockAccounts)
    const openaiStats = countAccountStats(openaiAccounts, { isStringType: true })
    const ccrStats = countAccountStats(ccrAccounts)
    const openaiResponsesStats = countAccountStats(openaiResponsesAccounts, { isStringType: true })
    const azureOpenaiStats = countAccountStats(azureOpenaiAccounts, { isStringType: true })

    return {
      overview: {
        totalApiKeys,
        activeApiKeys,
        // 总账户统计（所有平台）
        totalAccounts:
          claudeAccounts.length +
          claudeConsoleAccounts.length +
          geminiAccounts.length +
          bedrockAccounts.length +
          openaiAccounts.length +
          openaiResponsesAccounts.length +
          azureOpenaiAccounts.length +
          ccrAccounts.length +
          droidAccounts.length +
          grokAccounts.length,
        normalAccounts:
          claudeStats.normal +
          claudeConsoleStats.normal +
          geminiStats.normal +
          bedrockStats.normal +
          openaiStats.normal +
          openaiResponsesStats.normal +
          azureOpenaiStats.normal +
          ccrStats.normal +
          normalDroidAccounts +
          normalGrokAccounts,
        abnormalAccounts:
          claudeStats.abnormal +
          claudeConsoleStats.abnormal +
          geminiStats.abnormal +
          bedrockStats.abnormal +
          openaiStats.abnormal +
          openaiResponsesStats.abnormal +
          azureOpenaiStats.abnormal +
          ccrStats.abnormal +
          abnormalDroidAccounts +
          abnormalGrokAccounts,
        pausedAccounts:
          claudeStats.paused +
          claudeConsoleStats.paused +
          geminiStats.paused +
          bedrockStats.paused +
          openaiStats.paused +
          openaiResponsesStats.paused +
          azureOpenaiStats.paused +
          ccrStats.paused +
          pausedDroidAccounts +
          pausedGrokAccounts,
        rateLimitedAccounts:
          claudeStats.rateLimited +
          claudeConsoleStats.rateLimited +
          geminiStats.rateLimited +
          bedrockStats.rateLimited +
          openaiStats.rateLimited +
          openaiResponsesStats.rateLimited +
          azureOpenaiStats.rateLimited +
          ccrStats.rateLimited +
          rateLimitedDroidAccounts +
          rateLimitedGrokAccounts,
        // 各平台详细统计
        accountsByPlatform: {
          claude: {
            total: claudeAccounts.length,
            normal: claudeStats.normal,
            abnormal: claudeStats.abnormal,
            paused: claudeStats.paused,
            rateLimited: claudeStats.rateLimited,
          },
          'claude-console': {
            total: claudeConsoleAccounts.length,
            normal: claudeConsoleStats.normal,
            abnormal: claudeConsoleStats.abnormal,
            paused: claudeConsoleStats.paused,
            rateLimited: claudeConsoleStats.rateLimited,
          },
          gemini: {
            total: geminiAccounts.length,
            normal: geminiStats.normal,
            abnormal: geminiStats.abnormal,
            paused: geminiStats.paused,
            rateLimited: geminiStats.rateLimited,
          },
          bedrock: {
            total: bedrockAccounts.length,
            normal: bedrockStats.normal,
            abnormal: bedrockStats.abnormal,
            paused: bedrockStats.paused,
            rateLimited: bedrockStats.rateLimited,
          },
          openai: {
            total: openaiAccounts.length,
            normal: openaiStats.normal,
            abnormal: openaiStats.abnormal,
            paused: openaiStats.paused,
            rateLimited: openaiStats.rateLimited,
          },
          ccr: {
            total: ccrAccounts.length,
            normal: ccrStats.normal,
            abnormal: ccrStats.abnormal,
            paused: ccrStats.paused,
            rateLimited: ccrStats.rateLimited,
          },
          'openai-responses': {
            total: openaiResponsesAccounts.length,
            normal: openaiResponsesStats.normal,
            abnormal: openaiResponsesStats.abnormal,
            paused: openaiResponsesStats.paused,
            rateLimited: openaiResponsesStats.rateLimited,
          },
          azure_openai: {
            total: azureOpenaiAccounts.length,
            normal: azureOpenaiStats.normal,
            abnormal: azureOpenaiStats.abnormal,
            paused: azureOpenaiStats.paused,
            rateLimited: azureOpenaiStats.rateLimited,
          },
          droid: {
            total: droidAccounts.length,
            normal: normalDroidAccounts,
            abnormal: abnormalDroidAccounts,
            paused: pausedDroidAccounts,
            rateLimited: rateLimitedDroidAccounts,
          },
          grok: {
            total: grokAccounts.length,
            normal: normalGrokAccounts,
            abnormal: abnormalGrokAccounts,
            paused: pausedGrokAccounts,
            rateLimited: rateLimitedGrokAccounts,
          },
        },
        // 保留旧字段以兼容
        activeAccounts:
          claudeStats.normal +
          claudeConsoleStats.normal +
          geminiStats.normal +
          bedrockStats.normal +
          openaiStats.normal +
          openaiResponsesStats.normal +
          azureOpenaiStats.normal +
          ccrStats.normal +
          normalDroidAccounts +
          normalGrokAccounts,
        totalClaudeAccounts: claudeAccounts.length + claudeConsoleAccounts.length,
        activeClaudeAccounts: claudeStats.normal + claudeConsoleStats.normal,
        rateLimitedClaudeAccounts: claudeStats.rateLimited + claudeConsoleStats.rateLimited,
        totalGeminiAccounts: geminiAccounts.length,
        activeGeminiAccounts: geminiStats.normal,
        rateLimitedGeminiAccounts: geminiStats.rateLimited,
        totalTokensUsed,
        totalRequestsUsed,
        totalInputTokensUsed,
        totalOutputTokensUsed,
        totalCacheCreateTokensUsed,
        totalCacheReadTokensUsed,
        totalAllTokensUsed,
      },
      recentActivity: {
        apiKeysCreatedToday: todayStats.apiKeysCreatedToday,
        requestsToday: todayStats.requestsToday,
        tokensToday: todayStats.tokensToday,
        inputTokensToday: todayStats.inputTokensToday,
        outputTokensToday: todayStats.outputTokensToday,
        cacheCreateTokensToday: todayStats.cacheCreateTokensToday || 0,
        cacheReadTokensToday: todayStats.cacheReadTokensToday || 0,
      },
      systemAverages: {
        rpm: systemAverages.systemRPM,
        tpm: systemAverages.systemTPM,
      },
      realtimeMetrics: {
        rpm: realtimeMetrics.realtimeRPM,
        tpm: realtimeMetrics.realtimeTPM,
        windowMinutes: realtimeMetrics.windowMinutes,
        isHistorical: realtimeMetrics.windowMinutes === 0, // 标识是否使用了历史数据
      },
      systemHealth: {
        redisConnected: redis.isConnected,
        claudeAccountsHealthy: claudeStats.normal + claudeConsoleStats.normal > 0,
        geminiAccountsHealthy: geminiStats.normal > 0,
        droidAccountsHealthy: normalDroidAccounts > 0,
        grokAccountsHealthy: normalGrokAccounts > 0,
        uptime: process.uptime(),
      },
      // 显式 0（UTC）为合法偏移，用 ?? 而非 || 避免被当成 falsy 替换成 8
      systemTimezone: config.system.timezoneOffset ?? 8,
    }
  }),
)

// 获取所有临时不可用账户状态
router.get(
  '/temp-unavailable',
  authenticateAdmin,
  asyncRoute('Failed to get temp unavailable statuses', async () => upstreamErrorHelper.getAllTempUnavailable()),
)

// 获取使用统计
router.get(
  '/usage-stats',
  authenticateAdmin,
  asyncRoute('Failed to get usage stats', async (req) => {
    const { period = 'daily' } = req.query // daily, monthly

    // 获取基础API Key统计
    const apiKeys = await apiKeyService.getAllApiKeysFast()

    const stats = apiKeys.map((key) => ({
      keyId: key.id,
      keyName: key.name,
      usage: key.usage,
    }))

    return { period, stats }
  }),
)

// 获取按模型的使用统计和费用
router.get(
  '/model-stats',
  authenticateAdmin,
  asyncRoute('Failed to get model stats', async (req, res) => {
    const { period = 'daily', granularity = 'day', startDate, endDate, includeMeta, refreshId } = req.query
    const resolvedGranularity = String(granularity || 'day').trim()
    if (resolvedGranularity !== 'day' && resolvedGranularity !== 'hour') {
      throw badRequest('granularity 参数仅支持 day 或 hour')
    }
    const scopeKey = typeof refreshId === 'string' ? refreshId.trim() : ''
    const today = redis.getDateStringInTimezone()
    const tzDate = redis.getDateInTimezone()
    const currentMonth = `${tzDate.getUTCFullYear()}-${String(tzDate.getUTCMonth() + 1).padStart(2, '0')}`

    logger.info(
      `Getting global model stats, period: ${period}, granularity: ${resolvedGranularity}, startDate: ${startDate}, endDate: ${endDate}, today: ${today}, currentMonth: ${currentMonth}`,
    )

    const allResults = []
    let coverage = {
      complete: true,
      incomplete: false,
      reason: null,
      message: '',
      granularity: resolvedGranularity,
    }

    if (resolvedGranularity === 'hour') {
      const { hours } = resolveUsageHourRange({ startDate, endDate })
      const hourKeys = hours.map((item) => item.hourKey)
      const byHour = await getGlobalModelUsageByBuckets('hourly', hourKeys, { scopeKey })
      const retentionDays = Math.max(1, Math.round(TTL.usageHourly / 86400))
      const retentionCutoffMs = Date.now() - TTL.usageHourly * 1000
      const expiredHours = []
      const candidateMissingHours = []

      for (const hourInfo of hours) {
        const rows = byHour.get(hourInfo.hourKey) || []
        if (rows.length > 0) {
          allResults.push(...rows)
        } else if (hourInfo.endMs <= retentionCutoffMs) {
          expiredHours.push(hourInfo.hourKey)
        } else {
          candidateMissingHours.push(hourInfo.hourKey)
        }
      }

      const missingModelHours = []
      if (candidateMissingHours.length > 0 && typeof redis.getClientSafe === 'function') {
        const keyUsageByHour = await getKeyUsageByBuckets('hourly', candidateMissingHours, { scopeKey })
        for (const hourKey of candidateMissingHours) {
          const usageRows = keyUsageByHour.get(hourKey) || []
          const hasTraffic = usageRows.some(
            ({ data }) => (parseInt(data?.requests, 10) || 0) > 0 || (parseInt(data?.allTokens, 10) || 0) > 0,
          )
          if (hasTraffic) {
            missingModelHours.push(hourKey)
          }
        }
      }

      const uncoveredHours = expiredHours.length + missingModelHours.length
      const incomplete = uncoveredHours > 0
      let reason = null
      let message = ''
      if (expiredHours.length > 0 && missingModelHours.length > 0) {
        reason = 'hourly_data_incomplete'
        message = `所选时段有 ${uncoveredHours}/${hours.length} 个小时缺少完整小时数据（${expiredHours.length} 个超出 ${retentionDays} 天保留期，${missingModelHours.length} 个缺少模型小时明细），仅展示已有小时统计，未以整日数据代替`
      } else if (expiredHours.length > 0) {
        reason = 'hourly_retention_exceeded'
        message = `所选时段有 ${expiredHours.length}/${hours.length} 个小时超出小时统计保留期（${retentionDays}天），仅展示已有小时统计，未以整日数据代替`
      } else if (missingModelHours.length > 0) {
        reason = 'hourly_model_data_missing'
        message = `所选时段有 ${missingModelHours.length}/${hours.length} 个小时缺少模型小时明细，仅展示已有小时统计，未以整日数据代替`
      }

      coverage = {
        complete: !incomplete,
        incomplete,
        reason,
        message,
        granularity: 'hour',
        retentionDays,
        totalHours: hours.length,
        coveredHours: hours.length - uncoveredHours,
        expiredHours: expiredHours.length,
        missingModelHours: missingModelHours.length,
      }
      logger.debug(`Getting hourly model usage indexes for ${hours.length} hours`)
    } else if (
      (startDate !== undefined && startDate !== null && String(startDate).trim() !== '') ||
      (endDate !== undefined && endDate !== null && String(endDate).trim() !== '')
    ) {
      const { dates } = resolveUsageDayRange({ startDate, endDate, maxDays: 365 })
      const byDate = await getGlobalModelUsageByBuckets('daily', dates, { scopeKey })
      for (const dateStr of dates) {
        const rows = byDate.get(dateStr) || []
        if (rows.length > 0) {
          allResults.push(...rows)
        }
      }
      coverage = {
        complete: true,
        incomplete: false,
        reason: null,
        message: '',
        granularity: 'day',
        totalDays: dates.length,
      }
      logger.debug(`Getting model usage indexes for ${dates.length} dates`)
    } else {
      const targetPeriod = period === 'daily' ? 'daily' : 'monthly'
      const targetKey = targetPeriod === 'daily' ? today : currentMonth
      const byBucket = await getGlobalModelUsageByBuckets(targetPeriod, [targetKey], { scopeKey })
      allResults.push(...(byBucket.get(targetKey) || []))
    }

    logger.info(`Found ${allResults.length} matching keys in total`)

    // 聚合相同模型的数据
    const modelStatsMap = new Map()

    for (const { key, data } of allResults) {
      // 支持 hourly、daily 和 monthly 三种格式
      const match =
        key.match(/usage:model:hourly:(.+):\d{4}-\d{2}-\d{2}:\d{2}$/) ||
        key.match(/usage:model:daily:(.+):\d{4}-\d{2}-\d{2}$/) ||
        key.match(/usage:model:monthly:(.+):\d{4}-\d{2}$/)

      if (!match) {
        logger.warn(`Pattern mismatch for key: ${key}`)
        continue
      }

      const rawModel = match[1]
      const normalizedModel = normalizeModelName(rawModel)

      if (data && Object.keys(data).length > 0) {
        const stats = modelStatsMap.get(normalizedModel) || {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheCreateTokens: 0,
          cacheReadTokens: 0,
          allTokens: 0,
          ephemeral5mTokens: 0,
          ephemeral1hTokens: 0,
          costs: {},
          source: null,
          pricing: null,
        }

        const inputTokens = parseInt(data.inputTokens, 10) || 0
        const outputTokens = parseInt(data.outputTokens, 10) || 0
        const cacheCreateTokens = parseInt(data.cacheCreateTokens, 10) || 0
        const cacheReadTokens = parseInt(data.cacheReadTokens, 10) || 0
        const parsedAllTokens = parseInt(data.allTokens, 10)
        const allTokens =
          data.allTokens !== undefined && data.allTokens !== '' && Number.isFinite(parsedAllTokens)
            ? parsedAllTokens
            : inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens

        stats.requests += parseInt(data.requests, 10) || 0
        stats.inputTokens += inputTokens
        stats.outputTokens += outputTokens
        stats.cacheCreateTokens += cacheCreateTokens
        stats.cacheReadTokens += cacheReadTokens
        stats.allTokens += allTokens
        stats.ephemeral5mTokens += parseInt(data.ephemeral5mTokens, 10) || 0
        stats.ephemeral1hTokens += parseInt(data.ephemeral1hTokens, 10) || 0

        // 先按趋势图的原始桶计价，避免跨桶混用历史费用、结算标记和缓存时长。
        const resolved = CostCalculator.resolveModelStatsCost(data, rawModel)
        for (const [field, value] of Object.entries(resolved.costs)) {
          stats.costs[field] = (stats.costs[field] ?? 0) + value
        }
        stats.source = stats.source && stats.source !== resolved.source ? 'hybrid' : resolved.source
        stats.pricing = stats.source === 'hybrid' ? null : resolved.pricing

        modelStatsMap.set(normalizedModel, stats)
      }
    }

    // 转换为数组并计算费用
    const modelStats = []

    for (const [model, stats] of modelStatsMap) {
      const usage = {
        input_tokens: stats.inputTokens,
        output_tokens: stats.outputTokens,
        cache_creation_input_tokens: stats.cacheCreateTokens,
        cache_read_input_tokens: stats.cacheReadTokens,
      }

      // 如果有 ephemeral 5m/1h 拆分数据，添加 cache_creation 子对象以实现精确计费
      if (stats.ephemeral5mTokens > 0 || stats.ephemeral1hTokens > 0) {
        usage.cache_creation = {
          ephemeral_5m_input_tokens: stats.ephemeral5mTokens,
          ephemeral_1h_input_tokens: stats.ephemeral1hTokens,
        }
      }

      modelStats.push({
        model,
        period: startDate && endDate ? 'custom' : resolvedGranularity === 'hour' ? 'hourly' : period,
        requests: stats.requests,
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        cacheCreateTokens: usage.cache_creation_input_tokens,
        cacheReadTokens: usage.cache_read_input_tokens,
        allTokens: stats.allTokens,
        usage: {
          requests: stats.requests,
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cacheCreateTokens: usage.cache_creation_input_tokens,
          cacheReadTokens: usage.cache_read_input_tokens,
          totalTokens:
            usage.input_tokens +
            usage.output_tokens +
            usage.cache_creation_input_tokens +
            usage.cache_read_input_tokens,
        },
        costs: stats.costs,
        formatted: { total: CostCalculator.formatCost(stats.costs.total) },
        pricing: stats.pricing,
        costSource: stats.source,
      })
    }

    // 按总费用排序
    modelStats.sort((a, b) => b.costs.total - a.costs.total)

    logger.debug(`Returning ${modelStats.length} global model stats for granularity ${resolvedGranularity}`)

    res.set('X-Stats-Granularity', resolvedGranularity)
    if (coverage.incomplete) {
      res.set('X-Hourly-Coverage-Incomplete', 'true')
    }

    if (includeMeta === '1' || includeMeta === 'true') {
      return {
        items: modelStats,
        granularity: resolvedGranularity,
        coverage,
      }
    }

    return modelStats
  }),
)

// 系统管理

// 清理过期数据
router.post(
  '/cleanup',
  authenticateAdmin,
  asyncRoute('Cleanup failed', async () => {
    const [expiredKeys, errorAccounts] = await Promise.all([
      apiKeyService.cleanupExpiredKeys(),
      claudeAccountService.cleanupErrorAccounts(),
    ])

    await redis.cleanup()

    logger.success(`Admin triggered cleanup: ${expiredKeys} expired keys, ${errorAccounts} error accounts`)

    return ok(
      {
        expiredKeysRemoved: expiredKeys,
        errorAccountsReset: errorAccounts,
      },
      'Cleanup completed',
    )
  }),
)
