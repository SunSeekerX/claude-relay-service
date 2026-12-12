import { LIMITS } from '../../infra/redis_key.js'

const limits = LIMITS.relayOps
export const ranges = { '5m': 5, '1h': 60, '24h': 1440, '7d': 10080 }
export const safeId = (value, size = 120) => {
  if (typeof value !== 'string' || /(?:bearer\s|sk-|cr_[a-z0-9]{10}|https?:|[\r\n])/i.test(value)) {
    return ''
  }
  return value.trim().slice(0, size)
}
const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0)
const count = (row, key, by = 1) => {
  if (by) {
    row[key] = (row[key] ?? 0) + by
  }
}
const merge = (target, counters) => {
  for (const [key, value] of Object.entries(counters)) {
    count(target, key, value)
  }
}
// 每个耗时桶相邻上界约差 10%，合并后按请求数取分位，避免平均分位数。
const histogram = (counters, kind, ms) => {
  if (Number.isFinite(ms) && ms >= 0) {
    count(counters, kind + Math.ceil(Math.log1p(Math.min(ms, 86400000)) / Math.log(1.1)))
  }
}
const percentile = (counters, kind, ratio) => {
  const samples = Object.keys(counters)
    .filter((key) => key.startsWith(kind))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  let rank = Math.ceil(samples.reduce((sum, key) => sum + counters[key], 0) * ratio)
  for (const key of samples) {
    rank -= counters[key]
    if (rank <= 0) {
      return Math.round(1.1 ** Number(key.slice(1)) - 1)
    }
  }
  return null
}
const failedTerminal = /(?:failed|error|cancelled|canceled|incomplete|aborted)$/i
export const classifyOutcome = (entry) => {
  if (entry.disconnected || entry.status === 499) {
    return 'cancelled'
  }
  if (entry.status === 429 || entry.relayStatus === 429) {
    return 'limited'
  }
  if (
    entry.relayStatus >= 400 ||
    entry.status >= 400 ||
    failedTerminal.test(entry.terminal) ||
    entry.code === 'response_incomplete'
  ) {
    return 'failed'
  }
  if ((entry.stream && !entry.terminal) || ['queued', 'in_progress'].includes(entry.terminal)) {
    return 'unconfirmed'
  }
  return 'ok'
}
export const diagnoseRequest = (entry) => {
  const { status, relayStatus, code, disconnected, timings = {} } = entry
  if (disconnected || status === 499) {
    return '客户端断开，请核对后续用量'
  }
  if (code === 'model_pricing_unavailable') {
    return '模型缺价，检查模型映射和价格来源'
  }
  if (code === 'background') {
    return '当前入口不支持后台生成'
  }
  if (status === 401 || status === 403) {
    return '鉴权或权限限制'
  }
  if (status === 402) {
    return '余额或额度限制'
  }
  if (status === 429 || relayStatus === 429) {
    return '限流或并发已满'
  }
  if (entry.outcome === 'unconfirmed') {
    return '未确认协议终态'
  }
  if (entry.terminal === 'response.incomplete' || code === 'response_incomplete') {
    return '响应未完整生成，请核对结束原因'
  }
  if (entry.stream && status < 400 && entry.outcome === 'failed') {
    return '流内失败，检查协议终态与上游返回'
  }
  if (status >= 400 || relayStatus >= 400) {
    return timings.upstreamAttempts ? '上游调用失败' : '请求准入或转发前失败'
  }
  if (entry.firstTokenMs >= 5000 || (!entry.stream && entry.durationMs >= 5000)) {
    const stages = [
      ['authenticationMs', '鉴权'],
      ['schedulingMs', '账户调度'],
      ['localPreparationMs', '本地准备'],
      ['upstreamHeadersMs', '上游响应头'],
      ['firstContentWaitMs', '上游首内容'],
    ]
    const [key, label] = stages.sort(([a], [b]) => num(timings[b]) - num(timings[a]))[0]
    return timings[key] ? `主要等待阶段为${label}` : '耗时较长，缺少分段计时'
  }
  return '请求完成'
}
const identity = (entry) => JSON.stringify([entry.model, entry.platform, entry.account, entry.route])
const parseIdentity = (key) => {
  if (key === 'other') {
    return { model: '其他（超过统计上限）', platform: '', account: '', route: '' }
  }
  const [model, platform, account, route] = JSON.parse(key)
  return { model, platform, account, route }
}
export const requestSample = (raw) => {
  const t = raw.timings ?? {}
  const entry = {
    at: Date.now(),
    model: safeId(raw.model, 200) || '未识别',
    platform: safeId(raw.platform, 40),
    format: safeId(raw.format, 32) || (raw.transport === 'ws' ? 'openai-responses' : ''),
    account: safeId(raw.account),
    route: safeId(raw.route, 80),
    keyId: safeId(raw.keyId),
    requestId: safeId(raw.requestId),
    status: num(raw.status),
    relayStatus: num(raw.relayStatus),
    code: safeId(raw.code, 64),
    terminal: safeId(raw.terminal, 64),
    stream: raw.stream === true,
    disconnected: Boolean(raw.disconnected),
    hasUsage: Boolean(raw.hasUsage),
    transport: raw.transport === 'ws' ? 'ws' : 'http',
    durationMs: num(raw.durationMs),
    firstTokenMs: Number.isFinite(raw.firstTokenMs) ? raw.firstTokenMs : null,
    inputTokens: num(raw.inputTokens),
    outputTokens: num(raw.outputTokens),
    cost: num(raw.cost),
    requested: safeId(raw.requested, 200),
    mapped: safeId(raw.mapped, 200),
    selection: safeId(raw.selection, 48),
    timings: Object.fromEntries(
      [
        'authenticationMs',
        'schedulingMs',
        'localPreparationMs',
        'upstreamHeadersMs',
        'firstContentWaitMs',
        'upstreamAttempts',
      ]
        .filter((key) => Number.isFinite(t[key]))
        .map((key) => [key, t[key]]),
    ),
  }
  entry.outcome = classifyOutcome(entry)
  entry.reason = diagnoseRequest(entry)
  return entry
}
const updateCounters = (c, entry) => {
  count(c, 'total')
  count(c, entry.outcome)
  count(c, 'http', Number(entry.transport === 'http'))
  count(c, 'httpOk', Number(entry.transport === 'http' && entry.status >= 200 && entry.status < 300))
  count(c, 'streams', Number(entry.stream))
  count(c, 'broken', Number(entry.stream && entry.status < 400 && entry.outcome === 'failed'))
  count(c, 'slow', Number(entry.firstTokenMs >= 5000))
  count(c, 'output', entry.outputTokens)
  count(c, 'micro', Math.round(entry.cost * 1e6))
  histogram(c, 'D', entry.durationMs)
  if (entry.stream && entry.firstTokenMs !== null) {
    histogram(c, 'F', entry.firstTokenMs)
    if (entry.durationMs > entry.firstTokenMs && entry.outputTokens > 0 && entry.outcome === 'ok') {
      count(c, 'genMs', entry.durationMs - entry.firstTokenMs)
      count(c, 'generated', entry.outputTokens)
    }
  }
}
const percent = (n, total) => (total ? Math.round(((n ?? 0) * 10000) / total) / 100 : null)
const summary = (c) => ({
  total: c.total ?? 0,
  ok: c.ok ?? 0,
  failed: c.failed ?? 0,
  limited: c.limited ?? 0,
  cancelled: c.cancelled ?? 0,
  broken: c.broken ?? 0,
  unconfirmed: c.unconfirmed ?? 0,
  slow: c.slow ?? 0,
  streams: c.streams ?? 0,
  output: c.output ?? 0,
  success: percent(c.ok, c.total),
  httpSuccess: percent(c.httpOk, c.http),
  interruption: percent(c.broken, c.streams),
  firstP50: percentile(c, 'F', 0.5),
  firstP95: percentile(c, 'F', 0.95),
  durationP50: percentile(c, 'D', 0.5),
  durationP95: percentile(c, 'D', 0.95),
  tps: c.genMs ? Math.round((c.generated * 10000) / c.genMs) / 10 : null,
  cost: (c.micro ?? 0) / 1e6,
})
export const matchesOps = (row, filters) =>
  ['model', 'platform', 'account', 'route'].every((k) => !filters[k] || row[k] === filters[k])
