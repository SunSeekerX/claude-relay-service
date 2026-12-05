import { redis } from '../../infra/redis.js'
import { RedisKeys, LIMITS } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { badRequest, conflict, notFound } from '../../common/http_result.js'
import { createChangeHistoryRecord, changeHistoryWriteArgs } from '../apikey/apikey_change_history_service.js'
// 预付费余额账本（出站端口的 Redis 实现）。
//
// 【方案A：余额是派生值，用量账本是真相源】
// 余额 = 净充值额度(credit − refunded) − prepaid 期间已用量(usage:cost:total − baseline)
// - credit  累计：充值履约入账（幂等 refId=订单id）
// - refunded 累计：退款回收（幂等 refId=订单id:refund）
// - baseline：首次转 prepaid 时刻的 usage:cost:total（只算此后的消费）
// - consumed：usage:cost:total（recordUsage 落账，倍率后口径，与 totalCostLimit 一致）
//
// 为何派生：消费【不再实时扣减余额】，余额按上式从用量真相源算。价值在于【单一账本】：
// 不再有"余额账本与用量账本漂移"。usage 落账失败时该笔确实未计（与 postpaid totalCost 限额
// 失真同源、同一 failure domain）——但只此一处、由 recordUsage catch 的含金额 ERROR 兜底对账
// 补账；不需要"待补扣"摊给不相关请求（大厂 metered-billing 的 usage-as-source 内核）。
// 并发窗口的小额透支（事后计费固有）仍可能，但余额会如实记为负、auth 据此拦截后续，不会丢钱。

const CREDIT = (keyId) => RedisKeys.payment.balanceCredit(keyId)
const REFUNDED = (keyId) => RedisKeys.payment.balanceRefunded(keyId)
const BASELINE = (keyId) => RedisKeys.payment.balanceBaseline(keyId)
const APPLIED = (keyId) => RedisKeys.payment.balanceApplied(keyId)
const REVERSED = (keyId) => RedisKeys.payment.balanceReversed(keyId)
const TX = (keyId) => RedisKeys.payment.balanceTx(keyId)
const TX_MAX = LIMITS.balanceTx

const round6 = (n) => Math.round(n * 1e6) / 1e6

class BalanceLedger {
  // 已消费额度（真相源：usage:cost:total，由 recordUsage 落账）
  async _consumed(keyId) {
    return parseFloat((await redis.client.get(RedisKeys.usage.costTotal(keyId))) || 0)
  }

  // 派生余额 =(充值累计 − 退款累计) − max(0, 已消费 − prepaid 基线)
  async get(keyId) {
    let credit
    let refunded
    let baseline
    let consumed
    if (typeof redis.client?.mget === 'function') {
      const [c, r, b, u] = await redis.client.mget(
        CREDIT(keyId),
        REFUNDED(keyId),
        BASELINE(keyId),
        RedisKeys.usage.costTotal(keyId),
      )
      credit = c
      refunded = r
      baseline = b
      consumed = parseFloat(u || 0)
    } else {
      ;[credit, refunded, baseline, consumed] = await Promise.all([
        redis.client.get(CREDIT(keyId)),
        redis.client.get(REFUNDED(keyId)),
        redis.client.get(BASELINE(keyId)),
        this._consumed(keyId),
      ])
    }
    const net = parseFloat(credit || 0) - parseFloat(refunded || 0)
    const used = Math.max(0, consumed - parseFloat(baseline || 0))
    return round6(net - used)
  }

  // 批量读取派生余额（单次 Redis pipeline，避免分页列表 N×4 RTT）
  async batchGet(keyIds = []) {
    const uniqueIds = [...new Set((keyIds || []).filter(Boolean))]
    const result = new Map()
    if (uniqueIds.length === 0) {
      return result
    }

    if (typeof redis.client?.pipeline !== 'function') {
      await Promise.all(
        uniqueIds.map(async (keyId) => {
          result.set(keyId, await this.get(keyId))
        }),
      )
      return result
    }

    const pipeline = redis.client.pipeline()
    for (const keyId of uniqueIds) {
      pipeline.get(CREDIT(keyId))
      pipeline.get(REFUNDED(keyId))
      pipeline.get(BASELINE(keyId))
      pipeline.get(RedisKeys.usage.costTotal(keyId))
    }

    const rows = await pipeline.exec()
    for (let i = 0; i < uniqueIds.length; i += 1) {
      const base = i * 4
      const [err0, credit] = rows[base] || []
      const [err1, refunded] = rows[base + 1] || []
      const [err2, baseline] = rows[base + 2] || []
      const [err3, consumed] = rows[base + 3] || []
      if (err0 || err1 || err2 || err3) {
        continue
      }
      const net = parseFloat(credit || 0) - parseFloat(refunded || 0)
      const used = Math.max(0, parseFloat(consumed || 0) - parseFloat(baseline || 0))
      result.set(uniqueIds[i], round6(net - used))
    }
    return result
  }

