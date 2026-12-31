import axios from 'axios'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { config } from '../../../config/config.js'
import { ProxyHelper } from '../proxy/proxy_helper.js'
import { logger } from '../../common/logger.js'
import { convertAntigravityToolSchema } from './relay_gemini_schema_cleaner.js'
import { supportsGeminiThinkingLevel } from './translator/relay_translator_thinking.js'
import { dumpAntigravityUpstreamRequest } from './relay_antigravity_upstream_dump.js'
import {
  mapAntigravityUpstreamModel,
  normalizeAntigravityModelInput,
  getAntigravityModelMetadata,
} from './relay_antigravity_model.js'
import crypto from 'node:crypto'
import { env } from '../../../config/env.js'
import {
  classifyAntigravityError,
  parseAntigravityRetryDelayMs,
  readAntigravityErrorBody,
} from './relay_antigravity_retry.js'

const keepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  timeout: 120000,
  maxSockets: 4096,
  maxFreeSockets: 256,
})

const errorBodyText = (body) => (typeof body === 'string' ? body : JSON.stringify(body ?? {}))
const requestDeadlineError = () =>
  Object.assign(new Error('Antigravity request deadline exceeded'), { code: 'ETIMEDOUT' })

// DEC_20261231_103000 端点/UA/请求体对齐 Antigravity CLI 1.6.6 / Hub 2.40.0
const ANTIGRAVITY_DAILY_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com'
const ANTIGRAVITY_PROD_BASE_URL = 'https://cloudcode-pa.googleapis.com'
const ANTIGRAVITY_DEFAULT_USER_AGENT =
  'antigravity/hub/2.40.0 (aidev_client; os_type=darwin; arch=arm64; cl=1042482837)'
const ANTIGRAVITY_ACCOUNT_TRACK_HEADER = 'X-Aicode-Account-Track'
const OFFICIAL_ANTIGRAVITY_TRIPLET_MAX_LINE_SPAN = 20
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const normalizeAccountTrack = (accountTrack) => {
  if (typeof accountTrack !== 'string') {
    return ''
  }
  const normalized = accountTrack.trim().toLowerCase()
  return normalized === 'consumer' || normalized === 'business' ? normalized : ''
}

const isTrustedGoogleApisHost = (hostname) => {
  const normalized = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
  return normalized === 'googleapis.com' || normalized.endsWith('.googleapis.com')
}

// 发生非 googleapis.com 域重定向时剥离敏感认证与账号轨道头
const sanitizeRedirectHeaders = (options) => {
  const protocol = String(options?.protocol || '').toLowerCase()
  const hostname = options?.hostname || String(options?.host || '').split(':')[0]
  if (protocol === 'https:' && isTrustedGoogleApisHost(hostname)) {
    return
  }
  if (!options?.headers || typeof options.headers !== 'object') {
    return
  }
  for (const key of Object.keys(options.headers)) {
    const lower = key.toLowerCase()
    if (lower === 'authorization' || lower === 'x-aicode-account-track') {
      delete options.headers[key]
    }
  }
}

export const ensureAntigravityProjectId = (account) => {
  if (account.projectId) {
    return account.projectId
  }
  if (account.tempProjectId) {
    return account.tempProjectId
  }
  return `ag-${crypto.randomBytes(8).toString('hex')}`
}

export const getAntigravityApiUrl = () => env.ANTIGRAVITY_API_URL || ANTIGRAVITY_DAILY_BASE_URL

const normalizeBaseUrl = (url) => {
  const str = String(url || '').trim()
  return str.endsWith('/') ? str.slice(0, -1) : str
}

export const getAntigravityApiUrlCandidates = () => {
  const configured = normalizeBaseUrl(getAntigravityApiUrl())
  const daily = ANTIGRAVITY_DAILY_BASE_URL
  const prod = ANTIGRAVITY_PROD_BASE_URL

  // 若显式配置了自定义 base url，则只使用该地址（不做 fallback，避免意外路由到别的环境）。
  if (env.ANTIGRAVITY_API_URL) {
    return [configured]
  }

  // 默认行为：优先 daily（与旧逻辑一致），失败时再尝试 prod（对齐 CLIProxyAPI）。
  if (configured === normalizeBaseUrl(daily)) {
    return [configured, prod]
  }
  if (configured === normalizeBaseUrl(prod)) {
    return [configured, daily]
  }

  return [configured, prod, daily].filter(Boolean)
}