export const aggregateHealth = (buckets, step, filters = {}) => {
  const total = {},
    groups = new Map(),
    timeline = []
  let overflow = 0
  for (const bucket of buckets) {
    const counters = {}
    for (const [key, values] of bucket.rows) {
      if (key === 'other') {
        overflow += values.total
      }
      const dims = parseIdentity(key)
      if (!matchesOps(dims, filters)) {
        continue
      }
      const dimension = filters.group ?? 'model'
      const group = dimension === 'account' ? JSON.stringify([dims.platform, dims.account]) : dims[dimension]
      if (!groups.has(group)) {
        groups.set(group, {
          dims: dimension === 'account' ? { account: dims.account, platform: dims.platform } : { [dimension]: group },
          counters: {},
        })
      }
      merge(groups.get(group).counters, values)
      merge(counters, values)
    }
    merge(total, counters)
    timeline.push({ at: bucket.slot * step, ...summary(counters) })
  }
  const rows = [...groups.values()]
    .map(({ dims, counters }) => ({ ...dims, ...summary(counters) }))
    .sort((a, b) => b.total - a.total)
  return { total: summary(total), timeline, overflow, rows: rows.slice(0, limits.details), groupCount: rows.length }
}

export const createOpsBuffer = () => {
  let buckets = new Map()
  let feeds = { samples: [], incidents: [], changes: [] }
  const enqueue = (kind, record) => {
    const feed = feeds[kind]
    if (feed.length >= limits.pending) {
      feed.shift()
    }
    feed.push(record)
  }
  const observe = (raw) => {
    const event = requestSample(raw)
    const minute = Math.floor(event.at / 60000)
    if (!buckets.has(minute)) {
      if (buckets.size >= limits.bufferMinutes) {
        buckets.delete(buckets.keys().next().value)
      }
      buckets.set(minute, new Map())
    }
    const rows = buckets.get(minute)
    let id = identity(event)
    if (!rows.has(id) && rows.size >= limits.minute) {
      id = 'other'
    }
    if (!rows.has(id)) {
      rows.set(id, {})
    }
    updateCounters(rows.get(id), event)
    enqueue('samples', event)
    if (event.outcome !== 'ok' || (event.stream ? event.firstTokenMs >= 5000 : event.durationMs >= 5000)) {
      enqueue('incidents', { ...event, category: 'request' })
    }
    if (event.code === 'model_pricing_unavailable') {
      enqueue('incidents', { ...event, category: 'billing', reason: '请求因缺少计价依据被拒绝' })
    } else if (
      ['ok', 'unconfirmed'].includes(event.outcome) &&
      !event.hasUsage &&
      event.status !== 202 &&
      !['queued', 'in_progress'].includes(event.terminal)
    ) {
      enqueue('incidents', { ...event, category: 'billing', reason: '已完成但缺少用量，请检查上游终态' })
    }
  }
  const drain = () => {
    const batch = { buckets, feeds }
    buckets = new Map()
    feeds = { samples: [], incidents: [], changes: [] }
    return batch
  }
  return { enqueue, observe, drain }
}
export const opsBuffer = createOpsBuffer()
