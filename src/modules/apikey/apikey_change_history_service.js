import crypto from 'node:crypto'

import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL, LIMITS } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { runMarker } from '../../infra/migration_runner.js'
import { logger } from '../../common/logger.js'
import { badRequest, forbidden, notFound, tooManyRequests } from '../../common/http_result.js'
import { getApiKeyStatus, isApiKeyDeleted } from './apikey_status.js'
import { computeApiKeyCandidateHashes, looksLikeApiKeySecret, resolveApiKeyBySecret } from './apikey_lookup.js'

export const CHANGE_HISTORY_MIGRATION_ID = 'apikey_change_history_global_v1'

export const QUOTA_CHANGE_ACTIONS = Object.freeze([
  'add_cost_limit',
  'deduct_cost_limit',
  'update_cost_limit',
  'quota_card_redeem',
  'quota_card_revoke',
  'prepaid_credit',
  'prepaid_refund',
  'prepaid_manual_credit',
  'prepaid_manual_debit',
])

export const NON_QUOTA_CHANGE_ACTIONS = Object.freeze(['extend_expiry', 'update_expiry', 'enable', 'disable'])

export const ALL_CHANGE_HISTORY_ACTIONS = Object.freeze([...QUOTA_CHANGE_ACTIONS, ...NON_QUOTA_CHANGE_ACTIONS])

export const VALID_CHANGE_HISTORY_SOURCES = Object.freeze([
  'quick_adjust',
  'edit_key',
  'batch_edit',
  'quota_card',
  'payment_order',
  'expiration',
  'self_renewal',
  'system',
])

const QUOTA_ACTION_SET = new Set(QUOTA_CHANGE_ACTIONS)
const ALL_ACTION_SET = new Set(ALL_CHANGE_HISTORY_ACTIONS)
const VALID_SOURCE_SET = new Set(VALID_CHANGE_HISTORY_SOURCES)
const VALID_DIRECTIONS = new Set(['increase', 'decrease', 'change'])
const COST_LIMIT_FIELDS = ['totalCostLimit', 'dailyCostLimit', 'weeklyOpusCostLimit']
const HMGET_BATCH_SIZE = 500
const ORDER_BACKFILL_BATCH_SIZE = 500
const RETENTION_MS = TTL.apiKeyChangeHistory * 1000

const round6 = (value) => Math.round(value * 1e6) / 1e6

