import { env } from '../../../config/env.js'
import { BasePaymentProvider } from './payment_base_payment_provider.js'
// Mock 渠道：不调任何外部服务，仅限非生产环境且显式开启 PAYMENT_MOCK_ENABLED=true 时使用。

const isMockAllowed = () => env.NODE_ENV !== 'production' && env.PAYMENT_MOCK_ENABLED === 'true'

export class MockProvider extends BasePaymentProvider {
  get providerKey() {
    return 'mock'
  }

  get supportedTypes() {
    return ['mock']
  }

  get supportsRefund() {
    return true
  }

  async createPayment(order, _config) {
    if (!isMockAllowed()) {
      throw new Error('Mock 支付渠道未启用')
    }
    return {
      payUrl: `mock://pay/${order.outTradeNo}`,
      qrCode: `mock-qr:${order.outTradeNo}`,
      tradeNo: `MOCK-${order.outTradeNo}`,
    }
  }

  extractOutTradeNo(rawBody) {
    try {
      const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody || {}
      return body.outTradeNo
    } catch (e) {
      return null
    }
  }

  async verifyWebhook(rawBody, _headers, _config, _query) {
    if (!isMockAllowed()) {
      return { success: false }
    }
    let body
    try {
      body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody || {}
    } catch {
      return { success: false }
    }
    return {
      outTradeNo: body.outTradeNo,
      tradeNo: body.tradeNo || `MOCK-${body.outTradeNo}`,
      paidAmount: body.paidAmount === undefined || body.paidAmount === null ? null : Number(body.paidAmount),
      success: body.success !== false,
    }
  }

  async queryOrder(outTradeNo, _config, order = null) {
    if (!isMockAllowed()) {
      return { success: false }
    }
    return {
      success: true,
      paidAmount: order && Number(order.payAmount) > 0 ? Number(order.payAmount) : null,
      tradeNo: `MOCK-${outTradeNo}`,
    }
  }

  async refund(_order, _amount, _config) {
    return { success: true }
  }
}
