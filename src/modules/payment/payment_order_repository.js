import crypto from 'node:crypto'
import { createEncryptor } from '../../common/common_helper.js'
import { logger } from '../../common/logger.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL, LIMITS } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { round2 as round2Amount } from './payment_rules.js'
// 订单仓储：订单读写 + 索引 + 状态机原子转移（Lua CAS）。
// 列表：按 created 索引分页；status 过滤走 orderIdxStatus（save/casStatus 同步维护，启动可 rebuild）。

const SNAPSHOT_ENC_PREFIX = 'enc:v1:'
const SNAPSHOT_GCM_IV_BYTES = 12
const SNAPSHOT_GCM_TAG_BYTES = 16
const snapshotEncryptor = createEncryptor('payment-order-snapshot-v1')

export const encryptConfigSnapshot = (value) => {
  if (value === null || value === undefined || value === '') {
    return ''
  }
  if (typeof value === 'string' && value.startsWith(SNAPSHOT_ENC_PREFIX)) {
    return value
  }
  const plaintext = typeof value === 'string' ? value : JSON.stringify(value)
  const key = snapshotEncryptor.getKey()
  const iv = crypto.randomBytes(SNAPSHOT_GCM_IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return `${SNAPSHOT_ENC_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`
}

export const decryptConfigSnapshot = (raw) => {
  if (raw === null || raw === undefined || raw === '') {
    return null
  }
  if (typeof raw === 'object') {
    return raw
  }
  if (typeof raw !== 'string') {
    return null
  }
  if (raw.startsWith(SNAPSHOT_ENC_PREFIX)) {
    try {
      const parts = raw.slice(SNAPSHOT_ENC_PREFIX.length).split(':')
      if (parts.length !== 3) {
        return null
      }
      const [ivHex, tagHex, dataHex] = parts
      const iv = Buffer.from(ivHex, 'hex')
      const authTag = Buffer.from(tagHex, 'hex')
      const ciphertext = Buffer.from(dataHex, 'hex')
      if (iv.length !== SNAPSHOT_GCM_IV_BYTES || authTag.length !== SNAPSHOT_GCM_TAG_BYTES) {
        return null
      }
      const key = snapshotEncryptor.getKey()
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(authTag)
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
      return JSON.parse(plaintext)
    } catch (error) {
      logger.error('[payment] decrypt providerConfigSnapshot failed:', error)
      return null
    }
  }
  // 平滑兼容历史明文 JSON 快照，确保老订单退款/查单不中断
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export const sanitizePublicOrder = (order) => {
  if (!order || typeof order !== 'object') {
    return order
  }
  const sanitized = { ...order }
  delete sanitized.providerConfigSnapshot
  return sanitized
}

const ORDER_KEY = (id) => RedisKeys.payment.order(id)
const IDX_CREATED = RedisKeys.payment.orderIdxCreated // 全部订单（按创建时间）
const IDX_PENDING = RedisKeys.payment.orderIdxPending // 仅 pending（score=expiresAt，供过期扫描）
const IDX_STATUS = (status) => RedisKeys.payment.orderIdxStatus(status)
const APIKEY_IDX = (apiKeyId) => RedisKeys.payment.orderApikey(apiKeyId)
const OUTTRADE_KEY = (outTradeNo) => RedisKeys.payment.orderOuttrade(outTradeNo)
const SUMMARY_VERSION_KEY = RedisKeys.payment.orderSummaryVersion
const SUMMARY_CACHE_KEY = RedisKeys.payment.orderSummaryCache

// 状态索引全集合（list/rebuild 用）
const ALL_STATUSES = ['pending', 'paid', 'completed', 'expired', 'cancelled', 'failed', 'refunding', 'refunded']
// 仅真正完成付款的订单状态才计入实付金额与净实付（排除 pending / expired / cancelled / failed）
const PAID_ORDER_STATUSES = new Set(['paid', 'completed', 'refunding', 'refunded'])
// 会影响无筛选订单列表汇总结果的字段集合
const SUMMARY_AFFECTING_FIELDS = new Set(['status', 'payAmount', 'paidAmount', 'refundedAmount', 'quotaAmount'])

const MINUTE_ONLY_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?:[zZ]|[+-]\d{2}:\d{2})?$/
const WHOLE_END_SECOND_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:59(?:[zZ]|[+-]\d{2}:\d{2})?$/

const NUMERIC_FIELDS = ['quotaAmount', 'price', 'payAmount', 'feeRate', 'paidAmount', 'refundedAmount']

// 管道单批条数上限（防单次 pipeline 过大）
const PIPELINE_CHUNK = 200
const MAX_EXPORT_ROWS = 5000

const SEARCH_FIELDS = [
  'id',
  'outTradeNo',
  'tradeNo',
  'apiKeyId',
  'apiKeyName',
  'userId',
  'subject',
  'manualCompletedBy',
]

const round2 = (value) => round2Amount(Number(value) || 0)

const createEmptySummary = () => ({
  totalCount: 0,
  totalPayAmount: 0,
  totalPaidAmount: 0,
  totalRefundedAmount: 0,
  netPayAmount: 0,
  totalQuotaAmount: 0,
})

const accumulateSummary = (acc, order) => {
  acc.totalCount += 1
  acc.totalPayAmount += Number(order.payAmount) || 0
  if (PAID_ORDER_STATUSES.has(order.status)) {
    const paidAmount = Number(order.paidAmount)
    const effectivePaid = Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : Number(order.payAmount) || 0
    acc.totalPaidAmount += effectivePaid
  }
  acc.totalRefundedAmount += Number(order.refundedAmount) || 0
  acc.totalQuotaAmount += Number(order.quotaAmount) || 0
}

const finalizeSummary = (acc) => {
  const totalPaidAmount = round2(acc.totalPaidAmount)
  const totalRefundedAmount = round2(acc.totalRefundedAmount)
  return {
    totalCount: acc.totalCount,
    totalPayAmount: round2(acc.totalPayAmount),
    totalPaidAmount,
    totalRefundedAmount,
    netPayAmount: round2(totalPaidAmount - totalRefundedAmount),
    totalQuotaAmount: round2(acc.totalQuotaAmount),
  }
}

const isValidSummaryObject = (value) =>
  Boolean(
    value &&
    typeof value === 'object' &&
    Number.isFinite(value.totalCount) &&
    Number.isFinite(value.totalPayAmount) &&
    Number.isFinite(value.totalPaidAmount) &&
    Number.isFinite(value.totalRefundedAmount) &&
    Number.isFinite(value.netPayAmount) &&
    Number.isFinite(value.totalQuotaAmount),
  )

const parseOrderEndTimestampMs = (raw) => {
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) {
    return Number.NaN
  }
  // 仅分钟精度或整秒 :59（不含小数毫秒）的上界自动补齐至该分钟/秒最后一毫秒，完整包含包含式结束分钟
  if (MINUTE_ONLY_RE.test(raw)) {
    return parsed + 59999
  }
  if (WHOLE_END_SECOND_RE.test(raw)) {
    return parsed + 999
  }
  return parsed
}