export const getAntigravityHeaders = (accessToken, baseUrl, accountTrack = null) => {
  const resolvedBaseUrl = baseUrl || getAntigravityApiUrl()
  let { host } = new URL(ANTIGRAVITY_DAILY_BASE_URL)
  try {
    host = new URL(resolvedBaseUrl).host || host
  } catch (error) {
    logger.warn(`[Antigravity] invalid base url, fallback host=${host} baseUrl=${resolvedBaseUrl}`)
    console.error(error)
  }

  // 只发 Host/UA/Authorization/Content-Type 及可选 X-Aicode-Account-Track；requestType 移入 body
  const headers = {
    Host: host,
    'User-Agent': env.ANTIGRAVITY_USER_AGENT || ANTIGRAVITY_DEFAULT_USER_AGENT,
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  }
  const normalizedTrack = normalizeAccountTrack(accountTrack)
  if (normalizedTrack) {
    headers[ANTIGRAVITY_ACCOUNT_TRACK_HEADER] = normalizedTrack
  }
  return headers
}

const generateAntigravityProjectId = () => `ag-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`

const collectSystemInstructionTextParts = (node) => {
  if (!node) {
    return []
  }
  if (typeof node === 'string') {
    return node ? [node] : []
  }
  if (Array.isArray(node)) {
    const parts = []
    for (const item of node) {
      if (typeof item === 'string' && item) {
        parts.push(item)
      } else if (item && typeof item === 'object' && typeof item.text === 'string' && item.text) {
        parts.push(item.text)
      }
    }
    return parts
  }
  if (typeof node === 'object') {
    if (Array.isArray(node.parts)) {
      return collectSystemInstructionTextParts(node.parts)
    }
    if (typeof node.text === 'string' && node.text) {
      return [node.text]
    }
  }
  return []
}

const artifactPathMatchesBrainUuid = (artifactPath, convId) => {
  if (!CANONICAL_UUID_RE.test(convId)) {
    return false
  }
  const trimmed = String(artifactPath || '')
    .trim()
    .replace(/[/\\]+$/, '')
  if (trimmed.length < 43) {
    return false
  }
  const uuidPart = trimmed.slice(-36)
  if (uuidPart.toLowerCase() !== convId.toLowerCase()) {
    return false
  }
  const sepAfterBrain = trimmed[trimmed.length - 37]
  if (sepAfterBrain !== '/' && sepAfterBrain !== '\\') {
    return false
  }
  const brainPart = trimmed.slice(-42, -37)
  if (brainPart.toLowerCase() !== 'brain') {
    return false
  }
  const sepBeforeBrain = trimmed[trimmed.length - 43]
  return sepBeforeBrain === '/' || sepBeforeBrain === '\\'
}

// 从官方 Antigravity CLI systemInstruction 的 <user_information> 三元组提取规范小写 UUID
const extractOfficialAntigravitySessionId = (requestPayload) => {
  if (!requestPayload || typeof requestPayload !== 'object') {
    return ''
  }
  const fields = ['systemInstruction', 'system_instruction', 'instructions', 'system']
  for (const field of fields) {
    const systemParts = collectSystemInstructionTextParts(requestPayload[field])
    if (systemParts.length === 0 || !systemParts.some((part) => part.includes('Conversation ID:'))) {
      continue
    }

    let appDataVal = ''
    let appDataLine = -1
    let convIdVal = ''
    let convIdLine = -1
    let artifactVal = ''
    let artifactLine = -1
    let lineNo = 0
    let matchedUuid = ''

    const tryRecordMatch = () => {
      if (!appDataVal || !convIdVal || !artifactVal) {
        return
      }
      const minLine = Math.min(appDataLine, convIdLine, artifactLine)
      const maxLine = Math.max(appDataLine, convIdLine, artifactLine)
      if (maxLine - minLine > OFFICIAL_ANTIGRAVITY_TRIPLET_MAX_LINE_SPAN) {
        return
      }
      if (artifactPathMatchesBrainUuid(artifactVal, convIdVal)) {
        matchedUuid = convIdVal.toLowerCase()
      }
    }

    for (const part of systemParts) {
      const lines = part.split('\n')
      for (const rawLine of lines) {
        lineNo += 1
        const trimmed = rawLine.replace(/\r$/, '').trim()
        if (!trimmed) {
          continue
        }
        if (trimmed.startsWith('App Data Directory:')) {
          const val = trimmed.slice('App Data Directory:'.length).trim()
          appDataVal = val
          appDataLine = val ? lineNo : -1
          if (val) {
            tryRecordMatch()
          }
        } else if (trimmed.startsWith('Conversation ID:')) {
          const val = trimmed.slice('Conversation ID:'.length).trim()
          if (CANONICAL_UUID_RE.test(val)) {
            convIdVal = val
            convIdLine = lineNo
            tryRecordMatch()
          } else {
            convIdVal = ''
            convIdLine = -1
          }
        } else if (trimmed.startsWith('Artifact Directory Path:')) {
          const val = trimmed.slice('Artifact Directory Path:'.length).trim()
          artifactVal = val
          artifactLine = val ? lineNo : -1
          if (val) {
            tryRecordMatch()
          }
        }
      }
    }

    if (matchedUuid) {
      return matchedUuid
    }
  }
  return ''
}

