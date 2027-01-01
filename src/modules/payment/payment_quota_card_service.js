import { redis } from '../../infra/redis.js'
import { logger } from '../../common/logger.js'
import crypto from 'node:crypto'
import { RedisKeys } from '../../infra/redis_key.js'
import { config } from '../../../config/config.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { planTimeCredit, planTimeCreditReversal } from '../apikey/apikey_expiry.js'
import { withRedisTransaction } from '../../infra/redis_transaction.js'
/**
 * 额度卡/时间卡服务
 * 管理员生成卡，用户核销，管理员可撤销
 */

class QuotaCardService {
  constructor() {
    this.CARD_CODE_PREFIX = 'CC' // 卡号前缀
    this.LIMITS_CONFIG_KEY = RedisKeys.system.quotaCardLimits
    this.MAX_BATCH_COUNT = 1000 // 单次批量创建上限（DoS 防护，路由层与本层共用同一来源）
  }

  /**
   * 获取额度卡上限配置
   */
  async getLimitsConfig() {
    try {
      const configStr = await redis.client.get(this.LIMITS_CONFIG_KEY)
      if (configStr) {
        return JSON.parse(configStr)
      }
      // 没有 Redis 配置时，使用 config.js 默认值
      return (
        config.quotaCardLimits || {
          enabled: true,
          maxExpiryDays: 90,
          maxTotalCostLimit: 1000,
        }
      )
    } catch (error) {
      logger.error('Failed to get limits config:', error)
      return { enabled: true, maxExpiryDays: 90, maxTotalCostLimit: 1000 }
    }
  }

  /**
   * 保存额度卡上限配置
   */
  async saveLimitsConfig(limitsConfig) {
    try {
      const parsedDays = parseInt(limitsConfig.maxExpiryDays)
      const parsedCost = parseFloat(limitsConfig.maxTotalCostLimit)
      const newConfig = {
        enabled: limitsConfig.enabled !== false,
        maxExpiryDays: Number.isNaN(parsedDays) ? 90 : parsedDays,
        maxTotalCostLimit: Number.isNaN(parsedCost) ? 1000 : parsedCost,
        updatedAt: new Date().toISOString(),
      }
      await redis.client.set(this.LIMITS_CONFIG_KEY, JSON.stringify(newConfig))
      logger.info('Quota card limits config saved')
      return newConfig
    } catch (error) {
      logger.error('Failed to save limits config:', error)
      throw error
    }
  }

