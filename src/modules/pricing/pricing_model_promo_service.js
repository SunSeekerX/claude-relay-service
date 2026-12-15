import { createRequire } from 'node:module'
import { logger } from '../../common/logger.js'
import { RedisKeys, LIMITS, TTL } from '../../infra/redis_key.js'
import { cleanModelName } from './pricing_model_pricing_convert.js'

const require = createRequire(import.meta.url)
let _redis = null
const getRedis = () => {
  if (!_redis) {
    _redis = require('../../infra/redis.js').redis
  }
  return _redis
}

export const MODEL_PROMO_MODE_MULTIPLIER = 'multiplier'
export const MODEL_PROMO_APPLY_USER_ONLY = 'user_only'
export const MODEL_PROMO_APPLY_BASE = 'base'
export const MIN_PROMO_FACTOR = 0.0001

const PROMO_TIER_ORDER = ['standard', 'priority', 'ultrafast', 'flex']
const VALID_PROMO_TIERS = new Set(PROMO_TIER_ORDER)
const MAX_LABEL_LENGTH = 80
export const PROMO_SNAPSHOT = Symbol('modelPromoSnapshot')
const NO_DISCOUNT = Object.freeze({ baseFactor: 1, userFactor: 1 })
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

export const normalizePromoServiceTier = (serviceTier) => {
  const tier = typeof serviceTier === 'string' ? serviceTier.trim().toLowerCase() : ''
  if (tier === 'ultrafast') {
    return 'ultrafast'
  }
  if (tier === 'priority' || tier === 'fast') {
    return 'priority'
  }
  if (tier === 'flex') {
    return 'flex'
  }
  return 'standard'
}

export const matchesPromoServiceTier = (promo, serviceTier = null) => {
  if (!promo || typeof promo !== 'object') {
    return false
  }
  if (!Array.isArray(promo.tiers) || promo.tiers.length === 0) {
    return true
  }
  return promo.tiers.includes(normalizePromoServiceTier(serviceTier))
}