// 优先从 systemInstruction 提取官方 CLI 会话 ID，否则取首条 user 文本 sha256 前 8 字节 int63
const generateAntigravitySessionId = (requestPayload) => {
  const officialSessionId = extractOfficialAntigravitySessionId(requestPayload)
  if (officialSessionId) {
    return officialSessionId
  }
  const contents = Array.isArray(requestPayload?.contents) ? requestPayload.contents : []
  for (const content of contents) {
    const text = content?.role === 'user' ? content?.parts?.[0]?.text : ''
    if (typeof text === 'string' && text) {
      const digest = crypto.createHash('sha256').update(text, 'utf8').digest()
      return `-${(digest.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`
    }
  }
  return `-${(crypto.randomBytes(8).readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`
}

const resolveAntigravityProjectId = (projectId, requestData) => {
  const candidate = projectId || requestData?.project || requestData?.projectId || null
  return candidate || generateAntigravityProjectId()
}

const resolveAntigravitySessionId = (sessionId, requestData) => {
  const candidate = requestData?.request?.sessionId || requestData?.request?.session_id || sessionId || null
  return candidate || generateAntigravitySessionId(requestData?.request)
}

export const buildAntigravityEnvelope = ({ requestData, projectId, sessionId }) => {
  const model = mapAntigravityUpstreamModel(requestData?.model)
  const resolvedProjectId = resolveAntigravityProjectId(projectId, requestData)
  const resolvedSessionId = resolveAntigravitySessionId(sessionId, requestData)
  const requestPayload = {
    ...(requestData?.request || {}),
  }

  if (requestPayload.session_id !== undefined) {
    delete requestPayload.session_id
  }
  requestPayload.sessionId = resolvedSessionId

  // 图像模型 requestType=image_gen，其余 agent；Antigravity 不接受 user_prompt_id
  const isImageModel = String(model || '').includes('image')
  const envelope = {
    project: resolvedProjectId,
    requestId: isImageModel ? `image_gen/${Date.now()}/${crypto.randomUUID()}/12` : `agent-${crypto.randomUUID()}`,
    model,
    userAgent: 'antigravity',
    requestType: isImageModel ? 'image_gen' : 'agent',
    request: {
      ...requestPayload,
    },
  }

  normalizeAntigravityEnvelope(envelope)
  return { model, envelope }
}

const normalizeAntigravityThinking = (model, requestPayload) => {
  if (!requestPayload || typeof requestPayload !== 'object') {
    return
  }

  const { generationConfig } = requestPayload
  if (!generationConfig || typeof generationConfig !== 'object') {
    return
  }
  const { thinkingConfig } = generationConfig
  if (!thinkingConfig || typeof thinkingConfig !== 'object') {
    return
  }

  const normalizedModel = normalizeAntigravityModelInput(model)
  if (thinkingConfig.thinkingLevel && !supportsGeminiThinkingLevel(normalizedModel)) {
    delete thinkingConfig.thinkingLevel
  }

  const metadata = getAntigravityModelMetadata(normalizedModel)
  if (metadata && !metadata.thinking) {
    delete generationConfig.thinkingConfig
    return
  }
  if (!metadata || !metadata.thinking) {
    return
  }

  const budgetRaw = Number(thinkingConfig.thinkingBudget)
  if (!Number.isFinite(budgetRaw)) {
    return
  }
  let budget = Math.trunc(budgetRaw)

  const minBudget = Number.isFinite(metadata.thinking.min) ? metadata.thinking.min : null
  const maxBudget = Number.isFinite(metadata.thinking.max) ? metadata.thinking.max : null

  if (maxBudget !== null && budget > maxBudget) {
    budget = maxBudget
  }

  let effectiveMax = Number.isFinite(generationConfig.maxOutputTokens) ? generationConfig.maxOutputTokens : null
  let setDefaultMax = false
  if (!effectiveMax && metadata.maxCompletionTokens) {
    effectiveMax = metadata.maxCompletionTokens
    setDefaultMax = true
  }

  if (effectiveMax && budget >= effectiveMax) {
    budget = Math.max(0, effectiveMax - 1)
  }

  if (minBudget !== null && budget >= 0 && budget < minBudget) {
    delete generationConfig.thinkingConfig
    return
  }

  thinkingConfig.thinkingBudget = budget
  if (setDefaultMax) {
    generationConfig.maxOutputTokens = effectiveMax
  }
}

