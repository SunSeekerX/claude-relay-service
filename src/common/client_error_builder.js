// 上游错误与本网关自生错误 → 返回给客户端的标准协议信封 + 中英双语脱敏响应（纯函数）
// 原则：
// 1. 上游错误走 buildClientError：状态码归一化（隐藏号池 401/403/5xx 内部故障）+ 脱敏 + 双语化。
// 2. 网关自身拒绝走 buildGatewayClientError：原样保留 HTTP 状态码（401/402/403/429/503 等不转 502）+ 标准协议信封 + 双语化。
// 3. 上游账户/渠道标识、上游 URL、凭证细节一律不出现在返回体里（运维信息走 recordErrorHistory）。
//
// DEC_20260904_162520 客户端可自愈/会话策略类错误(如 session_blocked_by_cyber_policy)保留 4xx 并透传脱敏 message; 禁止藏成 502 致客户端误重试
// DEC_20261222_105827 中转协议全链路与公开自助面统一返回官方标准错误信封及中英双语文案，网关自身错误保留真实状态码

const HAS_CJK_RE = /[\u4e00-\u9fff]/
const HAS_EN_WORD_RE = /[A-Za-z]{3,}/

const GEMINI_STATUS_NAMES = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  402: 'FAILED_PRECONDITION',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  408: 'DEADLINE_EXCEEDED',
  409: 'ABORTED',
  413: 'INVALID_ARGUMENT',
  422: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  501: 'UNIMPLEMENTED',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'DEADLINE_EXCEEDED',
}

const HTTP_STATUS_TEXT = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  408: 'Request Timeout',
  409: 'Conflict',
  413: 'Payload Too Large',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

// 判定文本是否已是「中文 / English」双语结构，保证多次经过构造器幂等不重复拼接
export const isBilingualMessage = (text) => {
  if (typeof text !== 'string') {
    return false
  }
  const sepIndex = text.indexOf(' / ')
  if (sepIndex <= 0) {
    return false
  }
  const left = text.slice(0, sepIndex)
  const right = text.slice(sepIndex + 3)
  return (HAS_CJK_RE.test(left) && HAS_EN_WORD_RE.test(right)) || (HAS_CJK_RE.test(right) && HAS_EN_WORD_RE.test(left))
}

// 按入站请求识别客户端协议（零外部模块依赖，避免循环引用）
export const resolveClientProtocol = (req) => {
  if (!req || typeof req !== 'object') {
    return 'openai'
  }
  if (req._relayOpsFormat === 'claude-messages') {
    return 'anthropic'
  }
  if (req._relayOpsFormat === 'gemini-generate') {
    return 'gemini'
  }
  const rawPath = String(req.originalUrl ?? req.url ?? req.path ?? '')
    .split('?')[0]
    .replace(/\/+$/, '')
  if (
    req.headers?.['anthropic-version'] ||
    req.headers?.['Anthropic-Version'] ||
    /\/messages(?:\/count_tokens)?$/.test(rawPath) ||
    /^\/claude(?:\/|$)/.test(rawPath)
  ) {
    return 'anthropic'
  }
  if (
    /\/(?:chat\/completions|responses(?:\/(?:compact|input_tokens))?|embeddings|images\/generations|audio\/speech|realtime)$/.test(
      rawPath,
    )
  ) {
    return 'openai'
  }
  if (
    /^\/gemini\/(?:v1\/)?models(?:\/|$)/.test(rawPath) ||
    /\/v1beta\/(?:models(?:[/:]|$)|interactions(?:\/|$))|\/v1\/(?:models\/[^/]+:[A-Za-z]+|interactions(?:\/|$))|\/v1internal[:/]|^\/gemini(?:-cli)?\/v1beta\//.test(
      rawPath,
    )
  ) {
    return 'gemini'
  }
  return 'openai'
}

// 上游状态码 → 客户端看到的状态码（隐藏账户/上游内部细节）
export const normalizeStatusCode = (upstreamStatus) => {
  if (!Number.isInteger(upstreamStatus)) {
    return 502
  }
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    // 隐藏"我方账户认证问题"，免得客户端以为是自己的 key 错
    return 502
  }
  if (upstreamStatus === 529) {
    return 503
  }
  if (upstreamStatus === 429) {
    // 保留限流语义，让客户端退避
    return 429
  }
  if (upstreamStatus >= 500) {
    return 502
  }
  // 普通 4xx(400/404/422...) 原样，属客户端请求问题
  return upstreamStatus
}

// 是否把（脱敏后的）上游 message 透给客户端：仅普通 4xx（客户端请求自身问题，需知道哪错了）
export const shouldExposeUpstreamMessage = (clientStatus) =>
  clientStatus >= 400 && clientStatus < 500 && clientStatus !== 429

// 凭证形态正则：即便透传普通 4xx 的上游 message，也按形态脱敏，防夹带 key
// Bearer 必须优先于 sk- 系列，否则先剥 sk- 后 Bearer 规则因长度不够而漏网
const SECRET_PATTERNS = [
  /Bearer\s+[a-zA-Z0-9._-]{12,}/gi,
  /sk-ant-[a-zA-Z0-9_-]{8,}/g,
  /sk-[a-zA-Z0-9_-]{16,}/g,
  /xai-[a-zA-Z0-9_-]{16,}/g,
  /AIza[a-zA-Z0-9_-]{10,}/g,
  /ya29\.[a-zA-Z0-9._-]{10,}/g,
]

