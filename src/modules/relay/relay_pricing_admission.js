import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import { isUltrafast } from '../pricing/pricing_model_fallback_pricing.js'
import { mapModel as mapGrokModel } from '../../common/xai_helper.js'
import { getEffectiveModel } from './relay_model_helper.js'
import { parseThinkingModelSuffix } from './translator/relay_translator_thinking.js'

const pricingCandidates = (model) => {
  const name = getEffectiveModel(model).replace(/^models\//, '')
  const base = parseThinkingModelSuffix(name).baseModel
  const canonical = base.replace(/\[1m\]$/i, '').replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, '')
  const candidates = new Set([model, name, base, canonical])
  if (/^gpt-(?:5|6)(?:\.\d+)?(?:-[a-z]+)?-\d{4}-\d{2}-\d{2}$/.test(canonical)) {
    candidates.add(canonical.slice(0, -11))
  }
  if (/^(grok|composer)/i.test(canonical)) {
    candidates.add(mapGrokModel(canonical))
  }
  if (canonical.startsWith('claude-')) {
    candidates.add(canonical.replace(/-v\d+:\d+$/, ''))
  }
  return candidates
}

export const requireBillingModel = (target, { serviceTier, aliases = [] } = {}) => {
  const ultrafast = isUltrafast(serviceTier)
  for (const model of [target, ...aliases]) {
    if (typeof model !== 'string' || !model.trim()) {
      continue
    }
    for (const name of pricingCandidates(model)) {
      if (CostCalculator.hasBillablePrice(name, serviceTier)) {
        return name
      }
      // 已识别的目标模型缺档时不能借用另一个请求模型的价格。
      if (ultrafast && CostCalculator.hasBillablePrice(name)) {
        throw missingPrice(true)
      }
    }
  }
  throw missingPrice(ultrafast)
}

const missingPrice = (ultrafast) =>
  Object.assign(
    new Error(
      ultrafast
        ? '该模型暂未配置极速档（Ultrafast）计费价格 / Ultrafast pricing is unavailable for this model.'
        : '该模型暂未配置计费价格，请联系管理员后再试 / No pricing is configured for this model. Contact the administrator before retrying.',
    ),
    {
      statusCode: 400,
      code: 'model_pricing_unavailable',
      ...(ultrafast ? { param: 'service_tier' } : {}),
    },
  )

export const admitHttpModel = (req, model, requested) => {
  try {
    req._crsBillingModel = requireBillingModel(model, {
      serviceTier: req._serviceTier ?? req.body?.service_tier,
      aliases: [requested, req._relayRouteModel?.mappedModel, req._relayRouteModel?.requestedModel],
    })
  } catch (error) {
    if (error.code === 'model_pricing_unavailable') {
      req._relayOpsCode = error.code
    }
    throw error
  }
}

export const checkRelayPricing = (req, format) => {
  if (req.method !== 'POST') {
    return
  }
  const path = req.path?.replace(/\/+$/, '') ?? ''
  if (/\/(?:count_tokens|input_tokens)$|:countTokens$/.test(path)) {
    return
  }
  const generation = /:(?:generateContent|streamGenerateContent)$/.test(path)
  const interactions = /\/interactions$/.test(path)
  const other =
    /\/(?:embeddings|images\/(?:generations|edits)|videos\/(?:generations|edits|extensions)|audio\/(?:speech|translations|transcriptions))$/.test(
      path,
    )
  if (
    !generation &&
    !interactions &&
    !other &&
    !['openai-chat', 'openai-responses', 'claude-messages'].includes(format)
  ) {
    return
  }
  const pathModel = path.match(/\/models\/([^/]+):(?:generateContent|streamGenerateContent)$/)?.[1]
  const model =
    req._relayRouteModel?.mappedModel ??
    (pathModel ? decodeURIComponent(pathModel) : undefined) ??
    req.params?.modelName ??
    req.body?.model ??
    req.body?.request?.model
  if (typeof model === 'string' && model.trim()) {
    admitHttpModel(req, model)
  } else if (generation) {
    admitHttpModel(req, 'gemini-2.5-flash')
  }
}