const parseIsoTimeStrict = (raw, fieldLabel) => {
  if (raw === null || raw === undefined || raw === '') {
    return null
  }
  if (typeof raw !== 'string') {
    throw new Error(`${fieldLabel}必须为 ISO-8601 字符串`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed) ? trimmed : `${trimmed.replace(' ', 'T')}+08:00`
  const ms = Date.parse(normalized)
  if (!Number.isFinite(ms)) {
    throw new Error(`${fieldLabel}格式无效: ${trimmed}`)
  }
  return new Date(ms).toISOString()
}

const parseFactorStrict = (raw) => {
  if (raw === null || raw === undefined || raw === '') {
    return ''
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error('折扣倍率必须为有效数值')
  }
  const text = String(raw).trim()
  if (!text || text.length > 32 || !NUMBER_RE.test(text)) {
    throw new Error('折扣倍率必须为有效数值')
  }
  const num = Number(text)
  if (!Number.isFinite(num) || num < MIN_PROMO_FACTOR || num > 1) {
    throw new Error('折扣倍率需在 0.0001 到 1 之间（例如 0.68 表示 6.8 折）')
  }
  const fixed = Number(num.toFixed(6))
  if (!Number.isFinite(fixed) || fixed < MIN_PROMO_FACTOR || fixed > 1) {
    throw new Error('折扣倍率需在 0.0001 到 1 之间（例如 0.68 表示 6.8 折）')
  }
  return String(fixed)
}

export const sanitizeModelPromo = (raw) => {
  if (raw === null || raw === undefined) {
    return null
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('限时优惠配置必须为对象')
  }

  if (typeof raw.enabled !== 'boolean') {
    throw new Error('enabled 必须为布尔值')
  }
  const { enabled } = raw

  const mode =
    typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim().toLowerCase() : MODEL_PROMO_MODE_MULTIPLIER
  if (mode !== MODEL_PROMO_MODE_MULTIPLIER) {
    throw new Error('优惠模式仅支持 multiplier')
  }

  const applyTo =
    typeof raw.applyTo === 'string' && raw.applyTo.trim()
      ? raw.applyTo.trim().toLowerCase()
      : MODEL_PROMO_APPLY_USER_ONLY
  if (applyTo !== MODEL_PROMO_APPLY_USER_ONLY && applyTo !== MODEL_PROMO_APPLY_BASE) {
    throw new Error('作用口径仅支持 user_only 或 base')
  }

  let showToClient = true
  if (raw.showToClient !== undefined && raw.showToClient !== null) {
    if (typeof raw.showToClient !== 'boolean') {
      throw new Error('showToClient 必须为布尔值')
    }
    ;({ showToClient } = raw)
  }

  let label = ''
  if (raw.label !== undefined && raw.label !== null) {
    if (typeof raw.label !== 'string') {
      throw new Error('活动标签必须为字符串')
    }
    label = raw.label.trim()
    if ([...label].length > MAX_LABEL_LENGTH) {
      throw new Error(`活动标签长度不能超过 ${MAX_LABEL_LENGTH} 字符`)
    }
  }

  const startAt = parseIsoTimeStrict(raw.startAt, '开始时间')
  const endAt = parseIsoTimeStrict(raw.endAt, '结束时间')
  if (startAt && endAt && Date.parse(endAt) <= Date.parse(startAt)) {
    throw new Error('结束时间必须晚于开始时间')
  }

  let tiers = []
  if (raw.tiers !== undefined && raw.tiers !== null) {
    if (!Array.isArray(raw.tiers)) {
      throw new Error('tiers 必须为字符串数组')
    }
    const seen = new Set()
    for (const item of raw.tiers) {
      if (typeof item !== 'string') {
        throw new Error('tiers 元素必须为字符串')
      }
      const norm = item.trim().toLowerCase()
      if (!VALID_PROMO_TIERS.has(norm)) {
        throw new Error(`不支持的优惠档位: ${item}`)
      }
      seen.add(norm)
    }
    tiers = PROMO_TIER_ORDER.filter((tier) => seen.has(tier))
    if (tiers.length === PROMO_TIER_ORDER.length) {
      tiers = []
    }
  }

  const factor = parseFactorStrict(raw.factor)
  if (enabled && !factor) {
    throw new Error('启用折扣倍率时必须填写折扣倍率')
  }

  if (!enabled && !factor && !startAt && !endAt && !label) {
    return null
  }

  const out = {
    enabled,
    mode,
    applyTo,
    showToClient,
  }
  if (factor) {
    out.factor = factor
  }
  if (tiers.length > 0) {
    out.tiers = tiers
  }
  if (startAt) {
    out.startAt = startAt
  }
  if (endAt) {
    out.endAt = endAt
  }
  if (label) {
    out.label = label
  }
  return out
}

export const parseModelPromo = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  try {
    return sanitizeModelPromo(raw)
  } catch {
    return null
  }
}

export const isModelPromoActiveAt = (promo, at = Date.now()) => {
  if (!promo || typeof promo !== 'object' || promo.enabled !== true) {
    return false
  }
  const factor = Number(promo.factor)
  if (!Number.isFinite(factor) || factor < MIN_PROMO_FACTOR || factor > 1) {
    return false
  }
  const nowMs = typeof at === 'number' && Number.isFinite(at) ? at : Date.now()
  if (promo.startAt) {
    const startMs = Date.parse(promo.startAt)
    if (!Number.isFinite(startMs) || nowMs < startMs) {
      return false
    }
  }
  if (promo.endAt) {
    const endMs = Date.parse(promo.endAt)
    if (!Number.isFinite(endMs) || nowMs >= endMs) {
      return false
    }
  }
  return true
}

export const serializeModelPromoForClient = (raw) => {
  const parsed = parseModelPromo(raw)
  if (!parsed || !parsed.enabled || !parsed.showToClient) {
    return null
  }
  const out = {
    enabled: true,
    mode: parsed.mode,
    factor: parsed.factor,
    applyTo: parsed.applyTo,
    showToClient: true,
  }
  if (Array.isArray(parsed.tiers) && parsed.tiers.length > 0) {
    out.tiers = [...parsed.tiers]
  }
  if (parsed.startAt) {
    out.startAt = parsed.startAt
  }
  if (parsed.endAt) {
    out.endAt = parsed.endAt
  }
  if (parsed.label) {
    out.label = parsed.label
  }
  return out
}

export class ModelPromoService {
  constructor({ redisProvider = getRedis } = {}) {
    this._getRedis = redisProvider
    this.promos = new Map()
    this.cacheExpiry = 0
    this.loadedFromRedis = false
    this.revision = 0
    this.refreshing = null
    this.subscribed = false
    this.subRedis = null
    this._hasIndependentModel = null
  }

