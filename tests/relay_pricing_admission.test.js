import { jest, afterEach, expect, test } from '@jest/globals'

const internal = jest.fn()
jest.unstable_mockModule('../src/common/logger.js', () => ({ logger: new Proxy({}, { get: () => jest.fn() }) }))
jest.unstable_mockModule('../src/modules/pricing/pricing_model_service.js', () => ({
  modelService: { getInternalBillingModel: internal },
}))
const { pricingService } = await import('../src/modules/pricing/pricing_service.js')
const { CostCalculator } = await import('../src/modules/pricing/pricing_cost_calculator.js')
const { checkRelayPricing, requireBillingModel } = await import('../src/modules/relay/relay_pricing_admission.js')
const { createRequestDetailMeta, finalizeRequestDetailMeta } =
  await import('../src/modules/relay/relay_request_detail_helper.js')
const original = pricingService.pricingData
afterEach(() => {
  pricingService.pricingData = original
  internal.mockReset()
})

const model = 'gpt-6.3-astra'
const cost = (name, input, cached = 0, tier = null) =>
  CostCalculator.calculateCost(
    { input_tokens: input, output_tokens: 1000, cache_read_input_tokens: cached },
    name,
    tier,
  )

const promo = Date.parse('2027-03-01T07:59:59.999Z')
test.each([
  ['gpt-6.2-sol', 6, 30, 0.3, 2],
  ['gpt-6.2-astra', 24, 120, 1.2, 2],
  ['gpt-6.1-sol', 12, 60, 0.6, 1],
  ['gpt-6-astra', 60, 300, 6, 1],
])(
  'verified Ultrafast fallback %s honors cached context, TTLs and the Pacific promotion end',
  (name, input, output, read, next) => {
    pricingService.pricingData = {}
    const quote = (tokens, at) =>
      CostCalculator.calculateCost(
        {
          input_tokens: tokens,
          cache_read_input_tokens: 260000,
          cache_creation_input_tokens: 2000,
          cache_write_tokens_details: { ttl_30m_tokens: 1000, ttl_12h_tokens: 1000 },
          output_tokens: 150,
        },
        name,
        'ultrafast',
        at,
      )
    const short = quote(10000, promo)
    expect(short.debug).toMatchObject({ isLongContextRequest: false, pricingSource: 'official-ultrafast' })
    expect(short.pricing.input).toBeCloseTo(input)
    expect(short.pricing.output).toBeCloseTo(output)
    expect(short.pricing.cacheRead).toBeCloseTo(read)
    expect(short.costs.total).toBeCloseTo(
      (10000 * input + 260000 * read + 1000 * input * 3.75 + 150 * output) / 1e6,
      10,
    )
    const long = quote(10001, promo)
    expect(long.debug.isLongContextRequest).toBe(true)
    expect(long.pricing.input).toBeCloseTo(input * 2)
    expect(long.pricing.output).toBeCloseTo(output * 1.5)
    expect(long.pricing.cacheRead).toBeCloseTo(read * 2)
    expect(long.costs.cacheWrite12h).toBeCloseTo((input * 5) / 1000, 10)
    expect(quote(10001, promo + 1).costs.total).toBeCloseTo(long.costs.total * next, 10)
  },
)
test('configured Ultrafast fields, including zero, take precedence in their own tier', () => {
  const name = 'gpt-6.2-sol'
  pricingService.pricingData = {
    [name]: {
      input_cost_per_token: 9e-6,
      input_cost_per_token_ultrafast: 11e-6,
      output_cost_per_token_priority: 22e-6,
      cache_read_input_token_cost_ultrafast: 0,
      output_cost_per_token_above_272k_tokens_ultrafast: 91e-6,
    },
  }
  const quote = (n) => CostCalculator.calculateCost({ input_tokens: n, output_tokens: 5 }, name, 'ultrafast', promo)
  expect(quote(2).pricing.input).toBeCloseTo(11)
  expect(quote(2).pricing.cacheRead).toBe(0)
  expect(quote(2).pricing.output).toBeCloseTo(30)
  expect(quote(2).debug.pricingSource).toBe('mixed-ultrafast')
  expect(quote(300000).pricing.output).toBeCloseTo(91)
  expect(quote(300000).pricing.input).toBeCloseTo(12)
})
test('Ultrafast is checked before dispatch and cannot borrow a different mapped model or fall through to Priority', () => {
  pricingService.pricingData = {}
  const req = { method: 'POST', path: '/v1/responses', body: { model, service_tier: 'ultrafast' } }
  expect(() => checkRelayPricing(req, 'openai-responses')).toThrow(
    expect.objectContaining({
      code: 'model_pricing_unavailable',
      param: 'service_tier',
    }),
  )
  expect(req._relayOpsCode).toBe('model_pricing_unavailable')
  expect(() => requireBillingModel(model, { serviceTier: 'ultrafast', aliases: ['gpt-6.2-sol'] })).toThrow()
  expect(requireBillingModel('gpt-6.2-sol', { serviceTier: 'ultrafast' })).toBe('gpt-6.2-sol')
  expect(cost(model, 1000, 0, 'ultrafast')).toMatchObject({
    costs: { total: 0 },
    usage: { totalTokens: 2000 },
    debug: { pricingSource: 'ultrafast-unpriced' },
  })
  expect(cost(model, 1000, 0, 'priority').costs.total).toBeGreaterThan(0)
})

