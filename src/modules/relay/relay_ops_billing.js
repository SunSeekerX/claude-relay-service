import { opsBuffer, safeId } from './relay_ops_metrics.js'
import { observedTier } from './relay_request_detail_helper.js'
import { logger } from '../../common/logger.js'
import { pricingService } from '../pricing/pricing_service.js'

export const billingFindings = (record) => {
  const audit = record.billingAudit
  const findings = []
  if (!audit) {
    return ['计费快照缺失']
  }
  if (audit.pricingSource === 'ultrafast-unpriced') {
    return ['上游返回 Ultrafast 但缺少同档价格，用量已保留，未扣款，请人工核实']
  }
  if (audit.pricingSource === 'unknown-fallback') {
    findings.push('使用了未知模型兜底价')
  }
  if (record.totalTokens > 0 && audit.baseCost === 0) {
    findings.push('有用量且价表费用为零，请核对免费定价')
  }
  if (
    !Number.isFinite(audit.ratedCost) ||
    !Number.isFinite(audit.baseCost) ||
    audit.baseCost < 0 ||
    audit.ratedCost < 0
  ) {
    findings.push('计费金额无效')
  }
  if (
    record.realCostSource === 'upstream' &&
    Number.isFinite(audit.realCost) &&
    Math.abs(audit.realCost - audit.baseCost) > Math.max(0.01, Math.abs(audit.baseCost) * 0.2)
  ) {
    findings.push('上游成本与价表费用差异超过 20% 且超过 $0.01')
  }
  const raw = audit.upstreamUsage
  const input = raw?.input_tokens ?? raw?.prompt_tokens
  const reads = raw?.input_tokens_details?.cached_tokens ?? raw?.prompt_tokens_details?.cached_tokens
  const writes = raw?.input_tokens_details?.cache_write_tokens ?? raw?.prompt_tokens_details?.cache_write_tokens
  if (Number.isFinite(input) && Number(reads ?? 0) + Number(writes ?? 0) > input) {
    findings.push('上游缓存分桶合计大于输入')
  }
  if ((record.cacheWrite12hTokens ?? 0) + (record.cacheWrite30mTokens ?? 0) > record.cacheCreateTokens) {
    findings.push('缓存分时写入超过缓存写入总量')
  }
  const p = audit.pricingSnapshot
  const context = record.inputTokens + record.cacheCreateTokens + record.cacheReadTokens
  if (record.isLongContext === false && context > 100000 && record.model) {
    const table = pricingService.getModelPricing(record.model, { allowEstimate: false })
    const claude = record.model.includes('claude') || table?.litellm_provider === 'anthropic'
    if (
      table &&
      Object.keys(table).some((field) => {
        const match = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(field)
        if (!match || !Number.isFinite(table[field])) {
          return false
        }
        const threshold = Number(match[1]) * 1000
        return context > threshold && (!claude || threshold === 100000)
      })
    ) {
      findings.push('输入量已超过价表阈值，计费记录未标记长上下文')
    }
  }
  if (
    p &&
    !record.toolCost &&
    !record.cacheWrite12hTokens &&
    !record.ephemeral1hTokens &&
    ['input', 'output', 'cacheRead', 'cacheWrite'].every((key) => Number.isFinite(p[key])) &&
    !Object.entries(record.costBreakdown ?? {}).some(
      ([k, v]) => /image|audio|video|request|query|ephemeral1h/i.test(k) && v > 0,
    )
  ) {
    const estimate =
      (record.inputTokens * p.input +
        record.outputTokens * p.output +
        record.cacheReadTokens * p.cacheRead +
        record.cacheCreateTokens * p.cacheWrite) /
      1e6
    if (Number.isFinite(estimate) && Math.abs(estimate - audit.baseCost) > 0.000002) {
      findings.push('费率快照复算与价表费用不符')
    }
  }
  return findings
}

const collectBilling = (keyId, meta, record, reason) => {
  const reasons = reason ? [reason] : billingFindings(record)
  if (!reasons.length) {
    return
  }
  const audit = record.billingAudit
  opsBuffer.enqueue('incidents', {
    at: Date.now(),
    category: 'billing',
    reason: reasons.join('，'),
    requestId: safeId(meta?.requestId),
    upstreamRequestId: safeId(meta?.upstreamRequestId, 200),
    upstreamResponseId: safeId(meta?.upstreamResponseId, 200),
    tokenCountEstimate: record.tokenCountEstimate === true,
    model: safeId(record.model, 200),
    requested: safeId(meta?.relayRoute?.requestedModel, 200),
    mapped: safeId(meta?.relayRoute?.mappedModel, 200),
    format: /messages/.test(meta?.endpoint)
      ? 'claude-messages'
      : /completions/.test(meta?.endpoint)
        ? 'openai-chat'
        : /(?:generateContent|streamGenerateContent)/.test(meta?.endpoint)
          ? 'gemini-generate'
          : 'openai-responses',
    account: safeId(record.accountId),
    platform: safeId(record.accountType),
    keyId: safeId(keyId),
    route: safeId(meta?.relayRoute?.code) || '默认',
    cost: audit?.ratedCost,
    realCost: audit?.realCost,
    baseCost: audit?.baseCost,
    source: safeId(audit?.pricingSource),
    requestedServiceTier: observedTier(meta?.requestedServiceTier),
    upstreamServiceTier: observedTier(meta?.upstreamServiceTier),
    serviceTier: observedTier(record.serviceTier),
    tokens: record.totalTokens,
    terminal: safeId(audit?.protocolTerminal),
  })
}

// 诊断故障不能让已完成的扣款进入结算失败处理或重试。
export const reportBilling = (keyId, meta, record, reason = null) => {
  try {
    collectBilling(keyId, meta, record, reason)
  } catch (error) {
    logger.warn('Billing observation skipped', { error, requestId: safeId(meta?.requestId) })
  }
}
