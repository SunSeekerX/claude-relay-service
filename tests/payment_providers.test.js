import crypto from 'node:crypto'
import { jest } from '@jest/globals'
import axios from 'axios'
import { EpayProvider } from '../src/modules/payment/payment_epay_provider.js'
import { XunhupayProvider } from '../src/modules/payment/payment_xunhupay_provider.js'
import { StripeProvider } from '../src/modules/payment/payment_stripe_provider.js'
import { AlipayProvider } from '../src/modules/payment/payment_alipay_provider.js'
import { WxpayProvider } from '../src/modules/payment/payment_wxpay_provider.js'
import { initPaymentProviders, resetPaymentProvidersInit, isMockPaymentEnabled } from '../src/modules/payment/payment_providers.js'
import { registry } from '../src/modules/payment/payment_registry.js'
import { balanceScriptService } from '../src/modules/payment/payment_balance_script_service.js'
// 渠道验签单测（纯 crypto 往返，不触发外部请求）：验证各渠道 webhook 验签逻辑正确。



const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex')
const sortedStr = (data) =>
  Object.keys(data)
    .sort()
    .map((k) => `${k}=${data[k]}`)
    .join('&')

describe('epay 验签', () => {
  const config = { key: 'secret123' }

  test('正确签名 + TRADE_SUCCESS 通过', async () => {
    const data = {
      pid: '100',
      out_trade_no: 'P1',
      trade_no: 'T1',
      money: '10.00',
      trade_status: 'TRADE_SUCCESS'
    }
    data.sign = md5(sortedStr(data) + config.key)
    const r = await new EpayProvider().verifyWebhook('', {}, config, data)
    expect(r.success).toBe(true)
    expect(r.outTradeNo).toBe('P1')
    expect(r.paidAmount).toBe(10)
  })

  test('错误签名拒绝', async () => {
    const r = await new EpayProvider().verifyWebhook('', {}, config, {
      out_trade_no: 'P1',
      trade_status: 'TRADE_SUCCESS',
      sign: 'bad'
    })
    expect(r.success).toBe(false)
  })
})

describe('xunhupay 验签', () => {
  const config = { appSecret: 'appsec' }

  test('正确 hash + status OD 通过', async () => {
    const data = { trade_order_id: 'P2', transaction_id: 'WX2', total_fee: '20.00', status: 'OD' }
    data.hash = md5(sortedStr(data) + config.appSecret)
    const r = await new XunhupayProvider().verifyWebhook('', {}, config, data)
    expect(r.success).toBe(true)
    expect(r.outTradeNo).toBe('P2')
  })

  test('篡改金额后 hash 不匹配拒绝', async () => {
    const data = { trade_order_id: 'P2', total_fee: '20.00', status: 'OD' }
    data.hash = md5(sortedStr(data) + config.appSecret)
    data.total_fee = '999.00'
    const r = await new XunhupayProvider().verifyWebhook('', {}, config, data)
    expect(r.success).toBe(false)
  })
})

