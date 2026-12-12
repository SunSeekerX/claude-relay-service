import { createHash, randomUUID } from 'node:crypto'
import { redis } from '../../infra/redis.js'
import { LIMITS, TTL } from '../../infra/redis_key.js'
import { badRequest, conflict, notFound } from '../../common/http_result.js'
import {
  ACCOUNT_MODEL_TYPES,
  inspectModelCatalog,
  getAccountModelSnapshot,
  modelCatalogSignature,
  readModelCatalog,
} from '../account/account_model_catalog_service.js'
import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import { pricingService } from '../pricing/pricing_service.js'
import { modelService } from '../pricing/pricing_model_service.js'
import { opsBuffer, safeId } from './relay_ops_metrics.js'

const limits = LIMITS.relayOps
const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const activeChecks = new Set()
const reference = (type, id) => {
  if (!ACCOUNT_MODEL_TYPES.includes(type) || typeof id !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(id)) {
    throw badRequest('账户类型或编号无效')
  }
  return `${type}:${id}`
}

export const diffCatalog = (previous, discovery) => {
  const old = new Set(previous.stale ? [] : previous.models)
  const next = new Set(discovery.models)
  const added = [...next].filter((x) => !old.has(x))
  const removed = discovery.complete ? [...old].filter((x) => !next.has(x)) : []
  return {
    added,
    removed,
    complete: discovery.complete,
    unpriced: [...next].filter((name) => !CostCalculator.hasBillablePrice(name)),
  }
}
const notifyChange = (type, account, diff, action, actor = '系统') => {
  const slice = (list) => list.slice(0, 40).map((x) => safeId(x, 200))
  opsBuffer.enqueue('changes', {
    id: randomUUID(),
    at: Date.now(),
    category: 'catalog',
    platform: type,
    account: account.id,
    name: safeId(account.name),
    actor: safeId(actor),
    reason: action,
    added: slice(diff.added),
    removed: slice(diff.removed),
    unpriced: slice(diff.unpriced),
    counts: [diff.added.length, diff.removed.length, diff.unpriced.length],
    complete: diff.complete,
  })
}
export const reportCatalogSync = async (type, account, discovery) => {
  const diff = diffCatalog(readModelCatalog(account), discovery)
  if (diff.added.length || diff.removed.length || diff.unpriced.length) {
    notifyChange(type, account, diff, '手动同步目录')
  }
  const key = reference(type, account.id)
  const pending = await redis.getRelayPending(key)
  if (pending && pending.attemptedAt <= discovery.attemptedAt) {
    await redis.clearRelayPending(key, pending.id)
  }
}

export const configureCheck = async ({ type, id, interval }) => {
  const key = reference(type, id)
  if (activeChecks.has(key)) {
    throw conflict('账户正在检查，请稍后重试')
  }
  if (![0, 1, 6, 12, 24].includes(interval)) {
    throw badRequest('请选择支持的检查周期')
  }
  if (interval && !(await getAccountModelSnapshot(type, id))) {
    throw notFound('账户不存在')
  }
  const value = interval ? { type, id, interval, next: Date.now(), last: null, error: '' } : null
  if ((await redis.setRelayCheck(key, value)) < 0) {
    throw conflict('已达到定时检查账户数量上限')
  }
  if (!interval) {
    const pending = await redis.getRelayPending(key)
    if (pending) {
      await redis.clearRelayPending(key, pending.id)
    }
  }
  return { enabled: Boolean(interval) }
}