export const parseOrderTimeRange = (startTime, endTime) => {
  let startMs = null
  let endMs = null
  if (startTime) {
    const parsed = Date.parse(String(startTime).trim())
    if (!Number.isFinite(parsed)) {
      throw new Error('开始时间格式无效')
    }
    startMs = parsed
  }
  if (endTime) {
    const parsed = parseOrderEndTimestampMs(String(endTime).trim())
    if (!Number.isFinite(parsed)) {
      throw new Error('结束时间格式无效')
    }
    endMs = parsed
  }
  if (startMs !== null && endMs !== null && startMs > endMs) {
    throw new Error('开始时间不能晚于结束时间')
  }
  return {
    minScore: startMs !== null ? startMs : '-inf',
    maxScore: endMs !== null ? endMs : '+inf',
    startMs,
    endMs,
  }
}

const parseTimeRange = parseOrderTimeRange

const matchesOrderFilters = (order, { status, paymentType, searchLower, startMs, endMs }) => {
  if (!order) {
    return false
  }
  if (status && order.status !== status) {
    return false
  }
  if (paymentType && order.paymentType !== paymentType) {
    return false
  }
  if (startMs !== null || endMs !== null) {
    const createdMs = Date.parse(order.createdAt)
    if (!Number.isFinite(createdMs)) {
      return false
    }
    if (startMs !== null && createdMs < startMs) {
      return false
    }
    if (endMs !== null && createdMs > endMs) {
      return false
    }
  }
  if (searchLower) {
    const matched = SEARCH_FIELDS.some((field) => {
      const value = order[field]
      return value !== undefined && value !== null && String(value).toLowerCase().includes(searchLower)
    })
    if (!matched) {
      return false
    }
  }
  return true
}

class OrderRepository {
  constructor() {
    this._inFlightSummaryMutations = 0
    // 按 redis.client 实例隔离在途全量汇总合并，避免测试切换 fake client 时相互干扰
    this._inFlightSummaryReads = new WeakMap()
  }

  _touchesSummaryFields(fields) {
    if (!fields || typeof fields !== 'object') {
      return false
    }
    return Object.keys(fields).some((field) => SUMMARY_AFFECTING_FIELDS.has(field))
  }

  async _bumpSummaryVersion() {
    if (typeof redis.client?.incr === 'function') {
      await redis.client.incr(SUMMARY_VERSION_KEY)
    }
  }

  async invalidateSummaryCache() {
    await this._bumpSummaryVersion()
    if (typeof redis.client?.del === 'function') {
      await redis.client.del(SUMMARY_CACHE_KEY)
    }
  }