describe('stripe 验签', () => {
  const secret = 'whsec_test'
  const payload = JSON.stringify({
    type: 'checkout.session.completed',
    data: {
      object: {
        payment_status: 'paid',
        metadata: { outTradeNo: 'P3' },
        payment_intent: 'pi_3',
        amount_total: 1500
      }
    }
  })

  test('正确 HMAC 通过', async () => {
    const t = String(Math.floor(Date.now() / 1000))
    const sig = crypto.createHmac('sha256', secret).update(`${t}.${payload}`, 'utf8').digest('hex')
    const r = await new StripeProvider().verifyWebhook(
      payload,
      { 'stripe-signature': `t=${t},v1=${sig}` },
      { webhookSecret: secret }
    )
    expect(r.success).toBe(true)
    expect(r.outTradeNo).toBe('P3')
    expect(r.paidAmount).toBe(15)
  })

  test('错误 HMAC 拒绝', async () => {
    const t = String(Math.floor(Date.now() / 1000))
    const r = await new StripeProvider().verifyWebhook(
      payload,
      { 'stripe-signature': `t=${t},v1=deadbeef` },
      { webhookSecret: secret }
    )
    expect(r.success).toBe(false)
  })

  test('会话 complete 但 payment_status=unpaid 时 webhook 与 queryOrder 均不得判已付', async () => {
    const unpaidPayload = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_unpaid',
          status: 'complete',
          payment_status: 'unpaid',
          metadata: { outTradeNo: 'P3_UNPAID' },
          payment_intent: 'pi_unpaid',
          amount_total: 1500
        }
      }
    })
    const t = String(Math.floor(Date.now() / 1000))
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${t}.${unpaidPayload}`, 'utf8')
      .digest('hex')
    const provider = new StripeProvider()
    const webhookResult = await provider.verifyWebhook(
      unpaidPayload,
      { 'stripe-signature': `t=${t},v1=${sig}` },
      { webhookSecret: secret }
    )
    expect(webhookResult.success).toBe(false)

    const getSpy = jest.spyOn(axios, 'get').mockResolvedValueOnce({
      data: {
        id: 'cs_unpaid',
        status: 'complete',
        payment_status: 'unpaid',
        amount_total: 1500,
        payment_intent: 'pi_unpaid'
      }
    })
    try {
      const queryResult = await provider.queryOrder(
        'P3_UNPAID',
        { secretKey: 'sk_test' },
        { tradeNo: 'cs_unpaid' }
      )
      expect(queryResult).toEqual({ success: false })
    } finally {
      getSpy.mockRestore()
    }
  })

  test('queryOrder 仅在 payment_status=paid 时返回已付', async () => {
    const provider = new StripeProvider()
    const getSpy = jest.spyOn(axios, 'get').mockResolvedValueOnce({
      data: {
        id: 'cs_paid',
        status: 'complete',
        payment_status: 'paid',
        amount_total: 1500,
        payment_intent: 'pi_paid'
      }
    })
    try {
      const queryResult = await provider.queryOrder(
        'P3_PAID',
        { secretKey: 'sk_test' },
        { tradeNo: 'cs_paid' }
      )
      expect(queryResult).toEqual({
        success: true,
        paidAmount: 15,
        tradeNo: 'pi_paid'
      })
    } finally {
      getSpy.mockRestore()
    }
  })

  test('refund pending 映射为 processing 而非成功，succeeded/failed 各自准确映射', async () => {
    const provider = new StripeProvider()
    const postSpy = jest
      .spyOn(axios, 'post')
      .mockResolvedValueOnce({ data: { id: 're_pending', status: 'pending' } })
      .mockResolvedValueOnce({ data: { id: 're_ok', status: 'succeeded' } })
      .mockResolvedValueOnce({
        data: { id: 're_fail', status: 'failed', failure_reason: 'expired_or_canceled_card' }
      })
    try {
      const order = { id: 'o1', outTradeNo: 'P3', tradeNo: 'pi_3' }
      const pendingRes = await provider.refund(order, 14, { secretKey: 'sk_test' })
      expect(pendingRes).toEqual({
        success: false,
        pending: true,
        refundId: 're_pending',
        message: 'pending'
      })
      expect(postSpy.mock.calls[0][1]).toContain('metadata%5BoutTradeNo%5D=P3')
      expect(postSpy.mock.calls[0][1]).toContain('metadata%5BorderId%5D=o1')

      const okRes = await provider.refund(order, 14, { secretKey: 'sk_test' })
      expect(okRes).toEqual({ success: true, refundId: 're_ok', message: 'succeeded' })

      const failRes = await provider.refund(order, 14, { secretKey: 'sk_test' })
      expect(failRes).toEqual({
        success: false,
        refundId: 're_fail',
        message: 'expired_or_canceled_card'
      })
    } finally {
      postSpy.mockRestore()
    }
  })

  test('refund webhook 与 queryRefund 解析处理中/成功/失败状态', async () => {
    const provider = new StripeProvider()
    const t = String(Math.floor(Date.now() / 1000))
    const refundFailBody = JSON.stringify({
      type: 'refund.failed',
      data: {
        object: {
          id: 're_fail',
          status: 'failed',
          payment_intent: 'pi_3',
          amount: 1400,
          failure_reason: 'lost_or_stolen_card',
          metadata: { outTradeNo: 'P3', orderId: 'o1' }
        }
      }
    })
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${t}.${refundFailBody}`, 'utf8')
      .digest('hex')
    const hook = await provider.verifyWebhook(
      refundFailBody,
      { 'stripe-signature': `t=${t},v1=${sig}` },
      { webhookSecret: secret }
    )
    expect(hook).toMatchObject({
      eventKind: 'refund',
      outTradeNo: 'P3',
      orderId: 'o1',
      refundId: 're_fail',
      refundStatus: 'failed',
      success: true
    })

    const getSpy = jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({ data: { id: 're_1', status: 'pending' } })
      .mockResolvedValueOnce({ data: { id: 're_1', status: 'succeeded' } })
    try {
      expect(
        await provider.queryRefund({ channelRefundId: 're_1' }, { secretKey: 'sk_test' })
      ).toEqual({ status: 'processing', refundId: 're_1', message: 'pending' })
      expect(
        await provider.queryRefund({ channelRefundId: 're_1' }, { secretKey: 'sk_test' })
      ).toEqual({ status: 'succeeded', refundId: 're_1', message: 'succeeded' })
    } finally {
      getSpy.mockRestore()
    }
  })
})