const toFiniteNumber = (value) => {
  if (value === null || value === undefined || value === '') {
    return null
  }
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

const inferSourceFromAction = (action) => {
  if (
    action === 'add_cost_limit' ||
    action === 'extend_expiry' ||
    action === 'prepaid_manual_credit' ||
    action === 'prepaid_manual_debit'
  ) {
    return 'quick_adjust'
  }
  if (action === 'quota_card_redeem' || action === 'quota_card_revoke') {
    return 'quota_card'
  }
  if (action === 'prepaid_credit' || action === 'prepaid_refund') {
    return 'payment_order'
  }
  if (action === 'update_cost_limit' || action === 'update_expiry') {
    return 'edit_key'
  }
  return 'system'
}

const resolveOwnerName = (snapshot) => {
  if (!snapshot || typeof snapshot !== 'object') {
    return ''
  }
  if (snapshot.ownerName) {
    return String(snapshot.ownerName)
  }
  if (snapshot.userUsername) {
    return String(snapshot.userUsername)
  }
  if (snapshot.createdBy) {
    return String(snapshot.createdBy)
  }
  return ''
}

export const classifyChangeHistoryRecord = (record) => {
  const action = record?.action || ''
  const isQuotaChange = QUOTA_ACTION_SET.has(action)
  if (!isQuotaChange) {
    return { isQuotaChange: false, direction: 'neutral', netAmount: null }
  }

  const deltaAmount = toFiniteNumber(record?.delta?.amount)

  if (
    action === 'add_cost_limit' ||
    action === 'quota_card_redeem' ||
    action === 'prepaid_credit' ||
    action === 'prepaid_manual_credit'
  ) {
    if (deltaAmount !== null && deltaAmount !== 0) {
      return {
        isQuotaChange: true,
        direction: deltaAmount > 0 ? 'increase' : 'decrease',
        netAmount: round6(deltaAmount),
      }
    }
    return { isQuotaChange: true, direction: 'change', netAmount: null }
  }

  if (
    action === 'deduct_cost_limit' ||
    action === 'quota_card_revoke' ||
    action === 'prepaid_refund' ||
    action === 'prepaid_manual_debit'
  ) {
    if (deltaAmount !== null && deltaAmount !== 0) {
      const signed = deltaAmount > 0 ? -deltaAmount : deltaAmount
      return {
        isQuotaChange: true,
        direction: 'decrease',
        netAmount: round6(signed),
      }
    }
    return { isQuotaChange: true, direction: 'change', netAmount: null }
  }

  if (action === 'update_cost_limit') {
    const prevTotal = toFiniteNumber(record?.before?.totalCostLimit)
    const nextTotal = toFiniteNumber(record?.after?.totalCostLimit)
    if (prevTotal !== null && nextTotal !== null && prevTotal !== nextTotal) {
      if (prevTotal > 0 && nextTotal > 0) {
        const diff = round6(nextTotal - prevTotal)
        return {
          isQuotaChange: true,
          direction: diff > 0 ? 'increase' : 'decrease',
          netAmount: diff,
        }
      }
      // 0 代表无限制，0 与正数之间的切换属于限额策略变更，不计入美元增减总额
      return { isQuotaChange: true, direction: 'change', netAmount: null }
    }

    const changedFields = COST_LIMIT_FIELDS.filter((field) => {
      const prev = toFiniteNumber(record?.before?.[field])
      const next = toFiniteNumber(record?.after?.[field])
      return prev !== null && next !== null && prev !== next
    })
    if (changedFields.length === 1) {
      const [field] = changedFields
      const prev = toFiniteNumber(record?.before?.[field])
      const next = toFiniteNumber(record?.after?.[field])
      if (prev > 0 && next > 0) {
        return {
          isQuotaChange: true,
          direction: next > prev ? 'increase' : 'decrease',
          netAmount: null,
        }
      }
    }
    return { isQuotaChange: true, direction: 'change', netAmount: null }
  }

  return { isQuotaChange: true, direction: 'change', netAmount: null }
}

const normalizeRecord = (raw, fallbackKeyId = '') => {
  if (!raw || typeof raw !== 'object' || !raw.time) {
    return null
  }
  const keyId = String(raw.keyId || fallbackKeyId || '')
  const action = String(raw.action || '')
  const record = {
    id: String(raw.id || ''),
    time: String(raw.time),
    keyId,
    keyName: String(raw.keyName || ''),
    ownerId: String(raw.ownerId || ''),
    ownerName: String(raw.ownerName || ''),
    action,
    source: String(raw.source || inferSourceFromAction(action)),
    operator: String(raw.operator || 'system'),
    operatorType: String(raw.operatorType || 'system'),
    before: raw.before && typeof raw.before === 'object' ? raw.before : null,
    after: raw.after && typeof raw.after === 'object' ? raw.after : null,
    delta: raw.delta && typeof raw.delta === 'object' ? raw.delta : null,
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : null,
  }
  return {
    ...record,
    ...classifyChangeHistoryRecord(record),
  }
}

const parseRecordJson = (rawJson, fallbackKeyId = '') => {
  if (!rawJson || typeof rawJson !== 'string') {
    return null
  }
  try {
    return normalizeRecord(JSON.parse(rawJson), fallbackKeyId)
  } catch {
    return null
  }
}

const writeGlobalEntry = async (client, record, { onlyIfAbsent = false, nowMs = Date.now() } = {}) => {
  const scoreMs = Date.parse(record.time)
  const safeScore = Number.isFinite(scoreMs) ? scoreMs : nowMs
  const minScoreMs = Math.max(0, Math.floor(nowMs - RETENTION_MS))
  const payload = JSON.stringify(record)
  return client.eval(
    RedisLua.apiKey.appendChangeHistoryGlobal,
    2,
    RedisKeys.apiKey.changeHistoryIndex,
    RedisKeys.apiKey.changeHistoryItems,
    record.id,
    String(safeScore),
    payload,
    String(LIMITS.apiKeyChangeHistoryAll),
    String(TTL.apiKeyChangeHistory),
    onlyIfAbsent ? '1' : '0',
    String(minScoreMs),
  )
}

export const createChangeHistoryRecord = (keyId, entry) => {
  const snapshot = entry.keySnapshot ?? {}
  const timeMs = entry.time ? Date.parse(entry.time) : Date.now()
  if (!Number.isFinite(timeMs)) {
    throw badRequest('变更记录时间无效')
  }
  const action = String(entry.action ?? '')
  return {
    id: entry.id ?? crypto.randomUUID(),
    time: new Date(timeMs).toISOString(),
    timeMs,
    keyId: String(keyId),
    keyName: String(entry.keyName ?? snapshot.name ?? ''),
    ownerId: String(entry.ownerId ?? snapshot.userId ?? ''),
    ownerName: String(entry.ownerName ?? resolveOwnerName(snapshot)),
    action,
    source: entry.source ?? inferSourceFromAction(action),
    operator: entry.operator ?? 'system',
    operatorType: entry.operatorType ?? 'system',
    before: entry.before ?? null,
    after: entry.after ?? null,
    delta: entry.delta ?? null,
    meta: entry.meta ?? null,
  }
}

export const changeHistoryWriteArgs = (record, nowMs = Date.now()) => [
  JSON.stringify(record),
  String(nowMs),
  String(TTL.apiKeyChangeHistory),
  String(LIMITS.apiKeyChangeHistory),
  String(LIMITS.apiKeyChangeHistoryAll),
  new Date(nowMs - RETENTION_MS).toISOString(),
]

export const appendChangeHistory = async (keyId, entry) => {
  try {
    const snapshot = entry.keySnapshot ?? (await redis.getApiKey(keyId))
    const record = createChangeHistoryRecord(keyId, { ...entry, keySnapshot: snapshot })
    await redis
      .getClientSafe()
      .eval(
        RedisLua.apiKey.appendChangeHistory,
        3,
        RedisKeys.apiKey.changeHistory(keyId),
        RedisKeys.apiKey.changeHistoryIndex,
        RedisKeys.apiKey.changeHistoryItems,
        ...changeHistoryWriteArgs(record),
      )
    return record
  } catch (error) {
    logger.warn(`Failed to append change history for ${keyId} (${entry?.action ?? 'unknown'}):`, error)
    return null
  }
}

const batchFetchRevokedMap = async (client, ids) => {
  const map = new Map()
  const validIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))]
  if (validIds.length === 0 || typeof client.hmget !== 'function') {
    return map
  }
  for (let i = 0; i < validIds.length; i += HMGET_BATCH_SIZE) {
    const chunk = validIds.slice(i, i + HMGET_BATCH_SIZE)
    const values = await client.hmget(RedisKeys.apiKey.changeHistoryRevoked, ...chunk)
    if (!Array.isArray(values)) {
      continue
    }
    for (let j = 0; j < chunk.length; j++) {
      if (values[j]) {
        map.set(chunk[j], String(values[j]))
      }
    }
  }
  return map
}