export const listChecks = async () => {
  const rows = await redis.getRelayChecks()
  const results = []
  for (let start = 0; start < rows.length; start += 8) {
    results.push(
      ...(await Promise.all(
        rows.slice(start, start + 8).map(async (row) => {
          const [account, pending] = await Promise.all([
            getAccountModelSnapshot(row.type, row.id),
            redis.getRelayPending(row.key),
          ])
          return {
            ...row,
            name: safeId(account?.name) || row.id,
            deleted: !account,
            pending:
              pending && !pending.ignored
                ? { id: pending.id, at: pending.attemptedAt, counts: pending.counts, complete: pending.complete }
                : null,
          }
        }),
      )),
    )
  }
  return results
}
export const getPendingChange = async (type, id, changeId) => {
  const key = reference(type, id)
  const [pending, account] = await Promise.all([redis.getRelayPending(key), getAccountModelSnapshot(type, id)])
  if (!account || !pending || pending.id !== changeId || pending.ignored) {
    throw conflict('待确认版本已变化，请刷新')
  }
  const current = readModelCatalog(account)
  if (modelCatalogSignature(account) !== pending.signature || current.attemptedAt !== pending.baseAt) {
    throw conflict('账户或目录已更新，请重新检查')
  }
  return { key, account, pending, diff: diffCatalog(current, pending) }
}

export const decideChange = async ({ type, id, changeId, action }, actor) => {
  if (!['accept', 'ignore'].includes(action)) {
    throw badRequest('请选择采纳或忽略')
  }
  const key = reference(type, id)
  if (activeChecks.has(key)) {
    throw conflict('账户正在检查，请稍后重试')
  }
  activeChecks.add(key)
  try {
    const { pending, diff, account } = await getPendingChange(type, id, changeId)
    if (action === 'accept') {
      if (!pending.complete) {
        throw badRequest('该次目录不完整，请先重新检查')
      }
      const saved = await redis.recordAccountModelCatalog(type, id, {
        attemptedAt: pending.attemptedAt,
        signature: pending.signature,
        models: pending.models,
        complete: true,
        error: '',
      })
      if (!saved || saved.attemptedAt !== pending.attemptedAt) {
        throw conflict('目录已变化，请刷新')
      }
      await redis.clearRelayPending(key, pending.id)
    } else {
      await redis.setRelayPending(key, { ...pending, ignored: true })
    }
    notifyChange(type, account, diff, action === 'accept' ? '已采纳上游目录' : '已忽略本次变化', actor)
    return { action }
  } finally {
    activeChecks.delete(key)
  }
}

const runCheck = async (row) => {
  if (activeChecks.has(row.key)) {
    return
  }
  activeChecks.add(row.key)
  const { key, ...config } = row
  const next = { ...config, last: Date.now(), next: Date.now() + row.interval * 3600000, error: '' }
  try {
    const discovery = await inspectModelCatalog(row.type, row.id, true)
    const { account, models, signature, complete, attemptedAt } = discovery
    const current = readModelCatalog(account)
    const diff = diffCatalog(current, discovery)
    const previous = await redis.getRelayPending(key)
    const fingerprint = digest([
      signature,
      current.attemptedAt,
      complete,
      [...models].sort(),
      [...diff.unpriced].sort(),
    ])
    if (diff.added.length || diff.removed.length || !complete || current.stale) {
      if (previous?.fingerprint !== fingerprint) {
        await redis.setRelayPending(key, {
          id: randomUUID(),
          signature,
          complete,
          attemptedAt,
          baseAt: current.attemptedAt,
          models,
          fingerprint,
          counts: [diff.added.length, diff.removed.length, diff.unpriced.length],
        })
        notifyChange(row.type, account, diff, complete ? '上游目录待确认' : '目录不完整，暂不判定下架')
      }
    } else if (previous) {
      await redis.clearRelayPending(key, previous.id)
      notifyChange(row.type, account, diff, '上游目录已恢复一致')
    }
    if (row.error) {
      notifyChange(row.type, account, diff, '定时检查已恢复')
    }
  } catch (error) {
    next.error = error.statusCode === 404 ? '账户已删除' : '目录检查失败，请核对连接和授权'
    if (next.error !== row.error) {
      opsBuffer.enqueue('changes', {
        at: Date.now(),
        category: 'catalog',
        account: row.id,
        platform: row.type,
        reason: next.error,
      })
    }
  } finally {
    try {
      await redis.finishRelayCheck(key, config, next)
    } finally {
      activeChecks.delete(key)
    }
  }
  return next
}
export const checkNow = async (type, id) => {
  const key = reference(type, id)
  const row = (await redis.getRelayChecks()).find((candidate) => candidate.key === key)
  if (!row) {
    throw badRequest('请先为此账户开启检查')
  }
  if (activeChecks.has(key)) {
    throw conflict('检查正在进行')
  }
  return runCheck(row)
}
export const runDueChecks = async () => {
  const scheduled = await redis.getRelayChecks()
  const due = scheduled
    .filter((row) => row.next <= Date.now())
    .sort((a, b) => a.next - b.next)
    .slice(0, limits.checksPerRun)
  await Promise.all(due.map(runCheck))
}