  setIndependentModelChecker(fn) {
    this._hasIndependentModel = typeof fn === 'function' ? fn : null
  }

  _getConnectedClient() {
    try {
      const redisWrapper = this._getRedis?.()
      if (!redisWrapper) {
        return null
      }
      if ('isConnected' in redisWrapper && !redisWrapper.isConnected) {
        return null
      }
      const client = 'client' in redisWrapper ? redisWrapper.client : redisWrapper.getClient?.()
      if (!client) {
        return null
      }
      if (typeof client.status === 'string' && client.status !== 'ready' && client.status !== 'connect') {
        return null
      }
      return client
    } catch {
      return null
    }
  }

  async initialize() {
    this._subscribePubSub()
    await this.loadPromos()
  }

  loadPromos() {
    this.revision++
    this.cacheExpiry = 0
    return this._refreshInBackground()
  }

  async _loadCurrentRevision() {
    try {
      const client = this._getRedis().getClient()
      if (!client) {
        logger.warn('Redis 未连接，跳过模型限时优惠加载')
        return
      }
      this._subscribePubSub()
      for (;;) {
        const { revision } = this
        const stored = await client.hgetall(RedisKeys.modelPromos)
        if (revision !== this.revision) {
          continue
        }
        const next = new Map()
        for (const [modelName, raw] of Object.entries(stored ?? {})) {
          try {
            const parsed = parseModelPromo(JSON.parse(raw))
            if (parsed) {
              next.set(modelName, parsed)
            }
          } catch (error) {
            logger.warn(`模型限时优惠解析失败，跳过 model=${modelName}`, error)
          }
        }
        this.promos = next
        this.loadedFromRedis = true
        this.cacheExpiry = Date.now() + TTL.modelPromoCache * 1000
        break
      }
    } catch (error) {
      logger.error('载入模型限时优惠失败:', error)
      console.error(error)
    }
  }

  async ensureFresh() {
    const client = this._getConnectedClient()
    if (!client) {
      return
    }
    this._subscribePubSub()
    if (!this.loadedFromRedis || Date.now() >= this.cacheExpiry) {
      await this._refreshInBackground()
    }
  }

  _ensureFreshSync() {
    const client = this._getConnectedClient()
    if (!client) {
      return
    }
    this._subscribePubSub()
    if (!this.loadedFromRedis || Date.now() >= this.cacheExpiry) {
      void this._refreshInBackground()
    }
  }