describe('alipay RSA2 验签', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })

  test('应用私钥签名、支付宝公钥验签通过', async () => {
    const data = {
      out_trade_no: 'P4',
      trade_no: 'AL4',
      total_amount: '30.00',
      trade_status: 'TRADE_SUCCESS'
    }
    data.sign = crypto
      .createSign('RSA-SHA256')
      .update(sortedStr(data), 'utf8')
      .sign(privateKey, 'base64')
    const r = await new AlipayProvider().verifyWebhook('', {}, { alipayPublicKey: publicKey }, data)
    expect(r.success).toBe(true)
    expect(r.outTradeNo).toBe('P4')
    expect(r.paidAmount).toBe(30)
  })

  test('错误公钥验签失败', async () => {
    const other = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const data = { out_trade_no: 'P4', total_amount: '30.00', trade_status: 'TRADE_SUCCESS' }
    data.sign = crypto
      .createSign('RSA-SHA256')
      .update(sortedStr(data), 'utf8')
      .sign(privateKey, 'base64')
    const r = await new AlipayProvider().verifyWebhook(
      '',
      {},
      { alipayPublicKey: other.publicKey },
      data
    )
    expect(r.success).toBe(false)
  })
})

describe('wxpay V3 回调 AES-256-GCM 解密', () => {
  const apiV3Key = '12345678901234567890123456789012' // 32 字节

  test('正确密钥解密 + trade_state SUCCESS 通过', async () => {
    const plain = JSON.stringify({
      out_trade_no: 'P5',
      transaction_id: 'wx5',
      trade_state: 'SUCCESS',
      amount: { total: 4000 }
    })
    const nonce = 'abcdefghijkl' // 12 字节
    const aad = 'transaction'
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key), Buffer.from(nonce))
    cipher.setAAD(Buffer.from(aad))
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const ciphertext = Buffer.concat([enc, cipher.getAuthTag()]).toString('base64')
    const body = JSON.stringify({
      resource: { algorithm: 'AEAD_AES_256_GCM', ciphertext, nonce, associated_data: aad }
    })
    const r = await new WxpayProvider().verifyWebhook(body, {}, { apiV3Key })
    expect(r.success).toBe(true)
    expect(r.outTradeNo).toBe('P5')
    expect(r.paidAmount).toBe(40)
  })

  test('错误密钥解密失败', async () => {
    const body = JSON.stringify({
      resource: {
        algorithm: 'AEAD_AES_256_GCM',
        ciphertext: Buffer.from('garbage').toString('base64'),
        nonce: 'abcdefghijkl',
        associated_data: 'transaction'
      }
    })
    const r = await new WxpayProvider().verifyWebhook(body, {}, { apiV3Key: 'x'.repeat(32) })
    expect(r.success).toBe(false)
  })

  test('退款 PROCESSING 返回 pending 而非 success；SUCCESS/ABNORMAL 区分终态', async () => {
    const provider = new WxpayProvider()
    const reqSpy = jest
      .spyOn(provider, '_request')
      .mockResolvedValueOnce({
        status: 'PROCESSING',
        refund_id: 'wxrf_1',
        out_refund_no: 'RFP5'
      })
      .mockResolvedValueOnce({
        status: 'SUCCESS',
        refund_id: 'wxrf_1',
        out_refund_no: 'RFP5'
      })
      .mockResolvedValueOnce({
        status: 'ABNORMAL',
        refund_id: 'wxrf_1',
        out_refund_no: 'RFP5'
      })
    try {
      const order = { outTradeNo: 'P5', payAmount: 40 }
      expect(await provider.refund(order, 14, {})).toEqual({
        success: false,
        pending: true,
        refundId: 'wxrf_1',
        outRefundNo: 'RFP5',
        message: 'PROCESSING'
      })
      expect(await provider.refund(order, 14, {})).toEqual({
        success: true,
        refundId: 'wxrf_1',
        outRefundNo: 'RFP5',
        message: 'SUCCESS'
      })
      expect(await provider.refund(order, 14, {})).toEqual({
        success: false,
        refundId: 'wxrf_1',
        outRefundNo: 'RFP5',
        message: 'ABNORMAL'
      })
    } finally {
      reqSpy.mockRestore()
    }
  })

  test('微信退款回调 REFUND.ABNORMAL 与 REFUND.SUCCESS 正确解密并区分结果', async () => {
    const encrypt = (obj) => {
      const nonce = 'abcdefghijkl'
      const aad = 'refund'
      const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key), Buffer.from(nonce))
      cipher.setAAD(Buffer.from(aad))
      const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()])
      const ciphertext = Buffer.concat([enc, cipher.getAuthTag()]).toString('base64')
      return { algorithm: 'AEAD_AES_256_GCM', ciphertext, nonce, associated_data: aad }
    }
    const provider = new WxpayProvider()
    const abnormalBody = JSON.stringify({
      event_type: 'REFUND.ABNORMAL',
      resource: encrypt({
        out_trade_no: 'P5',
        transaction_id: 'wx5',
        out_refund_no: 'RFP5',
        refund_id: 'wxrf_5',
        refund_status: 'ABNORMAL',
        amount: { total: 4000, refund: 1400 }
      })
    })
    const abnormalRes = await provider.verifyWebhook(abnormalBody, {}, { apiV3Key })
    expect(abnormalRes).toMatchObject({
      eventKind: 'refund',
      outTradeNo: 'P5',
      refundId: 'wxrf_5',
      outRefundNo: 'RFP5',
      refundStatus: 'failed',
      success: true
    })

    const successBody = JSON.stringify({
      event_type: 'REFUND.SUCCESS',
      resource: encrypt({
        out_trade_no: 'P5',
        transaction_id: 'wx5',
        out_refund_no: 'RFP5',
        refund_id: 'wxrf_5',
        refund_status: 'SUCCESS',
        amount: { total: 4000, refund: 1400 }
      })
    })
    const successRes = await provider.verifyWebhook(successBody, {}, { apiV3Key })
    expect(successRes).toMatchObject({
      eventKind: 'refund',
      outTradeNo: 'P5',
      refundStatus: 'succeeded',
      success: true
    })
  })
})