const normalizeAntigravityEnvelope = (envelope) => {
  if (!envelope || typeof envelope !== 'object') {
    return
  }
  const model = String(envelope.model || '')
  const requestPayload = envelope.request
  if (!requestPayload || typeof requestPayload !== 'object') {
    return
  }

  if (requestPayload.safetySettings !== undefined) {
    delete requestPayload.safetySettings
  }

  // Claude 的缺省工具模式使用 VALIDATED；显式模式保留用户约束。
  if (
    model.toLowerCase().includes('claude') &&
    Array.isArray(requestPayload.tools) &&
    requestPayload.tools.length > 0
  ) {
    const existing = requestPayload?.toolConfig?.functionCallingConfig || null
    if (existing?.mode === undefined || existing?.mode === null) {
      const nextCfg = { ...(existing || {}), mode: 'VALIDATED' }
      requestPayload.toolConfig = { ...requestPayload.toolConfig, functionCallingConfig: nextCfg }
    }
  }

  // Antigravity 只认 generationConfig.responseSchema（CLIProxyAPI dc21a426）
  for (const containerKey of ['generationConfig', 'generation_config']) {
    const container = requestPayload[containerKey]
    if (!container || typeof container !== 'object') {
      continue
    }
    for (const schemaKey of ['responseJsonSchema', 'response_json_schema']) {
      if (container[schemaKey] === undefined) {
        continue
      }
      if (container.responseSchema === undefined) {
        container.responseSchema = container[schemaKey]
      }
      delete container[schemaKey]
    }
  }

  // 对齐 CLIProxyAPI：非 Claude 模型移除 maxOutputTokens（Antigravity 环境不稳定）
  normalizeAntigravityThinking(model, requestPayload)
  if (!model.includes('claude')) {
    if (requestPayload.generationConfig && typeof requestPayload.generationConfig === 'object') {
      delete requestPayload.generationConfig.maxOutputTokens
    }
    return
  }

  // Claude 的 typed Schema 只允许等价转换，禁止把无法表达的约束降为说明文字。
  if (!Array.isArray(requestPayload.tools)) {
    return
  }

  for (const tool of requestPayload.tools) {
    if (!tool || typeof tool !== 'object') {
      continue
    }
    const decls = Array.isArray(tool.functionDeclarations)
      ? tool.functionDeclarations
      : Array.isArray(tool.function_declarations)
        ? tool.function_declarations
        : null

    if (!decls) {
      continue
    }

    for (const decl of decls) {
      if (!decl || typeof decl !== 'object') {
        continue
      }
      let schema = decl.parametersJsonSchema !== undefined ? decl.parametersJsonSchema : decl.parameters
      if (typeof schema === 'string' && schema) {
        try {
          schema = JSON.parse(schema)
        } catch {
          schema = false
        }
      }

      decl.parameters = convertAntigravityToolSchema(schema ?? { type: 'object', properties: {} })
      delete decl.parametersJsonSchema
    }
  }
}