  /**
   * 清洗卡号前缀（大写字母数字，最长 16 位，空串表示无前缀）
   */
  _sanitizePrefix(prefix) {
    // 非字符串一律按无前缀处理，避免 null/对象被 String() 转成脏前缀
    if (typeof prefix !== 'string') {
      return ''
    }
    return prefix
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 16)
  }

  /**
   * 生成卡号（格式：PREFIX_XXXX_XXXX_XXXX，无前缀时为 XXXX_XXXX_XXXX）
   */
  _generateCardCode(prefix = this.CARD_CODE_PREFIX) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 排除容易混淆的字符
    let code = ''
    for (let i = 0; i < 12; i++) {
      code += chars.charAt(crypto.randomInt(chars.length))
    }
    const body = `${code.slice(0, 4)}_${code.slice(4, 8)}_${code.slice(8, 12)}`
    const cleanPrefix = this._sanitizePrefix(prefix)
    return cleanPrefix ? `${cleanPrefix}_${body}` : body
  }

  /**
   * 创建额度卡/时间卡
   * @param {Object} options - 卡配置
   * @param {string} options.type - 卡类型：'quota' | 'time' | 'combo'
   * @param {number} options.quotaAmount - CC 额度数量（quota/combo 类型必填）
   * @param {number} options.timeAmount - 时间数量（time/combo 类型必填）
   * @param {string} options.timeUnit - 时间单位：'hours' | 'days' | 'months'
   * @param {string} options.expiresAt - 卡本身的有效期（可选）
   * @param {string} options.note - 备注
   * @param {string} options.createdBy - 创建者 ID
   * @returns {Object} 创建的卡信息
   */
  async createCard(options = {}) {
    try {
      const {
        type = 'quota',
        quotaAmount = 0,
        timeAmount = 0,
        timeUnit = 'days',
        expiresAt = null,
        note = '',
        createdBy = 'admin',
        codePrefix,
      } = options

      // 验证
      if (!['quota', 'time', 'combo'].includes(type)) {
        throw new Error('Invalid card type')
      }

      if ((type === 'quota' || type === 'combo') && (!quotaAmount || quotaAmount <= 0)) {
        throw new Error('quotaAmount is required for quota/combo cards')
      }

      if ((type === 'time' || type === 'combo') && (!timeAmount || timeAmount <= 0)) {
        throw new Error('timeAmount is required for time/combo cards')
      }

      const cardId = crypto.randomUUID()
      const cardCode = this._generateCardCode(codePrefix)

      const cardData = {
        id: cardId,
        code: cardCode,
        type,
        quotaAmount: String(quotaAmount || 0),
        timeAmount: String(timeAmount || 0),
        timeUnit: timeUnit || 'days',
        status: 'unused', // unused | redeemed | revoked | expired
        createdBy,
        createdAt: new Date().toISOString(),
        expiresAt: expiresAt || '',
        note: note || '',
        // 核销信息
        redeemedBy: '',
        redeemedByUsername: '',
        redeemedApiKeyId: '',
        redeemedApiKeyName: '',
        redeemedAt: '',
        // 撤销信息
        revokedAt: '',
        revokedBy: '',
        revokeReason: '',
      }

      // 保存卡数据
      await redis.client.hset(RedisKeys.quotaCard.byId(cardId), cardData)

      // 建立卡号到 ID 的映射（用于快速查找）
      await redis.client.set(RedisKeys.quotaCard.byCode(cardCode), cardId)

      // 添加到卡列表索引
      await redis.client.sadd(RedisKeys.quotaCard.all, cardId)
      await redis.client.sadd(RedisKeys.quotaCard.status(cardData.status), cardId)

      logger.success(`Created ${type} card: ${cardCode} (${cardId})`)

      return {
        id: cardId,
        code: cardCode,
        type,
        quotaAmount: parseFloat(quotaAmount || 0),
        timeAmount: Number(timeAmount ?? 0),
        timeUnit,
        status: 'unused',
        createdBy,
        createdAt: cardData.createdAt,
        expiresAt: cardData.expiresAt,
        note,
      }
    } catch (error) {
      logger.error('Failed to create card:', error)
      throw error
    }
  }

  /**
   * 批量创建卡
   * @param {Object} options - 卡配置
   * @param {number} count - 创建数量
   * @returns {Array} 创建的卡列表
   */
  async createCardsBatch(options = {}, count = 1) {
    // 兜底：即使绕过路由直接调用，也拒绝非法数量，避免死循环与海量写入 DoS
    const total = Number(count)
    if (!Number.isInteger(total) || total < 1 || total > this.MAX_BATCH_COUNT) {
      throw new Error(`count must be an integer between 1 and ${this.MAX_BATCH_COUNT}`)
    }
    const cards = []
    for (let i = 0; i < total; i++) {
      const card = await this.createCard(options)
      cards.push(card)
    }
    logger.success(`Batch created ${total} cards`)
    return cards
  }

  /**
   * 通过卡号获取卡信息
   */
  async getCardByCode(code) {
    try {
      const cardId = await redis.client.get(RedisKeys.quotaCard.byCode(code))
      if (!cardId) {
        return null
      }
      return await this.getCardById(cardId)
    } catch (error) {
      logger.error('Failed to get card by code:', error)
      return null
    }
  }

  /**
   * 通过 ID 获取卡信息
   */
  async getCardById(cardId) {
    try {
      const cardData = await redis.client.hgetall(RedisKeys.quotaCard.byId(cardId))
      if (!cardData || Object.keys(cardData).length === 0) {
        return null
      }

      return {
        id: cardData.id,
        code: cardData.code,
        type: cardData.type,
        quotaAmount: parseFloat(cardData.quotaAmount || 0),
        timeAmount: Number(cardData.timeAmount ?? 0),
        timeUnit: cardData.timeUnit,
        status: cardData.status,
        createdBy: cardData.createdBy,
        createdAt: cardData.createdAt,
        expiresAt: cardData.expiresAt,
        note: cardData.note,
        redeemedBy: cardData.redeemedBy,
        redeemedByUsername: cardData.redeemedByUsername,
        redeemedApiKeyId: cardData.redeemedApiKeyId,
        redeemedApiKeyName: cardData.redeemedApiKeyName,
        redeemedAt: cardData.redeemedAt,
        revokedAt: cardData.revokedAt,
        revokedBy: cardData.revokedBy,
        revokeReason: cardData.revokeReason,
      }
    } catch (error) {
      logger.error('Failed to get card:', error)
      return null
    }
  }

  /**
   * 获取所有卡列表
   * @param {Object} options - 查询选项
   * @param {string} options.status - 按状态筛选
   * @param {number} options.limit - 限制数量
   * @param {number} options.offset - 偏移量
   */
  async getAllCards(options = {}) {
    try {
      const { status, type, search, limit = 100, offset = 0 } = options

      let cardIds
      if (status) {
        cardIds = await redis.client.smembers(RedisKeys.quotaCard.status(status))
      } else {
        cardIds = await redis.client.smembers(RedisKeys.quotaCard.all)
      }

      let cards = []
      for (const cardId of cardIds) {
        const card = await this.getCardById(cardId)
        if (card) {
          cards.push(card)
        }
      }

      // 类型筛选
      if (type) {
        cards = cards.filter((card) => card.type === type)
      }

      // 关键字搜索（卡号 / 备注 / 核销用户）
      const keyword = (search || '').trim().toLowerCase()
      if (keyword) {
        cards = cards.filter((card) =>
          [card.code, card.note, card.redeemedByUsername].some((field) =>
            (field || '').toLowerCase().includes(keyword),
          ),
        )
      }

      // 排序（按创建时间倒序）
      cards.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))

      // 分页
      const total = cards.length
      const paginatedCards = cards.slice(offset, offset + limit)

      return {
        cards: paginatedCards,
        total,
        limit,
        offset,
      }
    } catch (error) {
      logger.error('Failed to get all cards:', error)
      return { cards: [], total: 0, limit: 100, offset: 0 }
    }
  }

  /**
   * 核销卡
   * @param {string} code - 卡号
   * @param {string} apiKeyId - 目标 API Key ID
   * @param {string} userId - 核销用户 ID
   * @param {string} username - 核销用户名
   * @returns {Object} 核销结果
   */
  _redemptionResult(data) {
    return {
      success: true,
      warnings: JSON.parse(data.warnings ?? '[]'),
      redemptionId: data.id,
      cardCode: data.cardCode,
      cardType: data.cardType,
      quotaAdded: Number(data.quotaAdded),
      timeAdded: Number(data.timeAdded),
      timeUnit: data.timeUnit,
      beforeLimit: Number(data.beforeLimit),
      afterLimit: Number(data.afterLimit),
      beforeExpiry: data.beforeExpiry,
      afterExpiry: data.afterExpiry,
      deferredActivation: data.timeRollback === 'activation',
      activationDurationHours: Number(data.afterActivationMs ?? 0) / 3600000,
    }
  }

  async redeemCard(code, apiKeyId, userId, username = '') {
    try {
      const found = await this.getCardByCode(code)
      if (!found) {
        throw new Error('卡号不存在')
      }
      const cardKey = RedisKeys.quotaCard.byId(found.id)
      const keyHash = RedisKeys.apiKey.byId(apiKeyId)
      const redemptionId = crypto.randomUUID()
      const limits = await this.getLimitsConfig()
      const result = await withRedisTransaction([cardKey, keyHash], async (client) => {
        const [card, keyData] = await Promise.all([client.hgetall(cardKey), client.hgetall(keyHash)])
        if (!card.id) {
          throw new Error('卡号不存在')
        }
        if (userId && keyData.userId !== userId) {
          throw new Error('只能兑换到自己的 API Key')
        }
        if (card.status === 'redeemed' && card.redeemedApiKeyId === apiKeyId && card.redemptionId) {
          const saved = await client.hgetall(RedisKeys.redemption.byId(card.redemptionId))
          if (saved.status === 'active') {
            return { value: this._redemptionResult(saved) }
          }
        }
        if (card.status !== 'unused') {
          throw new Error('卡片已使用、撤销或禁用，无法兑换')
        }
        const now = new Date()
        if (card.expiresAt && Date.parse(card.expiresAt) <= now.getTime()) {
          const transaction = client.multi()
          transaction.hset(cardKey, 'status', 'expired')
          transaction.srem(RedisKeys.quotaCard.status('unused'), card.id)
          transaction.sadd(RedisKeys.quotaCard.status('expired'), card.id)
          return { transaction, value: { expired: true } }
        }
        if (!keyData.id || keyData.isDeleted === 'true') {
          throw new Error('API Key 不存在或已删除')
        }
        if (keyData.isActive !== 'true') {
          throw new Error('API Key 已禁用')
        }
        const beforeLimit = Number(keyData.totalCostLimit ?? 0)
        const beforeExpiry = keyData.expiresAt ?? ''
        const updates = {}
        const warnings = []
        let quotaAdded = 0
        let time = null
        if (card.type === 'quota' || card.type === 'combo') {
          if (keyData.billingMode === 'prepaid') {
            throw new Error('预付费 Key 请通过充值调整余额')
          }
          const requested = Number(card.quotaAmount)
          if (!Number.isFinite(requested) || requested <= 0) {
            throw new Error('额度卡金额无效')
          }
          quotaAdded =
            limits.enabled && limits.maxTotalCostLimit > 0
              ? Math.min(requested, Math.max(0, limits.maxTotalCostLimit - beforeLimit))
              : requested
          if (quotaAdded < requested) {
            warnings.push(`额度已达上限，本次仅增加 ${quotaAdded} CC`)
          }
          if (quotaAdded > 0) {
            updates.totalCostLimit = beforeLimit + quotaAdded
          }
        }
        if (card.type === 'time' || card.type === 'combo') {
          time = planTimeCredit(
            keyData,
            Number(card.timeAmount),
            card.timeUnit,
            limits.enabled ? limits.maxExpiryDays : 0,
            now.getTime(),
          )
          Object.assign(updates, time.updates)
          if (time.truncated) {
            warnings.push(`有效期已达上限，本次仅增加 ${time.timeAdded} ${time.timeUnit === 'hours' ? '小时' : '天'}`)
          }
        }
        const timeAddedMs = time?.addedMs ?? 0
        if (quotaAdded <= 0 && timeAddedMs <= 0) {
          if (card.type === 'quota') {
            throw new Error('额度已达上限，额度卡未使用')
          }
          if (card.type === 'time') {
            throw new Error('有效期已达上限，时间卡未使用')
          }
          throw new Error('额度和有效期均已达上限，组合卡未使用')
        }
        // 未激活 Key 兑换时间卡累计时长，首次使用计时，撤销扣回该次实际新增时长。
        const data = {
          id: redemptionId,
          cardId: card.id,
          cardCode: card.code,
          cardType: card.type,
          userId: String(userId ?? ''),
          username,
          apiKeyId,
          apiKeyName: keyData.name ?? '',
          quotaAdded: String(quotaAdded),
          timeAdded: String(time?.timeAdded ?? 0),
          timeUnit: time?.timeUnit ?? card.timeUnit,
          timeAddedMs: String(time?.addedMs ?? 0),
          timeRollback: time?.deferredActivation && time.addedMs > 0 ? 'activation' : '',
          beforeActivationMs: String(time?.beforeDurationMs ?? 0),
          afterActivationMs: String(time?.afterDurationMs ?? 0),
          beforeLimit: String(beforeLimit),
          afterLimit: String(beforeLimit + quotaAdded),
          beforeExpiry,
          afterExpiry: updates.expiresAt ?? beforeExpiry,
          timestamp: now.toISOString(),
          status: 'active',
          warnings: JSON.stringify(warnings),
        }
        const transaction = client.multi()
        if (Object.keys(updates).length > 0) {
          apiKeyService.queueEntitlementUpdate(transaction, keyData, updates)
        }
        transaction.hset(cardKey, {
          status: 'redeemed',
          redemptionId,
          redeemedBy: String(userId ?? ''),
          redeemedByUsername: username,
          redeemedApiKeyId: apiKeyId,
          redeemedApiKeyName: keyData.name ?? '',
          redeemedAt: now.toISOString(),
        })
        transaction.srem(RedisKeys.quotaCard.status('unused'), card.id)
        transaction.sadd(RedisKeys.quotaCard.status('redeemed'), card.id)
        transaction.hset(RedisKeys.redemption.byId(redemptionId), data)
        transaction.sadd(RedisKeys.redemption.all, redemptionId)
        transaction.sadd(RedisKeys.redemption.byUser(userId), redemptionId)
        transaction.sadd(RedisKeys.redemption.byApikey(apiKeyId), redemptionId)
        const historyEntry =
          quotaAdded > 0
            ? {
                id: `redemption:${redemptionId}:redeem`,
                time: data.timestamp,
                action: 'quota_card_redeem',
                source: 'quota_card',
                operator: username || userId || '用户',
                operatorType: userId ? 'user' : 'system',
                keySnapshot: keyData,
                before: { totalCostLimit: beforeLimit },
                after: { totalCostLimit: Math.round((beforeLimit + quotaAdded) * 1e6) / 1e6 },
                delta: { amount: quotaAdded },
                meta: {
                  cardId: card.id,
                  cardCode: card.code,
                  cardType: card.type,
                  redemptionId,
                },
              }
            : null
        return { transaction, value: { response: this._redemptionResult(data), historyEntry } }
      })
      if (result.expired) {
        throw new Error('卡片已过期')
      }
      if (result.historyEntry) {
        await apiKeyService.appendChangeHistory(apiKeyId, result.historyEntry)
      }
      const response = result.response || result
      logger.success(`Card redeemed to key ${apiKeyId}: ${response.redemptionId}`)
      return response
    } catch (error) {
      logger.error('Failed to redeem card:', error)
      throw error
    }
  }

  async revokeRedemption(redemptionId, revokedBy, reason = '') {
    try {
      const recordKey = RedisKeys.redemption.byId(redemptionId)
      const found = await redis.getClientSafe().hgetall(recordKey)
      if (!found.id) {
        throw new Error('Redemption record not found')
      }
      const keyHash = RedisKeys.apiKey.byId(found.apiKeyId)
      const cardKey = RedisKeys.quotaCard.byId(found.cardId)
      const result = await withRedisTransaction([recordKey, keyHash, cardKey], async (client) => {
        const data = await client.hgetall(recordKey)
        if (data.status === 'revoked') {
          return {
            value: {
              success: true,
              redemptionId,
              cardCode: data.cardCode,
              actualDeducted: Number(data.actualDeducted ?? 0),
              actualTimeDeductedMs: Number(data.actualTimeDeductedMs ?? 0),
              reason: data.revokeReason,
            },
          }
        }
        if (data.status !== 'active') {
          throw new Error('Redemption is not active')
        }
        const keyData = await client.hgetall(keyHash)
        if (!keyData.id) {
          throw new Error('API Key 不存在，无法扣回核销权益')
        }
        const updates = {}
        let actualDeducted = 0
        let actualTimeDeductedMs = 0
        if (Number(data.quotaAdded) > 0) {
          const costStats = await redis.getCostStats(data.apiKeyId)
          const currentLimit = Number(keyData.totalCostLimit ?? 0)
          const used = Number(costStats?.total ?? 0)
          actualDeducted = Math.min(Number(data.quotaAdded), Math.max(0, currentLimit - used))
          if (actualDeducted > 0) {
            updates.totalCostLimit = currentLimit - actualDeducted
          }
        }
        if (data.timeRollback === 'activation' && Number(data.timeAddedMs) > 0) {
          const reversal = planTimeCreditReversal(keyData, Number(data.timeAddedMs))
          Object.assign(updates, reversal.updates)
          actualTimeDeductedMs = reversal.deductedMs
        }
        const transaction = client.multi()
        if (Object.keys(updates).length > 0) {
          apiKeyService.queueEntitlementUpdate(transaction, keyData, updates)
        }
        const now = new Date().toISOString()
        transaction.hset(recordKey, {
          status: 'revoked',
          revokedAt: now,
          revokedBy,
          revokeReason: reason,
          actualDeducted: String(actualDeducted),
          actualTimeDeductedMs: String(actualTimeDeductedMs),
        })
        transaction.hset(cardKey, { status: 'revoked', revokedAt: now, revokedBy, revokeReason: reason })
        transaction.srem(RedisKeys.quotaCard.status('redeemed'), data.cardId)
        transaction.sadd(RedisKeys.quotaCard.status('revoked'), data.cardId)
        const historyEntry =
          actualDeducted > 0
            ? {
                id: `redemption:${redemptionId}:revoke`,
                time: now,
                action: 'quota_card_revoke',
                source: 'quota_card',
                operator: revokedBy || 'admin',
                operatorType: 'admin',
                keySnapshot: keyData,
                before: { totalCostLimit: Number(keyData.totalCostLimit ?? 0) },
                after: {
                  totalCostLimit: Math.round((Number(keyData.totalCostLimit ?? 0) - actualDeducted) * 1e6) / 1e6,
                },
                delta: { amount: -actualDeducted },
                meta: {
                  cardId: data.cardId,
                  cardCode: data.cardCode,
                  cardType: data.cardType,
                  redemptionId,
                  reason,
                },
              }
            : null
        return {
          transaction,
          value: {
            response: {
              success: true,
              redemptionId,
              cardCode: data.cardCode,
              actualDeducted,
              actualTimeDeductedMs,
              reason,
            },
            historyEntry,
            apiKeyId: data.apiKeyId,
          },
        }
      })
      if (result.historyEntry) {
        await apiKeyService.appendChangeHistory(result.apiKeyId, result.historyEntry)
      }
      const response = result.response || result
      logger.success(`Revoked redemption ${redemptionId} by ${revokedBy}`)
      return response
    } catch (error) {
      logger.error('Failed to revoke redemption:', error)
      throw error
    }
  }

  /**
   * 获取核销记录
   * @param {Object} options - 查询选项
   * @param {string} options.userId - 按用户筛选
   * @param {string} options.apiKeyId - 按 API Key 筛选
   * @param {number} options.limit - 限制数量
   * @param {number} options.offset - 偏移量
   */
  async getRedemptions(options = {}) {
    try {
      const { userId, apiKeyId, search, limit = 100, offset = 0 } = options

      let redemptionIds
      if (userId) {
        redemptionIds = await redis.client.smembers(RedisKeys.redemption.byUser(userId))
      } else if (apiKeyId) {
        redemptionIds = await redis.client.smembers(RedisKeys.redemption.byApikey(apiKeyId))
      } else {
        redemptionIds = await redis.client.smembers(RedisKeys.redemption.all)
      }

      let redemptions = []
      for (const id of redemptionIds) {
        const data = await redis.client.hgetall(RedisKeys.redemption.byId(id))
        if (data && Object.keys(data).length > 0) {
          redemptions.push({
            id: data.id,
            cardId: data.cardId,
            cardCode: data.cardCode,
            cardType: data.cardType,
            userId: data.userId,
            username: data.username,
            apiKeyId: data.apiKeyId,
            apiKeyName: data.apiKeyName,
            quotaAdded: parseFloat(data.quotaAdded || 0),
            timeAdded: Number(data.timeAdded ?? 0),
            timeUnit: data.timeUnit,
            timeRollback: data.timeRollback ?? '',
            deferredActivation: data.timeRollback === 'activation',
            activationDurationHours: Number(data.afterActivationMs ?? 0) / 3600000,
            actualTimeDeductedMs: Number(data.actualTimeDeductedMs ?? 0),
            beforeLimit: parseFloat(data.beforeLimit || 0),
            afterLimit: parseFloat(data.afterLimit || 0),
            beforeExpiry: data.beforeExpiry,
            afterExpiry: data.afterExpiry,
            timestamp: data.timestamp,
            status: data.status,
            revokedAt: data.revokedAt,
            revokedBy: data.revokedBy,
            revokeReason: data.revokeReason,
            actualDeducted: parseFloat(data.actualDeducted || 0),
          })
        }
      }

      // 关键字搜索（卡号 / 用户 / API Key）
      const keyword = (search || '').trim().toLowerCase()
      if (keyword) {
        redemptions = redemptions.filter((item) =>
          [item.cardCode, item.username, item.userId, item.apiKeyName, item.apiKeyId].some((field) =>
            (field || '').toLowerCase().includes(keyword),
          ),
        )
      }

      // 排序（按时间倒序）
      redemptions.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))

      // 分页
      const total = redemptions.length
      const paginatedRedemptions = redemptions.slice(offset, offset + limit)

      return {
        redemptions: paginatedRedemptions,
        total,
        limit,
        offset,
      }
    } catch (error) {
      logger.error('Failed to get redemptions:', error)
      return { redemptions: [], total: 0, limit: 100, offset: 0 }
    }
  }

  /**
   * 删除未使用的卡
   */
  async deleteCard(cardId) {
    try {
      const card = await this.getCardById(cardId)
      if (!card) {
        const err = new Error('Card not found')
        err.statusCode = 404
        throw err
      }

      // 未使用 / 已禁用 的卡都可删除（已禁用本质是暂停的未使用卡，无核销记录、不涉及金额）
      if (card.status !== 'unused' && card.status !== 'disabled') {
        const err = new Error('Only unused or disabled cards can be deleted')
        err.statusCode = 409
        throw err
      }

      // 删除卡数据
      await redis.client.del(RedisKeys.quotaCard.byId(cardId))
      await redis.client.del(RedisKeys.quotaCard.byCode(card.code))

      // 从索引中移除（按卡当前状态精确移除，避免残留索引）
      await redis.client.srem(RedisKeys.quotaCard.all, cardId)
      await redis.client.srem(RedisKeys.quotaCard.status(card.status), cardId)

      logger.success(`Deleted card ${card.code}`)

      return { success: true, cardCode: card.code }
    } catch (error) {
      // 业务拒绝（带 statusCode 的 404/409）不记错误日志，避免污染日志/被监控误判为故障
      if (!error.statusCode || error.statusCode >= 500) {
        logger.error('Failed to delete card:', error)
      }
      throw error
    }
  }

  /**
   * 启用/禁用未使用的卡（unused ⇄ disabled）
   */
  async setCardEnabled(cardId, enabled) {
    try {
      const card = await this.getCardById(cardId)
      if (!card) {
        const err = new Error('Card not found')
        err.statusCode = 404
        throw err
      }

      // 只允许在 未使用 / 已禁用 之间切换，已核销/已撤销/已过期的卡状态由系统流转，不可手动改
      if (enabled) {
        if (card.status !== 'disabled') {
          const err = new Error('Only disabled cards can be enabled')
          err.statusCode = 409
          throw err
        }
        await this._updateCardStatus(cardId, 'unused')
        logger.success(`Enabled card ${card.code}`)
        return { success: true, cardCode: card.code, status: 'unused' }
      }

      if (card.status !== 'unused') {
        const err = new Error('Only unused cards can be disabled')
        err.statusCode = 409
        throw err
      }
      await this._updateCardStatus(cardId, 'disabled')
      logger.success(`Disabled card ${card.code}`)
      return { success: true, cardCode: card.code, status: 'disabled' }
    } catch (error) {
      // 业务拒绝（带 statusCode 的 404/409）不记错误日志，避免污染日志/被监控误判为故障
      if (!error.statusCode || error.statusCode >= 500) {
        logger.error('Failed to toggle card status:', error)
      }
      throw error
    }
  }

  /**
   * 更新卡状态（内部方法）
   */
  async _updateCardStatus(cardId, newStatus) {
    const card = await this.getCardById(cardId)
    if (!card) {
      return
    }

    const oldStatus = card.status
    await redis.client.hset(RedisKeys.quotaCard.byId(cardId), 'status', newStatus)

    // 更新状态索引
    await redis.client.srem(RedisKeys.quotaCard.status(oldStatus), cardId)
    await redis.client.sadd(RedisKeys.quotaCard.status(newStatus), cardId)
  }

  /**
   * 获取卡统计信息
   */
  async getCardStats() {
    try {
      const [unused, redeemed, revoked, expired, disabled] = await Promise.all([
        redis.client.scard(RedisKeys.quotaCard.status('unused')),
        redis.client.scard(RedisKeys.quotaCard.status('redeemed')),
        redis.client.scard(RedisKeys.quotaCard.status('revoked')),
        redis.client.scard(RedisKeys.quotaCard.status('expired')),
        redis.client.scard(RedisKeys.quotaCard.status('disabled')),
      ])

      return {
        total: unused + redeemed + revoked + expired + disabled,
        unused,
        redeemed,
        revoked,
        expired,
        disabled,
      }
    } catch (error) {
      logger.error('Failed to get card stats:', error)
      return { total: 0, unused: 0, redeemed: 0, revoked: 0, expired: 0, disabled: 0 }
    }
  }
}

export const quotaCardService = new QuotaCardService()
