import { LIMITS } from '../../infra/redis_key.js'
import { normalizeRequestTimings } from '../../common/request_timing.js'
import { observedTier } from './relay_request_detail_helper.js'
import { isUnmeteredStreamFailure } from '../../common/http_request_stats.js'

const limits = LIMITS.relayOps
export const defaultOpsSettings = { webhook: false, minRequests: 10, minSuccess: 95, firstP95: 15000 }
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
const merge = (target, counters, firstLimit) => {
  for (const [key, value] of Object.entries(counters)) {
    if (key === 'afterBodyLimit') {
      continue
    }
    if (key === 'firstMax' || key === 'afterBodyMax') {
      target[key] = Math.max(target[key] ?? 0, value)
      continue
    }
    if (key === 'afterBodyChecked' || key === 'afterBodyOver') {
      if (counters.afterBodyLimit !== firstLimit) {
        continue
      }
      target.afterBodyLimit = firstLimit
    }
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
  const size = samples.reduce((sum, key) => sum + counters[key], 0)
  const at = Math.ceil(size * ratio)
  let rank = at
  for (const key of samples) {
    rank -= counters[key]
    if (rank <= 0) {
      let upper = Math.round(1.1 ** Number(key.slice(1)) - 1)
      if (kind === 'F' && counters.firstObserved === size) {
        upper = Math.min(upper, counters.firstMax)
      }
      if (kind === 'B') {
        upper = Math.min(upper, counters.afterBodyMax)
        if (counters.afterBodyChecked === size && at <= size - (counters.afterBodyOver ?? 0)) {
          upper = Math.min(upper, counters.afterBodyLimit)
        }
      }
      return upper
    }
  }
  return null
}
const failedTerminal = /(?:failed|error|cancelled|canceled|incomplete|aborted)$/i
const isDisconnected = (entry) => entry.disconnected || entry.status === 499
const protocolFailed = (entry) =>
  !(entry.interrupted && entry.terminal === 'response.incomplete') &&
  (failedTerminal.test(entry.terminal) || entry.code === 'response_incomplete')
const upstreamFailed = (entry) => protocolFailed(entry) || (entry.relayStatus >= 400 && entry.relayStatus !== 499)

// 只提取可检索的分类，错误消息和响应正文均不进入监控记录。
const requestCode = (raw) => {
  const error = raw.errorBody?.error ?? raw.errorBody
  const code = raw.code ?? error?.code ?? error?.type
  if ([400, 404, 422].includes(raw.relayStatus || raw.status)) {
    const message = String(raw.errorMessage ?? error?.message ?? '').slice(0, 500)
    if (/没有可用的渠道|无可用渠道|no available channels?|no channels? available/i.test(message)) {
      return 'no_available_channel'
    }
    if (/版本.*低于最低要求|minimum (?:client )?version|client version.*(?:too old|below)/i.test(message)) {
      return 'client_version_unsupported'
    }
  }
  return /^[a-z0-9_.-]{1,64}$/i.test(code ?? '') ? safeId(code, 64) : ''
}
const parameterErrors = new Set([
  'client_version_unsupported',
  'invalid_parameter',
  'unsupported_parameter',
  'invalid_value',
  'missing_required_parameter',
  'invalid_type',
  'context_length_exceeded',
])

export const classifyOutcome = (entry) => {
  if (entry.status === 429 || entry.relayStatus === 429) {
    return 'limited'
  }
  if (upstreamFailed(entry)) {
    return 'failed'
  }
  if (entry.interrupted || isDisconnected(entry)) {
    return 'cancelled'
  }
  if (entry.status >= 400) {
    return 'failed'
  }
  if ((entry.stream && !entry.terminal) || ['queued', 'in_progress'].includes(entry.terminal)) {
    return 'unconfirmed'
  }
  return 'ok'
}
export const diagnoseRequest = (entry) => {
  const { status, relayStatus, code, disconnected, timings = {} } = entry
  if (entry.broken) {
    const reason =
      code === 'first_response_budget'
        ? '上游等待有效输出超时'
        : code === 'stream_timeout'
          ? '上游流式响应超时'
          : '流内失败'
    return [reason, entry.unmeteredFailure && '已有输出但未返回用量，未扣费', disconnected && '客户端也已断开']
      .filter(Boolean)
      .join('，')
  }
  if (entry.interrupted) {
    return entry.hasUsage ? '客户端主动中断，已收到上游用量' : '客户端主动中断，上游未返回用量'
  }
  if (code === 'no_available_channel') {
    return '上游没有可用渠道，请检查模型与渠道容量'
  }
  if (code === 'client_version_unsupported') {
    return '客户端版本过低，请检查模型的最低版本要求'
  }
  if (code === 'total_cost_limit_exceeded') {
    return '密钥总额度已用尽'
  }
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
  if (status >= 400 || relayStatus >= 400) {
    return entry.forwarded ? '上游调用失败' : '请求准入或转发前失败'
  }
  if (entry.firstTokenMs >= 5000 || (!entry.stream && entry.durationMs >= 5000)) {
    const stages = [
      ['bodyReadMs', '请求体接收与解压'],
      ['bodyParseMs', '请求体解析'],
      ['preAuthWaitMs', '鉴权前等待'],
      ['authenticationMs', '鉴权'],
      ['preScheduleWaitMs', '调度前等待'],
      ['schedulingMs', '账户调度'],
      ['localPreparationMs', '本地准备'],
      ['upstreamHeadersMs', '上游响应头'],
      ['firstContentWaitMs', '上游首内容'],
      [entry.stream ? 'unattributedFirstMs' : 'upstreamResponseMs', entry.stream ? '未归因耗时' : '上游完整响应'],
    ]
    const [key, label] = stages.sort(([a], [b]) => num(timings[b]) - num(timings[a]))[0]
    if (key === 'unattributedFirstMs' && timings[key]) {
      return '首字等待主要集中在未记录的阶段'
    }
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
  const t = normalizeRequestTimings(raw.timings, raw.firstTokenMs) ?? {}
  const entry = {
    at: Date.now(),
    model: safeId(raw.model, 200) || '未识别',
    platform: safeId(raw.platform, 40),
    format: safeId(raw.format, 32) || (raw.transport === 'ws' ? 'openai-responses' : ''),
    requestedServiceTier: observedTier(raw.requestedServiceTier),
    upstreamServiceTier: observedTier(raw.upstreamServiceTier),
    serviceTier: observedTier(raw.serviceTier),
    account: safeId(raw.account),
    route: safeId(raw.route, 80),
    keyId: safeId(raw.keyId),
    requestId: safeId(raw.requestId),
    upstreamRequestId: safeId(raw.upstreamRequestId, 200),
    upstreamResponseId: safeId(raw.upstreamResponseId, 200),
    status: num(raw.status),
    relayStatus: num(raw.relayStatus),
    code: requestCode(raw),
    terminal: safeId(raw.terminal, 64),
    stream: raw.stream === true,
    disconnected: Boolean(raw.disconnected),
    interrupted: raw.interrupted === true,
    hasUsage: Boolean(raw.hasUsage),
    tokenCountEstimate: raw.tokenCountEstimate === true,
    transport: raw.transport === 'ws' ? 'ws' : 'http',
    durationMs: num(raw.durationMs),
    firstTokenMs: Number.isFinite(raw.firstTokenMs) ? raw.firstTokenMs : null,
    inputTokens: num(raw.inputTokens),
    outputTokens: num(raw.outputTokens),
    cost: num(raw.cost),
    requested: safeId(raw.requested, 200),
    mapped: safeId(raw.mapped, 200),
    selection: safeId(raw.selection, 48),
    timings: Object.fromEntries(Object.entries(t).filter(([, value]) => Number.isFinite(value))),
  }
  if (entry.transport === 'ws' && entry.firstTokenMs !== null) {
    entry.timings.afterBodyFirstTokenMs = entry.firstTokenMs
  }
  entry.outcome = classifyOutcome(entry)
  entry.disconnected = isDisconnected(entry)
  entry.forwarded = Boolean(
    entry.transport === 'ws' || t.upstreamAttempts || raw.upstreamHeaders || entry.terminal || entry.hasUsage,
  )
  const status = entry.relayStatus || entry.status
  const invalid =
    [400, 404, 422].includes(status) &&
    (parameterErrors.has(entry.code) ||
      (entry.code === 'invalid_request_error' && Boolean(raw.errorBody?.error?.param)))
  const cancelled = !upstreamFailed(entry) && (entry.interrupted || (entry.disconnected && !entry.terminal))
  // DEC_20261212_210056 上游健康排除本地拒绝、纯客户端取消和明确参数错误，保留上游限流、无渠道及协议失败。
  entry.eligible = entry.forwarded && !cancelled && !invalid
  entry.broken =
    entry.stream &&
    entry.eligible &&
    (entry.status < 400 || entry.transport === 'ws' || entry.disconnected) &&
    (protocolFailed(entry) || (entry.transport === 'http' && upstreamFailed(entry)))
  entry.unmeteredFailure = entry.broken && !entry.hasUsage && isUnmeteredStreamFailure(status, entry.firstTokenMs)
  entry.reason = diagnoseRequest(entry)
  return entry
}
const updateCounters = (c, entry, firstLimit) => {
  count(c, 'total')
  count(c, entry.outcome)
  if (entry.disconnected && entry.outcome !== 'cancelled') {
    count(c, 'cancelled')
  }
  if (!entry.forwarded && entry.status >= 400 && !entry.disconnected) {
    count(c, 'rejected')
  }
  if (entry.eligible) {
    count(c, 'upstream')
    if (entry.outcome === 'ok' || (entry.outcome === 'cancelled' && entry.terminal && !upstreamFailed(entry))) {
      count(c, 'upstreamOk')
    }
  }
  count(c, 'http', Number(entry.transport === 'http'))
  count(c, 'httpOk', Number(entry.transport === 'http' && entry.status >= 200 && entry.status < 300))
  count(
    c,
    'streams',
    Number(entry.stream && entry.eligible && (entry.status < 400 || entry.broken || entry.transport === 'ws')),
  )
  count(c, 'broken', Number(entry.broken))
  count(c, 'unmeteredFailures', Number(entry.unmeteredFailure))
  count(c, 'slow', Number(entry.firstTokenMs >= 5000))
  count(c, 'slowUpload', Number(entry.timings.bodyReadMs >= 5000))
  count(c, 'output', entry.outputTokens)
  count(c, 'micro', Math.round(entry.cost * 1e6))
  histogram(c, 'D', entry.durationMs)
  if (entry.eligible && entry.stream && entry.firstTokenMs !== null) {
    histogram(c, 'F', entry.firstTokenMs)
    count(c, 'firstObserved')
    c.firstMax = Math.max(c.firstMax ?? 0, entry.firstTokenMs)
    // DEC_20261212_232324 首字告警从正文解析完成后算，端到端首字和慢上传单列。
    const observed = entry.timings.afterBodyFirstTokenMs
    if (observed !== undefined) {
      histogram(c, 'B', observed)
      c.afterBodyMax = Math.max(c.afterBodyMax ?? 0, observed)
      if (c.afterBodyLimit !== firstLimit) {
        c.afterBodyLimit = firstLimit
        c.afterBodyChecked = 0
        c.afterBodyOver = 0
      }
      c.afterBodyChecked++
      if (observed > firstLimit) {
        c.afterBodyOver++
      }
    }
    if (entry.durationMs > entry.firstTokenMs && entry.outputTokens > 0 && entry.outcome === 'ok') {
      count(c, 'genMs', entry.durationMs - entry.firstTokenMs)
      count(c, 'generated', entry.outputTokens)
    }
  }
}
const percent = (n, total) => (total ? Math.round(((n ?? 0) * 10000) / total) / 100 : null)
export const healthStatus = (c, settings) => {
  if ((c.upstream ?? 0) < settings.minRequests) {
    return 'insufficient'
  }
  if ((c.upstreamOk ?? 0) * 100 < settings.minSuccess * c.upstream) {
    return 'failed'
  }
  // 最近秩 P95 严格大于阈值，等价于超过阈值的数量大于样本数的 5%。
  if (
    c.firstLimit === settings.firstP95 &&
    c.firstChecked >= settings.minRequests &&
    c.firstOver * 20 > c.firstChecked
  ) {
    return 'slow'
  }
  return 'ok'
}
const summary = (c, settings) => {
  const row = {
    total: c.total ?? 0,
    ok: c.ok ?? 0,
    failed: c.failed ?? 0,
    limited: c.limited ?? 0,
    cancelled: c.cancelled ?? 0,
    rejected: c.rejected ?? 0,
    upstream: c.upstream ?? 0,
    upstreamOk: c.upstreamOk ?? 0,
    upstreamSuccess: percent(c.upstreamOk, c.upstream),
    firstLimit: settings.firstP95,
    firstChecked: c.afterBodyChecked ?? 0,
    firstOver: c.afterBodyOver ?? 0,
    afterBodyP95: percentile(c, 'B', 0.95),
    slowUpload: c.slowUpload ?? 0,
    broken: c.broken ?? 0,
    unmeteredFailures: c.unmeteredFailures ?? 0,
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
  }
  row.health = healthStatus(row, settings)
  return row
}
export const matchesOps = (row, filters) =>
  ['model', 'platform', 'account', 'route'].every((k) => !filters[k] || row[k] === filters[k])
export const aggregateHealth = (buckets, step, filters = {}, settings = defaultOpsSettings) => {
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
      merge(groups.get(group).counters, values, settings.firstP95)
      merge(counters, values, settings.firstP95)
    }
    merge(total, counters, settings.firstP95)
    timeline.push({ at: bucket.slot * step, ...summary(counters, settings) })
  }
  const rows = [...groups.values()]
    .map(({ dims, counters }) => ({ ...dims, ...summary(counters, settings) }))
    .sort((a, b) => b.total - a.total)
  return {
    total: summary(total, settings),
    timeline,
    overflow,
    rows: rows.slice(0, limits.details),
    groupCount: rows.length,
  }
}

export const createOpsBuffer = () => {
  let buckets = new Map()
  let firstLimit = defaultOpsSettings.firstP95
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
    updateCounters(rows.get(id), event, firstLimit)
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
  const setFirstLimit = (value) => {
    firstLimit = value
  }
  return { enqueue, observe, drain, setFirstLimit }
}
export const opsBuffer = createOpsBuffer()