export const request = async ({
  accessToken,
  proxyConfig = null,
  requestData,
  projectId = null,
  sessionId = null,
  stream = false,
  signal = null,
  params = null,
  timeoutMs = null,
  accountTrack = null,
}) => {
  const budgetMs = timeoutMs > 0 ? timeoutMs : config.proxy.timeout
  const deadline = Date.now() + budgetMs
  const { model, envelope } = buildAntigravityEnvelope({
    requestData,
    projectId,
    sessionId,
  })

  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  let endpoints = getAntigravityApiUrlCandidates()

  // Claude 模型在 sandbox(daily) 环境下对 tool_use/tool_result 的兼容性不稳定，优先走 prod。
  // 保持可配置优先：若用户显式设置了 ANTIGRAVITY_API_URL，则不改变顺序。
  if (!env.ANTIGRAVITY_API_URL && String(model).includes('claude')) {
    const prodBaseUrl = normalizeBaseUrl(ANTIGRAVITY_PROD_BASE_URL)
    // 去重并保持 prod -> 其他 的稳定顺序（按完整 base url 比较，daily 域名包含 prod 子串）
    endpoints = Array.from(new Set(endpoints)).sort((left, right) => {
      const leftScore = normalizeBaseUrl(left) === prodBaseUrl ? 0 : 1
      const rightScore = normalizeBaseUrl(right) === prodBaseUrl ? 0 : 1
      return leftScore - rightScore
    })
  }

  const isRetryable = (error, classified) => {
    // 处理网络层面的连接重置或超时（常见于长请求被中间节点切断）
    if (error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
      return true
    }

    if (classified.kind === 'VALIDATION_REQUIRED' || classified.kind === 'QUOTA_EXHAUSTED') {
      return false
    }

    if (classified.kind === 'MODEL_CAPACITY_EXHAUSTED') {
      return true
    }

    const status = error?.response?.status
    if (status === 429) {
      return true
    }

    // 400/404 的 “model unavailable / not found” 在不同环境间可能表现不同，允许 fallback。
    if (status === 400 || status === 404) {
      const msg = errorBodyText(error.response.data).toLowerCase()
      return (
        msg.includes('requested model is currently unavailable') ||
        msg.includes('tool_use') ||
        msg.includes('tool_result') ||
        msg.includes('requested entity was not found') ||
        msg.includes('not found')
      )
    }

    return false
  }

  let lastError = null

  const waitForRetry = async (error, fallbackMs = null) => {
    const waitMs = parseAntigravityRetryDelayMs(error.response) ?? fallbackMs
    if (waitMs === null || waitMs >= deadline - Date.now()) {
      return false
    }
    logger.warn('Antigravity rate limited, waiting before retry', { model, delayMs: waitMs })
    await delay(waitMs, undefined, { signal: signal ?? undefined })
    return true
  }

  const attemptRequest = async () => {
    for (let index = 0; index < endpoints.length; index += 1) {
      signal?.throwIfAborted()
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        throw lastError ?? requestDeadlineError()
      }
      const baseUrl = endpoints[index]
      const url = `${baseUrl}/v1internal:${stream ? 'streamGenerateContent' : 'generateContent'}`
      const deadlineController = new AbortController()
      const deadlineTimer = setTimeout(() => deadlineController.abort(requestDeadlineError()), remainingMs)
      const attemptSignal = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal

      const axiosConfig = {
        url,
        method: 'POST',
        ...(params ? { params } : {}),
        headers: getAntigravityHeaders(accessToken, baseUrl, accountTrack),
        data: envelope,
        timeout: stream ? 0 : remainingMs,
        signal: attemptSignal,
        beforeRedirect: sanitizeRedirectHeaders,
        ...(stream ? { responseType: 'stream' } : {}),
      }

      if (proxyAgent) {
        axiosConfig.httpsAgent = proxyAgent
        axiosConfig.proxy = false
        if (index === 0) {
          logger.info(
            `Using proxy for Antigravity ${stream ? 'streamGenerateContent' : 'generateContent'}: ${ProxyHelper.getProxyDescription(proxyConfig)}`,
          )
        }
      } else {
        axiosConfig.httpsAgent = keepAliveAgent
      }

      try {
        dumpAntigravityUpstreamRequest({
          requestId: envelope.requestId,
          model,
          stream,
          url,
          baseUrl,
          params: axiosConfig.params || null,
          headers: axiosConfig.headers,
          envelope,
        }).catch(() => {})
        const response = await axios(axiosConfig)
        return { model, response }
      } catch (error) {
        signal?.throwIfAborted()
        if (deadlineController.signal.aborted) {
          throw deadlineController.signal.reason
        }
        await readAntigravityErrorBody(error.response, { signal: attemptSignal, timeoutMs: deadline - Date.now() })
        signal?.throwIfAborted()
        if (deadlineController.signal.aborted) {
          throw deadlineController.signal.reason
        }
        lastError = error
        const status = error?.response?.status || null
        const classified = classifyAntigravityError(status, error?.response?.data)
        if (status) {
          error.antigravityError = classified
        }

        const hasNext = index + 1 < endpoints.length
        if (hasNext && isRetryable(error, classified)) {
          if (status === 429 && parseAntigravityRetryDelayMs(error.response) !== null && !(await waitForRetry(error))) {
            throw error
          }
          logger.warn('Antigravity upstream error, retrying with fallback baseUrl', {
            status,
            kind: classified.kind,
            from: baseUrl,
            to: endpoints[index + 1],
            model,
          })
          continue
        }
        throw error
      } finally {
        clearTimeout(deadlineTimer)
      }
    }

    throw lastError || new Error('Antigravity request failed')
  }

  try {
    return await attemptRequest()
  } catch (error) {
    // 维持现有的最多一次完整重试；VALIDATION_REQUIRED 与 QUOTA_EXHAUSTED 不在同账号重试。
    const status = error?.response?.status
    const classified = error.antigravityError || classifyAntigravityError(status, error?.response?.data)
    if (
      !signal?.aborted &&
      classified.kind !== 'VALIDATION_REQUIRED' &&
      classified.kind !== 'QUOTA_EXHAUSTED' &&
      (status === 429 || classified.kind === 'MODEL_CAPACITY_EXHAUSTED')
    ) {
      const msg = errorBodyText(error.response?.data)
      const capacityError =
        classified.kind === 'MODEL_CAPACITY_EXHAUSTED' ||
        msg.toLowerCase().includes('resource_exhausted') ||
        msg.toLowerCase().includes('no capacity')
      if (await waitForRetry(error, capacityError ? 2000 : null)) {
        return await attemptRequest()
      }
    }
    throw error
  }
}

