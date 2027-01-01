import express from 'express'
import { logger } from '../../common/logger.js'
import { registry } from './payment_registry.js'
import { isMockPaymentEnabled } from './payment_providers.js'
import { orderRepository } from './payment_order_repository.js'
import { providerRepository } from './payment_provider_repository.js'
import { paymentOrderService } from './payment_order_service.js'
// 支付渠道回调（公开，无认证，靠各渠道验签）。
// 必须在全局 express.json 之前挂载，用 express.raw 拿原始字节验签（Stripe/支付宝/微信依赖原始 body）。

export const router = express.Router()

const extractRawBody = (req) => {
  if (Buffer.isBuffer(req.body)) {
    return req.body.toString('utf8')
  }
  if (typeof req.body === 'string') {
    return req.body
  }
  return req.body ? JSON.stringify(req.body) : ''
}

// 同时支持 POST/GET（部分渠道用 GET 回调）
router.all('/:provider', async (req, res) => {
  const providerKey = req.params.provider
  try {
    // 生产环境或未显式开启 mock 开关时，即使历史存在旧 mock 订单也立即拒收
    if (providerKey === 'mock' && !isMockPaymentEnabled()) {
      logger.security('[payment] webhook mock rejected: mock payment is disabled')
      return res.status(403).send('fail')
    }
    const provider = registry.findByKey(providerKey)
    if (!provider) {
      logger.warn(`[payment] webhook unknown provider: ${providerKey}`)
      return res.status(404).send('fail')
    }
    const rawBody = extractRawBody(req)
    // 验签前粗提 outTradeNo（明文渠道可直接定位订单与实例配置；微信返回 null 必须先用启用实例密钥 AES-GCM 解密）
    const outTradeNo = provider.extractOutTradeNo(rawBody, req.headers, req.query)
    let order = outTradeNo ? await orderRepository.getByOutTradeNo(outTradeNo) : null

    // 候选 config：仅当订单属于当前渠道时优先取其关联实例；否则（含微信）取该渠道全部启用实例逐个试；禁止空配置兜底
    const candidates = []
    if (providerKey === 'mock') {
      candidates.push({ id: '', config: {} })
    } else {
      if (order && order.providerKey === providerKey && order.providerInstanceId) {
        const inst = await providerRepository.getById(order.providerInstanceId, { withConfig: true })
        if (inst && inst.providerKey === providerKey && inst.config) {
          candidates.push({ id: inst.id || order.providerInstanceId, config: inst.config })
        }
      }
      if (candidates.length === 0) {
        const instances = await providerRepository.enabledConfigs(providerKey)
        for (const inst of instances) {
          if (inst && inst.config) {
            candidates.push({ id: inst.id || '', config: inst.config })
          }
        }
      }
    }
    if (candidates.length === 0) {
      logger.security(`[payment] webhook ${providerKey} rejected: no enabled provider config`)
      return res.status(401).send('fail')
    }

    let notification = null
    let matchedInstanceId = ''
    for (const candidate of candidates) {
      const result = await provider.verifyWebhook(rawBody, req.headers, candidate.config, req.query)
      if (result && result.success) {
        notification = result
        matchedInstanceId = candidate.id
        break
      }
      if (!notification) {
        notification = result
      }
    }
    if (!notification || !notification.success) {
      logger.warn(`[payment] webhook ${providerKey} verify failed or unsuccessful`)
      return res.status(200).send('fail')
    }
    if (!order && notification.orderId) {
      order = await orderRepository.getById(notification.orderId)
    }
    // 微信等需解密的渠道在此处通过验签/解密后的可信 outTradeNo 查单；明文渠道也按可信 outTradeNo 复核
    if (notification.outTradeNo && (!order || order.outTradeNo !== notification.outTradeNo)) {
      order = await orderRepository.getByOutTradeNo(notification.outTradeNo)
    }
    if (!order) {
      logger.warn(
        `[payment] webhook ${providerKey} order not found: ${notification.outTradeNo || notification.orderId || ''}`,
      )
      return res.status(200).send(provider.webhookSuccessResponse())
    }
    // 正式入账/退款处理前强制校验渠道一致性（防跨渠道回调串单/伪造）
    if (order.providerKey !== providerKey) {
      logger.security(
        `[payment] webhook provider mismatch: webhook=${providerKey} order=${order.id} orderProvider=${order.providerKey} outTradeNo=${order.outTradeNo}`,
      )
      return res.status(400).send('fail')
    }
    if (order.providerInstanceId && order.providerInstanceId !== matchedInstanceId) {
      // 同一微信商户的多个实例可能共用密钥。按可信单号找到订单后，仅接受绑定实例复核成功的通知。
      const bound = providerKey === 'wxpay' && candidates.find((item) => item.id === order.providerInstanceId)
      const verified = bound && (await provider.verifyWebhook(rawBody, req.headers, bound.config, req.query))
      if (!verified?.success || !verified.outTradeNo || verified.outTradeNo !== order.outTradeNo) {
        logger.security(
          `[payment] webhook instance mismatch: webhook=${providerKey} matchedInstance=${matchedInstanceId} order=${order.id} orderInstance=${order.providerInstanceId}`,
        )
        return res.status(400).send('fail')
      }
      notification = verified
    }
    if (notification.eventKind === 'refund') {
      await paymentOrderService.handleRefundResult(order.id, {
        status: notification.refundStatus,
        refundId: notification.refundId,
        outRefundNo: notification.outRefundNo,
        message: notification.message,
        source: 'webhook',
      })
      return res.status(200).send(provider.webhookSuccessResponse())
    }
    await paymentOrderService.confirmPayment(order, {
      paidAmount: notification.paidAmount,
      tradeNo: notification.tradeNo,
      providerKey,
    })
    res.status(200).send(provider.webhookSuccessResponse())
  } catch (error) {
    logger.error(`[payment] webhook ${providerKey} error:`, error)
    res.status(200).send('fail')
  }
})