const describePrice = (name) => {
  const price = pricingService.getModelPricing(name, { allowEstimate: false })
  if (!price) {
    return null
  }
  const rates = Object.entries(price)
    .filter(([key, value]) => /^(input|output|cache_read|cache_creation).*_cost/.test(key) && Number.isFinite(value))
    .sort(([a], [b]) => a.localeCompare(b))
  const capabilities = Object.keys(price)
    .filter((key) => key.startsWith('supports_') && price[key] === true)
    .sort()
  return {
    input: price.input_cost_per_token,
    output: price.output_cost_per_token,
    read: price.cache_read_input_token_cost,
    write: price.cache_creation_input_token_cost,
    context: price.max_input_tokens,
    maxOutput: price.max_output_tokens,
    capabilities,
    rates: Object.fromEntries(rates),
  }
}
let priceFingerprint
let priceStoredAt = 0
export const inspectPrices = async () => {
  if (!pricingService.pricingData || !Object.keys(pricingService.pricingData).length) {
    return null
  }
  const available = modelService.getAllModels().map((row) => row.id)
  const modelSet = new Set([...available, ...Object.keys(pricingService.pricingData)])
  const models = [...modelSet].slice(0, limits.priceModels)
  const prices = Object.fromEntries(models.map((name) => [name, describePrice(name)]))
  const fingerprint = digest(prices)
  let old
  if (priceFingerprint !== fingerprint || Date.now() - priceStoredAt >= TTL.relayOpsMinute * 1000) {
    old = await redis.replaceRelayPrices(prices)
    priceFingerprint = fingerprint
    priceStoredAt = Date.now()
  }
  const missing = available.slice(0, limits.priceModels).filter((name) => !CostCalculator.hasBillablePrice(name))
  const items = []
  if (old) {
    for (const model of new Set([...Object.keys(prices), ...Object.keys(old)])) {
      const before = Object.hasOwn(old, model) ? old[model] : null
      const after = Object.hasOwn(prices, model) ? prices[model] : null
      if (JSON.stringify(before) === JSON.stringify(after)) {
        continue
      }
      const reason = !after
        ? '定价已移除'
        : !before
          ? '新增定价'
          : JSON.stringify(before.rates) !== JSON.stringify(after.rates)
            ? '费率变化'
            : '模型能力或窗口变化'
      const { rates: oldRates = {}, capabilities: oldFeatures = [], ...prior } = before ?? {}
      const { rates: newRates = {}, capabilities: newFeatures = [], ...current } = after ?? {}
      const changes = []
      for (const field of new Set([...Object.keys(oldRates), ...Object.keys(newRates)])) {
        if (oldRates[field] !== newRates[field]) {
          changes.push({ field, before: oldRates[field], after: newRates[field] })
        }
      }
      const added = newFeatures.filter((key) => !oldFeatures.includes(key))
      const removed = oldFeatures.filter((key) => !newFeatures.includes(key))
      items.push({
        model: safeId(model, 200),
        category: 'price',
        reason,
        before: prior,
        after: current,
        changes,
        added,
        removed,
        at: Date.now(),
      })
    }
  }
  for (const item of items.slice(0, limits.changes)) {
    opsBuffer.enqueue('changes', item)
  }
  return {
    checked: models.length,
    omitted: modelSet.size - models.length,
    sourceUpdatedAt: pricingService.lastUpdated?.toISOString() ?? null,
    changed: items.length,
    unpriced: missing.map((name) => safeId(name, 200)).slice(0, limits.details),
    missing: missing.length,
    at: Date.now(),
  }
}
