import { EventEmitter } from 'node:events'
import { jest } from '@jest/globals'
import { logger } from '../src/common/logger.js'
import { createRequestDetailMeta } from '../src/modules/relay/relay_request_detail_helper.js'
import { grokMediaPricingOverlayService } from '../src/modules/pricing/pricing_grok_media_overlay_service.js'
import { redis } from '../src/infra/redis.js'
import { apiKeyService } from '../src/modules/apikey/apikey_service.js'
import { serviceRatesService } from '../src/modules/payment/payment_service_rates_service.js'
import { CostCalculator } from '../src/modules/pricing/pricing_cost_calculator.js'
import { modelService } from '../src/modules/pricing/pricing_model_service.js'
import { pricingService } from '../src/modules/pricing/pricing_service.js'
import {
  assertAndSanitizePricing,
  internalToLiteLLM,
  litellmToInternalModel,
  sanitizeMetadataForStore,
  toPublicPricingEntry,
} from '../src/modules/pricing/pricing_model_pricing_convert.js'
import {
  ModelPromoService,
  PROMO_SNAPSHOT,
  isModelPromoActiveAt,
  modelPromoService,
  normalizePromoServiceTier,
  sanitizeModelPromo,
} from '../src/modules/pricing/pricing_model_promo_service.js'
import {
  PROMO_TIER_OPTIONS,
  buildPromoPayload,
  formatPromoDiscount,
  promoMatchesTier,
} from '../web/admin-spa/src/libs/model_promo.js'
import { buildModelPricingDetailView } from '../web/admin-spa/src/libs/model_pricing_detail_format.js'

const createMockRedisBus = () => {
  const hashes = new Map()
  const bus = new EventEmitter()

  const makeClient = () => {
    const subEmitter = new EventEmitter()
    let subscribedChannel = null
    const onBus = (channel, payload) => {
      if (subscribedChannel === channel) {
        subEmitter.emit('message', channel, payload)
      }
    }
    bus.on('pub', onBus)

    return {
      status: 'ready',
      async hgetall(key) {
        const map = hashes.get(key)
        return map ? Object.fromEntries(map.entries()) : {}
      },
      async hset(key, field, value) {
        if (!hashes.has(key)) {
          hashes.set(key, new Map())
        }
        const existed = hashes.get(key).has(field)
        hashes.get(key).set(field, value)
        return existed ? 0 : 1
      },
      async hdel(key, field) {
        const map = hashes.get(key)
        if (!map || !map.has(field)) {
          return 0
        }
        map.delete(field)
        return 1
      },
      async publish(channel, message) {
        bus.emit('pub', channel, message)
        return 1
      },
      duplicate() {
        return {
          status: 'ready',
          on(event, handler) {
            subEmitter.on(event, handler)
          },
          subscribe(channel, cb) {
            subscribedChannel = channel
            cb?.(null, 1)
          },
          async unsubscribe() {
            subscribedChannel = null
          },
          disconnect() {
            subscribedChannel = null
            bus.off('pub', onBus)
          },
        }
      },
    }
  }

  return {
    createProvider() {
      const client = makeClient()
      return () => ({
        getClient: () => client,
        getClientSafe: () => client,
      })
    },
  }
}

