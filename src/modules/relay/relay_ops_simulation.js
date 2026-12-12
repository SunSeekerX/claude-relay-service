import { badRequest, notFound } from '../../common/http_result.js'
import { sortAccountsByPriority, isAutoProtectionDisabled } from '../../common/common_helper.js'
import { normalizePermissions, hasPermission } from '../../common/compat_permissions.js'
import { redis } from '../../infra/redis.js'
import { LIMITS, RedisKeys } from '../../infra/redis_key.js'
import { balanceLedger } from '../payment/payment_balance_ledger.js'
import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import { accountModelReadiness } from '../account/account_model_catalog_service.js'
import { getGroupSchedulingSnapshot } from '../account/account_group_policy.js'
import { isModelAllowedByGroup } from '../account/account_group_constants.js'
import { isClaudeFamilyModel, getRateLimitModelFamily } from './relay_model_helper.js'
import { resolveRouteModel } from './relay_route_model.js'
import { requireBillingModel } from './relay_pricing_admission.js'
import { ROUTE_FORMATS, ROUTE_PROVIDERS, isRouteCode } from './relay_routing_contract.js'
import {
  getLegacyModelTarget,
  legacyRouteBindings,
  getRouteTarget,
  readRouteCandidates,
  resolveRequestRoute,
  routeModelSupport,
} from './relay_routing_service.js'
import { safeId } from './relay_ops_metrics.js'

const parseList = (value) => {
  if (Array.isArray(value)) {
    return value
  }
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}
const keyCheck = async (key, model) => {
  if (String(key.isActive) !== 'true') {
    return 'Key 已停用'
  }
  if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) {
    return 'Key 已到期'
  }
  if (key.billingMode === 'prepaid' && (await balanceLedger.get(key.id)) <= 0) {
    return '预付费余额不足'
  }
  if (Number(key.dailyCostLimit) > 0 || Number(key.totalCostLimit) > 0) {
    const cost = await redis.getCostStats(key.id)
    if (Number(key.dailyCostLimit) > 0 && cost.daily >= Number(key.dailyCostLimit)) {
      return '每日额度已用完'
    }
    if (key.billingMode !== 'prepaid' && Number(key.totalCostLimit) > 0 && cost.total >= Number(key.totalCostLimit)) {
      return '总额度已用完'
    }
  }
  if (
    Number(key.weeklyOpusCostLimit) > 0 &&
    isClaudeFamilyModel(model) &&
    (await redis.getWeeklyOpusCost(key.id, Number(key.weeklyResetDay ?? 1), Number(key.weeklyResetHour ?? 0))) >=
      Number(key.weeklyOpusCostLimit)
  ) {
    return 'Claude 周额度已用完'
  }
  if (
    Number(key.concurrencyLimit) > 0 &&
    (await redis.getClientSafe().zcount(RedisKeys.concurrency.byKey(key.id), Date.now(), '+inf')) >=
      Number(key.concurrencyLimit)
  ) {
    return '当前并发已满，真实请求可能进入等待'
  }
  return null
}
const checkAccount = async (entry, support, model, serviceTier) => {
  const { account, accountType, accountId } = entry
  const result = {
    id: accountId,
    name: safeId(account.name) || accountId,
    platform: accountType,
    priority: Number(account.priority) || 50,
    model: support.accountMappedModel(entry, model),
    state: 'blocked',
  }
  if (!support.providerSupportsModel(entry, model)) {
    return { ...result, reason: '账户不支持该模型或协议' }
  }
  if (!support.supportsModel(entry, model)) {
    return { ...result, reason: '映射目标受权限、分组或协议限制' }
  }
  if (serviceTier === 'ultrafast' && result.model !== model) {
    try {
      requireBillingModel(result.model, { serviceTier, aliases: [model] })
    } catch (error) {
      if (error.code !== 'model_pricing_unavailable') {
        throw error
      }
      return { ...result, reason: '账户映射后的模型缺少 Ultrafast 价格' }
    }
  }
  const family = accountType === 'claude-official' ? getRateLimitModelFamily(model) : null
  if (family && !isAutoProtectionDisabled(account) && Date.parse(account[`${family}RateLimitEndAt`]) > Date.now()) {
    return { ...result, reason: '该模型正在限流' }
  }
  const observed = await redis.getAccountModelObservation(accountType, account)
  const state = await accountModelReadiness(accountType, account, observed)
  const max = Number(account.maxConcurrentTasks)
  return {
    ...result,
    ...state,
    availableSlots:
      max > 0 && ['openai-responses', 'claude-console'].includes(accountType)
        ? Math.max(0, max - observed.concurrency)
        : null,
  }
}
const defaults = {
  'claude-messages': 'claude',
  'openai-chat': 'openai',
  'openai-responses': 'openai',
  'gemini-generate': 'gemini',
}