// 从上游 body 提取 message 并脱敏（去账户/渠道标记、URL、凭证形态，限长）
export const extractSafeMessage = (upstreamBody) => {
  let msg = ''
  if (typeof upstreamBody === 'string') {
    msg = upstreamBody
  } else if (upstreamBody && typeof upstreamBody === 'object') {
    const err = upstreamBody.error
    msg = (err && (err.message || err.msg)) || upstreamBody.message || ''
  }
  if (typeof msg !== 'string') {
    return ''
  }
  let cleaned = msg.replace(/ \[[^\]/]+\/[^\]]+\]/g, '').replace(/https?:\/\/[^\s"']+/g, '[upstream]')
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, '***')
  }
  return cleaned.trim().slice(0, 500)
}

// 生产日志用：只保留安全字段，禁止 console.error(axiosError) 整包（会带 Authorization/URL/config）
// DEC_20260905_163148
// DEC_20260905_163907 message 也走 extractSafeMessage，去掉 URL/凭证/账户标记
export const summarizeErrorForLog = (error) => {
  if (!error) {
    return { message: 'unknown error' }
  }
  if (typeof error === 'string') {
    return { message: extractSafeMessage(error) || error.slice(0, 500) }
  }
  const rawMessage =
    typeof error.message === 'string' ? error.message : typeof error === 'object' ? String(error) : 'unknown error'
  const out = {
    name: typeof error.name === 'string' ? error.name : undefined,
    message: extractSafeMessage(rawMessage) || rawMessage.slice(0, 500),
    code: error.code || error.errno || undefined,
    status: error.response?.status || error.statusCode || error.status || undefined,
  }
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) {
      delete out[key]
    }
  }
  return out
}

// 提取上游 error.code / error.type（仅安全字符，供客户端识别）
export const extractUpstreamErrorCode = (upstreamBody) => {
  if (!upstreamBody || typeof upstreamBody !== 'object') {
    return ''
  }
  const err = upstreamBody.error
  const raw = (err && typeof err === 'object' && (err.code || err.type)) || upstreamBody.code || upstreamBody.type || ''
  if (typeof raw !== 'string') {
    return ''
  }
  const cleaned = raw.trim().slice(0, 120)
  // 只放行标识符形态，避免把任意文案塞进 code
  if (!/^[A-Za-z0-9._:-]+$/.test(cleaned)) {
    return ''
  }
  return cleaned
}

// 已知高频错误码对应的中文说明（与脱敏英文原文组合为双语提示）
const ERROR_CODE_ZH_HINTS = {
  context_length_exceeded: '上下文长度超出模型上限',
  exceed_context_size_error: '上下文长度超出模型上限',
  input_too_large: '输入内容超出大小限制',
  model_not_found: '请求的模型不存在或当前渠道不支持',
  not_found_error: '请求的资源或模型不存在',
  previous_response_not_found: '未找到关联的历史会话响应，请开启新会话重试',
  response_not_found: '未找到关联的历史响应，请开启新会话重试',
  conversation_not_found: '未找到关联的历史会话，请开启新会话重试',
  invalid_encrypted_content: '加密上下文校验失败，请开启新会话重试',
  invalid_image: '图片输入无效',
  invalid_image_format: '图片格式不受支持',
  invalid_image_url: '图片地址无效或无法访问',
  invalid_base64_image: 'Base64 图片数据无效',
  image_too_large: '图片尺寸或体积超出限制',
  image_too_small: '图片尺寸过小',
  missing_required_parameter: '缺少必填请求参数',
  unknown_parameter: '包含未知的请求参数',
  unsupported_parameter: '包含当前接口或模型不支持的参数',
  unsupported_value: '请求参数值不受支持',
  invalid_json: '请求体 JSON 格式无效',
  invalid_type: '请求参数类型错误',
  invalid_value: '请求参数值无效',
  invalid_argument: '请求参数无效',
  invalid_prompt: '提示词被策略拒绝',
  content_policy_violation: '请求内容触发安全策略拦截',
  content_filter: '内容触发安全过滤拦截',
  content_policy: '请求内容触发安全策略拦截',
  policy_violation: '请求违反安全使用策略',
  cyber_policy: '请求触发网络安全策略拦截',
  bio_policy: '请求触发安全策略拦截',
  misalignment_policy_violation: '请求触发安全对齐策略拦截',
  session_blocked_by_cyber_policy: '当前会话已被网络安全策略屏蔽，请开启新会话',
  session_blocked: '当前会话已被安全策略屏蔽，请开启新会话',
  conversation_blocked: '当前会话已被屏蔽，请开启新会话',
  rate_limit_error: '请求频率受限，请稍后重试',
  rate_limit_exceeded: '请求频率受限，请稍后重试',
  usage_limit_reached: '用量已达窗口上限，请稍后重试',
  gateway_concurrency_limit: '并发请求数已达上限，请稍后重试',
  gateway_queue_full: '上游排队请求过多，请稍后重试',
  slow_down: '服务繁忙降载，请稍后重试',
  overloaded_error: '服务暂时过载，请稍后重试',
  server_is_overloaded: '服务暂时过载，请稍后重试',
  server_error: '服务暂时不可用，请稍后重试',
  upstream_error: '上游服务暂时不可用，请稍后重试',
  api_error: '服务请求失败，请稍后重试',
  insufficient_quota: '额度不足',
  credit_balance_exhausted: '额度已耗尽',
  billing_error: '计费或额度限制',
  authentication_error: '认证失败，请检查 API Key',
  permission_error: '权限不足或访问被拒绝',
  model_not_allowed: '当前 API Key 或分组无权访问该模型',
  model_pricing_unavailable: '该模型暂未配置计费价格，无法调用',
  relay_route_error: '调用入口配置或路由校验失败',
  timeout_error: '请求超时，请稍后重试',
  first_response_budget: '等待上游首次有效输出超时',
  stream_timeout: '上游流式响应超时',
  upstream_stream_error: '上游流式连接异常中断，请重试',
  upstream_stream_incomplete: '上游流式响应未完整结束，请重试',
  response_incomplete: '响应未完整结束',
  provider_bridge_error: '跨协议桥接响应失败，请稍后重试',
}

