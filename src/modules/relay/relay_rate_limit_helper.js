import { redis } from '../../infra/redis.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { pricingService } from '../pricing/pricing_service.js'
import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { serviceRatesService } from '../payment/payment_service_rates_service.js'
const toNumber = (value) => {
  const num = Number(value)
  return Number.isFinite(num) ? num : 0
}

// keyId 和 accountType 用于计算倍率成本
// preCalculatedCost: 可选的 { realCost, ratedCost }，由调用方提供以避免重复计算
export const updateRateLimitCounters = async (
  rateLimitInfo,
  usageSummary,
  model,
  keyId = null,
  accountType = null,
  preCalculatedCost = null,
) => {
  if (!rateLimitInfo) {
    return { totalTokens: 0, totalCost: 0, ratedCost: 0 }
  }

  const client = redis.getClient()
  if (!client) {
    throw new Error('Redis 未连接，无法更新限流计数')
  }

  const inputTokens = toNumber(usageSummary.inputTokens)
  const outputTokens = toNumber(usageSummary.outputTokens)
  const cacheCreateTokens = toNumber(usageSummary.cacheCreateTokens)
  const cacheReadTokens = toNumber(usageSummary.cacheReadTokens)

  const totalTokens = inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens

  let totalCost = 0
  let ratedCost

  if (
    preCalculatedCost &&
    typeof preCalculatedCost.ratedCost === 'number' &&
    Number.isFinite(preCalculatedCost.ratedCost) &&
    preCalculatedCost.ratedCost >= 0
  ) {
    // 明确尊重已结算金额（含 0 倍率免费分组 ratedCost===0，不得回退 realCost 误消耗窗口费用额度）
    // eslint-disable-next-line prefer-destructuring
    ratedCost = preCalculatedCost.ratedCost
    totalCost = preCalculatedCost.realCost || 0
  } else if (
    preCalculatedCost &&
    typeof preCalculatedCost.realCost === 'number' &&
    Number.isFinite(preCalculatedCost.realCost) &&
    preCalculatedCost.realCost >= 0
  ) {
    // 调用方未传 ratedCost 时使用 realCost
    totalCost = preCalculatedCost.realCost
    ratedCost = preCalculatedCost.realCost
  } else {
    // Legacy fallback：调用方未提供费用时自行计算（不支持 1h 缓存等特殊计费）
    const usagePayload = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: cacheCreateTokens,
      cache_read_input_tokens: cacheReadTokens,
    }

    let promoRate = 1
    try {
      const costInfo = pricingService.calculateCost(usagePayload, model)
      promoRate = costInfo?.userPromoMultiplier ?? 1
      const { totalCost: calculatedCost } = costInfo || {}
      if (typeof calculatedCost === 'number') {
        totalCost = calculatedCost
      }
    } catch (error) {
      // 忽略此处错误，后续使用备用计算
      totalCost = 0
    }

    if (totalCost === 0) {
      try {
        const fallback = CostCalculator.calculateCost(usagePayload, model)
        const { costs } = fallback || {}
        promoRate = fallback?.userPromoMultiplier ?? 1
        if (costs && typeof costs.total === 'number') {
          totalCost = costs.total
        }
      } catch (error) {
        totalCost = 0
      }
    }

    // 计算倍率成本（用于限流计数）
    ratedCost = totalCost
    if (totalCost > 0 && keyId) {
      try {
        const service = serviceRatesService.getService(accountType, model)
        ratedCost = await apiKeyService.calculateRatedCost(keyId, service, totalCost, accountType, null, promoRate)
      } catch (error) {
        ratedCost = totalCost
      }
    }
  }

  const roundedTokens = totalTokens > 0 ? Math.round(totalTokens) : 0
  const hasIncrement =
    (roundedTokens > 0 && rateLimitInfo.tokenCountKey) || (ratedCost > 0 && rateLimitInfo.costCountKey)
  if (hasIncrement) {
    const canUseGuardedLua =
      Boolean(
        rateLimitInfo.windowStartKey && rateLimitInfo.windowStart !== undefined && rateLimitInfo.windowStart !== null,
      ) &&
      (typeof client.crsRateLimitIncrCounters === 'function' || typeof client.eval === 'function')
    if (canUseGuardedLua) {
      const args = [
        rateLimitInfo.windowStartKey,
        rateLimitInfo.tokenCountKey || '',
        rateLimitInfo.costCountKey || '',
        String(rateLimitInfo.windowStart),
        String(roundedTokens),
        String(ratedCost > 0 ? ratedCost : 0),
      ]
      if (typeof client.crsRateLimitIncrCounters === 'function') {
        await client.crsRateLimitIncrCounters(...args)
      } else {
        await client.eval(RedisLua.rateLimit.incrementCounters, 3, ...args)
      }
    } else {
      if (roundedTokens > 0 && rateLimitInfo.tokenCountKey) {
        await client.incrby(rateLimitInfo.tokenCountKey, roundedTokens)
      }
      if (ratedCost > 0 && rateLimitInfo.costCountKey) {
        await client.incrbyfloat(rateLimitInfo.costCountKey, ratedCost)
      }
    }
  }

  return { totalTokens, totalCost, ratedCost }
}
