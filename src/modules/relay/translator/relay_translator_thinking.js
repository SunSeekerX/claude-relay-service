// Thinking / reasoning 跨协议映射（对齐 CLIProxyAPI internal/thinking）
// 规则：
// - redacted_thinking 永不映射为明文 reasoning
// - thinking 文本仅允许出现在 assistant 侧
// - thinking 开启时 temperature 必须为 1 或省略

export const ThinkingLevel = {
  none: 'none',
  auto: 'auto',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

const LEVEL_TO_BUDGET = {
  none: 0,
  auto: -1,
  minimal: 512,
  low: 1024,
  medium: 8192,
  high: 24576,
  xhigh: 32768,
  max: 128000,
}

export const convertLevelToBudget = (level) => {
  if (level === undefined || level === null) {
    return { ok: false, budget: 0 }
  }
  const key = String(level).trim().toLowerCase()
  if (!Object.prototype.hasOwnProperty.call(LEVEL_TO_BUDGET, key)) {
    return { ok: false, budget: 0 }
  }
  return { ok: true, budget: LEVEL_TO_BUDGET[key] }
}

export const convertBudgetToLevel = (budget) => {
  const value = Number(budget)
  if (!Number.isFinite(value) || value < -1) {
    return { ok: false, level: '' }
  }
  if (value === -1) {
    return { ok: true, level: ThinkingLevel.auto }
  }
  if (value === 0) {
    return { ok: true, level: ThinkingLevel.none }
  }
  if (value <= 512) {
    return { ok: true, level: ThinkingLevel.minimal }
  }
  if (value <= 1024) {
    return { ok: true, level: ThinkingLevel.low }
  }
  if (value <= 8192) {
    return { ok: true, level: ThinkingLevel.medium }
  }
  if (value <= 24576) {
    return { ok: true, level: ThinkingLevel.high }
  }
  return { ok: true, level: ThinkingLevel.xhigh }
}

export const supportsGeminiThinkingLevel = (model) =>
  /^gemini-(?:[34](?:\.\d+)?-|helium(?:-|$)|pro-agent$|pro-latest$)/.test(model)

export const geminiThinkingConfig = (modelId, effort) => {
  const model = modelId.replace(/^models\//, '').toLowerCase()
  const persistent = effort === 'persistent'
  if (!supportsGeminiThinkingLevel(model)) {
    if (!model.startsWith('gemini-2.5-')) {
      return null
    }
    const budget =
      persistent && model.startsWith('gemini-2.5-flash-lite')
        ? 1024
        : convertLevelToBudget(persistent || effort === 'ultra' ? 'high' : effort).budget
    return { thinkingBudget: budget }
  }

  const xhigh = /^gemini-(?:4-(?:neon|hydrogen)|helium)(?:-|$)/.test(model)
  if (persistent) {
    // Persistent 在目标默认档上提高一级，已达上限则保留最高档。
    const lite = /^gemini-3\.(?:1|5)-flash-lite/.test(model)
    return { thinkingLevel: xhigh ? 'XHIGH' : lite ? 'LOW' : 'HIGH' }
  }
  let level = effort === 'none' ? 'minimal' : effort
  if (['xhigh', 'max', 'ultra'].includes(level)) {
    level = xhigh ? 'xhigh' : 'high'
  }
  if (level === 'minimal' && /^gemini-(?:4-|3\.8-flash|3(?:\.1)?-pro|pro-)/.test(model)) {
    level = 'low'
  }
  if (level === 'medium' && model.startsWith('gemini-3-pro')) {
    level = 'high'
  }
  if (/^gemini-3\.1-flash(?:-lite)?-image/.test(model)) {
    level = ['minimal', 'low'].includes(level) ? 'minimal' : 'high'
  }
  return { thinkingLevel: level.toUpperCase() }
}

// DEC_20261001_114137 Claude 模型 thinking 能力（对齐 Claude Code 2.1.280 内置目录）
// adaptiveOnly：rejects_disabled_thinking；betweenTools：Sonnet 5.5 关闭语义；xhigh：xhigh_effort
const normalizeClaudeModelId = (modelId) =>
  String(modelId || '')
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/^(us|eu|apac|global)\./, '')
    .replace(/^anthropic\./, '')

const CLAUDE_56_MODEL_RE = /claude-(?:opus|sonnet)-5-6(?![-.]?\d)/
const ADAPTIVE_ONLY_MODEL_RE = /claude-(opus-5-[56]|sonnet-5-[56]|fable-5(?:-[12])?|mythos-5-[12])(?![-.]?\d)/
const BETWEEN_TOOLS_MODEL_RE = /claude-sonnet-5-5(?![-.]?\d)/
const HAIKU_ADAPTIVE_MODEL_RE = /claude-haiku-5-5(?![-.]?\d)/
const XHIGH_EFFORT_MODEL_RE =
  /claude-(opus-4-[78]|(?:opus|sonnet)-5(?:-[56])?|haiku-5-5|fable-5(?:-[12])?|mythos-5(?:-[12])?)(?![-.]?\d)/

export const getClaudeThinkingCapabilities = (modelId) => {
  const model = normalizeClaudeModelId(modelId)
  return {
    adaptiveOnly: ADAPTIVE_ONLY_MODEL_RE.test(model),
    claude56: CLAUDE_56_MODEL_RE.test(model),
    betweenTools: BETWEEN_TOOLS_MODEL_RE.test(model),
    xhighEffort: XHIGH_EFFORT_MODEL_RE.test(model),
  }
}

// DEC_20261222_202129 Claude 5.6 不降级强制工具选择，转发前按客户端协议返回 400。
export const rejectForcedClaudeToolChoice = (model, choice) => {
  if (choice !== 'required' && !['tool', 'any', 'function', 'custom'].includes(choice?.type)) {
    return
  }
  if (CLAUDE_56_MODEL_RE.test(normalizeClaudeModelId(model))) {
    throw Object.assign(
      new Error(
        'Claude 5.6 不支持强制调用工具，请将 tool_choice 设为 auto 或 none / Claude 5.6 requires tool_choice auto or none.',
      ),
      { statusCode: 400, code: 'unsupported_parameter', param: 'tool_choice' },
    )
  }
}

// budget_tokens → adaptive effort（与 LEVEL_TO_BUDGET 档位一致）
const budgetToAdaptiveEffort = (budget) => {
  const mapped = convertBudgetToLevel(budget)
  if (!mapped.ok || mapped.level === ThinkingLevel.auto || mapped.level === ThinkingLevel.none) {
    return null
  }
  return mapped.level === ThinkingLevel.minimal ? ThinkingLevel.low : mapped.level
}

// adaptive-only 模型：disabled/enabled 改写为可接受形态；其余模型原样返回
export const normalizeClaudeThinkingForModel = (body, modelId) => {
  if (!body || typeof body !== 'object' || !body.thinking || typeof body.thinking !== 'object') {
    return body
  }
  const capabilities = getClaudeThinkingCapabilities(modelId || body.model)
  if (!capabilities.adaptiveOnly && !HAIKU_ADAPTIVE_MODEL_RE.test(normalizeClaudeModelId(modelId || body.model))) {
    return body
  }
  const type = String(body.thinking.type || '').toLowerCase()
  if (type === 'disabled' || (capabilities.claude56 && type === 'between_tools')) {
    if (!capabilities.adaptiveOnly) {
      return body
    }
    body.thinking = capabilities.betweenTools ? { type: 'between_tools' } : { type: 'adaptive' }
    if (!capabilities.betweenTools) {
      body.output_config = { ...(body.output_config || {}), effort: ThinkingLevel.low }
    }
    return body
  }
  if (type === 'enabled' || (type === 'adaptive' && body.thinking.budget_tokens !== undefined)) {
    const effort = budgetToAdaptiveEffort(body.thinking.budget_tokens)
    const { budget_tokens: _budgetTokens, type: _type, ...rest } = body.thinking
    body.thinking = { ...rest, type: 'adaptive' }
    if (effort && !body.output_config?.effort) {
      body.output_config = { ...(body.output_config || {}), effort }
    }
  }
  return body
}

// 直达 Messages 路径：adaptive-only 模型归一 thinking 后同步采样参数规则（与转换器路径一致）
export const normalizeClaudeRequestForModel = (body, modelId) => {
  if (
    !body ||
    typeof body !== 'object' ||
    (!getClaudeThinkingCapabilities(modelId || body.model).adaptiveOnly &&
      !HAIKU_ADAPTIVE_MODEL_RE.test(normalizeClaudeModelId(modelId || body.model)))
  ) {
    return body
  }
  normalizeClaudeThinkingForModel(body, modelId)
  for (const field of ['temperature', 'top_p', 'top_k']) {
    delete body[field]
  }
  return body
}

// xhigh 仅 xhigh_effort 模型原生支持，其余降为 max
const resolveAdaptiveEffort = (level, modelId) => {
  if (level === 'minimal') {
    return 'low'
  }
  if (level === 'auto' || level === 'adaptive') {
    return 'high'
  }
  if (level === 'xhigh' && !getClaudeThinkingCapabilities(modelId).xhighEffort) {
    return 'max'
  }
  return level
}

// OpenAI reasoning_effort / Claude output_config.effort → Claude thinking 配置
export const effortToClaudeThinking = (effort, { supportsAdaptive = true, modelId = '' } = {}) => {
  if (effort === undefined || effort === null || effort === '') {
    return null
  }
  const level = String(effort).trim().toLowerCase()
  if (level === 'none' || level === 'off' || level === 'disabled') {
    return { thinking: { type: 'disabled' } }
  }
  if (
    supportsAdaptive &&
    (getClaudeThinkingCapabilities(modelId).adaptiveOnly ||
      HAIKU_ADAPTIVE_MODEL_RE.test(normalizeClaudeModelId(modelId)) ||
      level === 'auto' ||
      level === 'adaptive' ||
      level === 'max' ||
      level === 'xhigh')
  ) {
    return {
      thinking: { type: 'adaptive' },
      output_config: { effort: resolveAdaptiveEffort(level, modelId) },
    }
  }
  const mapped = convertLevelToBudget(level)
  if (!mapped.ok || mapped.budget <= 0) {
    return {
      thinking: { type: 'enabled', budget_tokens: 1024 },
    }
  }
  return {
    thinking: { type: 'enabled', budget_tokens: mapped.budget },
  }
}

// Responses 的 disabled 表示 Persistent，与 Claude thinking.disabled 含义不同。
export const responsesEffortToClaudeThinking = (effort, modelId) => {
  let level = effort
  const model = normalizeClaudeModelId(modelId)
  if (level === 'disabled' || level === 'persistent') {
    // DEC_20261212_170655 Persistent 跨协议转换取目标默认档的上一档，最高档封顶。
    if (/claude-(opus-5-[56]|sonnet-5-6|haiku-5-5)(?![-.]?\d)/.test(model)) {
      level = 'high'
    } else if (getClaudeThinkingCapabilities(model).xhighEffort) {
      level = 'xhigh'
    } else if (/claude-opus-4-6/.test(model)) {
      level = 'max'
    } else {
      level = 'high'
    }
  } else if (level === 'ultra') {
    level = 'xhigh'
  }
  return effortToClaudeThinking(level, { modelId })
}

// Claude thinking → OpenAI reasoning_effort
export const claudeThinkingToEffort = (thinking, outputConfig = null) => {
  if (!thinking || typeof thinking !== 'object') {
    return typeof outputConfig?.effort === 'string' ? outputConfig.effort.trim().toLowerCase() : null
  }
  const type = String(thinking.type || '').toLowerCase()
  if (type === 'disabled') {
    return ThinkingLevel.none
  }
  if (type === 'adaptive' || type === 'auto') {
    const effort = outputConfig?.effort
    if (typeof effort === 'string' && effort.trim()) {
      return effort.trim().toLowerCase()
    }
    return ThinkingLevel.xhigh
  }
  if (type === 'enabled') {
    if (Number.isFinite(thinking.budget_tokens)) {
      const mapped = convertBudgetToLevel(thinking.budget_tokens)
      return mapped.ok ? mapped.level : ThinkingLevel.medium
    }
    return ThinkingLevel.auto
  }
  return null
}

// thinking 开启时：去掉 temperature/top_p/top_k 冲突，temperature 固定语义为 1（省略）
export const applyThinkingSamplingRules = (body, thinkingEnabled) => {
  if (!body || !thinkingEnabled) {
    return body
  }
  if (Object.prototype.hasOwnProperty.call(body, 'temperature') && body.temperature !== 1) {
    delete body.temperature
  }
  if (Object.prototype.hasOwnProperty.call(body, 'top_p')) {
    delete body.top_p
  }
  if (Object.prototype.hasOwnProperty.call(body, 'top_k')) {
    delete body.top_k
  }
  return body
}

export const isThinkingEnabled = (thinking) => {
  if (!thinking || typeof thinking !== 'object') {
    return false
  }
  const type = String(thinking.type || '').toLowerCase()
  return type === 'enabled' || type === 'adaptive' || type === 'auto' || type === 'between_tools'
}

// 从 assistant content blocks 提取可公开的 reasoning 文本；忽略 redacted_thinking
export const extractAssistantReasoningText = (content) => {
  if (!Array.isArray(content)) {
    return ''
  }
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      continue
    }
    if (block.type === 'thinking') {
      const text = typeof block.thinking === 'string' ? block.thinking : ''
      if (text.trim()) {
        parts.push(text)
      }
    }
    // redacted_thinking 显式忽略，禁止映射明文
  }
  return parts.join('\n\n')
}