const statusBilingualPrefix = (statusCode) => {
  if (statusCode === 401) {
    return { zh: '认证失败', en: 'Authentication failed' }
  }
  if (statusCode === 402) {
    return { zh: '额度或余额不足', en: 'Insufficient quota or balance' }
  }
  if (statusCode === 403) {
    return { zh: '访问被拒绝', en: 'Access denied' }
  }
  if (statusCode === 404) {
    return { zh: '请求的资源或模型不存在', en: 'Resource not found' }
  }
  if (statusCode === 408 || statusCode === 504) {
    return { zh: '请求超时，请稍后重试', en: 'Request timed out, please retry later' }
  }
  if (statusCode === 409) {
    return { zh: '请求状态冲突', en: 'Request conflict' }
  }
  if (statusCode === 413) {
    return { zh: '请求体超出大小限制', en: 'Request payload too large' }
  }
  if (statusCode === 429) {
    return { zh: '请求频率受限，请稍后重试', en: 'Rate limit exceeded, please retry later' }
  }
  if (statusCode === 501) {
    return { zh: '当前入口不支持该功能', en: 'Feature not supported on this endpoint' }
  }
  if (statusCode === 503 || statusCode === 529) {
    return { zh: '服务暂时繁忙或不可用，请稍后重试', en: 'Service temporarily unavailable, please retry later' }
  }
  if (Number.isInteger(statusCode) && statusCode >= 500) {
    return { zh: '服务内部或上游暂时异常，请稍后重试', en: 'Service temporarily unavailable, please retry later' }
  }
  return { zh: '请求参数错误', en: 'Invalid request' }
}

// 将单语错误文案补齐为中英双语（已双语则幂等原样返回）
export const ensureBilingualMessage = (rawMessage, { statusCode = 400, code = '' } = {}) => {
  const trimmed = typeof rawMessage === 'string' ? rawMessage.trim() : ''
  if (!trimmed) {
    return describeError(statusCode).message
  }
  if (isBilingualMessage(trimmed)) {
    return trimmed.slice(0, 600)
  }
  const normalizedCode = typeof code === 'string' ? code.trim().toLowerCase() : ''
  const prefix = statusBilingualPrefix(statusCode)
  if (HAS_CJK_RE.test(trimmed)) {
    return `${trimmed} / ${prefix.en}`.slice(0, 600)
  }
  const codeHint = Object.hasOwn(ERROR_CODE_ZH_HINTS, normalizedCode) ? ERROR_CODE_ZH_HINTS[normalizedCode] : ''
  if (codeHint) {
    return `${codeHint} / ${trimmed}`.slice(0, 600)
  }
  return `${prefix.zh} / ${prefix.en}: ${trimmed}`.slice(0, 600)
}