  async _readSummaryVersionAndCache() {
    if (typeof redis.client?.get !== 'function') {
      return { version: null, cachedRaw: null }
    }
    if (typeof redis.client?.mget === 'function') {
      const [rawVersion, cachedRaw] = await redis.client.mget(SUMMARY_VERSION_KEY, SUMMARY_CACHE_KEY)
      return {
        version: rawVersion === null || rawVersion === undefined ? '0' : String(rawVersion),
        cachedRaw: cachedRaw ?? null,
      }
    }
    const [rawVersion, cachedRaw] = await Promise.all([
      redis.client.get(SUMMARY_VERSION_KEY),
      redis.client.get(SUMMARY_CACHE_KEY),
    ])
    return {
      version: rawVersion === null || rawVersion === undefined ? '0' : String(rawVersion),
      cachedRaw: cachedRaw ?? null,
    }
  }

  async _readSummaryVersion() {
    if (typeof redis.client?.get !== 'function') {
      return null
    }
    const rawVersion = await redis.client.get(SUMMARY_VERSION_KEY)
    return rawVersion === null || rawVersion === undefined ? '0' : String(rawVersion)
  }

  _parseCachedSummary(cachedRaw, version, total) {
    if (!cachedRaw || version === null) {
      return null
    }
    try {
      const parsed = JSON.parse(cachedRaw)
      if (parsed && parsed.version === version && parsed.total === total && isValidSummaryObject(parsed.summary)) {
        return { ...parsed.summary }
      }
    } catch {
      return null
    }
    return null
  }

  async _writeCachedSummary(version, total, summary) {
    if (version === null || typeof redis.client?.set !== 'function') {
      return
    }
    const payload = JSON.stringify({ version, total, summary })
    await redis.client.set(SUMMARY_CACHE_KEY, payload, 'EX', TTL.paymentOrderSummaryCache)
  }

  _getClientInFlightReads() {
    const { client } = redis
    if (!client || typeof client !== 'object') {
      return null
    }
    let map = this._inFlightSummaryReads.get(client)
    if (!map) {
      map = new Map()
      this._inFlightSummaryReads.set(client, map)
    }
    return map
  }

  async _computeAndCacheAllOrdersSummary(versionBefore, totalBefore) {
    const summary = await this._summarizeAllOrders()
    if (this._inFlightSummaryMutations === 0) {
      const [versionAfter, totalAfter] = await Promise.all([
        this._readSummaryVersion(),
        redis.client.zcard(IDX_CREATED),
      ])
      if (versionAfter === versionBefore && totalAfter === totalBefore) {
        await this._writeCachedSummary(versionAfter, totalAfter, summary)
        return { ...summary }
      }
      // 扫描期间发生数据变更：不写入旧版本缓存，重算一次最新全量汇总返回，避免旧数字混入新结果
      const retryVersion = versionAfter
      const retryTotal = totalAfter
      const latestSummary = retryTotal > 0 ? await this._summarizeAllOrders() : createEmptySummary()
      if (this._inFlightSummaryMutations === 0 && retryTotal > 0) {
        const [finalVersion, finalTotal] = await Promise.all([
          this._readSummaryVersion(),
          redis.client.zcard(IDX_CREATED),
        ])
        if (finalVersion === retryVersion && finalTotal === retryTotal) {
          await this._writeCachedSummary(finalVersion, finalTotal, latestSummary)
        }
      }
      return { ...latestSummary }
    }
    return { ...summary }
  }

  async _getAllOrdersSummary(total, { bypassSummaryCache = false } = {}) {
    if (total <= 0) {
      return createEmptySummary()
    }
    if (bypassSummaryCache || this._inFlightSummaryMutations > 0) {
      return this._summarizeAllOrders()
    }
    const { version: versionBefore, cachedRaw } = await this._readSummaryVersionAndCache()
    if (versionBefore === null) {
      return this._summarizeAllOrders()
    }
    const cached = this._parseCachedSummary(cachedRaw, versionBefore, total)
    if (cached) {
      return cached
    }

    const inFlightMap = this._getClientInFlightReads()
    const inFlightKey = `${versionBefore}:${total}`
    if (inFlightMap?.has(inFlightKey)) {
      const shared = await inFlightMap.get(inFlightKey)
      return { ...shared }
    }

    const computePromise = this._computeAndCacheAllOrdersSummary(versionBefore, total).finally(() => {
      inFlightMap?.delete(inFlightKey)
    })
    inFlightMap?.set(inFlightKey, computePromise)
    return computePromise
  }

  // 全量校验路径：直接按当前全量订单重算汇总，版本稳定时同步刷新版本缓存
  async verifyAllOrdersSummary() {
    const total = await redis.client.zcard(IDX_CREATED)
    if (total <= 0) {
      return createEmptySummary()
    }
    const versionBefore = await this._readSummaryVersion()
    const summary = await this._summarizeAllOrders()
    if (versionBefore !== null && this._inFlightSummaryMutations === 0) {
      const [versionAfter, totalAfter] = await Promise.all([
        this._readSummaryVersion(),
        redis.client.zcard(IDX_CREATED),
      ])
      if (versionAfter === versionBefore && totalAfter === total) {
        await this._writeCachedSummary(versionAfter, totalAfter, summary)
      }
    }
    return summary
  }