const attachRevokedInfo = async (client, items) => {
  if (!items.length) {
    return items
  }
  const revokedMap = await batchFetchRevokedMap(
    client,
    items.map((item) => item.id),
  )
  return items.map((item) => {
    const revokedByEntryId = revokedMap.get(item.id) || null
    return {
      ...item,
      revokedByEntryId,
      isRevoked: Boolean(revokedByEntryId),
    }
  })
}

export const getKeyChangeHistory = async (keyId, { page = 1, pageSize = 20, scope = 'all', action = '' } = {}) => {
  const client = redis.getClientSafe()
  const redisKey = RedisKeys.apiKey.changeHistory(keyId)
  const safePage = Math.max(1, Math.floor(Number(page) || 1))
  const safePageSize = Math.min(100, Math.max(1, Math.floor(Number(pageSize) || 20)))

  if (scope !== 'all' && scope !== 'quota') {
    throw badRequest('scope 参数仅支持 all 或 quota')
  }
  if (action && !ALL_ACTION_SET.has(action)) {
    throw badRequest('无效的变更类型筛选')
  }

  // 单 Key 最多 LIMITS.apiKeyChangeHistory(200) 条，按需全量读取并在内存筛选
  const retentionFloor = Date.now() - RETENTION_MS
  const list = await client.lrange(redisKey, 0, LIMITS.apiKeyChangeHistory - 1)
  const filtered = list
    .map((raw) => parseRecordJson(raw, keyId))
    .filter((item) => {
      if (!item || Date.parse(item.time) < retentionFloor) {
        return false
      }
      if (scope === 'quota' && !item.isQuotaChange) {
        return false
      }
      if (action && item.action !== action) {
        return false
      }
      return true
    })

  const total = filtered.length
  const start = (safePage - 1) * safePageSize
  const items = await attachRevokedInfo(client, filtered.slice(start, start + safePageSize))
  return {
    items,
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / safePageSize),
    },
  }
}

const batchHmgetItems = async (client, ids) => {
  if (!ids.length) {
    return []
  }
  const results = []
  for (let i = 0; i < ids.length; i += HMGET_BATCH_SIZE) {
    const chunk = ids.slice(i, i + HMGET_BATCH_SIZE)
    const values = await client.hmget(RedisKeys.apiKey.changeHistoryItems, ...chunk)
    for (const value of values) {
      results.push(value)
    }
  }
  return results
}

const assertPipelineResults = (rows, context) => {
  if (!Array.isArray(rows)) {
    throw new Error(`Redis pipeline ${context} returned empty result`)
  }
  for (const row of rows) {
    const [err] = row || []
    if (err) {
      throw err instanceof Error ? err : new Error(String(err))
    }
  }
  return rows
}

const fetchOrderIdsInWindow = async (client, indexKey) => {
  const ids = []
  let offset = 0
  while (true) {
    const batch = await client.zrevrangebyscore(indexKey, '+inf', '-inf', 'LIMIT', offset, ORDER_BACKFILL_BATCH_SIZE)
    if (!Array.isArray(batch) || batch.length === 0) {
      break
    }
    ids.push(...batch)
    if (batch.length < ORDER_BACKFILL_BATCH_SIZE) {
      break
    }
    offset += batch.length
  }
  return ids
}

const batchFetchCurrentKeyNames = async (client, keyIds, { strict = false } = {}) => {
  const map = new Map()
  if (!keyIds.length) {
    return map
  }
  for (let i = 0; i < keyIds.length; i += HMGET_BATCH_SIZE) {
    const chunk = keyIds.slice(i, i + HMGET_BATCH_SIZE)
    const pipeline = client.pipeline()
    for (const keyId of chunk) {
      pipeline.hmget(RedisKeys.apiKey.byId(keyId), 'name', 'userUsername', 'createdBy')
    }
    const rawRows = await pipeline.exec()
    const rows = strict ? assertPipelineResults(rawRows, 'batchFetchCurrentKeyNames') : rawRows
    if (!rows) {
      continue
    }
    for (let j = 0; j < chunk.length; j++) {
      const [err, values] = rows[j] || []
      if (err || !values) {
        continue
      }
      const [name, userUsername, createdBy] = values
      if (name || userUsername || createdBy) {
        map.set(chunk[j], {
          name: name || '',
          ownerName: userUsername || createdBy || '',
        })
      }
    }
  }
  return map
}

const scanKeysByPattern = async (client, pattern) => {
  const found = []
  const seen = new Set()
  let cursor = '0'
  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200)
    cursor = nextCursor
    for (const key of keys) {
      if (!seen.has(key)) {
        seen.add(key)
        found.push(key)
      }
    }
  } while (cursor !== '0')
  return found
}

