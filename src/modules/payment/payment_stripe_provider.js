import crypto from 'node:crypto'
import querystring from 'node:querystring'
import axios from 'axios'
import { BasePaymentProvider } from './payment_base_payment_provider.js'
// Stripe 适配器：Checkout Session 跳转支付 + webhook HMAC-SHA256 验签。Node crypto + axios，无 SDK。
// config: { secretKey, webhookSecret, successUrl, cancelUrl }

const STRIPE_API = 'https://api.stripe.com/v1'
const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300

const timingSafeEqualStr = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false
  }
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

export class StripeProvider extends BasePaymentProvider {
  get providerKey() {
    return 'stripe'
  }

  get supportedTypes() {
    return ['stripe', 'card']
  }

  get supportsRefund() {
    return true
  }

  async createPayment(order, config) {
    const currency = (order.currency || 'usd').toLowerCase()
    const amountMinor = Math.round(Number(order.payAmount) * 100)
    const form = {
      mode: 'payment',
      success_url: config.successUrl || '',
      cancel_url: config.cancelUrl || config.successUrl || '',
      client_reference_id: order.outTradeNo,
      'metadata[outTradeNo]': order.outTradeNo,
      'line_items[0][quantity]': 1,
      'line_items[0][price_data][currency]': currency,
      'line_items[0][price_data][unit_amount]': amountMinor,
      'line_items[0][price_data][product_data][name]': order.subject || `充值 ${order.quotaAmount}`,
    }
    const { data } = await axios.post(`${STRIPE_API}/checkout/sessions`, querystring.stringify(form), {
      timeout: 15000,
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    })
    return { payUrl: data.url, qrCode: '', tradeNo: data.id }
  }

  _parseEvent(rawBody) {
    try {
      return typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody || {}
    } catch (e) {
      return {}
    }
  }

  _isSessionPaid(session) {
    return Boolean(session && session.payment_status === 'paid')
  }

  _mapRefundStatus(status) {
    if (status === 'succeeded') {
      return 'succeeded'
    }
    if (status === 'pending' || status === 'requires_action') {
      return 'processing'
    }
    if (status === 'failed' || status === 'canceled') {
      return 'failed'
    }
    return ''
  }

  extractOutTradeNo(rawBody) {
    const obj = (this._parseEvent(rawBody).data || {}).object || {}
    return (obj.metadata && obj.metadata.outTradeNo) || obj.client_reference_id || null
  }

  async verifyWebhook(rawBody, headers, config) {
    if (!config || typeof config.webhookSecret !== 'string' || !config.webhookSecret) {
      return { success: false }
    }
    // Stripe-Signature: t=ts,v1=sig；sig = HMAC-SHA256(`${t}.${rawBody}`, webhookSecret)
    const header = (headers && (headers['stripe-signature'] || headers['Stripe-Signature'])) || ''
    if (typeof header !== 'string' || !header) {
      return { success: false }
    }
    let timestampStr = ''
    const v1Sigs = []
    for (const seg of header.split(',')) {
      const idx = seg.indexOf('=')
      if (idx > 0) {
        const key = seg.slice(0, idx).trim()
        const value = seg.slice(idx + 1).trim()
        if (key === 't' && !timestampStr) {
          timestampStr = value
        } else if (key === 'v1' && value) {
          v1Sigs.push(value)
        }
      }
    }
    if (!/^\d+$/.test(timestampStr) || v1Sigs.length === 0) {
      return { success: false }
    }
    const timestamp = Number(timestampStr)
    const nowSeconds = Math.floor(Date.now() / 1000)
    if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > STRIPE_WEBHOOK_TOLERANCE_SECONDS) {
      return { success: false }
    }
    const expected = crypto
      .createHmac('sha256', config.webhookSecret)
      .update(`${timestampStr}.${rawBody}`, 'utf8')
      .digest('hex')
    const signed = v1Sigs.some((sig) => timingSafeEqualStr(expected, sig.toLowerCase()))
    const event = this._parseEvent(rawBody)
    const obj = (event.data || {}).object || {}
    if (['refund.updated', 'refund.failed', 'charge.refund.updated'].includes(event.type)) {
      const refundStatus = this._mapRefundStatus(obj.status || (event.type === 'refund.failed' ? 'failed' : ''))
      return {
        eventKind: 'refund',
        outTradeNo: (obj.metadata && obj.metadata.outTradeNo) || '',
        orderId: (obj.metadata && obj.metadata.orderId) || '',
        tradeNo: obj.payment_intent || '',
        refundId: obj.id || '',
        refundAmount: (obj.amount || 0) / 100,
        refundStatus,
        message: obj.failure_reason || obj.status || event.type,
        success: signed && Boolean(refundStatus),
      }
    }
    const paid =
      (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') &&
      this._isSessionPaid(obj)
    return {
      outTradeNo: (obj.metadata && obj.metadata.outTradeNo) || obj.client_reference_id,
      tradeNo: obj.payment_intent || obj.id || '',
      paidAmount: (obj.amount_total || 0) / 100,
      success: signed && paid,
    }
  }

