// 分组调度硬门：模型白名单 / Claude Code Only / RPM / 日周月 USD 额度
//
// 日/周/月 USD 按请求预估准入，结算以实付为准，低估时允许超额。
// - acquire（单 Lua 原子）：
// · 惰性清理 holdHash 中已过期的在途预占
// · 所有启用的周期都能容纳完整预估额才写入 holdHash[holdId]，不提前累加实付计数器
// - settle/record（Owner-CAS HDEL holdId 后落实付）：
// · 仅当 expectedHoldId 匹配时摘除对应在途预占，并将真实消耗 actual 累加至实付计数器
// - release 失败路径（Owner-CAS HDEL holdId）：仅摘除自身预占，绝不误删他人预占；
//   因实付计数器从未提前预扣，进程宕机（OOM/SIGKILL）后待 TTL 到期自动自愈，零永久预算烧毁。

import crypto from 'node:crypto'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { logger } from '../../common/logger.js'
import * as timezone from '../../common/timezone.js'
import { config } from '../../../config/config.js'
import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import { serviceRatesService } from '../payment/payment_service_rates_service.js'
import { estimateTokensByLength } from '../tokenizer/tokenizer_text.js'
import { isModelAllowedByGroup, parseBooleanFlag, parseNonNegativeNumber } from './account_group_constants.js'

const COST_EPSILON = 1e-6
const HOLD_EPSILON = 1e-12 // 仅消除累加舍入误差，预占金额按 8 位小数存储
const HOLD_TTL_SECONDS = 10 * 60
const DEFAULT_ESTIMATED_HOLD_USD = 0.05
const COST_WEEKLY_TTL_SECONDS = 40 * 24 * 3600
const COST_MONTHLY_TTL_SECONDS = 70 * 24 * 3600

export const getBusinessParts = (includeWeek = true, date = new Date()) => {
  const offset = config.system.timezoneOffset
  const day = timezone.getDateStringInTimezone(date, offset)
  const week = timezone.getWeekStringInTimezone(date, offset)
  const tzDate = timezone.getDateInTimezone(date, offset)
  // 新旧结算都原子写日账（保留 33 天）。按本周日期合计，避免旧周键跨年拆分或混入相邻周。
  const weekDays = [day]
  if (includeWeek) {
    const count = tzDate.getUTCDay() || 7
    for (let i = 1; i < count; i++) {
      weekDays.push(timezone.getDateStringInTimezone(new Date(date.getTime() - i * timezone.DAY_MS), offset))
    }
  }
  const hour = String(tzDate.getUTCHours()).padStart(2, '0')
  const minute = String(tzDate.getUTCMinutes()).padStart(2, '0')
  return {
    day,
    month: day.slice(0, 7),
    week,
    weekDays,
    minuteKey: `${day.replace(/-/g, '')}${hour}${minute}`,
  }
}