  // withConfigSnapshot=false（默认）：剥离 providerConfigSnapshot（含渠道密钥），公开读接口绝不返回。
  // 仅退款/查单链路显式传 true 取原始快照调渠道。
  _deserialize(data, { withConfigSnapshot = false } = {}) {
    if (!data || Object.keys(data).length === 0) {
      return null
    }
    const order = { ...data }
    for (const field of NUMERIC_FIELDS) {
      if (order[field] !== undefined && order[field] !== '') {
        order[field] = parseFloat(order[field])
      }
    }
    // 下单时固化的退款能力快照（Redis hash 存为字符串）。缺省 undefined（旧订单无此字段）由 approveRefund 兜底。
    if (order.refundEnabledSnapshot !== undefined && order.refundEnabledSnapshot !== '') {
      order.refundEnabledSnapshot = order.refundEnabledSnapshot === 'true'
    }
    // 下单时固化的渠道配置快照（含密钥，AES-256-GCM 加密存储并兼容历史明文）。默认剥离避免经公开接口泄露；退款/查单链路显式取用。
    if (withConfigSnapshot) {
      order.providerConfigSnapshot = decryptConfigSnapshot(order.providerConfigSnapshot)
    } else {
      delete order.providerConfigSnapshot
    }
    return order
  }