describe('ModelPromoService, CostCalculator & UI detail regressions', () => {
  let savedPricingData
  let savedImportedModels

  beforeEach(() => {
    jest.spyOn(grokMediaPricingOverlayService, 'getEffectiveModelPricingSync').mockReturnValue(null)
    savedPricingData = pricingService.pricingData
    savedImportedModels = modelService.importedModels
    modelPromoService.promos = new Map()
    modelService.importedModels = new Map()
    pricingService.pricingData = {
      'gpt-6.3-astra': {
        litellm_provider: 'openai',
        mode: 'chat',
        supports_service_tier: true,
        input_cost_per_token: 8e-6,
        output_cost_per_token: 40e-6,
        cache_read_input_token_cost: 0.4e-6,
        cache_creation_input_token_cost: 10e-6,
        cache_creation_input_token_cost_above_12hr: 20e-6,
        input_cost_per_token_priority: 16e-6,
        output_cost_per_token_priority: 80e-6,
        cache_read_input_token_cost_priority: 0.8e-6,
        cache_creation_input_token_cost_priority: 20e-6,
        cache_creation_input_token_cost_above_12hr_priority: 40e-6,
        input_cost_per_token_batches: 4e-6,
        output_cost_per_token_batches: 20e-6,
        cache_read_input_token_cost_batches: 0.2e-6,
        cache_creation_input_token_cost_batches: 5e-6,
        cache_creation_input_token_cost_above_12hr_batches: 10e-6,
      },
    }
  })

  afterEach(() => {
    modelPromoService.promos = new Map()
    modelService.importedModels = savedImportedModels
    jest.restoreAllMocks()
    pricingService.pricingData = savedPricingData
  })

  test('Issue #9: strict boolean & factor validation rejects "false" string and tiny rounding-to-0 factors', () => {
    const clean = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      label: '限时6.8折',
    })
    expect(clean).toEqual({
      enabled: true,
      mode: 'multiplier',
      factor: '0.68',
      applyTo: 'user_only',
      showToClient: true,
      label: '限时6.8折',
    })

    // String "false" must NOT be coerced to enabled=true
    expect(() => sanitizeModelPromo({ enabled: 'false', factor: '0.68' })).toThrow(/布尔值/)
    expect(() => sanitizeModelPromo({ enabled: 1, factor: '0.68' })).toThrow(/布尔值/)
    expect(() => buildPromoPayload({ enabled: 'false', factor: '0.68' })).toThrow(/布尔值/)

    // Tiny positive numbers that would round to 0 must be rejected
    expect(() => sanitizeModelPromo({ enabled: true, factor: '0' })).toThrow()
    expect(() => sanitizeModelPromo({ enabled: true, factor: '1e-9' })).toThrow()
    expect(() => sanitizeModelPromo({ enabled: true, factor: 0.0000001 })).toThrow()
    expect(() => buildPromoPayload({ enabled: true, factor: '1e-9' })).toThrow()
    expect(() => sanitizeModelPromo({ enabled: true, factor: '1.2' })).toThrow()
    for (const factor of ['0.0000999', '1.0000001']) {
      expect(() => buildPromoPayload({ enabled: true, factor })).toThrow()
      expect(() => sanitizeModelPromo({ enabled: true, factor })).toThrow()
    }
    for (const enabled of [undefined, null]) {
      expect(() => buildPromoPayload({ enabled })).toThrow()
      expect(() => sanitizeModelPromo({ enabled })).toThrow()
    }
    expect(formatPromoDiscount(buildPromoPayload({ enabled: true, factor: '0.0001' }))).toBe('0.001折')
  })

  test('Issue #1: importing internal model during active promo never persists or leaks stale _promo after cancellation', () => {
    const promo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      applyTo: 'user_only',
      showToClient: true,
    })
    modelPromoService.promos.set('gpt-6.3-astra', promo)

    const effectiveDuringPromo = pricingService.getEffectivePricingData()
    expect(effectiveDuringPromo['gpt-6.3-astra']._promo).toMatchObject({ factor: '0.68' })

    // Simulate importing into internal models from effectivePricingData while promo is active
    const internalRecord = litellmToInternalModel('gpt-6.3-astra', effectiveDuringPromo['gpt-6.3-astra'])
    expect(internalRecord.metadata._promo).toBeUndefined()
    expect(sanitizeMetadataForStore(effectiveDuringPromo['gpt-6.3-astra'])._promo).toBeUndefined()

    // Even if historical dirty metadata in Redis had _promo, internalToLiteLLM and getEffectivePricingData strip it
    const dirtyRecord = {
      ...internalRecord,
      metadata: { ...internalRecord.metadata, _promo: promo },
    }
    expect(internalToLiteLLM(dirtyRecord)._promo).toBeUndefined()
    modelService.importedModels.set('gpt-6.3-astra', dirtyRecord)

    // Cancel promo
    modelPromoService.promos.delete('gpt-6.3-astra')
    const effectiveAfterCancel = pricingService.getEffectivePricingData()
    expect(effectiveAfterCancel['gpt-6.3-astra']._promo).toBeUndefined()
    expect(toPublicPricingEntry(effectiveAfterCancel['gpt-6.3-astra'])._promo).toBeUndefined()
  })

  test('Issue #2: promo on gpt-6.3-astra does NOT discount independently priced vendor/gpt-6.3-astra', () => {
    pricingService.pricingData['vendor/gpt-6.3-astra'] = {
      litellm_provider: 'openrouter',
      mode: 'chat',
      input_cost_per_token: 12e-6,
      output_cost_per_token: 60e-6,
    }
    const promo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      applyTo: 'base',
      showToClient: true,
    })
    modelPromoService.promos.set('gpt-6.3-astra', promo)

    expect(modelPromoService.getPromo('gpt-6.3-astra')).toMatchObject({ factor: '0.68' })
    expect(modelPromoService.getPromo('gpt-6.3-astra[1m]')).toMatchObject({ factor: '0.68' })
    expect(modelPromoService.getPromo('vendor/gpt-6.3-astra')).toBeNull()
    expect(modelPromoService.resolveDiscount('vendor/gpt-6.3-astra')).toEqual({ userFactor: 1, baseFactor: 1 })

    const vendorCost = CostCalculator.calculateCost(
      { input_tokens: 1_000_000, output_tokens: 0 },
      'vendor/gpt-6.3-astra',
    )
    // Must stay full $12/M, NOT $8.16/M
    expect(vendorCost.costs.total).toBeCloseTo(12, 6)
  })

  const model = 'gpt-6.3-astra'
  const promo = { enabled: true, factor: '0.68', applyTo: 'user_only' }
  const mockBilling = () => {
    jest.spyOn(redis, 'getApiKey').mockResolvedValue({ id: 'k-test' })
    jest.spyOn(serviceRatesService, 'getServiceRate').mockResolvedValue(1)
    for (const method of [
      'incrementDailyCost',
      'incrementTokenUsage',
      'incrementAccountUsage',
      'touchApiKeyLastUsed',
      'addUsageRecord',
    ]) {
      jest.spyOn(redis, method).mockResolvedValue(true)
    }
    for (const method of ['_captureRequestDetail', '_publishUsageRecordEvent', '_recordBoundGroupCost']) {
      jest.spyOn(apiKeyService, method).mockResolvedValue(undefined)
    }
    jest.spyOn(logger, 'error')
  }

  const settle = (path, requestMeta) => {
    const args = ['k-test', { input_tokens: 100_000, output_tokens: 0 }, model, 'acc-1', 'openai']
    return path === 'details'
      ? apiKeyService.recordUsageWithDetails(...args, requestMeta)
      : apiKeyService.recordUsage(...args, null, requestMeta)
  }

  test.each(['basic', 'details'])('settlement %s finishes the whole ledger path across endAt', async (path) => {
    mockBilling()
    const end = Date.parse('2026-12-15T12:00:00.000Z')
    jest.spyOn(Date, 'now').mockReturnValue(end + 1000)
    for (const applyTo of ['user_only', 'base']) {
      modelPromoService.promos.set(model, sanitizeModelPromo({ ...promo, applyTo, endAt: new Date(end).toISOString() }))
      const result = await settle(path, { requestStartedAt: new Date(end - 1).toISOString() })
      const realCost = applyTo === 'base' ? 0.544 : 0.8
      expect(result.ratedCost).toBeCloseTo(0.544, 8)
      expect(result.realCost).toBeCloseTo(realCost, 8)
      expect(redis.incrementDailyCost.mock.calls.at(-1)[1]).toBeCloseTo(0.544, 8)
      expect(redis.incrementAccountUsage.mock.calls.at(-1)[10]).toBeCloseTo(realCost, 8)
      expect(redis.addUsageRecord.mock.calls.at(-1)[1]).toMatchObject({ cost: 0.544, realCost })
      expect((await settle(path, { requestStartedAt: end })).ratedCost).toBeCloseTo(0.8, 8)
    }
    expect(redis.addUsageRecord).toHaveBeenCalledTimes(4)
    expect(apiKeyService._publishUsageRecordEvent).toHaveBeenCalledTimes(4)
    expect(logger.error).not.toHaveBeenCalled()
  })

  test.each(['basic', 'details'])('settlement %s locks discounts, including the absence of one, at start', async (path) => {
    mockBilling()
    const client = createMockRedisBus().createProvider()
    jest.spyOn(modelPromoService, '_getRedis').mockImplementation(client)
    const start = () => {
      const at = Date.now()
      return { requestStartedAt: at, [PROMO_SNAPSHOT]: modelPromoService.capture(at) }
    }
    try {
      await modelPromoService.initialize()
      const full = start()
      await modelPromoService.setPromo(model, promo)
      const userOnly = start()
      await modelPromoService.setPromo(model, { ...promo, applyTo: 'base' })
      const base = start()
      await modelPromoService.removePromo(model)
      for (const [request, expected, raw] of [
        [full, 0.8, 0.8],
        [userOnly, 0.544, 0.8],
        [base, 0.544, 0.544],
        [start(), 0.8, 0.8],
      ]) {
        const result = await settle(path, createRequestDetailMeta(request))
        expect(result.ratedCost).toBeCloseTo(expected, 8)
        expect(result.realCost).toBeCloseTo(raw, 8)
      }
      expect(redis.addUsageRecord).toHaveBeenCalledTimes(4)
      expect(logger.error).not.toHaveBeenCalled()
    } finally {
      modelPromoService.cleanup()
    }
  })

  test('independent [1m] prices win, catalog-only records still inherit the base model', () => {
    const alias = model + '[1m]'
    const usage = { input_tokens: 100_000 }
    modelPromoService.promos.set(model, promo)
    modelService.importedModels.set(alias, { name: alias })
    expect(CostCalculator.calculateCost(usage, alias).userPromoMultiplier).toBe(0.68)
    pricingService.pricingData[alias] = { input_cost_per_token: 12e-6, output_cost_per_token: 60e-6 }
    expect(CostCalculator.calculateCost(usage, alias).costs.total).toBeCloseTo(1.2)
    expect(CostCalculator.calculateCost(usage, alias).userPromoMultiplier).toBe(1)
    modelPromoService.promos.set(alias, { ...promo, applyTo: 'base' })
    expect(CostCalculator.calculateCost(usage, alias).costs.total).toBeCloseTo(0.816, 8)
    modelService.importedModels.set(alias, { name: alias, pricing: { input_per_million_tokens: '14' } })
    expect(CostCalculator.calculateCost(usage, alias).costs.total).toBeCloseTo(0.952, 8)
  })

  test('internal price conversion retains 12h, separates offline Batch and resolves missing Flex', () => {
    const source = pricingService.pricingData[model]
    delete source.supports_service_tier
    Object.assign(source, {
      input_cost_per_token_above_272k_tokens: 16e-6,
      cache_creation_input_token_cost_above_12hr_above_272k_tokens: 42e-6,
      cache_creation_input_token_cost_above_12hr_above_272k_tokens_priority: 82e-6,
      input_cost_per_token_above_272k_tokens_priority: 32e-6,
      input_cost_per_token_above_272k_tokens_batches: 8e-6,
    })
    const record = litellmToInternalModel(model, source)
    record.pricing = assertAndSanitizePricing(record.pricing)
    expect(record.pricing.flex_pricing).toBeUndefined()
    expect(record.pricing.batch_pricing.input_per_million_tokens).toBe('4')
    modelService.importedModels.set(model, record)
    modelPromoService.promos.set(model, promo)
    const entry = pricingService.getEffectivePricingData()[model]
    expect(entry.cache_creation_input_token_cost_above_12hr_above_272k_tokens_priority).toBe(82e-6)
    expect(entry.cache_creation_input_token_cost_above_12hr_above_272k_tokens).toBe(42e-6)
    const view = buildModelPricingDetailView(model, toPublicPricingEntry(entry))
    expect(view.baseParts.find((p) => p.label === '缓存写12h').value).toBe('$13.60')
    expect(view.tierLines.find((row) => row.label === 'Flex').parts[0].value).toBe('$5.44')
    expect(view.tierLines.find((row) => row.label === 'Batch').parts[0].value).toBe('$4.00')
    const old = { ...record, pricing: { input_per_million_tokens: '8', output_per_million_tokens: '40' } }
    modelService.importedModels.set(model, old)
    modelPromoService.promos.set(model, { ...promo, tiers: ['flex'] })
    const legacy = pricingService.getEffectivePricingData()[model]
    expect(legacy.cache_creation_input_token_cost_above_12hr).toBeCloseTo(20e-6, 12)
    expect(legacy.input_cost_per_token_flex).toBeCloseTo(8e-6, 12)
    expect(pricingService.getEffectivePricingData({ forImport: true })[model]._promo).toBeUndefined()
  })

  test('Ultrafast display uses the same eligibility as billing for vendor and incomplete prices', () => {
    const vendor = 'vendor/gpt-6.2-astra'
    const at = Date.parse('2026-12-15T12:00:00Z')
    pricingService.pricingData[vendor] = { input_cost_per_token: 8e-6, output_cost_per_token: 40e-6 }
    modelPromoService.promos.set(vendor, { ...promo, tiers: ['ultrafast'] })
    pricingService.pricingData[model].input_cost_per_token_ultrafast = 24e-6
    const entries = pricingService.getEffectivePricingData({ at })
    expect(CostCalculator.hasBillablePrice(model, 'ultrafast')).toBe(false)
    expect(entries[model].input_cost_per_token_ultrafast).toBeUndefined()
    const view = buildModelPricingDetailView(vendor, toPublicPricingEntry(entries[vendor]))
    expect(view.tierLines.find((row) => row.label === 'Ultrafast').parts[0].value).toBe('$16.32')
    expect(pricingService.getEffectivePricingData({ forImport: true })[vendor].input_cost_per_token_ultrafast)
      .toBeUndefined()
    const charge = CostCalculator.calculateCost({ input_tokens: 100000 }, vendor, 'ultrafast', at)
    expect(charge.costs.total * charge.userPromoMultiplier).toBeCloseTo(1.632, 8)
  })

  test('Issue #4: bundled fallback models (e.g. gpt-6.3-astra when missing from seed JSON) appear in effective price table with promo', () => {
    // Seed JSON lacks gpt-6.3-astra entirely
    pricingService.pricingData = {
      'gpt-4o': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 2.5e-6,
        output_cost_per_token: 10e-6,
      },
    }
    const promo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      applyTo: 'user_only',
      showToClient: true,
    })
    modelPromoService.promos.set('gpt-6.3-astra', promo)

    const effective = pricingService.getEffectivePricingData()
    expect(effective['gpt-6.3-astra']).toBeDefined()
    expect(effective['gpt-6.3-astra'].input_cost_per_token).toBeCloseTo(8e-6, 12)
    expect(effective['gpt-6.3-astra']._promo).toMatchObject({ enabled: true, factor: '0.68' })

    const pub = toPublicPricingEntry(effective['gpt-6.3-astra'])
    expect(pub._promo).toMatchObject({ enabled: true, factor: '0.68' })
  })

  test('Issue #5: multi-instance ModelPromoService syncs setPromo and removePromo across shared Redis via Pub/Sub', async () => {
    const mockBus = createMockRedisBus()
    const instanceA = new ModelPromoService({ redisProvider: mockBus.createProvider() })
    const instanceB = new ModelPromoService({ redisProvider: mockBus.createProvider() })

    await instanceA.initialize()
    await instanceB.initialize()

    try {
      await instanceA.setPromo('gpt-6.3-astra', {
        enabled: true,
        factor: '0.68',
        applyTo: 'user_only',
        showToClient: true,
      })
      await new Promise((resolve) => setImmediate(resolve))
      expect(instanceB.getPromo('gpt-6.3-astra')).toMatchObject({ enabled: true, factor: '0.68' })

      await instanceA.removePromo('gpt-6.3-astra')
      await new Promise((resolve) => setImmediate(resolve))
      expect(instanceB.getPromo('gpt-6.3-astra')).toBeNull()
    } finally {
      instanceA.cleanup()
      instanceB.cleanup()
    }
  })

  test('a delayed older read cannot undo the last cancellation or change in-flight snapshots', async () => {
    const bus = createMockRedisBus()
    const writer = new ModelPromoService({ redisProvider: bus.createProvider() })
    const provider = bus.createProvider()
    const reader = new ModelPromoService({ redisProvider: provider })
    await writer.initialize()
    await reader.initialize()
    const client = provider().getClient()
    const read = client.hgetall.bind(client)
    let release
    const gate = new Promise((resolve) => { release = resolve })
    jest.spyOn(client, 'hgetall').mockImplementationOnce(async (key) => {
      const stored = await read(key)
      await gate
      return stored
    })
    try {
      await writer.setPromo(model, promo)
      const snapshot = reader.capture()
      await writer.removePromo(model)
      release()
      await reader.ensureFresh()
      expect(reader.getPromo(model)).toBeNull()
      expect(reader.getPromo(model, snapshot).factor).toBe('0.68')
      expect(client.hgetall).toHaveBeenCalledTimes(2)
    } finally {
      release()
      writer.cleanup()
      reader.cleanup()
    }
  })

  test('Issue #6 & #7: detail view separates Flex ($5.44/M) from undiscounted Batch ($4.00/M), displays 12h cache write ($13.60/M) and Ultrafast promo', () => {
    // Promo option label is 'Flex', not 'Flex / Batch', and batch does not match flex tier
    const flexOpt = PROMO_TIER_OPTIONS.find((item) => item.value === 'flex')
    expect(flexOpt?.label).toBe('Flex')
    expect(normalizePromoServiceTier('batch')).toBe('standard')
    expect(promoMatchesTier({ enabled: true, factor: '0.68', tiers: ['flex'] }, 'batch')).toBe(false)

    const promo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      applyTo: 'user_only',
      showToClient: true,
    })
    modelPromoService.promos.set('gpt-6.3-astra', promo)
    const effective = pricingService.getEffectivePricingData()
    const detail = buildModelPricingDetailView('gpt-6.3-astra', effective['gpt-6.3-astra'], {
      promo,
      nowMs: Date.parse('2026-12-15T12:00:00Z'),
    })

    // Base 12h cache write: $20.00 -> $13.60
    const base12h = detail.baseParts.find((p) => p.label === '缓存写12h')
    expect(base12h).toMatchObject({
      label: '缓存写12h',
      originalValue: '$20.00',
      value: '$13.60',
      changed: true,
    })

    // Flex settles at $8 * 0.68 = $5.44/M (matching pricingService._resolveServiceTierSuffix('flex'))
    const flexBilling = CostCalculator.calculateCost(
      { input_tokens: 1_000_000, output_tokens: 0 },
      'gpt-6.3-astra',
      'flex',
    )
    expect(flexBilling.costs.total * flexBilling.userPromoMultiplier).toBeCloseTo(
      5.44,
      6,
    )
    const flexLine = detail.tierLines.find((line) => line.label === 'Flex')
    expect(flexLine).toBeDefined()
    expect(flexLine.parts.find((p) => p.label === '输入')).toMatchObject({
      originalValue: '$8.00',
      value: '$5.44',
      changed: true,
    })

    // Batch (*_batches) stays undiscounted at $4.00/M (never $2.72/M)
    const batchLine = detail.tierLines.find((line) => line.label === 'Batch')
    expect(batchLine).toBeDefined()
    expect(batchLine.parts.find((p) => p.label === '输入')).toMatchObject({
      value: '$4.00',
      changed: false,
    })

    // Ultrafast-only promo on model with official Ultrafast rates (e.g. gpt-6.2-astra) shows discounted Ultrafast tier
    const ufPromo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      tiers: ['ultrafast'],
      showToClient: true,
    })
    modelPromoService.promos.set('gpt-6.2-astra', ufPromo)
    const at = Date.parse('2026-12-15T12:00:00Z')
    const effectiveWithUf = pricingService.getEffectivePricingData({ at })
    const ufDetail = buildModelPricingDetailView('gpt-6.2-astra', effectiveWithUf['gpt-6.2-astra'], {
      promo: ufPromo,
      nowMs: Date.parse('2026-12-15T12:00:00Z'),
    })
    const ufLine = ufDetail.tierLines.find((line) => line.label === 'Ultrafast')
    expect(ufLine).toBeDefined()
    // Standard base input is NOT discounted when tiers=['ultrafast'], while Ultrafast input ($24 -> $16.32) IS discounted
    expect(ufDetail.baseParts.find((p) => p.label === '输入')?.changed).toBe(false)
    expect(ufLine.parts.find((p) => p.label === '输入')).toMatchObject({
      originalValue: '$24.00',
      value: '$16.32',
      changed: true,
    })
    const after = Date.parse('2027-03-01T08:00:00.000Z')
    const newRates = pricingService.getEffectivePricingData({ at: after })['gpt-6.2-astra']
    const later = buildModelPricingDetailView('gpt-6.2-astra', newRates, { nowMs: after })
    expect(later.tierLines.find((row) => row.label === 'Ultrafast').parts[0].value).toBe('$32.64')
  })

  test('Issue #8: base promo scales multimodal breakdown fields (image/audio/video/request/query/unit) alongside totalCost', () => {
    pricingService.pricingData['grok-imagine-test'] = {
      litellm_provider: 'xai',
      mode: 'image_generation',
      input_cost_per_token: 0,
      output_cost_per_token: 0,
      output_cost_per_image: 0.02,
      input_cost_per_audio_per_second: 0.01,
      output_cost_per_video_per_second: 0.05,
    }
    const promo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      applyTo: 'base',
      showToClient: true,
    })
    modelPromoService.promos.set('grok-imagine-test', promo)

    const imgCost = CostCalculator.calculateCost({ image_count: 1 }, 'grok-imagine-test')
    expect(imgCost.costs.total).toBeCloseTo(0.0136, 6)
    expect(imgCost.costs.unit).toBeCloseTo(0.0136, 6)
    expect(imgCost.costs.imageOutput).toBeCloseTo(0.0136, 6)

    const avCost = CostCalculator.calculateCost(
      { audio_input_seconds: 10, video_output_seconds: 2 },
      'grok-imagine-test',
    )
    // (10 * 0.01 + 2 * 0.05) * 0.68 = 0.20 * 0.68 = 0.136
    expect(avCost.costs.audioInput).toBeCloseTo(0.068, 6)
    expect(avCost.costs.videoOutput).toBeCloseTo(0.068, 6)
    expect(avCost.costs.unit).toBeCloseTo(0.136, 6)
    expect(avCost.costs.total).toBeCloseTo(0.136, 6)

    // Detail view also shows discounted multimodal image price
    const mmDetail = buildModelPricingDetailView(
      'grok-imagine-test',
      pricingService.getEffectivePricingData()['grok-imagine-test'],
      { promo, nowMs: Date.parse('2026-12-15T12:00:00Z') },
    )
    expect(mmDetail.multimodalLine).toContain('$0.0136/张 (原价 $0.02/张)')
  })

  test('time window and public pricing projection respect showToClient and expiration', () => {
    const promo = sanitizeModelPromo({
      enabled: true,
      factor: '0.68',
      startAt: '2026-12-15T00:00:00Z',
      endAt: '2026-12-31T00:00:00Z',
      showToClient: true,
    })
    expect(isModelPromoActiveAt(promo, Date.parse('2026-12-14T23:59:59Z'))).toBe(false)
    expect(isModelPromoActiveAt(promo, Date.parse('2026-12-15T00:00:00Z'))).toBe(true)
    expect(isModelPromoActiveAt(promo, Date.parse('2026-12-31T00:00:00Z'))).toBe(false)

    modelPromoService.promos.set('gpt-6.3-astra', promo)
    const effective = pricingService.getEffectivePricingData()
    const pubVisible = toPublicPricingEntry(effective['gpt-6.3-astra'])
    expect(pubVisible._promo).toMatchObject({ enabled: true, factor: '0.68', showToClient: true })

    const hidden = sanitizeModelPromo({ enabled: true, factor: '0.68', showToClient: false })
    const pubHidden = toPublicPricingEntry({ ...effective['gpt-6.3-astra'], _promo: hidden })
    expect(pubHidden._promo).toBeUndefined()
  })
})
