import { redis } from '../../infra/redis.js'
import { LIMITS, TTL } from '../../infra/redis_key.js'
import { logger } from '../../common/logger.js'
import { badRequest } from '../../common/http_result.js'
import {
  ACCOUNT_MODEL_TYPES,
  accountModelReadiness,
  parseModelAccount,
} from '../account/account_model_catalog_service.js'
import {
  aggregateHealth,
  defaultOpsSettings,
  healthStatus,
  matchesOps,
  opsBuffer,
  ranges,
  safeId,
} from './relay_ops_metrics.js'
import { inspectPrices, runDueChecks } from './relay_ops_catalog.js'

const limits = LIMITS.relayOps
let prices = null
let scan = null
let flushJob = null
let timer = null
let maintenance = null
let lastSweep = 0
let lastFailure = null
const warnings = new Map()
let inventory = null
let reading = null

export const opsSettings = async () => ({ ...defaultOpsSettings, ...(await redis.getRelayOpsSettings()) })
export const saveOpsSettings = async (input) => {
  const { webhook, minRequests, minSuccess, firstP95 } = input
  if (
    typeof webhook !== 'boolean' ||
    !Number.isInteger(minRequests) ||
    minRequests < 1 ||
    minRequests > 10000 ||
    !Number.isFinite(minSuccess) ||
    minSuccess < 1 ||
    minSuccess > 100 ||
    !Number.isInteger(firstP95) ||
    firstP95 < 100 ||
    firstP95 > 600000
  ) {
    throw badRequest('请检查告警阈值')
  }
  const result = { webhook, minRequests, minSuccess, firstP95 }
  await redis.setRelayOpsSettings(result)
  opsBuffer.setFirstLimit(firstP95)
  return result
}
const notify = async (name, reason, settings) => {
  if (!settings.webhook) {
    return
  }
  const { notifySystemError } = await import('../webhook/webhook_alert_service.js')
  await notifySystemError(`relay-ops-${name}`, new Error(reason), { reason })
}
export const flushOps = async () => {
  if (flushJob) {
    return flushJob
  }
  const { buckets, feeds } = opsBuffer.drain()
  if (!buckets.size && !Object.values(feeds).some((rows) => rows.length)) {
    return
  }
  flushJob = (async () => {
    await redis.writeRelayOps(buckets, feeds)
    const bills = feeds.incidents.filter((event) => event.category === 'billing')
    const { changes } = feeds
    if (bills.length || changes.length) {
      const settings = await opsSettings()
      if (bills.length) {
        await notify('billing', `发现 ${bills.length} 条计费异常，${bills[0].reason}`, settings)
      }
      if (changes.length) {
        await notify('catalog', `模型与定价变更 ${changes.length} 条，${changes[0].reason}`, settings)
      }
    }
  })()
    .catch((error) => {
      lastFailure = Date.now()
      logger.warn('Relay observation batch failed', { error })
    })
    .finally(() => {
      flushJob = null
    })
  return flushJob
}
export const reviewPrices = () => {
  if (!scan) {
    scan = inspectPrices()
      .then((value) => {
        if (value) {
          prices = value
        }
        return prices
      })
      .finally(() => {
        scan = null
      })
  }
  return scan
}
const readAccounts = async () => {
  const rows = []
  for (const type of ACCOUNT_MODEL_TYPES) {
    const accounts = await redis.getAccountModelStates(type, { readOnly: true })
    for (let start = 0; start < accounts.length; start += 8) {
      rows.push(
        ...(await Promise.all(
          accounts.slice(start, start + 8).map(async (raw) => {
            const account = parseModelAccount(raw, type)
            const observed = await redis.getAccountModelObservation(type, account)
            const status = await accountModelReadiness(type, account, observed)
            const cap = Number(account.maxConcurrentTasks)
            return {
              id: account.id,
              type,
              name: safeId(account.name) || account.id,
              ...status,
              slots:
                cap > 0 && ['claude-console', 'openai-responses'].includes(type)
                  ? Math.max(0, cap - observed.concurrency)
                  : null,
            }
          }),
        )),
      )
    }
  }
  return { at: Date.now(), accounts: rows }
}
export const accountInventory = async () => {
  if (inventory && Date.now() - inventory.at < 30000) {
    return inventory
  }
  if (!reading) {
    reading = readAccounts()
      .then((data) => {
        inventory = data
        return data
      })
      .finally(() => {
        reading = null
      })
  }
  return reading
}
const filterFields = (query) =>
  Object.fromEntries(['model', 'route', 'account', 'platform'].map((key) => [key, safeId(query[key], 200)]))