const collectBackfillRecords = async (redisInstance, client, cutoffMs) => {
  const candidates = []
  const prefix = RedisKeys.apiKey.changeHistory('')

  // 1. 存量单 Key 变更流水 apikey:change_history:<keyId>
  const perKeyHistoryKeys = await scanKeysByPattern(client, RedisKeys.apiKey.changeHistoryPattern)
  const keyIdsFromHistory = perKeyHistoryKeys.map((k) => k.slice(prefix.length)).filter(Boolean)
  const keyInfoMap = await batchFetchCurrentKeyNames(client, keyIdsFromHistory, { strict: true })

  for (let i = 0; i < keyIdsFromHistory.length; i += 100) {
    const chunkIds = keyIdsFromHistory.slice(i, i + 100)
    const pipeline = client.pipeline()
    for (const keyId of chunkIds) {
      pipeline.lrange(RedisKeys.apiKey.changeHistory(keyId), 0, -1)
    }
    const lists = assertPipelineResults(await pipeline.exec(), 'backfill per-key change history')
    for (let j = 0; j < chunkIds.length; j++) {
      const [, entries] = lists[j] || []
      if (!Array.isArray(entries)) {
        continue
      }
      const keyId = chunkIds[j]
      const keyInfo = keyInfoMap.get(keyId)
      for (let idx = 0; idx < entries.length; idx++) {
        let parsed
        try {
          parsed = JSON.parse(entries[idx])
        } catch {
          continue
        }
        if (!parsed || !parsed.time) {
          continue
        }
        const scoreMs = Date.parse(parsed.time)
        if (!Number.isFinite(scoreMs) || scoreMs < cutoffMs) {
          continue
        }
        const action = String(parsed.action || '')
        const id = parsed.id || `legacy:${keyId}:${parsed.time}:${idx}`
        candidates.push({
          scoreMs,
          record: {
            id,
            time: parsed.time,
            keyId,
            keyName: String(parsed.keyName || keyInfo?.name || ''),
            ownerId: String(parsed.ownerId || ''),
            ownerName: String(parsed.ownerName || keyInfo?.ownerName || ''),
            action,
            source: String(parsed.source || inferSourceFromAction(action)),
            operator: String(parsed.operator || 'system'),
            operatorType: String(parsed.operatorType || 'system'),
            before: parsed.before || null,
            after: parsed.after || null,
            delta: parsed.delta || null,
            meta: parsed.meta || null,
          },
        })
      }
    }
  }

  // 2. 存量额度卡核销 / 撤销记录
  const redemptionIds = await client.smembers(RedisKeys.redemption.all)
  if (redemptionIds.length > 0) {
    for (let i = 0; i < redemptionIds.length; i += 200) {
      const chunk = redemptionIds.slice(i, i + 200)
      const pipeline = client.pipeline()
      for (const id of chunk) {
        pipeline.hgetall(RedisKeys.redemption.byId(id))
      }
      const rows = assertPipelineResults(await pipeline.exec(), 'backfill redemption records')
      for (const row of rows) {
        const [, data] = row || []
        if (!data || !data.id || !data.apiKeyId) {
          continue
        }
        const quotaAdded = toFiniteNumber(data.quotaAdded) || 0
        const beforeLimit = toFiniteNumber(data.beforeLimit) || 0
        const afterLimit = toFiniteNumber(data.afterLimit) ?? round6(beforeLimit + quotaAdded)
        if (quotaAdded > 0 && data.timestamp) {
          const scoreMs = Date.parse(data.timestamp)
          if (Number.isFinite(scoreMs) && scoreMs >= cutoffMs) {
            candidates.push({
              scoreMs,
              record: {
                id: `redemption:${data.id}:redeem`,
                time: data.timestamp,
                keyId: data.apiKeyId,
                keyName: data.apiKeyName || '',
                ownerId: data.userId || '',
                ownerName: data.username || '',
                action: 'quota_card_redeem',
                source: 'quota_card',
                operator: data.username || data.userId || '用户',
                operatorType: data.userId ? 'user' : 'system',
                before: { totalCostLimit: beforeLimit },
                after: { totalCostLimit: afterLimit },
                delta: { amount: quotaAdded },
                meta: {
                  cardId: data.cardId || '',
                  cardCode: data.cardCode || '',
                  cardType: data.cardType || '',
                  redemptionId: data.id,
                },
              },
            })
          }
        }
        const actualDeducted = toFiniteNumber(data.actualDeducted) || 0
        if (data.status === 'revoked' && actualDeducted > 0) {
          const revokeTime = data.revokedAt || data.timestamp
          const scoreMs = Date.parse(revokeTime)
          if (Number.isFinite(scoreMs) && scoreMs >= cutoffMs) {
            candidates.push({
              scoreMs,
              record: {
                id: `redemption:${data.id}:revoke`,
                time: revokeTime,
                keyId: data.apiKeyId,
                keyName: data.apiKeyName || '',
                ownerId: data.userId || '',
                ownerName: data.username || '',
                action: 'quota_card_revoke',
                source: 'quota_card',
                operator: data.revokedBy || 'admin',
                operatorType: 'admin',
                before: null,
                after: null,
                delta: { amount: -actualDeducted },
                meta: {
                  cardId: data.cardId || '',
                  cardCode: data.cardCode || '',
                  cardType: data.cardType || '',
                  redemptionId: data.id,
                  reason: data.revokeReason || '',
                },
              },
            })
          }
        }
      }
    }
  }

  // 3. 存量已完成 / 已退款预付费充值订单（分页扫完近 180 天内全部记录，不再硬截断 1000 笔）
  const [completedIds, refundedIds] = await Promise.all([
    fetchOrderIdsInWindow(client, RedisKeys.payment.orderIdxStatus('completed')),
    fetchOrderIdsInWindow(client, RedisKeys.payment.orderIdxStatus('refunded')),
  ])
  const orderIds = [...new Set([...completedIds, ...refundedIds])]
  for (let i = 0; i < orderIds.length; i += 200) {
    const chunk = orderIds.slice(i, i + 200)
    const pipeline = client.pipeline()
    for (const orderId of chunk) {
      pipeline.hgetall(RedisKeys.payment.order(orderId))
    }
    const rows = assertPipelineResults(await pipeline.exec(), 'backfill payment orders')
    for (const row of rows) {
      const [, order] = row || []
      if (!order || !order.id || !order.apiKeyId) {
        continue
      }
      const quotaAmount = toFiniteNumber(order.quotaAmount) || 0
      const creditTime = order.completedAt || order.paidAt || order.createdAt
      if (quotaAmount > 0 && creditTime) {
        const scoreMs = Date.parse(creditTime)
        if (Number.isFinite(scoreMs) && scoreMs >= cutoffMs) {
          candidates.push({
            scoreMs,
            record: {
              id: `payment:${order.id}:credit`,
              time: creditTime,
              keyId: order.apiKeyId,
              keyName: order.apiKeyName || '',
              ownerId: order.userId || '',
              ownerName: '',
              action: 'prepaid_credit',
              source: 'payment_order',
              operator: order.manualCompletedBy || order.userId || '用户',
              operatorType: order.manualCompletedBy ? 'admin' : order.userId ? 'user' : 'system',
              before: null,
              after: null,
              delta: { amount: quotaAmount },
              meta: {
                orderId: order.id,
                outTradeNo: order.outTradeNo || '',
                paymentType: order.paymentType || '',
                payAmount: toFiniteNumber(order.payAmount) || 0,
              },
            },
          })
        }
      }

      if (order.status === 'refunded') {
        const reversedQuota = toFiniteNumber(order.reversedQuota) || quotaAmount
        const refundTime = order.refundedAt || order.updatedAt || creditTime
        if (reversedQuota > 0 && refundTime) {
          const scoreMs = Date.parse(refundTime)
          if (Number.isFinite(scoreMs) && scoreMs >= cutoffMs) {
            candidates.push({
              scoreMs,
              record: {
                id: `payment:${order.id}:refund`,
                time: refundTime,
                keyId: order.apiKeyId,
                keyName: order.apiKeyName || '',
                ownerId: order.userId || '',
                ownerName: '',
                action: 'prepaid_refund',
                source: 'payment_order',
                operator: 'admin',
                operatorType: 'admin',
                before: null,
                after: null,
                delta: { amount: -reversedQuota },
                meta: {
                  orderId: order.id,
                  outTradeNo: order.outTradeNo || '',
                  refundAmount: toFiniteNumber(order.refundedAmount) || 0,
                },
              },
            })
          }
        }
      }
    }
  }

  return candidates
}