  // 查单补单：优先用下单返回的 Checkout Session id（order.tradeNo），否则按 client_reference_id 列最新一条
  async queryOrder(outTradeNo, config, order = null) {
    const auth = {
      timeout: 15000,
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    }
    let session
    const sessionId = order && order.tradeNo ? String(order.tradeNo) : ''
    // tradeNo 存的是 session id（cs_...）；若误存 payment_intent（pi_...）则走 list 回退
    if (sessionId.startsWith('cs_')) {
      try {
        const { data } = await axios.get(`${STRIPE_API}/checkout/sessions/${encodeURIComponent(sessionId)}`, auth)
        session = data
      } catch (e) {
        // 4xx 确定无此 session → 未支付；网络/5xx 返回 null 让上层不误关单
        if (e.response && e.response.status >= 400 && e.response.status < 500) {
          return { success: false }
        }
        return null
      }
    } else {
      try {
        // Stripe list 不按 client_reference_id 服务端过滤，拉近期 session 本地匹配（补单窗口内够用）
        const { data } = await axios.get(`${STRIPE_API}/checkout/sessions`, {
          ...auth,
          params: { limit: 100 },
        })
        const list = (data && data.data) || []
        session =
          list.find(
            (s) =>
              (s.client_reference_id && s.client_reference_id === outTradeNo) ||
              (s.metadata && s.metadata.outTradeNo === outTradeNo),
          ) || null
        if (!session) {
          return { success: false }
        }
      } catch (e) {
        if (e.response && e.response.status >= 400 && e.response.status < 500) {
          return { success: false }
        }
        return null
      }
    }
    // 与 webhook 口径严格一致：仅 payment_status === 'paid' 才算已付款（会话 complete 但 unpaid 必须保持待确认）
    if (!this._isSessionPaid(session)) {
      return { success: false }
    }
    return {
      success: true,
      paidAmount: (session.amount_total || 0) / 100,
      // 优先 payment_intent 供后续退款；否则保留 session id
      tradeNo: session.payment_intent || session.id || sessionId || '',
    }
  }

  async queryRefund(order, config) {
    const refundId = order.channelRefundId || ''
    if (!refundId) {
      return null
    }
    try {
      const { data } = await axios.get(`${STRIPE_API}/refunds/${encodeURIComponent(refundId)}`, {
        timeout: 15000,
        headers: { Authorization: `Bearer ${config.secretKey}` },
      })
      const refundStatus = this._mapRefundStatus(data && data.status)
      if (!refundStatus) {
        return null
      }
      return {
        status: refundStatus,
        refundId: data.id || '',
        message: data.failure_reason || data.status || '',
      }
    } catch (e) {
      return null
    }
  }

  async refund(order, amount, config) {
    // 退款契约：axios 对 4xx/5xx/网络错误一律 throw → 上层按 in-doubt 人工裁决。故意不分类——
    // Stripe 4xx 含 charge_already_refunded（钱已退过）等绝不能自动回滚的场景，统一转人工最安全
    // tradeNo 可能是 pi_...（webhook/查单后）或仍是 cs_...（仅 session）——后者先解析 payment_intent
    let paymentIntent = order.tradeNo || ''
    if (paymentIntent.startsWith('cs_')) {
      const { data: session } = await axios.get(
        `${STRIPE_API}/checkout/sessions/${encodeURIComponent(paymentIntent)}`,
        {
          timeout: 15000,
          headers: { Authorization: `Bearer ${config.secretKey}` },
        },
      )
      paymentIntent = session.payment_intent || ''
    }
    if (!paymentIntent || !String(paymentIntent).startsWith('pi_')) {
      return { success: false, message: '缺少 payment_intent，无法退款' }
    }
    const form = {
      payment_intent: paymentIntent,
      amount: Math.round(Number(amount) * 100),
      'metadata[outTradeNo]': order.outTradeNo || '',
      'metadata[orderId]': order.id || '',
    }
    const { data } = await axios.post(`${STRIPE_API}/refunds`, querystring.stringify(form), {
      timeout: 15000,
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    })
    const refundStatus = this._mapRefundStatus(data && data.status)
    if (refundStatus === 'succeeded') {
      return {
        success: true,
        refundId: data.id || '',
        message: data.status,
      }
    }
    if (refundStatus === 'processing') {
      return {
        success: false,
        pending: true,
        refundId: data.id || '',
        message: data.status,
      }
    }
    if (refundStatus === 'failed') {
      return {
        success: false,
        refundId: data.id || '',
        message: data.failure_reason || data.status,
      }
    }
    throw new Error(`stripe refund status unknown: ${(data && data.status) || 'empty'}`)
  }
}