export const loadOpsHealth = async (query = {}, settings = null) => {
  const range = query.range ?? '1h'
  const group = query.group ?? 'model'
  if (
    typeof range !== 'string' ||
    !Object.hasOwn(ranges, range) ||
    !['model', 'platform', 'account', 'route'].includes(group)
  ) {
    throw badRequest('统计范围无效')
  }
  const hourly = ranges[range] > 60
  const step = hourly ? 3600000 : 60000
  const now = Math.floor(Date.now() / step)
  const slots = ranges[range] / (hourly ? 60 : 1)
  const buckets = await redis.getRelayOpsBuckets(hourly ? 'hour' : 'minute', now - slots + 1, now)
  const data = aggregateHealth(buckets, step, { ...filterFields(query), group }, settings ?? (await opsSettings()))
  return { ...data, range, group, lastFailure, at: Date.now(), step }
}
export const loadOpsFeed = async (query) => {
  const kind = query.kind ?? 'incidents'
  const page = Number(query.page ?? 1)
  if (!['incidents', 'samples', 'changes'].includes(kind) || !Number.isInteger(page) || page < 1) {
    throw badRequest('无效的记录查询')
  }
  const since =
    Date.now() - (Object.hasOwn(ranges, query.range) ? ranges[query.range] * 60000 : TTL.relayOpsFeed * 1000)
  const filters = filterFields(query)
  const matching = []
  const limit = limits.eventsPerPage
  const search = safeId(query.search, 120).toLowerCase()
  for (let offset = 0; offset < limits[kind]; offset += limits.details) {
    const events = await redis.getRelayOpsFeed(kind, since, offset, limits.details)
    for (const item of events) {
      if (!matchesOps(item, filters)) {
        continue
      }
      if (
        query.category === 'unmetered' ? !item.unmeteredFailure : query.category && item.category !== query.category
      ) {
        continue
      }
      if (
        search &&
        ![
          item.model,
          item.requestId,
          item.upstreamRequestId,
          item.upstreamResponseId,
          item.reason,
          item.platform,
          item.account,
          item.name,
          item.code,
          item.route,
          ...(item.added ?? []),
          ...(item.removed ?? []),
        ].some((value) => value?.toLowerCase().includes(search))
      ) {
        continue
      }
      matching.push(item)
    }
    if (events.length < limits.details) {
      break
    }
  }
  const rows = matching.slice((page - 1) * limit, page * limit)
  const ids = [...new Set(rows.map((row) => row.requestId).filter(Boolean))]
  if (ids.length) {
    const details = await redis.getRelayOpsDetailIds(ids)
    for (const row of rows) {
      row.hasDetail = details.has(row.requestId)
    }
  }
  return { rows, total: matching.length, page, limit }
}

export const evaluateHealth = async (rows, settings) => {
  const raised = []
  for (const row of rows) {
    const status = healthStatus(row, settings)
    if (status === 'insufficient' || !row.model) {
      continue
    }
    const degraded = status !== 'ok'
    const previous = warnings.get(row.model)
    // 更换阈值或非流式流量占比升高时，足够的上游请求数不代表有足够的首字样本。
    if (
      !degraded &&
      previous === 'slow' &&
      (row.firstLimit !== settings.firstP95 || !(row.firstChecked >= settings.minRequests))
    ) {
      continue
    }
    if (degraded === Boolean(previous)) {
      if (degraded && previous !== status) {
        warnings.set(row.model, status)
      }
      continue
    }
    if (degraded) {
      if (warnings.size >= limits.alertGroups) {
        warnings.delete(warnings.keys().next().value)
      }
      warnings.set(row.model, status)
    } else {
      warnings.delete(row.model)
    }
    const event = {
      at: Date.now(),
      category: 'health',
      model: row.model,
      reason: status === 'slow' ? '解析后首字 P95 超过阈值' : degraded ? '上游成功率低于阈值' : '模型健康指标已恢复',
      success: row.success,
      upstream: row.upstream,
      upstreamSuccess: row.upstreamSuccess,
      minSuccess: settings.minSuccess,
      firstP95: row.firstP95,
      afterBodyP95: row.afterBodyP95,
      firstLimit: settings.firstP95,
      firstChecked: row.firstChecked,
      firstOver: row.firstOver,
      total: row.total,
      broken: row.broken,
      unmeteredFailures: row.unmeteredFailures,
      recovered: !degraded,
    }
    opsBuffer.enqueue('incidents', event)
    raised.push(event)
  }
  for (const recovered of [false, true]) {
    const changes = raised.filter((row) => row.recovered === recovered)
    if (changes.length) {
      await notify(
        recovered ? 'recovery' : 'health',
        changes
          .slice(0, 8)
          .map((row) => {
            const detail = row.broken ? `，流内失败 ${row.broken} 次，其中输出后未计量 ${row.unmeteredFailures} 次` : ''
            return `${row.model} · ${row.reason}${detail}`
          })
          .join('，'),
        settings,
      )
    }
  }
}
const maintain = async () => {
  const settings = await opsSettings()
  opsBuffer.setFirstLimit(settings.firstP95)
  const { rows } = await loadOpsHealth({ range: '5m' }, settings)
  await evaluateHealth(rows, settings)
  await Promise.all([runDueChecks(), reviewPrices()])
}
export const relayOpsService = {
  start() {
    if (timer) {
      return
    }
    const tick = () => {
      void flushOps()
      if (!maintenance && Date.now() - lastSweep >= 60000) {
        lastSweep = Date.now()
        maintenance = maintain()
          .catch((error) => {
            lastFailure = Date.now()
            logger.warn('Relay observation check failed', { error })
          })
          .finally(() => {
            maintenance = null
          })
      }
    }
    timer = setInterval(tick, 5000)
    timer.unref()
    tick()
  },
  async stop() {
    clearInterval(timer)
    timer = null
    if (flushJob) {
      await flushJob
    }
    await flushOps()
  },
  priceState: () => prices,
}