// API Key 鉴权失败原因 → 统一双语诊断与错误码（供 HTTP 中间件、WS 握手、公开接口复用）
export const formatApiKeyAuthError = (reason, { selfRenewalEnabled = false } = {}) => {
  const key = typeof reason === 'string' ? reason.trim() : ''
  if (key === 'Missing API key' || key === 'missing_api_key') {
    return {
      statusCode: 401,
      code: 'missing_api_key',
      message:
        '缺少 API Key，请在 Authorization、x-api-key 或 x-goog-api-key 请求头中提供 / Missing API key. Please provide an API key in the Authorization, x-api-key, or x-goog-api-key header.',
    }
  }
  if (key === 'Invalid API key format' || key === 'invalid_api_key_format') {
    return {
      statusCode: 401,
      code: 'invalid_api_key_format',
      message:
        'API Key 格式无效，请检查密钥是否完整正确 / Invalid API key format. Please check whether your API key is complete and valid.',
    }
  }
  if (key === 'API key is disabled' || key === 'api_key_disabled') {
    return {
      statusCode: 401,
      code: 'api_key_disabled',
      message: 'API Key 已被禁用，请联系管理员处理 / API key is disabled. Please contact the administrator.',
    }
  }
  if (key === 'API key has expired' || key === 'api_key_expired') {
    return {
      statusCode: 401,
      code: 'api_key_expired',
      message: selfRenewalEnabled
        ? 'API Key 已过期，请前往统计页或用户中心自助续期、兑换时间卡，或联系管理员 / API key has expired. Please renew via the stats page or user portal, redeem a time card, or contact the administrator.'
        : 'API Key 已过期，请兑换时间卡或联系管理员续期 / API key has expired. Please redeem a time card or contact the administrator to renew.',
    }
  }
  if (key === 'User account is disabled' || key === 'user_account_disabled') {
    return {
      statusCode: 401,
      code: 'user_account_disabled',
      message:
        'API Key 所属用户账号已被停用，请联系管理员 / The user account associated with this API key is disabled. Please contact the administrator.',
    }
  }
  if (key === 'Unable to validate user status' || key === 'Internal validation error') {
    return {
      statusCode: 401,
      code: 'auth_validation_failed',
      message: 'API Key 校验暂时失败，请稍后重试 / Failed to validate API key temporarily, please retry later.',
    }
  }
  if (key === 'API key not found' || key === 'Invalid API key' || key === 'invalid_api_key' || !key) {
    return {
      statusCode: 401,
      code: 'invalid_api_key',
      message:
        'API Key 无效或不存在，请检查密钥是否正确（若已更换请使用新 Key） / Invalid API key. Please check your API key (use the new key if it was rotated).',
    }
  }
  return {
    statusCode: 401,
    code: 'invalid_api_key',
    message: ensureBilingualMessage(key, { statusCode: 401, code: 'authentication_error' }),
  }
}

// Anthropic 官方 error.type 白名单；未知归 api_error，避免自定义/账户侧 type 泄漏
// DEC_20260905_155232 Claude 出站错误恢复 type:error 信封并保留可识别 type
export const ANTHROPIC_ERROR_TYPES = new Set([
  'api_error',
  'authentication_error',
  'billing_error',
  'invalid_request_error',
  'not_found_error',
  'overloaded_error',
  'permission_error',
  'rate_limit_error',
  'request_too_large',
  'timeout_error',
])

const pickAnthropicErrorTypeCandidate = (upstreamBody) => {
  if (!upstreamBody || typeof upstreamBody !== 'object') {
    return ''
  }
  const err = upstreamBody.error
  if (err && typeof err === 'object' && typeof err.type === 'string') {
    return err.type.trim()
  }
  if (typeof upstreamBody.type === 'string' && upstreamBody.type !== 'error') {
    return upstreamBody.type.trim()
  }
  return ''
}

// 解析 Anthropic error.type：白名单优先，否则按状态码兜底
export const resolveAnthropicErrorType = (statusCode, upstreamBody = null) => {
  const candidate = pickAnthropicErrorTypeCandidate(upstreamBody).toLowerCase()
  if (candidate && ANTHROPIC_ERROR_TYPES.has(candidate)) {
    return candidate
  }
  // code 偶发承载 type（如 rate_limit_error）
  const code = extractUpstreamErrorCode(upstreamBody).toLowerCase()
  if (code && ANTHROPIC_ERROR_TYPES.has(code)) {
    return code
  }
  if (statusCode === 429) {
    return 'rate_limit_error'
  }
  if (statusCode === 529 || statusCode === 503) {
    return 'overloaded_error'
  }
  if (statusCode === 401) {
    return 'authentication_error'
  }
  if (statusCode === 402) {
    return 'billing_error'
  }
  if (statusCode === 403) {
    return 'permission_error'
  }
  if (statusCode === 404) {
    return 'not_found_error'
  }
  if (statusCode === 413) {
    return 'request_too_large'
  }
  if (statusCode === 408 || statusCode === 504) {
    return 'timeout_error'
  }
  if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500) {
    return 'invalid_request_error'
  }
  return 'api_error'
}

// Claude 原生协议出站错误体：{ type:"error", error:{ type, message } }
// HTTP 状态由调用方决定（Claude 路径保留上游码；调度层自建错误自带码）
export const buildAnthropicClientErrorBody = ({ statusCode, upstreamBody = null, fallbackMessage = '' } = {}) => {
  const type = resolveAnthropicErrorType(statusCode, upstreamBody)
  const code = extractUpstreamErrorCode(upstreamBody) || type
  const rawMessage =
    extractSafeMessage(upstreamBody) ||
    (typeof fallbackMessage === 'string' && fallbackMessage.trim()) ||
    describeError(normalizeStatusCode(statusCode)).message
  return {
    type: 'error',
    error: {
      type,
      message: ensureBilingualMessage(rawMessage, { statusCode: statusCode || 502, code }),
    },
  }
}

// 客户端可自愈/会话策略类：必须把具体原因给用户，且不应被当临时上游故障重试
// 判定靠 code/type + 文案特征；默认 401/403 仍按账户鉴权隐藏
const CLIENT_ACTIONABLE_CODES = new Set([
  'session_blocked_by_cyber_policy',
  'session_blocked',
  'conversation_blocked',
  'content_policy_violation',
  'content_filter',
  'content_policy',
  'cyber_policy',
  'bio_policy',
  'misalignment_policy_violation',
  'invalid_prompt',
  'policy_violation',
])