test('Astra can be admitted before pricing sync and refreshed prices override its fallback', () => {
  pricingService.pricingData = null
  expect(requireBillingModel(model)).toBe(model)
  const sample = CostCalculator.calculateCost(
    { input_tokens: 2001, output_tokens: 496, cache_read_input_tokens: 16384 },
    model,
    'auto',
  )
  expect(sample.debug.pricingSource).toBe('dynamic')
  expect(sample.costs.total).toBeCloseTo(0.0424016, 10)
  expect(cost(model, 2001, 16384).costs.total).toBeCloseTo(0.0625616, 10)
  expect(cost(model, 272000).costs.total).toBeCloseTo(2.216, 10)
  expect(cost(model, 272001, 0, 'priority').costs.total).toBeCloseTo(8.824032, 10)
  pricingService.pricingData = { [model]: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }
  expect(cost(model, 1000).costs.total).toBeCloseTo(0.003, 10)
})

test.each([
  ['grok-4.7', 2, 6, 0.5, 4, 12, 1],
  ['gemini-3.1-pro-preview', 2, 12, 0.2, 4, 18, 0.4],
])('%s uses the long table only above its threshold including cache reads', (name, i, o, c, li, lo, lc) => {
  pricingService.pricingData = {
    [name]: {
      input_cost_per_token: i / 1e6,
      output_cost_per_token: o / 1e6,
      cache_read_input_token_cost: c / 1e6,
      input_cost_per_token_above_200k_tokens: li / 1e6,
      output_cost_per_token_above_200k_tokens: lo / 1e6,
      cache_read_input_token_cost_above_200k_tokens: lc / 1e6,
    },
  }
  expect(cost(name, 190000, 10000).costs.total).toBeCloseTo((190000 * i + 10000 * c + 1000 * o) / 1e6, 10)
  expect(cost(name, 190001, 10000).costs.total).toBeCloseTo((190001 * li + 10000 * lc + 1000 * lo) / 1e6, 10)
  expect(cost(name, 300000).costs.total).toBeCloseTo((300000 * li + 1000 * lo) / 1e6, 10)
})

test('estimated, metadata-only and unrelated model prices cannot authorize a new charge', () => {
  pricingService.pricingData = {
    'gpt-5': { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
    meta: { mode: 'chat' },
  }
  pricingService.getModelPricing('gpt-5-unpriced')
  for (const name of ['gpt-5-unpriced', 'gpt-5.6-unreleased', 'meta', 'unknown', 'missing']) {
    expect(() => requireBillingModel(name)).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'model_pricing_unavailable' }),
    )
  }
  expect(requireBillingModel(`vendor/${model}`)).toBe(`vendor/${model}`)
  expect(requireBillingModel('gpt-6.2-sol')).toBe('gpt-6.2-sol')
})

test('route mapping preserves an admitted model for settlement under an opaque deployment name', () => {
  pricingService.pricingData = {}
  const req = {
    method: 'POST',
    path: '/v1/responses',
    body: { model: 'deployment-blue' },
    _relayRouteModel: { requestedModel: model, mappedModel: 'deployment-blue' },
  }
  checkRelayPricing(req, 'openai-responses')
  const meta = finalizeRequestDetailMeta(createRequestDetailMeta(req))
  expect(CostCalculator.resolveBillingModel('deployment-blue', meta.billingModel)).toBe(model)
  expect(CostCalculator.resolveBillingModel('gpt-6.2-sol', meta.billingModel)).toBe('gpt-6.2-sol')
})

test('discovery, count and lookup calls do not require a generation price', () => {
  pricingService.pricingData = {}
  for (const [method, path] of [
    ['GET', '/models'],
    ['POST', '/v1/responses/input_tokens'],
    ['POST', '/v1/messages/count_tokens'],
    ['POST', '/v1beta/models/x:countTokens'],
  ]) {
    expect(() => checkRelayPricing({ method, path, body: { model: 'missing' } }, 'openai-responses')).not.toThrow()
  }
  expect(() =>
    checkRelayPricing(
      { method: 'POST', path: '/v1beta/models/unknown-text:generateContent', body: {} },
      'gemini-generate',
    ),
  ).toThrow('No pricing')
})