  async applyChange(keyId, amount, refId, { fingerprint, history, meta = {}, allowPrepaidSwitch = false }) {
    const record = createChangeHistoryRecord(keyId, history)
    const historyArgs = changeHistoryWriteArgs(record)
    const raw = await redis
      .getClientSafe()
      .eval(
        RedisLua.payment.applyBalanceChange,
        12,
        CREDIT(keyId),
        REFUNDED(keyId),
        BASELINE(keyId),
        RedisKeys.usage.costTotal(keyId),
        APPLIED(keyId),
        TX(keyId),
        REVERSED(keyId),
        RedisKeys.apiKey.byId(keyId),
        RedisKeys.payment.balanceOperations(keyId),
        RedisKeys.apiKey.changeHistory(keyId),
        RedisKeys.apiKey.changeHistoryIndex,
        RedisKeys.apiKey.changeHistoryItems,
        String(amount),
        refId,
        fingerprint,
        ...historyArgs,
        String(TX_MAX),
        allowPrepaidSwitch ? '1' : '0',
        JSON.stringify(meta),
      )
    const result = JSON.parse(raw)
    if (result.status === 'IDEMPOTENCY_CONFLICT') {
      throw conflict('该请求编号已用于不同的调账参数，请核对原操作')
    }
    if (result.status === 'LEGACY_RESULT_UNAVAILABLE') {
      throw conflict('该请求已执行，但旧交易明细已不可用，请核对账本；不会重复调账')
    }
    if (result.status === 'NOT_FOUND') {
      throw notFound('API Key 不存在')
    }
    if (result.status === 'DELETED') {
      throw conflict('该 API Key 已删除，请先恢复后再编辑')
    }
    if (result.status === 'NOT_PREPAID') {
      throw badRequest('该 API Key 不是预付费模式')
    }
    if (result.status === 'INSUFFICIENT_BALANCE') {
      throw badRequest('当前预付费余额不足，无可扣减金额')
    }
    if (result.status === 'INVALID_AMOUNT') {
      throw badRequest('调账金额超出有效范围')
    }
    if (result.status !== 'OK') {
      throw new Error(`Failed to apply balance operation: ${result.status}`)
    }
    return result
  }

  // 退款回收：执行时在 Lua 内按【当前】派生余额原子裁剪（防快照过时超退），幂等 refId=订单id:refund，
  // 实扣额原子记入回收 hash（getReversedQuota 可取）。
  // 返回实际回收额度（可能 < 请求额；0=执行时已无可退；-1=refId 已 applied，从回收 hash 取实扣额续退）。
  async reverse(keyId, amount, refId, meta = {}) {
    if (!(amount > 0)) {
      return 0
    }
    const tx = JSON.stringify({
      type: 'reverse',
      amount,
      refId,
      at: new Date().toISOString(),
      ...meta,
    })
    const actual = await redis.client.eval(
      RedisLua.payment.reverse,
      7,
      CREDIT(keyId),
      REFUNDED(keyId),
      BASELINE(keyId),
      RedisKeys.usage.costTotal(keyId),
      APPLIED(keyId),
      TX(keyId),
      REVERSED(keyId),
      String(amount),
      refId,
      tx,
      String(TX_MAX),
    )
    return parseFloat(actual)
  }

  // 某 refId 的实扣回收额（reverse Lua 原子记录；0=未扣或已回滚）
  async getReversedQuota(keyId, refId) {
    return parseFloat((await redis.client.hget(REVERSED(keyId), refId)) || 0)
  }

  // 回滚 reverse（渠道退款失败补偿）：按账本回收 hash 实扣额撤销 refunded、清幂等标记与记录。
  // 返回实际撤销额（0=未 applied 无需回滚；-1=applied 在而账本记录缺失，拒绝盲回滚需人工）。
  // amount 仅入流水供对账，不参与撤销金额计算（金额只信账本）。
  async unreverse(keyId, amount, refId, meta = {}) {
    const tx = JSON.stringify({
      type: 'unreverse',
      amount,
      refId,
      at: new Date().toISOString(),
      ...meta,
    })
    const rolled = await redis.client.eval(
      RedisLua.payment.unreverse,
      4,
      REFUNDED(keyId),
      APPLIED(keyId),
      TX(keyId),
      REVERSED(keyId),
      refId,
      tx,
      String(TX_MAX),
    )
    return parseFloat(rolled)
  }

  async getTransactions(keyId, limit = 50) {
    const items = await redis.client.lrange(TX(keyId), -limit, -1)
    return items
      .map((item) => {
        try {
          return JSON.parse(item)
        } catch (e) {
          return null
        }
      })
      .filter(Boolean)
  }
}

export const balanceLedger = new BalanceLedger()