const CLIENT_ACTIONABLE_MESSAGE_RE =
  /session is blocked|start a new session|blocked by cyber|cyber-security policy|网络安全策略|开启新会话|该会话已被|content\s*policy|usage\s*policy|content\s*filter|被屏蔽/i

const RATE_LIMIT_CODES = new Set(['rate_limit_error', 'rate_limit_exceeded', 'usage_limit_reached', 'slow_down'])

export const isResponsesRateLimitError = (error) =>
  Boolean(error && (RATE_LIMIT_CODES.has(error.code) || RATE_LIMIT_CODES.has(error.type)))

// 仅保留已知请求错误码，避免未知渠道把账号标识或凭据编码进 code。
const PUBLIC_REQUEST_ERROR_CODES = new Set([
  'invalid_request_error',
  'invalid_argument',
  'invalid_value',
  'invalid_type',
  'invalid_json',
  'missing_required_parameter',
  'unknown_parameter',
  'unsupported_parameter',
  'unsupported_value',
  'model_not_found',
  'not_found_error',
  'context_length_exceeded',
  'exceed_context_size_error',
  'input_too_large',
  'invalid_image',
  'invalid_image_format',
  'invalid_image_url',
  'invalid_base64_image',
  'image_too_large',
  'image_too_small',
  'invalid_encrypted_content',
  'previous_response_not_found',
  'response_not_found',
  'conversation_not_found',
])

const extractRequestErrorParam = (body) => {
  const param = body?.error?.param
  return typeof param === 'string' &&
    param.length <= 200 &&
    /^[A-Za-z_]\w*(?:\[\d+\]|\.[A-Za-z_]\w*)*$/.test(param) &&
    extractSafeMessage(param) === param
    ? param
    : null
}

export const isClientActionableUpstreamError = (statusCode, upstreamBody) => {
  // 仅 4xx；5xx 仍属上游故障。429 有独立限流语义，不走本分支
  if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode >= 500 || statusCode === 429) {
    return false
  }
  // 纯 401 无策略文案时仍视为账户鉴权问题，继续隐藏
  const code = extractUpstreamErrorCode(upstreamBody).toLowerCase()
  if (code && CLIENT_ACTIONABLE_CODES.has(code)) {
    return true
  }
  if (code && /session_blocked|content_policy|content_filter|policy_violation/.test(code)) {
    return true
  }
  const message = extractSafeMessage(upstreamBody)
  if (message && CLIENT_ACTIONABLE_MESSAGE_RE.test(message)) {
    return true
  }
  return false
}

// 客户端状态码 → 默认通用中英双语文案（脱敏，不带上游原文）
export const describeError = (clientStatus) => {
  if (clientStatus === 429) {
    return {
      type: 'rate_limit_error',
      message: '上游请求频率受限，请稍后重试 / Upstream rate limited, please retry later.',
    }
  }
  if (clientStatus === 503) {
    return {
      type: 'overloaded_error',
      message: '上游服务暂时过载，请稍后重试 / Upstream temporarily overloaded, please retry later.',
    }
  }
  if (clientStatus === 504) {
    return {
      type: 'timeout_error',
      message: '上游请求超时，请稍后重试 / Upstream request timed out, please retry later.',
    }
  }
  if (clientStatus === 502) {
    return {
      type: 'upstream_error',
      message: '上游服务暂时不可用，请稍后重试 / Upstream service temporarily unavailable, please retry later.',
    }
  }
  if (clientStatus >= 400 && clientStatus < 500) {
    return { type: 'invalid_request_error', message: '请求参数无效 / Invalid request.' }
  }
  return {
    type: 'upstream_error',
    message: '上游请求失败，请稍后重试 / Upstream request failed, please retry later.',
  }
}

const resolveOpenAIGatewayErrorType = (statusCode, explicitType = '') => {
  if (explicitType) {
    return explicitType
  }
  if (statusCode === 401) {
    return 'invalid_request_error'
  }
  if (statusCode === 402) {
    return 'insufficient_quota'
  }
  if (statusCode === 403) {
    return 'permission_error'
  }
  if (statusCode === 404) {
    return 'not_found_error'
  }
  if (statusCode === 429) {
    return 'rate_limit_error'
  }
  if (statusCode >= 400 && statusCode < 500) {
    return 'invalid_request_error'
  }
  return 'server_error'
}

// 按客户端协议构造 error body
const buildErrorBody = (
  protocol,
  clientStatus,
  type,
  message,
  retryAfterSeconds,
  code = null,
  param = null,
  { geminiStatus = null, extra = null } = {},
) => {
  const errorCode = code || type
  if (protocol === 'anthropic') {
    const anthropicType = ANTHROPIC_ERROR_TYPES.has(type) ? type : resolveAnthropicErrorType(clientStatus, null)
    return { type: 'error', error: { type: anthropicType, message } }
  }
  if (protocol === 'gemini') {
    return { error: { code: clientStatus, message, status: geminiStatus || type } }
  }
  // openai（默认）
  const body = { error: { message, type, code: errorCode, param } }
  if (retryAfterSeconds) {
    body.error.resets_in_seconds = retryAfterSeconds
  }
  if (extra && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      if (key !== 'error' && value !== undefined) {
        body[key] = value
      }
    }
  }
  return body
}