export const simulateRelayRoute = async (input) => {
  const { keyId, format, routeCode, provider, serviceTier } = input
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (
    typeof keyId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(keyId) ||
    !ROUTE_FORMATS.some((row) => row.value === format) ||
    (serviceTier &&
      (!['openai-chat', 'openai-responses'].includes(format) ||
        !['default', 'auto', 'priority', 'fast', 'flex', 'ultrafast'].includes(serviceTier))) ||
    !model ||
    model.length > 200 ||
    (routeCode && (typeof routeCode !== 'string' || !isRouteCode(routeCode))) ||
    (provider && (typeof provider !== 'string' || !Object.hasOwn(ROUTE_PROVIDERS, provider)))
  ) {
    throw badRequest('请选择有效的 Key、协议、入口和模型')
  }
  const raw = await redis.getApiKey(keyId)
  if (!raw?.id || raw.isDeleted === 'true') {
    throw notFound('Key 不存在或已删除')
  }
  const key = {
    ...raw,
    permissions: normalizePermissions(raw.permissions),
    restrictedModels: parseList(raw.restrictedModels),
  }
  const steps = []
  const result = { model, format, keyName: safeId(key.name), steps, candidates: [], state: 'blocked', chosen: null }
  const step = (name, detail, state = 'ready') => steps.push({ name, detail, state })
  const stop = (name, reason) => {
    step(name, reason, 'blocked')
    return result
  }
  const issue = await keyCheck(key, model)
  if (issue) {
    return stop('Key 状态', issue)
  }
  step('Key 状态', '启用，当前费用与并发检查通过')
  if (String(key.enableClientRestriction) === 'true') {
    step('客户端限制', '真实请求还会核验客户端类型', 'unknown')
  }
  let route
  try {
    route = await resolveRequestRoute(key, format, routeCode || null)
  } catch (error) {
    if (!error.statusCode) {
      throw error
    }
    return stop('入口授权', error.message)
  }
  const upstream = route?.provider ?? (provider || defaults[format])
  const policy = ROUTE_PROVIDERS[upstream]
  if (!policy.formats.includes(format) || !hasPermission(key.permissions, policy.permission)) {
    return stop('平台权限', '服务权限或接口格式不匹配')
  }
  const cache = new Map()
  let target
  if (route) {
    target = await getRouteTarget(route, true)
  } else {
    const bindings = new Map(legacyRouteBindings(key))
    const binding = bindings.get(upstream === 'antigravity' ? 'gemini' : upstream)
    target = await getLegacyModelTarget(upstream, binding, cache)
    route = { provider: upstream, formats: [format], modelMapping: {} }
  }
  if (!target) {
    return stop('入口目标', '绑定的分组或账户不可用')
  }
  result.route = route.code ?? '默认'
  step(
    '入口授权',
    [route.name ?? '原有绑定', policy.label, target.group?.name ?? target.account?.name ?? '共享池'].join(' · '),
  )
  let mapped
  try {
    mapped = resolveRouteModel(key, route, model)
  } catch (error) {
    if (!error.statusCode) {
      throw error
    }
    return stop('模型映射', error.message)
  }
  result.mapped = mapped
  step('模型映射', model === mapped ? model : `${model} → ${mapped}`)
  if (target.group) {
    if (!isModelAllowedByGroup(target.group, mapped)) {
      return stop('分组策略', '映射模型不在分组允许范围内')
    }
    const block = await getGroupSchedulingSnapshot(target.group)
    if (block) {
      return stop('分组策略', block.reason)
    }
    step('分组策略', '当前分组模型、额度与频率检查通过')
  }
  try {
    result.billingModel = requireBillingModel(mapped, { serviceTier, aliases: [model] })
    const price = CostCalculator.calculateCost(
      { input_tokens: 1000, output_tokens: 1000 },
      result.billingModel,
      serviceTier,
    )
    result.pricing = { source: price.debug?.pricingSource, input: price.pricing?.input, output: price.pricing?.output }
    step('计价依据', `${result.billingModel} · ${price.debug?.pricingSource ?? '已配置'}`)
  } catch (error) {
    if (error.code !== 'model_pricing_unavailable') {
      throw error
    }
    return stop(
      '计价依据',
      serviceTier === 'ultrafast' ? '缺少 Ultrafast 价格，转发前会拒绝此请求' : '未配置有效价格，转发前会拒绝此请求',
    )
  }
  const entries = await readRouteCandidates(route, target, cache, true)
  const support = await routeModelSupport(route, target, key, format)
  const sorted = sortAccountsByPriority(entries.map(({ account }) => account))
  const byAccount = new Map(entries.map((entry) => [entry.account, entry]))
  const candidates = []
  for (let i = 0; i < sorted.length; i += 8) {
    candidates.push(
      ...(await Promise.all(
        sorted.slice(i, i + 8).map((account) => checkAccount(byAccount.get(account), support, mapped, serviceTier)),
      )),
    )
  }
  const ready = candidates.filter((row) => row.state === 'ready')
  const unknown = candidates.filter((row) => row.state === 'unknown')
  result.counts = {
    total: candidates.length,
    ready: ready.length,
    unknown: unknown.length,
    blocked: candidates.length - ready.length - unknown.length,
  }
  result.candidates = [...ready, ...unknown, ...candidates.filter((row) => row.state === 'blocked')].slice(
    0,
    LIMITS.relayOps.details,
  )
  if (!ready.length && !unknown.length) {
    return stop('候选账户', '当前没有可调度的候选账户')
  }
  result.state = ready.length ? 'ready' : 'unknown'
  result.chosen = ready[0] ?? null
  step(
    '预计选择',
    result.chosen
      ? `${result.chosen.name} · ${target.kind === 'account' ? '入口直接绑定' : '按优先级和最近使用时间估算'}`
      : '授权状态待实际请求确认',
    result.state,
  )
  return result
}