  _toHash(obj) {
    const hash = {}
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) {
        hash[k] = ''
      } else if (k === 'providerConfigSnapshot') {
        // 渠道配置快照含商户私钥/密钥，使用 AES-256-GCM 加密落盘（带 enc:v1: 前缀）
        hash[k] = encryptConfigSnapshot(v)
      } else {
        hash[k] = String(v)
      }
    }
    return hash
  }

  // 批量 hgetall 反序列化（pipeline，按 PIPELINE_CHUNK 分片）
  async _loadOrdersByIds(ids, { withConfigSnapshot = false } = {}) {
    const orders = []
    for (let i = 0; i < ids.length; i += PIPELINE_CHUNK) {
      const chunk = ids.slice(i, i + PIPELINE_CHUNK)
      const pipeline = redis.client.pipeline()
      for (const id of chunk) {
        pipeline.hgetall(ORDER_KEY(id))
      }
      const results = await pipeline.exec()
      for (const row of results || []) {
        // ioredis: [err, value]
        const data = row && row[1]
        const order = this._deserialize(data, { withConfigSnapshot })
        if (order) {
          orders.push(order)
        }
      }
    }
    return orders
  }

  async save(order) {
    this._inFlightSummaryMutations += 1
    try {
      const createdScore = new Date(order.createdAt).getTime()
      const pipeline = redis.client.pipeline()
      pipeline.hset(ORDER_KEY(order.id), this._toHash(order))
      pipeline.zadd(IDX_CREATED, createdScore, order.id)
      pipeline.zadd(APIKEY_IDX(order.apiKeyId), createdScore, order.id)
      if (order.status) {
        pipeline.zadd(IDX_STATUS(order.status), createdScore, order.id)
      }
      if (order.outTradeNo) {
        pipeline.set(OUTTRADE_KEY(order.outTradeNo), order.id)
      }
      if (order.status === 'pending' && order.expiresAt) {
        pipeline.zadd(IDX_PENDING, new Date(order.expiresAt).getTime(), order.id)
      }
      if (typeof pipeline.incr === 'function') {
        pipeline.incr(SUMMARY_VERSION_KEY)
      }
      await pipeline.exec()
      return order
    } finally {
      this._inFlightSummaryMutations -= 1
    }
  }

  async getById(orderId, { withConfigSnapshot = false } = {}) {
    return this._deserialize(await redis.client.hgetall(ORDER_KEY(orderId)), { withConfigSnapshot })
  }

  async getByOutTradeNo(outTradeNo) {
    const orderId = await redis.client.get(OUTTRADE_KEY(outTradeNo))
    if (!orderId) {
      return null
    }
    return this.getById(orderId)
  }

  // 原子状态转移（含 status/pending 索引）。extraFields 在转移成功时一并落库。
  // 返回 1=成功 / 0=当前状态不匹配 / -1=订单不存在
  async casStatus(orderId, expected, next, extraFields = {}) {
    this._inFlightSummaryMutations += 1
    try {
      const [createdAt, apiKeyId] = await redis.client.hmget(ORDER_KEY(orderId), 'createdAt', 'apiKeyId')
      const createdScore = createdAt ? new Date(createdAt).getTime() : Date.now()
      const updatedAt = new Date().toISOString()
      const keys = [ORDER_KEY(orderId), IDX_STATUS(expected), IDX_STATUS(next), IDX_PENDING, SUMMARY_VERSION_KEY]
      if (next === 'paid' && apiKeyId) {
        const paidDate = redis.getDateStringInTimezone(new Date(extraFields.paidAt ?? updatedAt))
        keys.push(RedisKeys.payment.dailyRecharge(apiKeyId, paidDate))
      }
      const flat = []
      for (const [k, v] of Object.entries(extraFields)) {
        flat.push(k, v === null || v === undefined ? '' : String(v))
      }
      return await redis.client.eval(
        RedisLua.payment.casStatus,
        keys.length,
        ...keys,
        expected,
        next,
        updatedAt,
        String(createdScore),
        orderId,
        apiKeyId ?? '',
        String(TTL.dailyRecharge),
        ...flat,
      )
    } finally {
      this._inFlightSummaryMutations -= 1
    }
  }

  async setFields(orderId, fields) {
    const hash = this._toHash(fields)
    hash.updatedAt = new Date().toISOString()
    if (!this._touchesSummaryFields(fields)) {
      await redis.client.hset(ORDER_KEY(orderId), hash)
      return
    }
    this._inFlightSummaryMutations += 1
    try {
      if (typeof redis.client?.pipeline === 'function') {
        const pipeline = redis.client.pipeline()
        pipeline.hset(ORDER_KEY(orderId), hash)
        if (typeof pipeline.incr === 'function') {
          pipeline.incr(SUMMARY_VERSION_KEY)
        }
        await pipeline.exec()
      } else {
        await redis.client.hset(ORDER_KEY(orderId), hash)
        await this._bumpSummaryVersion()
      }
    } finally {
      this._inFlightSummaryMutations -= 1
    }
  }

  async _findExactOrder(keyword) {
    if (!keyword) {
      return null
    }
    const byOutTradeNo = await this.getByOutTradeNo(keyword)
    if (byOutTradeNo) {
      return byOutTradeNo
    }
    return this.getById(keyword)
  }

  async _summarizeAllOrders() {
    const summaryAcc = createEmptySummary()
    for await (const row of this.iterateOrderFields([
      'status',
      'payAmount',
      'paidAmount',
      'refundedAmount',
      'quotaAmount',
    ])) {
      accumulateSummary(summaryAcc, {
        status: row.status,
        payAmount: parseFloat(row.payAmount || 0),
        paidAmount: parseFloat(row.paidAmount || 0),
        refundedAmount: parseFloat(row.refundedAmount || 0),
        quotaAmount: parseFloat(row.quotaAmount || 0),
      })
    }
    return finalizeSummary(summaryAcc)
  }

  // 管理端列表：无高级筛选时沿用高速索引分页；有高级筛选时支持精确单号直查与时间窗口分片检索
  async listAll({
    offset = 0,
    limit = 20,
    status = '',
    paymentType = '',
    search = '',
    startTime = '',
    endTime = '',
    bypassSummaryCache = false,
  } = {}) {
    const safeOffset = Math.max(0, Number(offset) || 0)
    const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 200)
    const trimmedStatus = String(status || '').trim()
    const trimmedPaymentType = String(paymentType || '').trim()
    const trimmedSearch = String(search || '').trim()
    const trimmedStart = String(startTime || '').trim()
    const trimmedEnd = String(endTime || '').trim()
    const hasAdvancedFilter = Boolean(trimmedPaymentType || trimmedSearch || trimmedStart || trimmedEnd)

    if (!hasAdvancedFilter) {
      if (trimmedStatus) {
        // 空索引但有订单 → 重建
        let indexCard = await redis.client.zcard(IDX_STATUS(trimmedStatus))
        if (indexCard === 0) {
          const allCount = await redis.client.zcard(IDX_CREATED)
          if (allCount > 0) {
            await this.rebuildStatusIndexes()
            indexCard = await redis.client.zcard(IDX_STATUS(trimmedStatus))
          }
        }
        // 单次遍历索引：统计真实匹配数(total)、跳过 safeOffset 个真实匹配后取 safeLimit 条
        // 扫描中禁止 zrem（会左移后续下标导致跳项）；漂移收集后扫完再 heal
        const page = []
        let matchedTotal = 0
        let scanFrom = 0
        const drifts = []
        const summaryAcc = createEmptySummary()
        const BATCH = PIPELINE_CHUNK
        while (scanFrom < indexCard) {
          const ids = await redis.client.zrevrange(IDX_STATUS(trimmedStatus), scanFrom, scanFrom + BATCH - 1)
          if (!ids.length) {
            break
          }
          scanFrom += ids.length
          const loaded = await this._loadOrdersByIds(ids)
          const byId = new Map(loaded.map((order) => [order.id, order]))
          for (const id of ids) {
            const order = byId.get(id)
            if (order && order.status === trimmedStatus) {
              accumulateSummary(summaryAcc, order)
              if (matchedTotal >= safeOffset && page.length < safeLimit) {
                page.push(order)
              }
              matchedTotal += 1
            } else {
              drifts.push({ id, order: order || null })
            }
          }
        }
        for (const drift of drifts) {
          await redis.client.zrem(IDX_STATUS(trimmedStatus), drift.id)
          if (drift.order && drift.order.status && ALL_STATUSES.includes(drift.order.status)) {
            const score = drift.order.createdAt ? new Date(drift.order.createdAt).getTime() : Date.now()
            await redis.client.zadd(IDX_STATUS(drift.order.status), score, drift.id)
          }
        }
        return {
          orders: page,
          total: matchedTotal,
          offset: safeOffset,
          limit: safeLimit,
          summary: finalizeSummary(summaryAcc),
        }
      }
      const total = await redis.client.zcard(IDX_CREATED)
      const ids = await redis.client.zrevrange(IDX_CREATED, safeOffset, safeOffset + safeLimit - 1)
      const orders = await this._loadOrdersByIds(ids)
      const summary = total > 0 ? await this._getAllOrdersSummary(total, { bypassSummaryCache }) : createEmptySummary()
      return { orders, total, offset: safeOffset, limit: safeLimit, summary }
    }

    const { minScore, maxScore, startMs, endMs } = parseTimeRange(trimmedStart, trimmedEnd)
    const filters = {
      status: trimmedStatus,
      paymentType: trimmedPaymentType,
      searchLower: trimmedSearch.toLowerCase(),
      startMs,
      endMs,
    }

    if (trimmedSearch) {
      const exactOrder = await this._findExactOrder(trimmedSearch)
      if (exactOrder) {
        if (matchesOrderFilters(exactOrder, filters)) {
          const summaryAcc = createEmptySummary()
          accumulateSummary(summaryAcc, exactOrder)
          return {
            orders: safeOffset === 0 ? [exactOrder] : [],
            total: 1,
            offset: safeOffset,
            limit: safeLimit,
            summary: finalizeSummary(summaryAcc),
          }
        }
        return {
          orders: [],
          total: 0,
          offset: safeOffset,
          limit: safeLimit,
          summary: createEmptySummary(),
        }
      }
    }

    const page = []
    let matchedTotal = 0
    const summaryAcc = createEmptySummary()
    let scanOffset = 0
    let hasMore = true
    while (hasMore) {
      const ids = await redis.client.zrevrangebyscore(
        IDX_CREATED,
        maxScore,
        minScore,
        'LIMIT',
        scanOffset,
        PIPELINE_CHUNK,
      )
      if (!ids.length) {
        break
      }
      scanOffset += ids.length
      const loaded = await this._loadOrdersByIds(ids)
      for (const order of loaded) {
        if (!matchesOrderFilters(order, filters)) {
          continue
        }
        accumulateSummary(summaryAcc, order)
        if (matchedTotal >= safeOffset && page.length < safeLimit) {
          page.push(order)
        }
        matchedTotal += 1
      }
      if (ids.length < PIPELINE_CHUNK) {
        hasMore = false
      }
    }

    return {
      orders: page,
      total: matchedTotal,
      offset: safeOffset,
      limit: safeLimit,
      summary: finalizeSummary(summaryAcc),
    }
  }

  // 有界对账导出：按筛选条件最多导出 maxRows（默认 5000）条，自动剥离 providerConfigSnapshot
  async listForExport(
    { status = '', paymentType = '', search = '', startTime = '', endTime = '' } = {},
    { maxRows = MAX_EXPORT_ROWS } = {},
  ) {
    const safeMaxRows = Math.min(Math.max(1, Number(maxRows) || MAX_EXPORT_ROWS), MAX_EXPORT_ROWS)
    const trimmedStatus = String(status || '').trim()
    const trimmedPaymentType = String(paymentType || '').trim()
    const trimmedSearch = String(search || '').trim()
    const trimmedStart = String(startTime || '').trim()
    const trimmedEnd = String(endTime || '').trim()
    const { minScore, maxScore, startMs, endMs } = parseTimeRange(trimmedStart, trimmedEnd)
    const filters = {
      status: trimmedStatus,
      paymentType: trimmedPaymentType,
      searchLower: trimmedSearch.toLowerCase(),
      startMs,
      endMs,
    }

    if (trimmedSearch) {
      const exactOrder = await this._findExactOrder(trimmedSearch)
      if (exactOrder) {
        return {
          orders: matchesOrderFilters(exactOrder, filters) ? [exactOrder] : [],
          truncated: false,
          maxRows: safeMaxRows,
        }
      }
    }

    const orders = []
    let truncated = false
    let scanOffset = 0
    let hasMore = true
    while (hasMore) {
      const ids = await redis.client.zrevrangebyscore(
        IDX_CREATED,
        maxScore,
        minScore,
        'LIMIT',
        scanOffset,
        PIPELINE_CHUNK,
      )
      if (!ids.length) {
        break
      }
      scanOffset += ids.length
      const loaded = await this._loadOrdersByIds(ids)
      for (const order of loaded) {
        if (!matchesOrderFilters(order, filters)) {
          continue
        }
        if (orders.length >= safeMaxRows) {
          truncated = true
          break
        }
        orders.push(order)
      }
      if (truncated || ids.length < PIPELINE_CHUNK) {
        hasMore = false
      }
    }

    return { orders, truncated, maxRows: safeMaxRows }
  }

  // 看板/导出：按创建倒序分片遍历，只取指定 hash 字段（pipeline hmget），不一次装全量对象
  async *iterateOrderFields(fields, { batchSize = PIPELINE_CHUNK } = {}) {
    const total = await redis.client.zcard(IDX_CREATED)
    for (let start = 0; start < total; start += batchSize) {
      const ids = await redis.client.zrevrange(IDX_CREATED, start, start + batchSize - 1)
      if (!ids.length) {
        break
      }
      const pipeline = redis.client.pipeline()
      for (const id of ids) {
        pipeline.hmget(ORDER_KEY(id), ...fields)
      }
      const results = await pipeline.exec()
      for (let i = 0; i < ids.length; i++) {
        const row = results[i]
        const values = row && row[1]
        if (!values) {
          continue
        }
        const obj = { id: ids[i] }
        for (let f = 0; f < fields.length; f++) {
          obj[fields[f]] = values[f]
        }
        yield obj
      }
    }
  }

  // 自愈：按 created 索引重建全部 status 二级索引（升级后首次 list 或运维手动触发）
  async rebuildStatusIndexes() {
    // 先清空
    const delPipe = redis.client.pipeline()
    for (const status of ALL_STATUSES) {
      delPipe.del(IDX_STATUS(status))
    }
    await delPipe.exec()
    const total = await redis.client.zcard(IDX_CREATED)
    for (let start = 0; start < total; start += PIPELINE_CHUNK) {
      const ids = await redis.client.zrevrange(IDX_CREATED, start, start + PIPELINE_CHUNK - 1)
      if (!ids.length) {
        break
      }
      const pipeline = redis.client.pipeline()
      for (const id of ids) {
        pipeline.hmget(ORDER_KEY(id), 'status', 'createdAt')
      }
      const results = await pipeline.exec()
      const write = redis.client.pipeline()
      for (let i = 0; i < ids.length; i++) {
        const values = results[i] && results[i][1]
        if (!values) {
          continue
        }
        const [status, createdAt] = values
        if (!status || !ALL_STATUSES.includes(status)) {
          continue
        }
        const score = createdAt ? new Date(createdAt).getTime() : Date.now()
        write.zadd(IDX_STATUS(status), score, ids[i])
      }
      await write.exec()
    }
    return total
  }

  // 已超时的 pending 订单 id（score=expiresAt <= nowMs）
  async scanExpiredPending(nowMs, limit = 200) {
    return redis.client.zrangebyscore(IDX_PENDING, '-inf', nowMs, 'LIMIT', 0, limit)
  }

  // 扫某状态索引：轮询游标 + 升序(zrange=最老优先)，防「只扫最新 N 条饿死旧卡单」
  // 回绕时只取 [0, cursor) 且 cap 到 card，保证本批 ID 唯一（safeLimit>card 时直接返回全集一次）
  async scanStatusIndex(status, limit = 100) {
    if (!ALL_STATUSES.includes(status)) {
      return []
    }
    const idx = IDX_STATUS(status)
    const card = await redis.client.zcard(idx)
    if (card === 0) {
      return []
    }
    // 单批最多 card 个唯一成员，避免 wrap 越过 cursor 重复取
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500, card))
    const cursorKey = RedisKeys.payment.scanCursor(status)
    let cursor = parseInt((await redis.client.get(cursorKey)) || '0', 10)
    if (!Number.isFinite(cursor) || cursor < 0) {
      cursor = 0
    }
    cursor = cursor % card

    // 全集一 tick 扫完：直接全量返回（fulfill 幂等）；游标 +1 避免长期钉死同一起点
    if (safeLimit >= card) {
      const all = await redis.client.zrange(idx, 0, -1)
      await redis.client.set(cursorKey, String((cursor + 1) % card), 'EX', 86400)
      return all
    }

    // 从 cursor 取一段；不足则只回绕 [0, cursor)，绝不越过 cursor 造成重复
    let ids = await redis.client.zrange(idx, cursor, cursor + safeLimit - 1)
    if (ids.length < safeLimit && cursor > 0) {
      const need = safeLimit - ids.length
      // 最多取 cursor 个（下标 0..cursor-1）
      const wrapCount = Math.min(need, cursor)
      if (wrapCount > 0) {
        const wrap = await redis.client.zrange(idx, 0, wrapCount - 1)
        ids = ids.concat(wrap)
      }
    }
    const next = (cursor + Math.max(ids.length, 1)) % card
    await redis.client.set(cursorKey, String(next), 'EX', 86400)
    return ids
  }

  // 查单失败时推迟再扫：把 pending score 推到 futureMs，避免队头阻塞后续过期单
  async reschedulePending(orderId, futureMs) {
    await redis.client.zadd(IDX_PENDING, futureMs, orderId)
  }

  // 从 pending 过期索引摘掉（非 pending 残留 / 幽灵成员）
  async removeFromPendingIndex(orderId) {
    await redis.client.zrem(IDX_PENDING, orderId)
  }

  // 统计某 provider 实例仍被「在途」订单引用的数量。
  // [配置快照化后] 退款不再回查实例 config：下单时已把渠道 config/密钥快照进订单（providerConfigSnapshot），
  // _executeChannelRefund 读订单快照调渠道。故「completed 订单退款依赖实例」的耦合已解除。
  // includeCompleted=true（删除守卫用）：含 completed —— 物理删除不可逆，且【存量无快照旧订单】退款仍回退读实例，
  // 删实例会让这类旧订单永久无法退款，保守保留。
  // includeCompleted=false（更新守卫用）：仅 pending/paid/refunding（短期在途，验签/查单仍依赖实例当前 config）。
  // 不含 completed —— 快照化后 completed 订单退款自包含，改密钥/配置/下线旧商户号不再被 completed 单冻结。
  // 终态：expired/cancelled/failed/refunded 一律不计。分片 pipeline 扫 created 索引。
  async countActiveByProviderInstance(instanceId, { includeCompleted = true } = {}) {
    if (!instanceId) {
      return 0
    }
    const activeStatuses = new Set(['pending', 'paid', 'refunding'])
    if (includeCompleted) {
      activeStatuses.add('completed')
    }
    let count = 0
    for await (const row of this.iterateOrderFields(['status', 'providerInstanceId'])) {
      if (row.providerInstanceId === instanceId && activeStatuses.has(row.status)) {
        count += 1
      }
    }
    return count
  }

  // 按 API Key 列订单（充值订单归集到 key，对应「持有 apiKey 即可查/操作」）
  async listByApiKey(apiKeyId, { offset = 0, limit = 20 } = {}) {
    const safeOffset = Math.max(0, Number(offset) || 0)
    const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 100)
    const ids = await redis.client.zrevrange(APIKEY_IDX(apiKeyId), safeOffset, safeOffset + safeLimit - 1)
    const orders = await this._loadOrdersByIds(ids)
    const total = await redis.client.zcard(APIKEY_IDX(apiKeyId))
    return { orders, total, offset: safeOffset, limit: safeLimit }
  }

  // 待支付订单统计：count=全部 pending（供 maxPendingOrders，不限日期）；
  // pendingPayAmountSum=仅 sumDate 当天创建的 pending 金额合计（供 dailyLimit，避免昨天遗留的 pending 占用今天日限额）。
  // sumDate 省略则金额不按日期过滤（全部 pending 计入）。
  async pendingStats(apiKeyId, sumDate) {
    const ids = await redis.client.zrevrange(APIKEY_IDX(apiKeyId), 0, -1)
    let count = 0
    let pendingPayAmountSum = 0
    // 分片 pipeline 读 status/payAmount/createdAt
    for (let i = 0; i < ids.length; i += PIPELINE_CHUNK) {
      const chunk = ids.slice(i, i + PIPELINE_CHUNK)
      const pipeline = redis.client.pipeline()
      for (const id of chunk) {
        pipeline.hmget(ORDER_KEY(id), 'status', 'payAmount', 'createdAt')
      }
      const results = await pipeline.exec()
      for (const row of results || []) {
        const values = row && row[1]
        if (!values) {
          continue
        }
        const [status, payAmount, createdAt] = values
        if (status === 'pending') {
          count += 1
          if (!sumDate || (createdAt && redis.getDateStringInTimezone(new Date(createdAt)) === sumDate)) {
            pendingPayAmountSum += parseFloat(payAmount || 0)
          }
        }
      }
    }
    return { count, pendingPayAmountSum }
  }

  // 导出用：全量订单 id（倒序）
  async listAllIds() {
    return redis.client.zrevrange(IDX_CREATED, 0, -1)
  }
}

export const orderRepository = new OrderRepository()

// 支付审计日志：仅追加，记录订单关键动作（创建/支付/退款/补单）。审计失败不影响主流程。
// [人工决策-2026-08-11 09:33:17] Redis 硬化：审计与订单同属支付证据，key 不设 TTL（条数仍 LTRIM 有界）。
const AUDIT_KEY = (orderId) => RedisKeys.payment.audit(orderId)
const AUDIT_MAX = LIMITS.paymentAudit

class PaymentAudit {
  async record(orderId, action, detail = {}, operator = 'system') {
    try {
      const entry = JSON.stringify({ action, detail, operator, at: new Date().toISOString() })
      await redis.client.rpush(AUDIT_KEY(orderId), entry)
      await redis.client.ltrim(AUDIT_KEY(orderId), -AUDIT_MAX, -1)
    } catch (error) {
      logger.error(`[payment] audit record failed order=${orderId} action=${action}:`, error)
    }
  }

  async list(orderId) {
    const items = await redis.client.lrange(AUDIT_KEY(orderId), 0, -1)
    return items
      .map((item) => {
        try {
          return JSON.parse(item)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  }
}

export const paymentAudit = new PaymentAudit()