// 本网关自身拒绝 → { statusCode, body }（原样保留真实 HTTP 状态码，禁止把用户侧 401/403/503 转成 502）
export const buildGatewayClientError = ({
  req = null,
  protocol = null,
  statusCode = 500,
  type = '',
  code = null,
  param = null,
  message = '',
  retryAfterSeconds = null,
  extra = null,
} = {}) => {
  const resolvedStatus = Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600 ? statusCode : 500
  const resolvedProtocol = protocol || resolveClientProtocol(req)
  const resolvedType =
    resolvedProtocol === 'anthropic'
      ? ANTHROPIC_ERROR_TYPES.has(type)
        ? type
        : resolveAnthropicErrorType(resolvedStatus, null)
      : resolveOpenAIGatewayErrorType(resolvedStatus, type)
  const resolvedCode = code || resolvedType
  const bilingualMessage = ensureBilingualMessage(message, {
    statusCode: resolvedStatus,
    code: resolvedCode,
  })
  return {
    statusCode: resolvedStatus,
    body: buildErrorBody(
      resolvedProtocol,
      resolvedStatus,
      resolvedType,
      bilingualMessage,
      retryAfterSeconds,
      resolvedCode,
      param,
      {
        geminiStatus: GEMINI_STATUS_NAMES[resolvedStatus] ?? 'INTERNAL',
        extra,
      },
    ),
  }
}

// 主入口：上游错误 → { statusCode, body }
export const buildClientError = ({
  statusCode,
  protocol = 'openai',
  upstreamBody = null,
  retryAfterSeconds = null,
}) => {
  // 客户端可自愈类：保留 4xx 语义 + 透传脱敏双语化原文，避免 502 误导重试
  if (isClientActionableUpstreamError(statusCode, upstreamBody)) {
    const clientStatus = statusCode >= 400 && statusCode < 500 ? statusCode : 403
    const candidate = extractUpstreamErrorCode(upstreamBody)
    const upstreamCode =
      CLIENT_ACTIONABLE_CODES.has(candidate) || PUBLIC_REQUEST_ERROR_CODES.has(candidate) ? candidate : ''
    const type =
      clientStatus === 403 || /permission|policy|blocked/i.test(upstreamCode)
        ? 'permission_error'
        : 'invalid_request_error'
    const rawSafe = extractSafeMessage(upstreamBody) || 'Request rejected by upstream policy'
    const safeMessage = ensureBilingualMessage(rawSafe, {
      statusCode: clientStatus,
      code: upstreamCode || type,
    })
    return {
      statusCode: clientStatus,
      body: buildErrorBody(protocol, clientStatus, type, safeMessage, null, upstreamCode || type, null, {
        geminiStatus: GEMINI_STATUS_NAMES[clientStatus] ?? 'INTERNAL',
      }),
    }
  }

  const clientStatus = normalizeStatusCode(statusCode)
  const desc = describeError(clientStatus)
  let { message } = desc
  let requestCode = null
  let requestParam = null
  if (shouldExposeUpstreamMessage(clientStatus)) {
    const candidate = extractUpstreamErrorCode(upstreamBody)
    if (PUBLIC_REQUEST_ERROR_CODES.has(candidate)) {
      requestCode = candidate
      requestParam = extractRequestErrorParam(upstreamBody)
    }
    const safe = extractSafeMessage(upstreamBody)
    if (safe) {
      message = ensureBilingualMessage(safe, {
        statusCode: clientStatus,
        code: requestCode || candidate,
      })
    } else if (requestCode && ERROR_CODE_ZH_HINTS[requestCode]) {
      message = `${ERROR_CODE_ZH_HINTS[requestCode]} / ${desc.message.split(' / ')[1] || 'Invalid request.'}`
    }
  }
  return {
    statusCode: clientStatus,
    body: buildErrorBody(protocol, clientStatus, desc.type, message, retryAfterSeconds, requestCode, requestParam, {
      geminiStatus: GEMINI_STATUS_NAMES[clientStatus] ?? 'INTERNAL',
    }),
  }
}

const responsesErrorPayload = (event) =>
  event.response?.status_details?.error ?? event.response?.error ?? event.error ?? event