// 幂等可重入的一次性存量回填（注册在 migration_registry.js，失败抛错供下次重试）
export const backfillGlobalChangeHistory = async (redisInstance = redis) => {
  const client = redisInstance.getClientSafe()
  const nowMs = Date.now()
  const cutoffMs = Math.max(0, nowMs - RETENTION_MS)
  const candidates = await collectBackfillRecords(redisInstance, client, cutoffMs)
  if (candidates.length === 0) {
    return { imported: 0 }
  }

  // 按 id 去重后只保留最新的 LIMITS.apiKeyChangeHistoryAll 条，按时间升序写入
  const deduped = new Map()
  for (const candidate of candidates) {
    if (!deduped.has(candidate.record.id)) {
      deduped.set(candidate.record.id, candidate)
    }
  }
  const ordered = [...deduped.values()].sort((a, b) => a.scoreMs - b.scoreMs).slice(-LIMITS.apiKeyChangeHistoryAll)

  let imported = 0
  for (const item of ordered) {
    const written = await writeGlobalEntry(client, item.record, { onlyIfAbsent: true, nowMs })
    if (Number(written) === 1) {
      imported += 1
    }
  }

  logger.info(`[change-history] global index backfill finished: imported=${imported}, scanned=${ordered.length}`)
  return { imported }
}

let pendingMigration = null
const ensureGlobalIndexReady = async () => {
  if (!pendingMigration) {
    pendingMigration = runMarker(redis, CHANGE_HISTORY_MIGRATION_ID).finally(() => {
      pendingMigration = null
    })
  }
  await pendingMigration
}

const matchesSearchKeyword = (item, lowerSearch, currentInfoMap) => {
  const currentInfo = currentInfoMap?.get(item.keyId)
  const fields = [
    item.keyName,
    item.keyId,
    item.ownerName,
    item.ownerId,
    item.operator,
    item.meta?.cardCode,
    item.meta?.outTradeNo,
    item.meta?.orderId,
    item.meta?.redemptionId,
    item.meta?.reason,
    currentInfo?.name,
    currentInfo?.ownerName,
  ]
  return fields.some((value) => value && String(value).toLowerCase().includes(lowerSearch))
}

const buildCurrentKeySummary = (apiKey, nowMs) => {
  if (!apiKey) {
    return { exists: false, isDeleted: true }
  }
  const deleted = isApiKeyDeleted(apiKey)
  return {
    exists: true,
    id: apiKey.id,
    name: apiKey.name || '',
    isDeleted: deleted,
    isActive: apiKey.isActive === true || apiKey.isActive === 'true',
    status: deleted ? 'deleted' : getApiKeyStatus(apiKey, nowMs),
    billingMode: apiKey.billingMode || 'postpaid',
    totalCostLimit: toFiniteNumber(apiKey.totalCostLimit) || 0,
    dailyCostLimit: toFiniteNumber(apiKey.dailyCostLimit) || 0,
    weeklyOpusCostLimit: toFiniteNumber(apiKey.weeklyOpusCostLimit) || 0,
    expiresAt: apiKey.expiresAt || '',
    ownerName: apiKey.userUsername || (apiKey.createdBy === 'admin' ? 'Admin' : apiKey.createdBy || ''),
  }
}