describe('支付验签加固与余额脚本防 SSRF 重定向', () => {
  test('Stripe 拒绝超过 ±300s 时间戳重放与空 webhookSecret', async () => {
    const secret = 'whsec_replay_test'
    const payload = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          payment_status: 'paid',
          metadata: { outTradeNo: 'P_REPLAY' },
          payment_intent: 'pi_r',
          amount_total: 1000,
        },
      },
    })
    const staleTs = String(Math.floor(Date.now() / 1000) - 301)
    const staleSig = crypto.createHmac('sha256', secret).update(`${staleTs}.${payload}`, 'utf8').digest('hex')
    const staleRes = await new StripeProvider().verifyWebhook(
      payload,
      { 'stripe-signature': `t=${staleTs},v1=${staleSig}` },
      { webhookSecret: secret },
    )
    expect(staleRes.success).toBe(false)

    const nowTs = String(Math.floor(Date.now() / 1000))
    const emptySig = crypto.createHmac('sha256', '').update(`${nowTs}.${payload}`, 'utf8').digest('hex')
    const emptySecretRes = await new StripeProvider().verifyWebhook(
      payload,
      { 'stripe-signature': `t=${nowTs},v1=${emptySig}` },
      { webhookSecret: '' },
    )
    expect(emptySecretRes.success).toBe(false)
  })

  test('各渠道在密钥为空时一律验签失败', async () => {
    const epayData = { out_trade_no: 'P1', money: '10.00', trade_status: 'TRADE_SUCCESS' }
    epayData.sign = md5(sortedStr(epayData) + '')
    expect((await new EpayProvider().verifyWebhook('', {}, { key: '' }, epayData)).success).toBe(false)

    const xunhuData = { trade_order_id: 'P2', total_fee: '10.00', status: 'OD' }
    xunhuData.hash = md5(sortedStr(xunhuData) + '')
    expect((await new XunhupayProvider().verifyWebhook('', {}, { appSecret: '' }, xunhuData)).success).toBe(false)

    expect(
      (
        await new AlipayProvider().verifyWebhook(
          '',
          {},
          { alipayPublicKey: '' },
          { out_trade_no: 'P3', trade_status: 'TRADE_SUCCESS', sign: 'abc' },
        )
      ).success,
    ).toBe(false)

    expect((await new WxpayProvider().verifyWebhook('{}', {}, { apiV3Key: '' })).success).toBe(false)
  })

  test('initPaymentProviders 在生产或未显式开启 mock 时不注册 mock 渠道', () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevMock = process.env.PAYMENT_MOCK_ENABLED
    try {
      delete process.env.PAYMENT_MOCK_ENABLED
      process.env.NODE_ENV = 'production'
      registry.reset()
      resetPaymentProvidersInit()
      initPaymentProviders()
      expect(isMockPaymentEnabled()).toBe(false)
      expect(registry.findByKey('mock')).toBeNull()
      expect(registry.findByKey('wxpay')).not.toBeNull()

      // 即使开启 PAYMENT_MOCK_ENABLED=true，生产环境仍禁止注册 mock
      process.env.PAYMENT_MOCK_ENABLED = 'true'
      registry.reset()
      resetPaymentProvidersInit()
      initPaymentProviders()
      expect(isMockPaymentEnabled()).toBe(false)
      expect(registry.findByKey('mock')).toBeNull()

      // 非生产环境显式开启 PAYMENT_MOCK_ENABLED=true 才允许注册 mock
      process.env.NODE_ENV = 'test'
      registry.reset()
      resetPaymentProvidersInit()
      initPaymentProviders()
      expect(isMockPaymentEnabled()).toBe(true)
      expect(registry.findByKey('mock')).not.toBeNull()
    } finally {
      registry.reset()
      resetPaymentProvidersInit()
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = prevNodeEnv
      }
      if (prevMock === undefined) {
        delete process.env.PAYMENT_MOCK_ENABLED
      } else {
        process.env.PAYMENT_MOCK_ENABLED = prevMock
      }
    }
  })

  test('balanceScriptService 禁用 axios 自动重定向（maxRedirects: 0）防 302 绕过 SSRF 校验', async () => {
    const prevFlag = process.env.BALANCE_SCRIPT_ENABLED
    process.env.BALANCE_SCRIPT_ENABLED = 'true'
    let capturedConfig = null
    const origAdapter = axios.defaults.adapter
    axios.defaults.adapter = async (cfg) => {
      capturedConfig = cfg
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config: cfg,
        data: { remaining: 12.5 },
      }
    }
    try {
      const res = await balanceScriptService.execute({
        scriptBody: `({
          request: { url: 'https://example.com/balance', method: 'GET' },
          extractor: (data) => ({ remaining: data.remaining, unit: 'USD' })
        })`,
      })
      expect(capturedConfig).not.toBeNull()
      expect(capturedConfig.maxRedirects).toBe(0)
      expect(res.mapped.balance).toBe(12.5)
    } finally {
      axios.defaults.adapter = origAdapter
      if (prevFlag === undefined) {
        delete process.env.BALANCE_SCRIPT_ENABLED
      } else {
        process.env.BALANCE_SCRIPT_ENABLED = prevFlag
      }
    }
  })
})