// 流内失败没有可靠的 HTTP 状态时，仅从可公开的协议错误码恢复请求或限流语义。
export const buildResponsesEventError = (event) => {
  const raw = responsesErrorPayload(event)
  const error = typeof raw === 'string' ? { message: raw, code: event.code } : raw
  const upstreamBody = { error }
  const code = extractUpstreamErrorCode(upstreamBody)
  let statusCode = Number.isInteger(event.status)
    ? event.status
    : (event.status_code ?? error.status ?? error.status_code)
  if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode >= 600) {
    if (isResponsesRateLimitError(error) || code === 'websocket_connection_limit_reached') {
      statusCode = 429
    } else if (PUBLIC_REQUEST_ERROR_CODES.has(code) || CLIENT_ACTIONABLE_CODES.has(code)) {
      statusCode = 400
    } else {
      statusCode = code === 'overloaded_error' ? 529 : 502
    }
  }
  const result = buildClientError({
    statusCode,
    upstreamBody,
    retryAfterSeconds:
      statusCode === 429 && Number.isFinite(error.resets_in_seconds) && error.resets_in_seconds > 0
        ? error.resets_in_seconds
        : null,
  })
  const output = result.body.error
  if (statusCode === 429 && RATE_LIMIT_CODES.has(code)) {
    output.code = code
  } else if (code === 'websocket_connection_limit_reached') {
    output.code = code
    output.message =
      'WebSocket 连接已达上限，请稍后重新连接 / WebSocket connection limit reached. Please reconnect later.'
  } else if (['server_error', 'upstream_stream_error', 'upstream_stream_incomplete'].includes(code)) {
    output.code = code
  }
  return result
}

export const toClientWebSocketEvent = (event, requestId) => {
  const details = event?.response?.status_details
  if (
    event?.type !== 'error' &&
    event?.type !== 'response.failed' &&
    !event?.error &&
    !event?.response?.error &&
    !details?.error
  ) {
    return event
  }
  const { statusCode, body } = buildResponsesEventError(event)
  const raw = responsesErrorPayload(event)
  const output = { type: event.type ?? 'error' }
  for (const key of ['sequence_number', 'stream_id', 'event_id', 'response_id', 'item_id', 'content_index']) {
    if (event[key] !== undefined) {
      output[key] = event[key]
    }
  }
  if (event.steer) {
    output.steer = { id: event.steer.id, previous_response_id: event.steer.previous_response_id }
  }
  // 只带回排障与退避所需信息，避免把上游 headers 或重复的 msg 原样带出。
  const headers = {}
  for (const source of [event.headers, raw.headers]) {
    if (!source) {
      continue
    }
    for (const [key, value] of Object.entries(source)) {
      const name = key.toLowerCase()
      if (
        ['x-request-id', 'retry-after', 'retry-after-ms'].includes(name) &&
        (Number.isFinite(value) || (typeof value === 'string' && extractSafeMessage(value) === value))
      ) {
        headers[name] = value
      }
    }
  }
  const id = event.request_id ?? raw.request_id ?? headers['x-request-id'] ?? requestId
  if (typeof id === 'string' && id && extractSafeMessage(id) === id) {
    output.request_id = id
  }
  if (Object.keys(headers).length) {
    output.headers = headers
  }
  if (details?.error) {
    output.response = { ...event.response, status_details: { ...details, error: body.error } }
  } else if (event.response) {
    output.response = { ...event.response, error: body.error }
  } else if (event.type === 'error' && !event.error) {
    const { code, message, param, resets_in_seconds } = body.error
    Object.assign(output, { code, message, param, resets_in_seconds })
  } else {
    output.error = body.error
    if (raw.event_id) {
      output.error.event_id = raw.event_id
    }
  }
  if (event.status !== undefined || event.status_code !== undefined || (output.type === 'error' && output.error)) {
    output.status = statusCode
  }
  return output
}

export const rewriteUpstreamWebSocketText = (text, requestId) => {
  if (!text.includes('"error"') && !text.includes('response.failed')) {
    return text
  }
  let event
  try {
    event = JSON.parse(text)
  } catch {
    return text
  }
  const output = toClientWebSocketEvent(event, requestId)
  return output === event ? text : JSON.stringify(output)
}

export const buildWebSocketClientError = (error, gatewayMessage) => {
  if (Number.isInteger(error?.statusCode) && !error?.response && !error?.upstream) {
    const gateway = buildGatewayClientError({
      statusCode: error.statusCode,
      protocol: 'openai',
      type: error.type,
      code: extractUpstreamErrorCode({ error }) || null,
      message: gatewayMessage ?? extractSafeMessage(error.message),
    })
    return { type: 'error', status: gateway.statusCode, ...gateway.body }
  }
  const result = buildClientError({
    statusCode: error?.statusCode ?? error?.response?.status ?? 502,
    protocol: 'openai',
    upstreamBody: { error: { code: error?.code, message: error?.message } },
  })
  return { type: 'error', status: result.statusCode, ...result.body }
}