export const queryGlobalChangeHistory = async (params = {}) => {
  const {
    page = 1,
    pageSize = 20,
    scope = 'quota',
    action = '',
    source = '',
    direction = '',
    keyId = '',
    operator = '',
    search = '',
    startTime = '',
    endTime = '',
    sortOrder = 'desc',
  } = params

  const pageNum = Number(page)
  const pageSizeNum = Number(pageSize)
  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw badRequest('page 参数必须为正整数')
  }
  if (!Number.isInteger(pageSizeNum) || pageSizeNum < 1 || pageSizeNum > 100) {
    throw badRequest('pageSize 参数必须在 1 到 100 之间')
  }
  if (scope !== 'quota' && scope !== 'all') {
    throw badRequest('scope 参数仅支持 quota 或 all')
  }
  if (action && !ALL_ACTION_SET.has(action)) {
    throw badRequest('无效的变更类型筛选')
  }
  if (source && !VALID_SOURCE_SET.has(source)) {
    throw badRequest('无效的来源筛选')
  }
  if (direction && !VALID_DIRECTIONS.has(direction)) {
    throw badRequest('无效的变动方向筛选')
  }
  if (sortOrder !== 'desc' && sortOrder !== 'asc') {
    throw badRequest('sortOrder 仅支持 desc 或 asc')
  }

  const queryNowMs = Date.now()
  const retentionFloorMs = Math.max(0, queryNowMs - RETENTION_MS)
  let requestedStartMs = null
  let requestedEndMs = null
  if (startTime) {
    const startMs = Date.parse(startTime)
    if (!Number.isFinite(startMs)) {
      throw badRequest('startTime 格式无效')
    }
    requestedStartMs = startMs
  }
  if (endTime) {
    const endMs = Date.parse(endTime)
    if (!Number.isFinite(endMs)) {
      throw badRequest('endTime 格式无效')
    }
    requestedEndMs = endMs
  }
  if (requestedStartMs !== null && requestedEndMs !== null && requestedStartMs > requestedEndMs) {
    throw badRequest('开始时间不能晚于结束时间')
  }
  const minScore = Math.max(requestedStartMs ?? 0, retentionFloorMs)
  const maxScore = requestedEndMs !== null ? requestedEndMs : '+inf'

  await ensureGlobalIndexReady()

  const trimmedSearch = typeof search === 'string' ? search.trim() : ''
  const trimmedKeyId = typeof keyId === 'string' ? keyId.trim() : ''
  const trimmedOperator = typeof operator === 'string' ? operator.trim().toLowerCase() : ''

  // 若搜索框输入了完整 API Key 秘钥，优先按哈希反查（支持当前 Key 和已更换的历史旧 Key）
  let matchedKey = null
  let effectiveKeyId = trimmedKeyId
  if (trimmedSearch && !effectiveKeyId && looksLikeApiKeySecret(trimmedSearch)) {
    const resolved = await resolveApiKeyBySecret(trimmedSearch, { scanDeletedFallback: true })
    if (!resolved?.keyId) {
      return {
        items: [],
        pagination: { page: pageNum, pageSize: pageSizeNum, total: 0, totalPages: 0 },
        summary: {
          totalCount: 0,
          quotaEventCount: 0,
          increaseCount: 0,
          decreaseCount: 0,
          otherCount: 0,
          totalIncreased: 0,
          totalDecreased: 0,
          affectedKeyCount: 0,
        },
        matchedKey: { found: false },
      }
    }
    effectiveKeyId = resolved.keyId
    const [matchedKeyData] = await redis.batchGetApiKeys([resolved.keyId])
    matchedKey = {
      found: true,
      keyId: resolved.keyId,
      keyName: matchedKeyData?.name || '',
      matchedBy: resolved.matchedBy,
      isDeleted: matchedKeyData ? isApiKeyDeleted(matchedKeyData) : true,
    }
  }

  const client = redis.getClientSafe()
  const indexKey = RedisKeys.apiKey.changeHistoryIndex
  const ids =
    typeof maxScore === 'number' && minScore > maxScore
      ? []
      : sortOrder === 'asc'
        ? await client.zrangebyscore(indexKey, minScore, maxScore)
        : await client.zrevrangebyscore(indexKey, maxScore, minScore)

  const rawValues = await batchHmgetItems(client, ids)
  const parsedRecords = rawValues.map((raw) => parseRecordJson(raw)).filter(Boolean)

  // 文本搜索同时匹配历史快照与当前 Key 名称，确保改名后的 Key 也能用新名查到
  const needTextSearch = Boolean(trimmedSearch) && !matchedKey?.found
  let currentInfoForSearch = null
  if (needTextSearch && parsedRecords.length > 0) {
    const uniqueKeyIds = [...new Set(parsedRecords.map((item) => item.keyId).filter(Boolean))]
    currentInfoForSearch = await batchFetchCurrentKeyNames(client, uniqueKeyIds)
  }

  const lowerSearch = trimmedSearch.toLowerCase()
  const filtered = []
  let quotaEventCount = 0
  let increaseCount = 0
  let decreaseCount = 0
  let otherCount = 0
  let totalIncreased = 0
  let totalDecreased = 0
  const affectedKeys = new Set()

  for (const item of parsedRecords) {
    if (scope === 'quota' && !item.isQuotaChange) {
      continue
    }
    if (action && item.action !== action) {
      continue
    }
    if (source && item.source !== source) {
      continue
    }
    if (direction && item.direction !== direction) {
      continue
    }
    if (effectiveKeyId && item.keyId !== effectiveKeyId) {
      continue
    }
    if (trimmedOperator && !item.operator.toLowerCase().includes(trimmedOperator)) {
      continue
    }
    if (needTextSearch && !matchesSearchKeyword(item, lowerSearch, currentInfoForSearch)) {
      continue
    }

    filtered.push(item)
    if (item.keyId) {
      affectedKeys.add(item.keyId)
    }
    if (item.isQuotaChange) {
      quotaEventCount += 1
      if (item.direction === 'increase') {
        increaseCount += 1
        if (item.netAmount !== null && item.netAmount > 0) {
          totalIncreased += item.netAmount
        }
      } else if (item.direction === 'decrease') {
        decreaseCount += 1
        if (item.netAmount !== null && item.netAmount < 0) {
          totalDecreased += Math.abs(item.netAmount)
        }
      } else {
        otherCount += 1
      }
    }
  }

  const total = filtered.length
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSizeNum)
  const start = (pageNum - 1) * pageSizeNum
  const pageItems = filtered.slice(start, start + pageSizeNum)

  // 名称与状态补全：只按当前分页结果的去重 keyId 批量读取
  const pageKeyIds = [...new Set(pageItems.map((item) => item.keyId).filter(Boolean))]
  const [currentKeys, revokedMap] = await Promise.all([
    pageKeyIds.length > 0 ? redis.batchGetApiKeys(pageKeyIds) : [],
    batchFetchRevokedMap(
      client,
      pageItems.map((item) => item.id),
    ),
  ])
  const currentKeyMap = new Map(currentKeys.map((item) => [item.id, item]))
  const nowMs = Date.now()

  const enrichedItems = pageItems.map((item) => {
    const revokedByEntryId = revokedMap.get(item.id) || null
    return {
      ...item,
      revokedByEntryId,
      isRevoked: Boolean(revokedByEntryId),
      currentKey: buildCurrentKeySummary(currentKeyMap.get(item.keyId), nowMs),
    }
  })

  return {
    items: enrichedItems,
    pagination: {
      page: pageNum,
      pageSize: pageSizeNum,
      total,
      totalPages,
    },
    summary: {
      totalCount: total,
      quotaEventCount,
      increaseCount,
      decreaseCount,
      otherCount,
      totalIncreased: round6(totalIncreased),
      totalDecreased: round6(totalDecreased),
      affectedKeyCount: affectedKeys.size,
    },
    matchedKey,
  }
}