export const fetchAvailableModels = async ({
  accessToken,
  proxyConfig = null,
  timeoutMs = 30000,
  accountTrack = null,
}) => {
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  const endpoints = getAntigravityApiUrlCandidates()

  let lastError = null
  for (let index = 0; index < endpoints.length; index += 1) {
    const baseUrl = endpoints[index]
    const url = `${baseUrl}/v1internal:fetchAvailableModels`

    const axiosConfig = {
      url,
      method: 'POST',
      headers: getAntigravityHeaders(accessToken, baseUrl, accountTrack),
      data: {},
      timeout: timeoutMs,
      beforeRedirect: sanitizeRedirectHeaders,
    }

    if (proxyAgent) {
      axiosConfig.httpsAgent = proxyAgent
      axiosConfig.proxy = false
      if (index === 0) {
        logger.info(`Using proxy for Antigravity fetchAvailableModels: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
      }
    } else {
      axiosConfig.httpsAgent = keepAliveAgent
    }

    try {
      const response = await axios(axiosConfig)
      return response.data
    } catch (error) {
      lastError = error
      const status = error?.response?.status
      const hasNext = index + 1 < endpoints.length
      if (hasNext && (status === 429 || status === 404)) {
        continue
      }
      throw error
    }
  }

  throw lastError || new Error('Antigravity fetchAvailableModels failed')
}

export const countTokens = async ({
  accessToken,
  proxyConfig = null,
  contents,
  model,
  timeoutMs = 30000,
  accountTrack = null,
}) => {
  const upstreamModel = mapAntigravityUpstreamModel(model)

  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  const endpoints = getAntigravityApiUrlCandidates()

  let lastError = null
  for (let index = 0; index < endpoints.length; index += 1) {
    const baseUrl = endpoints[index]
    const url = `${baseUrl}/v1internal:countTokens`
    const axiosConfig = {
      url,
      method: 'POST',
      headers: getAntigravityHeaders(accessToken, baseUrl, accountTrack),
      data: {
        request: {
          model: `models/${upstreamModel}`,
          contents,
        },
      },
      timeout: timeoutMs,
      beforeRedirect: sanitizeRedirectHeaders,
    }

    if (proxyAgent) {
      axiosConfig.httpsAgent = proxyAgent
      axiosConfig.proxy = false
      if (index === 0) {
        logger.info(`Using proxy for Antigravity countTokens: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
      }
    } else {
      axiosConfig.httpsAgent = keepAliveAgent
    }

    try {
      const response = await axios(axiosConfig)
      return response.data
    } catch (error) {
      lastError = error
      const status = error?.response?.status
      const hasNext = index + 1 < endpoints.length
      if (hasNext && (status === 429 || status === 404)) {
        continue
      }
      throw error
    }
  }

  throw lastError || new Error('Antigravity countTokens failed')
}