const createPolicyError = (statusCode, message) => {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

const costTtlSeconds = () => ({
  daily: TTL.costDaily || 33 * 24 * 3600,
  weekly: COST_WEEKLY_TTL_SECONDS,
  monthly: COST_MONTHLY_TTL_SECONDS,
})

// 顺序与 groupPolicy.acquire 一致，月账、今天、昨天……本周一。
export const groupCostKeys = (groupId, parts) => [
  RedisKeys.accountGroup.costMonthly(groupId, parts.month),
  ...parts.weekDays.map((day) => RedisKeys.accountGroup.costDaily(groupId, day)),
]

export const groupUsageCost = ([month, ...days] = []) => ({
  monthly: Number(month) || 0,
  daily: Number(days[0]) || 0,
  weekly: days.reduce((sum, amount) => sum + (Number(amount) || 0), 0),
})

// hold payload: reservedUsd|expiresAtMs|day|week|month|holdId （单请求有界预占 + 过期时间 + 业务周期 + 归属 ID）
const parseHoldPayload = (raw) => {
  if (!raw || typeof raw !== 'string') {
    return null
  }
  const parts = raw.split('|')
  if (parts.length < 5) {
    return null
  }
  return {
    reservedUsd: Number(parts[0]) || 0,
    expiresAtMs: Number(parts[1]) || 0,
    day: parts[2],
    week: parts[3],
    month: parts[4],
    holdId: parts[5] || null,
  }
}

const clearHoldTarget = (holdTarget, groupId, holdId = null) => {
  if (!holdTarget || typeof holdTarget !== 'object') {
    return
  }
  const currentHoldId = holdTarget.groupCostHoldMeta?.holdId || null
  if (holdId && currentHoldId && currentHoldId !== holdId) {
    return
  }
  if (holdTarget.groupCostHoldGroupId === groupId) {
    holdTarget.groupCostHoldGroupId = null
  }
  if (holdTarget.groupCostHoldMeta && holdTarget.groupCostHoldMeta.groupId === groupId) {
    holdTarget.groupCostHoldMeta = null
  }
}

// 同一业务请求（含同请求换号）只占一次分组 USD hold，且仅在本次调用真实拿到新 holdId 后才允许在失败时释放
export const createGroupHoldGuard = (groupId, holdTarget) => {
  let acquiredHoldId = null
  let released = false
  return {
    bindFromResult: (result) => {
      if (result?.acquired === true && result.holdId) {
        acquiredHoldId = result.holdId
      }
    },
    release: async () => {
      if (released || !acquiredHoldId) {
        return
      }
      released = true
      clearHoldTarget(holdTarget, groupId, acquiredHoldId)
      try {
        await releaseGroupCostHolds(groupId, acquiredHoldId)
      } catch (error) {
        console.error(error)
      }
    },
  }
}

// 在请求入口只保留预估所需的标量，不让分组预占长期持有消息正文。
export const groupCostInput = (body, bytes, model, rates) => {
  const source = body?.request ?? body
  const generation = source?.generationConfig ?? source?.generation_config
  const maxOutput = Number(
    source?.max_output_tokens ?? source?.max_completion_tokens ?? source?.max_tokens ??
    generation?.maxOutputTokens ?? generation?.max_output_tokens,
  )
  const count = Number(source?.n ?? generation?.candidateCount ?? generation?.candidate_count)
  return {
    model,
    input: estimateTokensByLength(Number(bytes) || 0),
    output: Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput * (count > 1 ? count : 1) : 0,
    tier: source?.service_tier,
    rates,
  }
}

const estimateGroupHold = async (group, context) => {
  const fallback = parseNonNegativeNumber(group.estimatedHoldUsd, 0) || DEFAULT_ESTIMATED_HOLD_USD
  const supplied = parseNonNegativeNumber(context.estimatedCostUsd, 0)
  if (supplied > 0) return supplied
  const input = context.holdTarget?.groupCostInput
  const model = input?.model || context.requestedModel
  if (!input || !model) return fallback

  const quote = CostCalculator.calculateCost({ input_tokens: input.input, output_tokens: input.output }, model, input.tier)
  const base = quote.costs.total
  if (!(base > 0)) return fallback
  const service = serviceRatesService.getService(group.platform, model)
  const globalRate = await serviceRatesService.getServiceRate(service)
  const rate = (quote.userPromoMultiplier ?? 1) * globalRate * (input.rates?.[service] ?? 1) * (group.rateMultiplier ?? 1)
  // 未指定输出上限时，输入按模型报价，输出保留该分组的默认预估。
  return (input.output ? base : base + fallback) * rate
}

export const assertGroupRequestAllowed = async (group, context = {}) => {
  if (!group || !group.id) {
    return { acquired: false, holdId: null }
  }

  const { requestedModel } = context
  if (!isModelAllowedByGroup(group, requestedModel)) {
    throw createPolicyError(400, `Model ${requestedModel || '(empty)'} is not allowed in group ${group.name}`)
  }

  if (group.platform === 'claude' && parseBooleanFlag(group.claudeCodeOnly, false)) {
    if (context.isClaudeCode !== true) {
      throw createPolicyError(403, `Group ${group.name} only allows Claude Code clients`)
    }
  }

  if (context.deferAdmission === true) {
    return { acquired: false, holdId: null }
  }

  // 同请求换号复用既有分组 hold，避免重复申请报 busy 或覆盖归属
  const existingHoldMeta = context.holdTarget?.groupCostHoldMeta
  if (
    context.holdTarget?.groupCostHoldGroupId === group.id &&
    existingHoldMeta?.groupId === group.id &&
    existingHoldMeta?.holdId
  ) {
    return { acquired: false, reused: true, holdId: existingHoldMeta.holdId }
  }

  const client = redis.getClientSafe()
  const dailyLimit = parseNonNegativeNumber(group.dailyLimitUsd, 0)
  const weeklyLimit = parseNonNegativeNumber(group.weeklyLimitUsd, 0)
  const monthlyLimit = parseNonNegativeNumber(group.monthlyLimitUsd, 0)
  const ttl = costTtlSeconds()

  const parts = getBusinessParts(weeklyLimit > 0)
  const holdKey = RedisKeys.accountGroup.costHold(group.id)
  let acquiredHoldId = null

  const limited = dailyLimit > 0 || weeklyLimit > 0 || monthlyLimit > 0
  const estimate = limited ? await estimateGroupHold(group, context) : 0
  if (estimate > 0) {
    const candidateHoldId = crypto.randomUUID()
    const nowMs = Date.now()
    const estHoldUsd = Math.max(1e-8, Math.ceil((estimate - HOLD_EPSILON) * 1e8) / 1e8)
    const evalKeys = [holdKey, ...groupCostKeys(group.id, parts)]
    const result = await client.eval(
      RedisLua.groupPolicy.acquire,
      evalKeys.length,
      ...evalKeys,
      String(dailyLimit),
      String(weeklyLimit),
      String(monthlyLimit),
      String(HOLD_EPSILON),
      String(HOLD_TTL_SECONDS),
      parts.day,
      parts.week,
      parts.month,
      String(ttl.daily),
      String(ttl.weekly),
      String(ttl.monthly),
      candidateHoldId,
      String(nowMs),
      String(estHoldUsd),
      parts.weekDays.at(-1),
    )
    const status = Number(Array.isArray(result) ? result[0] : result)
    const detail = Array.isArray(result) ? result[1] : ''
    if (status !== 1) {
      const reason = String(detail || 'daily')
      throw createPolicyError(402, `Group ${group.name} ${reason} USD limit exceeded`)
    }

    const payload = detail ? String(detail) : ''
    const holdMeta = payload ? parseHoldPayload(payload) : null
    if (holdMeta) {
      holdMeta.groupId = group.id
      holdMeta.holdId = holdMeta.holdId || candidateHoldId
      acquiredHoldId = holdMeta.holdId
    }

    if (context && typeof context === 'object') {
      const holdGroupId = holdMeta ? group.id : null
      context.groupCostHoldGroupId = holdGroupId
      context.groupCostHoldMeta = holdMeta
      if (context.holdTarget && typeof context.holdTarget === 'object') {
        context.holdTarget.groupCostHoldGroupId = holdGroupId
        context.holdTarget.groupCostHoldMeta = holdMeta
      }
    }
  } else if (context && typeof context === 'object') {
    context.groupCostHoldGroupId = null
    context.groupCostHoldMeta = null
  }

  const rpmLimit = Math.floor(parseNonNegativeNumber(group.rpmLimit, 0))
  // 只配置 RPM 的分组没有美元预占，同一次请求重选账户仍只计一次。
  if (rpmLimit > 0 && context.holdTarget?.groupRpmGroupId !== group.id) {
    const rpmKey = RedisKeys.accountGroup.rpm(group.id, parts.minuteKey)
    const count = await client.incr(rpmKey)
    if (count === 1) {
      await client.expire(rpmKey, 120)
    }
    if (count > rpmLimit) {
      // RPM 超限：若刚占了 USD hold 必须按归属 holdId 退回
      if (acquiredHoldId) {
        await releaseGroupCostHolds(group.id, acquiredHoldId)
      }
      if (context?.holdTarget) {
        clearHoldTarget(context.holdTarget, group.id, acquiredHoldId)
      }
      if (context) {
        context.groupCostHoldGroupId = null
        context.groupCostHoldMeta = null
      }
      throw createPolicyError(429, `Group ${group.name} RPM limit exceeded (${rpmLimit}/min)`)
    }
    if (context.holdTarget) {
      context.holdTarget.groupRpmGroupId = group.id
    }
  }

  return { acquired: Boolean(acquiredHoldId), holdId: acquiredHoldId }
}

export const getGroupSchedulingSnapshot = async (group) => {
  const client = redis.getClientSafe()
  const parts = getBusinessParts(parseNonNegativeNumber(group.weeklyLimitUsd, 0) > 0)
  const axes = [
    ['daily', group.dailyLimitUsd],
    ['weekly', group.weeklyLimitUsd],
    ['monthly', group.monthlyLimitUsd],
  ]
  const activeHolds = { daily: 0, weekly: 0, monthly: 0 }
  if (axes.some(([, limit]) => parseNonNegativeNumber(limit, 0) > 0) && typeof client.hgetall === 'function') {
    try {
      const holdEntries = await client.hgetall(RedisKeys.accountGroup.costHold(group.id))
      const nowMs = Date.now()
      for (const raw of Object.values(holdEntries || {})) {
        const parsed = parseHoldPayload(raw)
        if (!parsed || parsed.expiresAtMs <= nowMs || parsed.reservedUsd <= HOLD_EPSILON) {
          continue
        }
        if (parsed.day === parts.day) {
          activeHolds.daily += parsed.reservedUsd
        }
        if (parts.weekDays.includes(parsed.day)) {
          activeHolds.weekly += parsed.reservedUsd
        }
        if (parsed.month === parts.month) {
          activeHolds.monthly += parsed.reservedUsd
        }
      }
    } catch {
      // 兼容旧类型或只读精简 client
    }
  }
  let costs
  for (const [axis, rawLimit] of axes) {
    const limit = parseNonNegativeNumber(rawLimit, 0)
    if (limit <= 0) {
      continue
    }
    costs ??= groupUsageCost(await client.mget(...groupCostKeys(group.id, parts)))
    const used = costs[axis] + activeHolds[axis]
    if (used + HOLD_EPSILON >= limit) {
      return { state: 'blocked', reason: '分组额度不足' }
    }
  }
  const rpmLimit = Math.floor(parseNonNegativeNumber(group.rpmLimit, 0))
  if (rpmLimit > 0 && Number(await client.get(RedisKeys.accountGroup.rpm(group.id, parts.minuteKey))) >= rpmLimit) {
    return { state: 'blocked', reason: '分组请求频率已满' }
  }
  return null
}

// 失败/结束兜底：仅当归属 holdId 匹配时原子 HDEL hold，绝不误删他人预占
export const releaseGroupCostHolds = async (groupId, holdId = null) => {
  if (!groupId || !holdId) {
    return
  }
  try {
    const client = redis.getClientSafe()
    const ttl = costTtlSeconds()
    await client.eval(
      RedisLua.groupPolicy.release,
      1,
      RedisKeys.accountGroup.costHold(groupId),
      String(groupId),
      String(COST_EPSILON),
      String(ttl.daily),
      String(ttl.weekly),
      String(ttl.monthly),
      RedisKeys.accountGroup.costPrefix,
      String(holdId),
      String(Date.now()),
    )
  } catch (error) {
    console.error(error)
    logger.warn(`[group-policy] releaseGroupCostHolds failed groupId=${groupId}: ${error.message}`)
  }
}

// 计费结算：仅当归属 holdId 匹配时原子 HDEL hold，并将真实消费 actual 计入各周期计数器
export const recordGroupUsageCost = async (groupId, ratedCostUsd, holdId = null) => {
  if (!groupId) {
    return
  }
  const amount = Number(ratedCostUsd)
  const actual = Number.isFinite(amount) ? amount : 0
  try {
    const client = redis.getClientSafe()
    const ttl = costTtlSeconds()
    const parts = getBusinessParts(false)
    await client.eval(
      RedisLua.groupPolicy.settle,
      1,
      RedisKeys.accountGroup.costHold(groupId),
      String(groupId),
      String(actual),
      String(COST_EPSILON),
      String(ttl.daily),
      String(ttl.weekly),
      String(ttl.monthly),
      parts.day,
      parts.week,
      parts.month,
      RedisKeys.accountGroup.costPrefix,
      holdId ? String(holdId) : '',
      String(Date.now()),
    )
  } catch (error) {
    logger.error(`[group-policy] record cost failed groupId=${groupId}:`, error)
    console.error(error)
  }
}

const GROUP_BINDING_FIELDS = [
  'claudeAccountId',
  'claudeConsoleAccountId',
  'geminiAccountId',
  'openaiAccountId',
  'bedrockAccountId',
  'azureOpenaiAccountId',
  'droidAccountId',
  'grokAccountId',
]

const ACCOUNT_TYPE_GROUP_FIELDS = {
  'claude-official': ['claudeAccountId'],
  'claude-console': ['claudeConsoleAccountId', 'claudeAccountId'],
  ccr: ['claudeAccountId'],
  bedrock: ['bedrockAccountId', 'claudeAccountId'],
  openai: ['openaiAccountId'],
  'openai-responses': ['openaiAccountId'],
  'azure-openai': ['azureOpenaiAccountId', 'openaiAccountId'],
  gemini: ['geminiAccountId'],
  'gemini-api': ['geminiAccountId'],
  antigravity: ['geminiAccountId'],
  droid: ['droidAccountId'],
  grok: ['grokAccountId'],
}

const SERVICE_GROUP_FIELDS = {
  claude: ['claudeAccountId', 'claudeConsoleAccountId'],
  codex: ['openaiAccountId'],
  openai: ['openaiAccountId'],
  gemini: ['geminiAccountId'],
  droid: ['droidAccountId'],
  grok: ['grokAccountId'],
  bedrock: ['bedrockAccountId'],
  azure: ['azureOpenaiAccountId', 'openaiAccountId'],
  ccr: ['claudeAccountId'],
}

const readGroupIdFromField = (apiKeyData, field) => {
  const value = apiKeyData?.[field]
  if (typeof value !== 'string' || !value.startsWith('group:')) {
    return null
  }
  const groupId = value.slice('group:'.length)
  return groupId || null
}

export const extractBoundGroupIds = (apiKeyData = {}) => {
  const ids = []
  const seen = new Set()
  for (const field of GROUP_BINDING_FIELDS) {
    const groupId = readGroupIdFromField(apiKeyData, field)
    if (!groupId || seen.has(groupId)) {
      continue
    }
    seen.add(groupId)
    ids.push(groupId)
  }
  return ids
}

export const extractBoundGroupIdForAccountType = (apiKeyData = {}, accountType = null) => {
  if (!accountType) {
    return null
  }
  const fields = ACCOUNT_TYPE_GROUP_FIELDS[accountType]
  if (!fields) {
    return null
  }
  for (const field of fields) {
    const groupId = readGroupIdFromField(apiKeyData, field)
    if (groupId) {
      return groupId
    }
  }
  return null
}

export const extractBoundGroupIdForService = (apiKeyData = {}, service = null) => {
  if (!service) {
    return null
  }
  const fields = SERVICE_GROUP_FIELDS[service] || SERVICE_GROUP_FIELDS[String(service).toLowerCase()]
  if (!fields) {
    return null
  }
  for (const field of fields) {
    const groupId = readGroupIdFromField(apiKeyData, field)
    if (groupId) {
      return groupId
    }
  }
  return null
}

let exclusiveMemberCache = { at: 0, byPlatform: new Map() }
const EXCLUSIVE_CACHE_TTL_MS = 5000

export const invalidateExclusiveMemberCache = () => {
  exclusiveMemberCache = { at: 0, byPlatform: new Map() }
}

export const collectExclusiveMemberIds = async (accountGroupService, platform = null) => {
  const ids = new Set()
  if (!accountGroupService?.getAllGroups) {
    return ids
  }
  try {
    const platforms = Array.isArray(platform) ? platform : platform ? [platform] : null
    const cacheKey = platforms ? platforms.slice().sort().join(',') : '*'
    const now = Date.now()
    if (now - exclusiveMemberCache.at < EXCLUSIVE_CACHE_TTL_MS) {
      const cached = exclusiveMemberCache.byPlatform.get(cacheKey)
      if (cached) {
        return new Set(cached)
      }
    }

    const groups = await accountGroupService.getAllGroups()
    const exclusive = (groups || []).filter((group) => {
      if (!group || !group.isExclusive) {
        return false
      }
      if (!platforms) {
        return true
      }
      return platforms.includes(group.platform)
    })
    for (const group of exclusive) {
      const members = await accountGroupService.getGroupMembers(group.id)
      for (const memberId of members || []) {
        ids.add(memberId)
      }
    }

    exclusiveMemberCache.byPlatform.set(cacheKey, [...ids])
    exclusiveMemberCache.at = now
  } catch (error) {
    logger.error('[group-policy] collectExclusiveMemberIds failed:', error)
    console.error(error)
  }
  return ids
}