export const revokeQuickAddEntry = async (
  entryId,
  { operator = 'admin', operatorType = 'admin', reason = '', deductFn } = {},
) => {
  if (typeof entryId !== 'string' || !entryId.trim()) {
    throw badRequest('缺少变更记录 ID')
  }
  const normalizedEntryId = entryId.trim()
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    throw badRequest('撤回原因必须为字符串')
  }
  const trimmedReason = typeof reason === 'string' ? reason.trim() : ''
  if (trimmedReason.length > 200) {
    throw badRequest('撤回原因不能超过 200 个字符')
  }

  const client = redis.getClientSafe()
  const rawEntry = await client.hget(RedisKeys.apiKey.changeHistoryItems, normalizedEntryId)
  if (!rawEntry) {
    throw notFound('变更记录不存在或已过期')
  }
  const entry = parseRecordJson(rawEntry)
  if (entry && Date.parse(entry.time) < Date.now() - RETENTION_MS) {
    throw notFound('变更记录已过保留期')
  }
  const requestedAmount = toFiniteNumber(entry?.delta?.amount)
  if (!entry || entry.action !== 'add_cost_limit' || !(requestedAmount > 0) || !entry.keyId) {
    throw badRequest('仅支持撤回正向快捷增额记录')
  }

  const runDeduct =
    deductFn ??
    (async (targetKeyId, amount, options) => {
      const { apiKeyService } = await import('./apikey_service.js')
      return apiKeyService.deductTotalCostLimit(targetKeyId, amount, options)
    })
  const result = await runDeduct(entry.keyId, requestedAmount, {
    historyId: `revoke:${normalizedEntryId}`,
    revokedEntryId: normalizedEntryId,
    recordHistory: true,
    operator,
    operatorType,
    source: 'quick_adjust',
    rejectDeleted: true,
    rejectUnlimited: true,
    rejectZeroDeduct: true,
    meta: { revokedEntryId: normalizedEntryId, reason: trimmedReason || '撤回误加额度' },
  })
  return { ...result, entryId: normalizedEntryId, keyId: entry.keyId, requestedAmount }
}

const mapCustomerQuotaCategory = (action) => {
  switch (action) {
    case 'add_cost_limit':
    case 'deduct_cost_limit':
    case 'update_cost_limit':
      return 'adjust'
    case 'quota_card_redeem':
      return 'card_redeem'
    case 'quota_card_revoke':
      return 'card_revoke'
    case 'prepaid_credit':
      return 'recharge'
    case 'prepaid_refund':
      return 'refund'
    case 'prepaid_manual_credit':
    case 'prepaid_manual_debit':
      return 'balance_adjust'
    default:
      return 'adjust'
  }
}

const maskCardCode = (raw) => {
  if (typeof raw !== 'string') {
    return ''
  }
  const code = raw.trim()
  if (!code) {
    return ''
  }
  if (code.length <= 4) {
    return '****'
  }
  if (code.length <= 8) {
    return `****${code.slice(-4)}`
  }
  return `${code.slice(0, 4)}****${code.slice(-4)}`
}