  _refreshInBackground() {
    if (this.refreshing) {
      return this.refreshing
    }
    this.refreshing = this._loadCurrentRevision().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  _subscribePubSub() {
    if (this.subscribed) {
      return
    }
    try {
      const client = this._getConnectedClient()
      if (!client || typeof client.duplicate !== 'function') {
        return
      }
      const sub = client.duplicate()
      if (!sub || typeof sub.subscribe !== 'function' || typeof sub.on !== 'function') {
        return
      }
      this.subRedis = sub
      this.subRedis.on('error', (error) => logger.error('[ModelPromo] pub/sub error:', error))
      this.subRedis.subscribe(RedisKeys.modelPromosChangedChannel, (error) => {
        if (error) {
          logger.error('[ModelPromo] pub/sub subscribe failed:', error)
        }
      })
      this.subRedis.on('message', (channel, payload) => {
        if (channel !== RedisKeys.modelPromosChangedChannel) {
          return
        }
        try {
          const { action, model, promo } = JSON.parse(payload)
          if (typeof model === 'string' && (action === 'remove' || (action === 'set' && promo))) {
            this._replacePromo(model, action === 'set' ? sanitizeModelPromo(promo) : null)
          }
        } catch (error) {
          logger.warn('[ModelPromo] invalid change notice', error)
        }
        void this.loadPromos()
      })
      this.subscribed = true
    } catch (error) {
      logger.error('[ModelPromo] pub/sub setup failed:', error)
    }
  }

  _replacePromo(name, record) {
    this.revision++
    const next = new Map(this.promos)
    if (record) {
      next.set(name, record)
    } else {
      next.delete(name)
    }
    this.promos = next
  }

  async _publishChanged(action, model, promo = null) {
    try {
      const client = this._getConnectedClient()
      if (!client || typeof client.publish !== 'function') {
        return
      }
      await client.publish(RedisKeys.modelPromosChangedChannel, JSON.stringify({ action, model, promo }))
    } catch (error) {
      logger.warn('[ModelPromo] publish changed failed')
      console.error(error)
    }
  }

  cleanup() {
    if (this.subRedis) {
      try {
        if (typeof this.subRedis.unsubscribe === 'function') {
          void this.subRedis.unsubscribe(RedisKeys.modelPromosChangedChannel).catch?.(() => {})
        }
        if (typeof this.subRedis.disconnect === 'function') {
          this.subRedis.disconnect()
        }
      } catch {
        // ignore cleanup error
      }
      this.subRedis = null
    }
    this.subscribed = false
  }

  // DEC_20261215_165314 请求开始时锁定优惠，手动调整只影响之后的新请求。
  capture(at = Date.now()) {
    this._ensureFreshSync()
    return { at, promos: this.promos }
  }

  getPromo(modelName, snapshot) {
    if (typeof modelName !== 'string') {
      return null
    }
    const trimmed = modelName.trim()
    if (!trimmed) {
      return null
    }
    const promos = snapshot?.promos ?? this.capture().promos
    const exact = promos.get(trimmed)
    if (exact) {
      return exact
    }
    // 仅允许同模型长上下文 [1m] 派生后缀复用该模型自身优惠（若 [1m] 自身不是独立定价模型）；
    // 严禁对 vendor/gpt-6.3-astra 或区域前缀做 basename 匹配，防止误伤独立定价模型。
    if (/\[1m\]$/i.test(trimmed)) {
      if (this._hasIndependentModel?.(trimmed)) {
        return null
      }
      const without1m = trimmed.replace(/\[1m\]$/i, '').trim()
      if (without1m && without1m !== trimmed && promos.has(without1m)) {
        return promos.get(without1m)
      }
    }
    return null
  }

  resolveDiscount(modelName, serviceTier, at, snapshot) {
    const promo = this.getPromo(modelName, snapshot)
    if (!isModelPromoActiveAt(promo, snapshot?.at ?? at) || !matchesPromoServiceTier(promo, serviceTier)) {
      return NO_DISCOUNT
    }
    const factor = Number(promo.factor)
    return promo.applyTo === MODEL_PROMO_APPLY_BASE
      ? { baseFactor: factor, userFactor: 1 }
      : { baseFactor: 1, userFactor: factor }
  }

  listPromos() {
    this._ensureFreshSync()
    return [...this.promos.entries()]
      .map(([model, promo]) => ({ model, ...promo }))
      .sort((a, b) => a.model.localeCompare(b.model))
  }

  async setPromo(rawModelName, promoInput) {
    const name = cleanModelName(rawModelName)
    if (!name) {
      throw new Error('模型名称不能为空')
    }
    const sanitized = sanitizeModelPromo(promoInput)
    const client = this._getRedis().getClientSafe()
    this._subscribePubSub()
    if (!sanitized) {
      await this.removePromo(name)
      return null
    }
    if (this.loadedFromRedis === false) {
      await this.loadPromos()
    }
    if (!this.promos.has(name) && this.promos.size + 1 > LIMITS.modelPromos) {
      throw new Error(`超过模型限时优惠数量上限 ${LIMITS.modelPromos}`)
    }
    const record = {
      ...sanitized,
      updatedAt: new Date().toISOString(),
    }
    await client.hset(RedisKeys.modelPromos, name, JSON.stringify(record))
    this._replacePromo(name, record)
    await this._publishChanged('set', name, record)
    logger.info(`已保存模型限时优惠 model=${name} factor=${record.factor || '-'} enabled=${record.enabled}`)
    return { model: name, ...record }
  }

  async removePromo(rawModelName) {
    const name = cleanModelName(rawModelName)
    if (!name) {
      throw new Error('模型名称不能为空')
    }
    const client = this._getRedis().getClientSafe()
    this._subscribePubSub()
    const removed = await client.hdel(RedisKeys.modelPromos, name)
    this._replacePromo(name, null)
    await this._publishChanged('remove', name)
    logger.info(`移除模型限时优惠 model=${name} removed=${removed}`)
    return { model: name, removed: removed > 0 }
  }
}

export const modelPromoService = new ModelPromoService()