// HTTP Upgrade 握手阶段拒绝：输出标准 JSON 错误响应体，使 Codex/Grok WS 客户端能直接解析 error.message
export const writeHttpUpgradeError = (socket, { req = null, statusCode = 401, code = null, message = '' } = {}) => {
  const gateway = buildGatewayClientError({
    req,
    statusCode,
    code,
    message,
  })
  const statusText = HTTP_STATUS_TEXT[gateway.statusCode] || 'Error'
  const payload = JSON.stringify(gateway.body)
  try {
    socket.write(
      `HTTP/1.1 ${gateway.statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    )
  } catch {
    // 连接已断开时忽略写异常
  }
  try {
    socket.destroy()
  } catch {
    // 忽略销毁异常
  }
}

// HTTP Upgrade 握手阶段上游失败：按上游错误规则归一化状态码（隐藏 401/403/5xx 内部细节）并输出标准 JSON 错误体
export const writeUpstreamHttpUpgradeError = (socket, { req = null, statusCode = 502, upstreamBody = null } = {}) => {
  const clientError = buildClientError({
    statusCode,
    protocol: resolveClientProtocol(req),
    upstreamBody,
  })
  const statusText = HTTP_STATUS_TEXT[clientError.statusCode] || 'Error'
  const payload = JSON.stringify(clientError.body)
  try {
    socket.write(
      `HTTP/1.1 ${clientError.statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    )
  } catch {
    // 连接已断开时忽略写异常
  }
  try {
    socket.destroy()
  } catch {
    // 忽略销毁异常
  }
}

const resolveErrorStatusHint = (code) =>
  /rate_limit|usage_limit|slow_down|concurrency_limit|queue_full/i.test(code)
    ? 429
    : /timeout|first_response_budget/i.test(code)
      ? 504
      : /server_error|upstream_error|overloaded/i.test(code)
        ? 503
        : 400

const sanitizeAndBilingualizeErrorObj = (errObj) => {
  const originalMsg =
    typeof errObj.message === 'string' ? errObj.message : typeof errObj.msg === 'string' ? errObj.msg : ''
  const safeMsg = extractSafeMessage({ error: errObj })
  if (!safeMsg) {
    return null
  }
  const code = typeof errObj.code === 'string' ? errObj.code : typeof errObj.type === 'string' ? errObj.type : ''
  const nextMsg = ensureBilingualMessage(safeMsg, { statusCode: resolveErrorStatusHint(code), code })
  if (nextMsg === originalMsg) {
    return null
  }
  const updated = { ...errObj, message: nextMsg }
  if ('msg' in updated && typeof updated.msg === 'string') {
    delete updated.msg
  }
  return updated
}

// 对 Responses SSE / WS 的终止错误事件（response.failed / error）进行脱敏与双语化
// 即使原文已是双语，只要 extractSafeMessage 清洗了凭据/URL/账户标记，也必须写回脱敏后的文本
export const bilingualizeResponsesErrorEvent = (event) => {
  if (!event || typeof event !== 'object') {
    return { event, changed: false }
  }
  if (event.type === 'response.failed' && event.response && typeof event.response === 'object') {
    const errObj = event.response.error
    if (!errObj || typeof errObj !== 'object') {
      return { event, changed: false }
    }
    const updatedErr = sanitizeAndBilingualizeErrorObj(errObj)
    if (!updatedErr) {
      return { event, changed: false }
    }
    return {
      changed: true,
      event: {
        ...event,
        response: {
          ...event.response,
          error: updatedErr,
        },
      },
    }
  }
  if (event.error && typeof event.error === 'object' && (!event.type || event.type === 'error')) {
    const updatedErr = sanitizeAndBilingualizeErrorObj(event.error)
    if (!updatedErr) {
      return { event, changed: false }
    }
    return {
      changed: true,
      event: {
        ...event,
        error: updatedErr,
      },
    }
  }
  if (event.type === 'error' && (typeof event.message === 'string' || typeof event.msg === 'string')) {
    const originalMsg = typeof event.message === 'string' ? event.message : event.msg
    const safeMsg = extractSafeMessage(originalMsg)
    if (!safeMsg) {
      return { event, changed: false }
    }
    const code = typeof event.code === 'string' ? event.code : ''
    const nextMsg = ensureBilingualMessage(safeMsg, { statusCode: resolveErrorStatusHint(code), code })
    if (nextMsg === originalMsg) {
      return { event, changed: false }
    }
    const nextEvent = { ...event, message: nextMsg }
    if ('msg' in nextEvent && typeof nextEvent.msg === 'string') {
      delete nextEvent.msg
    }
    return { changed: true, event: nextEvent }
  }
  return { event, changed: false }
}

// Responses SSE 帧快速双语化（支持单行与多行 data: 拼接）：普通流式增量帧 O(1) 跳过
export const bilingualizeResponsesSseFrame = (frame) => {
  if (typeof frame !== 'string' || (!frame.includes('response.failed') && !frame.includes('"error"'))) {
    return frame
  }
  const delimiter = frame.includes('\r\n') ? '\r\n' : '\n'
  const lines = frame.split(delimiter)
  const dataParts = []
  let firstDataIdx = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('data:')) {
      if (firstDataIdx === -1) {
        firstDataIdx = i
      }
      const part = line.slice(5)
      dataParts.push(part.startsWith(' ') ? part.slice(1) : part)
    }
  }
  if (firstDataIdx === -1) {
    return frame
  }
  const joinedJson = dataParts.join('\n').trim()
  if (!joinedJson || joinedJson === '[DONE]') {
    return frame
  }
  try {
    const parsed = JSON.parse(joinedJson)
    const result = bilingualizeResponsesErrorEvent(parsed)
    if (!result.changed) {
      return frame
    }
    const outLines = []
    for (let i = 0; i < lines.length; i++) {
      if (i === firstDataIdx) {
        outLines.push(`data: ${JSON.stringify(result.event)}`)
      } else if (!lines[i].startsWith('data:')) {
        outLines.push(lines[i])
      }
    }
    return outLines.join(delimiter)
  } catch {
    return frame
  }
}