const toCustomerQuotaRow = (item) => ({
  id: item.id,
  time: item.time,
  category: mapCustomerQuotaCategory(item.action),
  direction: item.direction,
  deltaAmount:
    item.netAmount !== null && item.netAmount !== undefined
      ? round6(item.netAmount)
      : toFiniteNumber(item.delta?.amount),
  beforeTotalCostLimit: toFiniteNumber(item.before?.totalCostLimit),
  afterTotalCostLimit: toFiniteNumber(item.after?.totalCostLimit),
  beforeBalance: toFiniteNumber(item.before?.balance),
  afterBalance: toFiniteNumber(item.after?.balance),
  cardCodeMasked:
    item.action === 'quota_card_redeem' || item.action === 'quota_card_revoke' ? maskCardCode(item.meta?.cardCode) : '',
})

// DEC_20261205_163302 客户自助端展示该 Key 全部额度变动，脱敏隐藏管理员名、内部来源与内部备注
export const queryCustomerQuotaHistory = async ({ apiKey, ip, page = 1, pageSize = 20, sortOrder = 'desc' } = {}) => {
  const client = redis.getClientSafe()
  if (ip) {
    const attempts = await client.eval(
      RedisLua.apiKeyRotationRate,
      1,
      RedisKeys.apiKeyHistory.readRate(ip),
      TTL.apiKeyHistoryReadRate,
    )
    if (Number(attempts) > LIMITS.apiKeyHistoryReadAttempts) {
      throw tooManyRequests('请求过于频繁，请稍后重试')
    }
  }

  const pageNum = Number(page)
  const pageSizeNum = Number(pageSize)
  if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > 100000) {
    throw badRequest('分页参数无效')
  }
  if (!Number.isInteger(pageSizeNum) || pageSizeNum < 1 || pageSizeNum > LIMITS.apiKeyHistoryPage) {
    throw badRequest('分页参数无效')
  }
  if (sortOrder !== 'desc' && sortOrder !== 'asc') {
    throw badRequest('排序参数无效')
  }
  if (typeof apiKey !== 'string' || apiKey.length < 10 || apiKey.length > 512) {
    throw badRequest('请输入当前 API Key')
  }

  const candidateHashes = computeApiKeyCandidateHashes(apiKey)
  let current = null
  let matchedHash = ''
  for (const hash of candidateHashes) {
    const found = await redis.findApiKeyByHash(hash)
    if (found?.id) {
      current = found
      matchedHash = hash
      break
    }
  }

  // 只读额度变动流水：允许自然过期（未删除、未手动禁用）的 Key 自查历史
  const authorized = (key) =>
    Boolean(
      key?.id &&
      !isApiKeyDeleted(key) &&
      key.apiKey === matchedHash &&
      (key.isActive === 'true' || key.isActive === true),
    )

  if (!authorized(current)) {
    throw forbidden('Key 不存在或无权查看')
  }

  const customerRetentionFloorMs = Math.max(0, Date.now() - RETENTION_MS)
  const perKeyList = await client.lrange(RedisKeys.apiKey.changeHistory(current.id), 0, -1)
  const byId = new Map()
  const fallbackNoId = []
  for (const raw of perKeyList) {
    const record = parseRecordJson(raw, current.id)
    const recordMs = Date.parse(record?.time || '')
    if (!record || !record.isQuotaChange || (Number.isFinite(recordMs) && recordMs < customerRetentionFloorMs)) {
      continue
    }
    if (record.id) {
      if (!byId.has(record.id)) {
        byId.set(record.id, record)
      }
    } else {
      fallbackNoId.push(record)
    }
  }

  // 兼顾全局回填的旧存量记录（如早期额度卡核销、预付费订单记录），同样按 180 天保留期下限过滤
  if (typeof client.zrevrangebyscore === 'function' && typeof client.hmget === 'function') {
    try {
      await ensureGlobalIndexReady()
      const globalIds = await client.zrevrangebyscore(
        RedisKeys.apiKey.changeHistoryIndex,
        '+inf',
        customerRetentionFloorMs,
      )
      if (Array.isArray(globalIds) && globalIds.length > 0) {
        const rawValues = await batchHmgetItems(client, globalIds)
        for (const raw of rawValues) {
          const record = parseRecordJson(raw)
          if (!record || record.keyId !== current.id || !record.isQuotaChange) {
            continue
          }
          if (record.id) {
            if (!byId.has(record.id)) {
              byId.set(record.id, record)
            }
          } else {
            fallbackNoId.push(record)
          }
        }
      }
    } catch (error) {
      logger.warn(`[customer-quota-history] global backfill lookup fallback for ${current.id}:`, error)
    }
  }

  // 查询后复验 Key 未在查询窗口内被换掉、禁用或删除
  if (!authorized(await redis.getApiKey(current.id))) {
    throw forbidden('Key 不存在或无权查看')
  }

  const merged = [...byId.values(), ...fallbackNoId]
  merged.sort((a, b) => {
    const aMs = Date.parse(a.time) || 0
    const bMs = Date.parse(b.time) || 0
    return sortOrder === 'asc' ? aMs - bMs : bMs - aMs
  })

  const total = merged.length
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSizeNum)
  const start = (pageNum - 1) * pageSizeNum
  const pageItems = merged.slice(start, start + pageSizeNum)

  return {
    rows: pageItems.map(toCustomerQuotaRow),
    total,
    pagination: {
      page: pageNum,
      pageSize: pageSizeNum,
      total,
      totalPages,
    },
  }
}