// 模型名后缀解析：-thinking / -nothinking / -high / -medium / -low / -thinking-128
export const parseThinkingModelSuffix = (modelName) => {
  if (!modelName || typeof modelName !== 'string') {
    return { baseModel: modelName || '', effort: null, budget: null, forceOff: false }
  }
  let remaining = modelName.trim()
  let effort = null
  let budget = null
  let forceOff = false

  const budgetMatch = remaining.match(/-thinking-(\d+)$/i)
  if (budgetMatch) {
    budget = Number(budgetMatch[1])
    remaining = remaining.slice(0, -budgetMatch[0].length)
    effort = convertBudgetToLevel(budget).level
  } else if (/-nothinking$/i.test(remaining)) {
    forceOff = true
    remaining = remaining.replace(/-nothinking$/i, '')
  } else if (/-thinking$/i.test(remaining)) {
    effort = ThinkingLevel.high
    remaining = remaining.replace(/-thinking$/i, '')
  }

  const effortMatch = remaining.match(/-(none|minimal|low|medium|high|xhigh|max)$/i)
  if (effortMatch) {
    effort = effortMatch[1].toLowerCase()
    remaining = remaining.slice(0, -effortMatch[0].length)
  }

  return { baseModel: remaining, effort, budget, forceOff }
}
