import { trackRequestTiming } from '../../common/request_timing.js'
import express from 'express'
import { getLegacyProviderModels } from './relay_routing_service.js'
import { claudeRelayService } from './relay_claude_relay_service.js'
import {
  extractSafeMessage,
  buildAnthropicClientErrorBody,
  buildGatewayClientError,
} from '../../common/client_error_builder.js'
import { modelAccessErrorBody } from './relay_model_access.js'
import { parseHttpErrorBody } from './relay_http_error_body.js'
import { claudeConsoleRelayService } from './relay_claude_console_relay_service.js'
import { bedrockRelayService } from './relay_bedrock_relay_service.js'
import { ccrRelayService } from './relay_ccr_relay_service.js'
import { sanitizeClaudeBodyFallbacks } from './translator/relay_translator_body_sanitize.js'
import { rejectForcedClaudeToolChoice } from './translator/relay_translator_thinking.js'
import { bedrockAccountService } from '../account/account_bedrock_service.js'
import { unifiedClaudeScheduler } from './relay_unified_claude_scheduler.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { authenticateApiKey } from '../../infra/middleware_auth.js'
import { logger } from '../../common/logger.js'
import { getEffectiveModel, parseVendorPrefixedModel } from './relay_model_helper.js'
import { sessionHelper } from './relay_session_helper.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import { claudeRelayConfigService } from './relay_claude_relay_config_service.js'
import { claudeAccountService } from '../account/account_claude_service.js'
import { claudeConsoleAccountService } from '../account/account_claude_console_service.js'
import { dumpAnthropicMessagesRequest } from './relay_anthropic_request_dump.js'
import { createRequestDetailMeta, buildTokenUsagePayload } from './relay_request_detail_helper.js'
import { isWarmupRequest, buildMockWarmupResponse, sendMockWarmupStream } from './relay_warmup_interceptor.js'
import {
  handleAnthropicMessagesToGemini,
  handleAnthropicCountTokensToGemini,
} from './relay_anthropic_gemini_bridge_service.js'
import { tryDedicatedBindingCrossProtocol } from './relay_messages_gateway.js'
import { listTranslators, initTranslatorRegistry } from './translator/relay_translator_index.js'
import { normalizeClaudeCodeToolsInRequest } from './relay_claude_code_tool_schemas.js'
import { countAnthropicEstimate, anthropicEstimateResponse } from '../tokenizer/tokenizer_service.js'

export const apiRoutes = express.Router()

const sendBedrockFailure = (res, error) => {
  if (res.destroyed || res.writableEnded) {
    return
  }
  const failure =
    error.clientError ??
    buildGatewayClientError({
      protocol: 'anthropic',
      statusCode: error.param === 'tool_choice' ? 400 : error.code === 'model_not_allowed' ? 403 : 500,
      message:
        error.param === 'tool_choice'
          ? error.message
          : error.code === 'model_not_allowed'
            ? '当前 API Key 或账号不支持该模型 / This model is not allowed for the current API key or account.'
            : '服务暂时不可用，请稍后重试 / Service temporarily unavailable. Please retry later.',
    })
  if (res.headersSent) {
    return res.end(`event: error\ndata: ${JSON.stringify(failure.body)}\n\n`)
  }
  return res.status(failure.statusCode).json(failure.body)
}

const queueRateLimitUpdate = (
  rateLimitInfo,
  usageSummary,
  model,
  context = '',
  keyId = null,
  accountType = null,
  preCalculatedCost = null,
) => {
  if (!rateLimitInfo) {
    return Promise.resolve({ totalTokens: 0, totalCost: 0 })
  }

  const label = context ? ` (${context})` : ''

  return updateRateLimitCounters(rateLimitInfo, usageSummary, model, keyId, accountType, preCalculatedCost)
    .then(({ totalTokens, totalCost }) => {
      if (totalTokens > 0) {
        logger.debug(`Updated rate limit token count${label}: +${totalTokens} tokens`)
      }
      if (typeof totalCost === 'number' && totalCost > 0) {
        logger.debug(`Updated rate limit cost count${label}: +$${totalCost.toFixed(6)}`)
      }
      return { totalTokens, totalCost }
    })
    .catch((error) => {
      logger.error(`Failed to update rate limit counters${label}:`, error)
      return { totalTokens: 0, totalCost: 0 }
    })
}

/**
 * 判断是否为旧会话（污染的会话）
 * Claude Code 发送的请求特点：
 * - messages 数组通常只有 1 个元素
 * - 历史对话记录嵌套在单个 message 的 content 数组中
 * - content 数组中包含 <system-reminder> 开头的系统注入内容
 *
 * 污染会话的特征：
 * 1. messages.length > 1
 * 2. messages.length === 1 但 content 中有多个用户输入
 * 3. "warmup"请求：单条简单消息 + 无 tools（真正新会话会带 tools）
 *
 * @param {Object} body - 请求体
 * @returns {boolean} 是否为旧会话
 */
const isOldSession = (body) => {
  const messages = body?.messages
  const tools = body?.tools

  if (!messages || messages.length === 0) {
    return false
  }

  // 1. 多条消息 = 旧会话
  if (messages.length > 1) {
    return true
  }

  // 2. 单条消息，分析 content
  const firstMessage = messages[0]
  const content = firstMessage?.content

  if (!content) {
    return false
  }

  // 如果 content 是字符串，只有一条输入，需要检查 tools
  if (typeof content === 'string') {
    // 有 tools = 正常新会话，无 tools = 可疑
    return !tools || tools.length === 0
  }

  // 如果 content 是数组，统计非 system-reminder 的元素
  if (Array.isArray(content)) {
    const userInputs = content.filter((item) => {
      if (item.type !== 'text') {
        return false
      }
      const text = item.text || ''
      // 剔除以 <system-reminder> 开头的
      return !text.trimStart().startsWith('<system-reminder>')
    })

    // 多个用户输入 = 旧会话
    if (userInputs.length > 1) {
      return true
    }

    // Warmup 检测：单个消息 + 无 tools = 旧会话
    if (userInputs.length === 1 && (!tools || tools.length === 0)) {
      return true
    }
  }

  return false
}

// 共享的消息处理函数
export const handleMessagesRequest = async (req, res) => {
  const releaseRequestResources = req._crsRetainRequestResources?.()
  try {
    const startTime = Date.now()

    const forcedVendor = req._anthropicVendor || null

    // 并发满额重试标志：最多重试一次（使用req对象存储状态）
    if (req._concurrencyRetryAttempted === undefined) {
      req._concurrencyRetryAttempted = false
    }

    // 严格的输入验证
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json(
        buildGatewayClientError({
          req,
          protocol: 'anthropic',
          statusCode: 400,
          type: 'invalid_request_error',
          message: '请求体必须是有效的 JSON 对象 / Request body must be a valid JSON object.',
        }).body,
      )
    }

    if (!req.body.messages || !Array.isArray(req.body.messages)) {
      return res.status(400).json(
        buildGatewayClientError({
          req,
          protocol: 'anthropic',
          statusCode: 400,
          type: 'invalid_request_error',
          message: '缺少或无效的 messages 字段（必须为数组） / Missing or invalid field: messages (must be an array).',
        }).body,
      )
    }

    if (req.body.messages.length === 0) {
      return res.status(400).json(
        buildGatewayClientError({
          req,
          protocol: 'anthropic',
          statusCode: 400,
          type: 'invalid_request_error',
          message: 'messages 数组不能为空 / Messages array cannot be empty.',
        }).body,
      )
    }

    // Claude Code 工具 schema 归一（timeout ms、字段别名、WebFetch.prompt 等）
    req.body = normalizeClaudeCodeToolsInRequest(req.body)

    // 入口兜底：按客户端 beta 条件剥 fallbacks（console/ccr/bedrock 各自还会再强制剥）
    sanitizeClaudeBodyFallbacks(req.body, {
      vendor: 'anthropic',
      anthropicBetaHeader: req.headers['anthropic-beta'] || req.headers['Anthropic-Beta'] || '',
    })

    // 模型限制（黑名单）校验：统一在此处处理（去除供应商前缀）
    if (
      req.apiKey.enableModelRestriction &&
      Array.isArray(req.apiKey.restrictedModels) &&
      req.apiKey.restrictedModels.length > 0
    ) {
      const effectiveModel = getEffectiveModel(req.body.model || '')
      if (req.apiKey.restrictedModels.includes(effectiveModel)) {
        return res.status(403).json(
          buildGatewayClientError({
            req,
            protocol: 'anthropic',
            statusCode: 403,
            type: 'permission_error',
            code: 'model_not_allowed',
            message: '当前 API Key 无权访问该模型 / This model is not allowed for this API key.',
          }).body,
        )
      }
    }

    logger.debug('/v1/messages request received', {
      model: req.body.model || null,
      forcedVendor,
      stream: req.body.stream === true,
    })

    dumpAnthropicMessagesRequest(req, {
      route: '/v1/messages',
      forcedVendor,
      model: req.body?.model || null,
      stream: req.body?.stream === true,
    })

    // /v1/messages 的扩展：按路径强制分流到 Gemini OAuth 账户（避免 model 前缀混乱）
    if (forcedVendor === 'gemini-cli' || forcedVendor === 'antigravity') {
      // Gemini 强制路径：在此校验 gemini 权限（不要求 claude）
      if (!apiKeyService.hasPermission(req.apiKey?.permissions, 'gemini')) {
        return res.status(403).json(
          buildGatewayClientError({
            req,
            protocol: 'anthropic',
            statusCode: 403,
            type: 'permission_error',
            message: '此 API Key 无权访问 Gemini 服务 / This API key does not have permission to access Gemini.',
          }).body,
        )
      }
      const baseModel = (req.body.model || '').trim()
      return await handleAnthropicMessagesToGemini(req, res, { vendor: forcedVendor, baseModel })
    }

    // 专属绑定跨协议：先于 Claude 权限检查（网关内部校验 openai/grok 权限）
    // 只开了 openai/grok 的 Key 也能 /v1/messages 桥接，不会被 Claude 403 挡掉
    if (await tryDedicatedBindingCrossProtocol(req, res)) {
      return undefined
    }

    // 普通 Claude 族路径才要求 claude 权限
    if (!apiKeyService.hasPermission(req.apiKey?.permissions, 'claude')) {
      return res.status(403).json(
        buildGatewayClientError({
          req,
          protocol: 'anthropic',
          statusCode: 403,
          type: 'permission_error',
          message: '此 API Key 无权访问 Claude 服务 / This API key does not have permission to access Claude.',
        }).body,
      )
    }

    if (!req._crsResponsesProvider) {
      rejectForcedClaudeToolChoice(req.body.model, req.body.tool_choice)
    }

    // 检查是否为流式请求
    const isStream = req.body.stream === true

    logger.debug(`Processing ${isStream ? 'stream' : 'non-stream'} request for key: ${req.apiKey.name}`)

    if (isStream) {
      // 检查客户端连接是否仍然有效（可能在并发排队等待期间断开）
      if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
        logger.warn(`Client disconnected before stream response could start for key: ${req.apiKey?.name || 'unknown'}`)
        return undefined
      }

      // 检查 headers 是否已发送（可能在排队心跳时已设置）
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        // 关键修复：尊重 auth.js 提前设置的 Connection: close
        // 当并发队列功能启用时，auth.js 会设置 Connection: close 来禁用 Keep-Alive
        // 这里只在没有设置过 Connection 头时才设置 keep-alive
        const existingConnection = res.getHeader('Connection')
        if (!existingConnection) {
          res.setHeader('Connection', 'keep-alive')
        } else {
          logger.debug(
            ` [STREAM] Preserving existing Connection header: ${existingConnection} for key: ${req.apiKey?.name || 'unknown'}`,
          )
        }
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('X-Accel-Buffering', 'no') // 禁用 Nginx 缓冲
      } else {
        logger.debug(`[STREAM] Headers already sent, skipping setHeader for key: ${req.apiKey?.name || 'unknown'}`)
      }

      // 禁用 Nagle 算法，确保数据立即发送
      if (res.socket && typeof res.socket.setNoDelay === 'function') {
        res.socket.setNoDelay(true)
      }

      // 流式响应不需要额外处理，中间件已经设置了监听器

      let usageDataCaptured = false

      // 生成会话哈希用于sticky会话
      const sessionHash = sessionHelper.generateSessionHash(req.body)

      // 全局会话绑定验证
      let forcedAccount = null
      let needSessionBinding = false
      let originalSessionIdForBinding = null

      try {
        const globalBindingEnabled = await claudeRelayConfigService.isGlobalSessionBindingEnabled()

        if (globalBindingEnabled) {
          const originalSessionId = claudeRelayConfigService.extractOriginalSessionId(req.body)

          if (originalSessionId) {
            const validation = await claudeRelayConfigService.validateNewSession(req.body, originalSessionId)

            if (!validation.valid) {
              logger.api(`Session binding validation failed: ${validation.code} for session ${originalSessionId}`)
              return res.status(403).json(
                buildGatewayClientError({
                  req,
                  protocol: 'anthropic',
                  statusCode: 403,
                  type: 'permission_error',
                  code: 'session_binding_error',
                  message: validation.error,
                }).body,
              )
            }

            // 如果已有绑定，使用绑定的账户
            if (validation.binding) {
              forcedAccount = validation.binding
              logger.debug(`Using bound account for session ${originalSessionId}: ${forcedAccount.accountId}`)
            }

            // 标记需要在调度成功后建立绑定
            if (validation.isNewSession) {
              needSessionBinding = true
              originalSessionIdForBinding = originalSessionId
              logger.debug(`New session detected, will create binding: ${originalSessionId}`)
            }
          }
        }
      } catch (error) {
        logger.error('Error in global session binding check:', error)
        // 配置服务出错时不阻断请求
      }

      // 使用统一调度选择账号（传递请求的模型）
      const requestedModel = req.body.model
      let accountId
      let accountType
      try {
        req.apiKey._isClaudeCode = claudeRelayService.isRealClaudeCodeRequest(req.body) === true
        const selection = await trackRequestTiming(req, 'scheduling', () =>
          unifiedClaudeScheduler.selectAccountForApiKey(req.apiKey, sessionHash, requestedModel, forcedAccount),
        )
        ;({ accountId, accountType } = selection)
        // 失败明细归属：选号成功即写入，finish 钩子可带上账户
        // DEC_20260905_155232
        req._crsAccountId = accountId || null
        req._crsAccountType = accountType || null
      } catch (error) {
        // 处理会话绑定账户不可用的错误
        if (error.code === 'SESSION_BINDING_ACCOUNT_UNAVAILABLE') {
          const errorMessage = await claudeRelayConfigService.getSessionBindingErrorMessage()
          return res.status(403).json(
            buildGatewayClientError({
              req,
              protocol: 'anthropic',
              statusCode: 403,
              type: 'permission_error',
              code: 'session_binding_error',
              message: errorMessage,
            }).body,
          )
        }
        if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
          // 失败明细：专属限流在选号前抛错，须先写账户再响应
          // DEC_20260905_161107
          req._crsAccountId = error.accountId || null
          req._crsAccountType = error.accountType || 'claude-official'
          const limitMessage = claudeRelayService._buildStandardRateLimitMessage(error.rateLimitEndAt)
          return res.status(429).json(
            buildAnthropicClientErrorBody({
              statusCode: 429,
              fallbackMessage: limitMessage,
            }),
          )
        }
        throw error
      }

      // 在成功调度后建立会话绑定（仅 claude-official 类型）
      // claude-official 只接受：1) 新会话 2) 已绑定的会话
      if (needSessionBinding && originalSessionIdForBinding && accountId && accountType === 'claude-official') {
        // 允许新 session ID 创建绑定（支持 Claude Code /clear 等场景）
        // 信任客户端的 session ID 作为新会话的标识，不再检查请求内容
        logger.debug(
          `Creating new session binding: sessionId=${originalSessionIdForBinding}, ` +
            `messages.length=${req.body?.messages?.length}, tools.length=${req.body?.tools?.length || 0}, ` +
            `accountId=${accountId}, accountType=${accountType}`,
        )

        // 创建绑定
        try {
          await claudeRelayConfigService.setOriginalSessionBinding(originalSessionIdForBinding, accountId, accountType)
        } catch (bindingError) {
          logger.warn(`Failed to create session binding:`, bindingError)
        }
      }

      // 预热请求拦截检查（在转发之前）
      if (accountType === 'claude-official' || accountType === 'claude-console') {
        const account =
          accountType === 'claude-official'
            ? await claudeAccountService.getAccount(accountId)
            : await claudeConsoleAccountService.getAccount(accountId)

        if (account?.interceptWarmup === 'true' && isWarmupRequest(req.body)) {
          logger.api(`Warmup request intercepted for account: ${account.name} (${accountId})`)
          if (isStream) {
            return sendMockWarmupStream(res, req.body.model)
          } else {
            return res.json(buildMockWarmupResponse(req.body.model))
          }
        }
      }

      // 根据账号类型选择对应的转发服务并调用
      if (accountType === 'claude-official') {
        // 官方Claude账号使用原有的转发服务（会自己选择账号）
        // 内存优化：提取需要的值，避免闭包捕获整个 req 对象
        const _apiKeyId = req.apiKey.id
        const _rateLimitInfo = req.rateLimitInfo
        const _requestBody = req.body // 传递后清除引用
        const _apiKey = req.apiKey
        const _headers = req.headers

        await claudeRelayService.relayStreamRequestWithUsageCapture(
          _requestBody,
          _apiKey,
          res,
          _headers,
          (usageData, result = {}) => {
            // 回调函数：当检测到完整usage数据时记录真实token使用量
            logger.debug('Usage callback triggered with complete data:', JSON.stringify(usageData, null, 2))

            if (usageData && usageData.input_tokens !== undefined && usageData.output_tokens !== undefined) {
              const inputTokens = usageData.input_tokens || 0
              const outputTokens = usageData.output_tokens || 0
              // 兼容处理：如果有详细的 cache_creation 对象，使用它；否则使用总的 cache_creation_input_tokens
              let cacheCreateTokens = usageData.cache_creation_input_tokens || 0
              let ephemeral5mTokens = 0
              let ephemeral1hTokens = 0

              if (usageData.cache_creation && typeof usageData.cache_creation === 'object') {
                ephemeral5mTokens = usageData.cache_creation.ephemeral_5m_input_tokens || 0
                ephemeral1hTokens = usageData.cache_creation.ephemeral_1h_input_tokens || 0
                // 总的缓存创建 tokens 是两者之和
                cacheCreateTokens = ephemeral5mTokens + ephemeral1hTokens
              }

              const cacheReadTokens = usageData.cache_read_input_tokens || 0
              const model = usageData.model || 'unknown'

              // 记录真实的token使用量（包含模型信息和所有4种token以及账户ID）
              const { accountId: usageAccountId } = usageData

              // 构建 usage 对象以传递给 recordUsage
              const usageObject = {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_creation_input_tokens: cacheCreateTokens,
                cache_read_input_tokens: cacheReadTokens,
              }
              const requestBetaHeader =
                _headers['anthropic-beta'] || _headers['Anthropic-Beta'] || _headers['ANTHROPIC-BETA']
              if (requestBetaHeader) {
                usageObject.request_anthropic_beta = requestBetaHeader
              }
              if (typeof _requestBody?.speed === 'string' && _requestBody.speed.trim()) {
                usageObject.request_speed = _requestBody.speed.trim().toLowerCase()
              }
              if (typeof usageData.speed === 'string' && usageData.speed.trim()) {
                usageObject.speed = usageData.speed.trim().toLowerCase()
              }

              // 如果有详细的缓存创建数据，添加到 usage 对象中
              if (ephemeral5mTokens > 0 || ephemeral1hTokens > 0) {
                usageObject.cache_creation = {
                  ephemeral_5m_input_tokens: ephemeral5mTokens,
                  ephemeral_1h_input_tokens: ephemeral1hTokens,
                }
              }

              const recordedUsage = apiKeyService
                .recordUsageWithDetails(
                  _apiKeyId,
                  usageObject,
                  model,
                  usageAccountId,
                  accountType,
                  createRequestDetailMeta(req, {
                    requestBody: _requestBody,
                    stream: true,
                    statusCode: res.statusCode,
                    ...result,
                  }),
                )
                .then((costs) => {
                  queueRateLimitUpdate(
                    _rateLimitInfo,
                    {
                      inputTokens,
                      outputTokens,
                      cacheCreateTokens,
                      cacheReadTokens,
                    },
                    model,
                    'claude-stream',
                    _apiKeyId,
                    accountType,
                    costs,
                  )
                })
                .catch((error) => {
                  logger.error('Failed to record stream usage:', error)
                  // Fallback: 仍然更新限流计数（使用 legacy 计算）
                  queueRateLimitUpdate(
                    _rateLimitInfo,
                    {
                      inputTokens,
                      outputTokens,
                      cacheCreateTokens,
                      cacheReadTokens,
                    },
                    model,
                    'claude-stream',
                    _apiKeyId,
                    accountType,
                  )
                })

              usageDataCaptured = true
              logger.debug(
                `Stream usage recorded (real) - Model: ${model}, Input: ${inputTokens}, Output: ${outputTokens}, Cache Create: ${cacheCreateTokens}, Cache Read: ${cacheReadTokens}, Total: ${inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens} tokens`,
              )
              return recordedUsage
            } else {
              logger.warn('Usage callback triggered but data is incomplete:', JSON.stringify(usageData))
            }
          },
        )
      } else if (accountType === 'claude-console') {
        // Claude Console账号使用Console转发服务（需要传递accountId）
        // 内存优化：提取需要的值
        const _apiKeyIdConsole = req.apiKey.id
        const _rateLimitInfoConsole = req.rateLimitInfo
        const _requestBodyConsole = req.body
        const _apiKeyConsole = req.apiKey
        const _headersConsole = req.headers

        await claudeConsoleRelayService.relayStreamRequestWithUsageCapture(
          _requestBodyConsole,
          _apiKeyConsole,
          res,
          _headersConsole,
          (usageData, result = {}) => {
            // 回调函数：当检测到完整usage数据时记录真实token使用量
            logger.debug('Usage callback triggered with complete data:', JSON.stringify(usageData, null, 2))

            if (usageData && usageData.input_tokens !== undefined && usageData.output_tokens !== undefined) {
              const inputTokens = usageData.input_tokens || 0
              const outputTokens = usageData.output_tokens || 0
              // 兼容处理：如果有详细的 cache_creation 对象，使用它；否则使用总的 cache_creation_input_tokens
              let cacheCreateTokens = usageData.cache_creation_input_tokens || 0
              let ephemeral5mTokens = 0
              let ephemeral1hTokens = 0

              if (usageData.cache_creation && typeof usageData.cache_creation === 'object') {
                ephemeral5mTokens = usageData.cache_creation.ephemeral_5m_input_tokens || 0
                ephemeral1hTokens = usageData.cache_creation.ephemeral_1h_input_tokens || 0
                // 总的缓存创建 tokens 是两者之和
                cacheCreateTokens = ephemeral5mTokens + ephemeral1hTokens
              }

              const cacheReadTokens = usageData.cache_read_input_tokens || 0
              const model = usageData.model || 'unknown'

              // 记录真实的token使用量（包含模型信息和所有4种token以及账户ID）
              const usageAccountId = usageData.accountId

              // 构建 usage 对象以传递给 recordUsage
              const usageObject = {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_creation_input_tokens: cacheCreateTokens,
                cache_read_input_tokens: cacheReadTokens,
              }
              const requestBetaHeader =
                _headersConsole['anthropic-beta'] ||
                _headersConsole['Anthropic-Beta'] ||
                _headersConsole['ANTHROPIC-BETA']
              if (requestBetaHeader) {
                usageObject.request_anthropic_beta = requestBetaHeader
              }
              if (typeof _requestBodyConsole?.speed === 'string' && _requestBodyConsole.speed.trim()) {
                usageObject.request_speed = _requestBodyConsole.speed.trim().toLowerCase()
              }
              if (typeof usageData.speed === 'string' && usageData.speed.trim()) {
                usageObject.speed = usageData.speed.trim().toLowerCase()
              }

              // 如果有详细的缓存创建数据，添加到 usage 对象中
              if (ephemeral5mTokens > 0 || ephemeral1hTokens > 0) {
                usageObject.cache_creation = {
                  ephemeral_5m_input_tokens: ephemeral5mTokens,
                  ephemeral_1h_input_tokens: ephemeral1hTokens,
                }
              }

              const recordedUsage = apiKeyService
                .recordUsageWithDetails(
                  _apiKeyIdConsole,
                  usageObject,
                  model,
                  usageAccountId,
                  'claude-console',
                  createRequestDetailMeta(req, {
                    requestBody: _requestBodyConsole,
                    stream: true,
                    statusCode: res.statusCode,
                    ...result,
                  }),
                )
                .then((costs) => {
                  queueRateLimitUpdate(
                    _rateLimitInfoConsole,
                    {
                      inputTokens,
                      outputTokens,
                      cacheCreateTokens,
                      cacheReadTokens,
                    },
                    model,
                    'claude-console-stream',
                    _apiKeyIdConsole,
                    accountType,
                    costs,
                  )
                })
                .catch((error) => {
                  logger.error('Failed to record stream usage:', error)
                  queueRateLimitUpdate(
                    _rateLimitInfoConsole,
                    {
                      inputTokens,
                      outputTokens,
                      cacheCreateTokens,
                      cacheReadTokens,
                    },
                    model,
                    'claude-console-stream',
                    _apiKeyIdConsole,
                    accountType,
                  )
                })

              usageDataCaptured = true
              logger.debug(
                `Stream usage recorded (real) - Model: ${model}, Input: ${inputTokens}, Output: ${outputTokens}, Cache Create: ${cacheCreateTokens}, Cache Read: ${cacheReadTokens}, Total: ${inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens} tokens`,
              )
              return recordedUsage
            } else {
              logger.warn('Usage callback triggered but data is incomplete:', JSON.stringify(usageData))
            }
          },
          accountId,
        )
      } else if (accountType === 'bedrock') {
        // Bedrock账号使用Bedrock转发服务
        // 内存优化：提取需要的值
        const _apiKeyIdBedrock = req.apiKey.id
        const _rateLimitInfoBedrock = req.rateLimitInfo
        const _requestBodyBedrock = req.body

        try {
          const bedrockAccountResult = await bedrockAccountService.getAccount(accountId)
          if (!bedrockAccountResult.success) {
            throw new Error('Failed to get Bedrock account details')
          }

          const result = await bedrockRelayService.handleStreamRequest(
            _requestBodyBedrock,
            bedrockAccountResult.data,
            res,
            req,
          )

          // 记录Bedrock使用统计
          if (result.usage) {
            const inputTokens = result.usage.input_tokens || 0
            const outputTokens = result.usage.output_tokens || 0
            const cacheCreateTokens = result.usage.cache_creation_input_tokens ?? 0
            const cacheReadTokens = result.usage.cache_read_input_tokens ?? 0

            apiKeyService
              .recordUsage(
                _apiKeyIdBedrock,
                buildTokenUsagePayload({
                  inputTokens,
                  outputTokens,
                  cacheCreateTokens,
                  cacheReadTokens,
                  rawUsage: result.usage,
                  extras: result.usage.cache_creation ? { cache_creation: result.usage.cache_creation } : null,
                }),
                result.model,
                accountId,
                'bedrock',
                null,
                createRequestDetailMeta(req, {
                  requestBody: _requestBodyBedrock,
                  stream: true,
                  statusCode: result.statusCode ?? res.statusCode,
                  protocolTerminal: result.protocolTerminal,
                  errorCode: result.errorCode,
                  errorMessage: result.errorMessage,
                }),
              )
              .then((costs) => {
                queueRateLimitUpdate(
                  _rateLimitInfoBedrock,
                  {
                    inputTokens,
                    outputTokens,
                    cacheCreateTokens,
                    cacheReadTokens,
                  },
                  result.model,
                  'bedrock-stream',
                  _apiKeyIdBedrock,
                  'bedrock',
                  costs,
                )
              })
              .catch((error) => {
                logger.error('Failed to record Bedrock stream usage:', error)
                queueRateLimitUpdate(
                  _rateLimitInfoBedrock,
                  {
                    inputTokens,
                    outputTokens,
                    cacheCreateTokens,
                    cacheReadTokens,
                  },
                  result.model,
                  'bedrock-stream',
                  _apiKeyIdBedrock,
                  'bedrock',
                )
              })

            usageDataCaptured = true
            logger.debug(
              `Bedrock stream usage recorded - Model: ${result.model}, Input: ${inputTokens}, Output: ${outputTokens}, Total: ${inputTokens + outputTokens} tokens`,
            )
          }
        } catch (error) {
          logger.error('Bedrock stream request failed:', error)
          // 上游异常断流前若已通过 message_start 观测到输入/缓存用量，必须补录计费防止平台承担成本
          if (error?.observedUsage && !usageDataCaptured) {
            const observed = error.observedUsage
            const inputTokens = observed.input_tokens || 0
            const outputTokens = observed.output_tokens || 0
            const cacheCreateTokens = observed.cache_creation_input_tokens ?? 0
            const cacheReadTokens = observed.cache_read_input_tokens ?? 0
            const observedModel = error.model || _requestBodyBedrock?.model
            if (inputTokens > 0 || outputTokens > 0 || cacheCreateTokens > 0 || cacheReadTokens > 0) {
              usageDataCaptured = true
              await apiKeyService
                .recordUsage(
                  _apiKeyIdBedrock,
                  buildTokenUsagePayload({
                    inputTokens,
                    outputTokens,
                    cacheCreateTokens,
                    cacheReadTokens,
                    rawUsage: observed,
                    extras: observed.cache_creation ? { cache_creation: observed.cache_creation } : null,
                  }),
                  observedModel,
                  accountId,
                  'bedrock',
                  null,
                  createRequestDetailMeta(req, {
                    requestBody: _requestBodyBedrock,
                    stream: true,
                    statusCode: error.statusCode ?? 502,
                    errorCode: 'upstream_stream_interrupted',
                    errorMessage: error.message,
                  }),
                )
                .then((costs) =>
                  queueRateLimitUpdate(
                    _rateLimitInfoBedrock,
                    { inputTokens, outputTokens, cacheCreateTokens, cacheReadTokens },
                    observedModel,
                    'bedrock-stream-interrupted',
                    _apiKeyIdBedrock,
                    'bedrock',
                    costs,
                  ),
                )
                .catch((usageErr) => logger.error('Failed to record Bedrock interrupted stream usage:', usageErr))
            }
          }
          return sendBedrockFailure(res, error)
        }
      } else if (accountType === 'ccr') {
        // CCR账号使用CCR转发服务（需要传递accountId）
        // 内存优化：提取需要的值
        const _apiKeyIdCcr = req.apiKey.id
        const _rateLimitInfoCcr = req.rateLimitInfo
        const _requestBodyCcr = req.body
        const _apiKeyCcr = req.apiKey
        const _headersCcr = req.headers

        await ccrRelayService.relayStreamRequestWithUsageCapture(
          _requestBodyCcr,
          _apiKeyCcr,
          res,
          _headersCcr,
          (usageData) => {
            // 回调函数：当检测到完整usage数据时记录真实token使用量
            logger.debug('CCR usage callback triggered with complete data:', JSON.stringify(usageData, null, 2))

            if (usageData && usageData.input_tokens !== undefined && usageData.output_tokens !== undefined) {
              const inputTokens = usageData.input_tokens || 0
              const outputTokens = usageData.output_tokens || 0
              // 兼容处理：如果有详细的 cache_creation 对象，使用它；否则使用总的 cache_creation_input_tokens
              let cacheCreateTokens = usageData.cache_creation_input_tokens || 0
              let ephemeral5mTokens = 0
              let ephemeral1hTokens = 0

              if (usageData.cache_creation && typeof usageData.cache_creation === 'object') {
                ephemeral5mTokens = usageData.cache_creation.ephemeral_5m_input_tokens || 0
                ephemeral1hTokens = usageData.cache_creation.ephemeral_1h_input_tokens || 0
                // 总的缓存创建 tokens 是两者之和
                cacheCreateTokens = ephemeral5mTokens + ephemeral1hTokens
              }

              const cacheReadTokens = usageData.cache_read_input_tokens || 0
              const model = usageData.model || 'unknown'

              // 记录真实的token使用量（包含模型信息和所有4种token以及账户ID）
              const usageAccountId = usageData.accountId

              // 构建 usage 对象以传递给 recordUsage
              const usageObject = {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_creation_input_tokens: cacheCreateTokens,
                cache_read_input_tokens: cacheReadTokens,
              }
              const requestBetaHeader =
                _headersCcr['anthropic-beta'] || _headersCcr['Anthropic-Beta'] || _headersCcr['ANTHROPIC-BETA']
              if (requestBetaHeader) {
                usageObject.request_anthropic_beta = requestBetaHeader
              }
              if (typeof _requestBodyCcr?.speed === 'string' && _requestBodyCcr.speed.trim()) {
                usageObject.request_speed = _requestBodyCcr.speed.trim().toLowerCase()
              }
              if (typeof usageData.speed === 'string' && usageData.speed.trim()) {
                usageObject.speed = usageData.speed.trim().toLowerCase()
              }

              // 如果有详细的缓存创建数据，添加到 usage 对象中
              if (ephemeral5mTokens > 0 || ephemeral1hTokens > 0) {
                usageObject.cache_creation = {
                  ephemeral_5m_input_tokens: ephemeral5mTokens,
                  ephemeral_1h_input_tokens: ephemeral1hTokens,
                }
              }

              apiKeyService
                .recordUsageWithDetails(
                  _apiKeyIdCcr,
                  usageObject,
                  model,
                  usageAccountId,
                  'ccr',
                  createRequestDetailMeta(req, {
                    requestBody: _requestBodyCcr,
                    stream: true,
                    statusCode: res.statusCode,
                  }),
                )
                .then((costs) => {
                  queueRateLimitUpdate(
                    _rateLimitInfoCcr,
                    {
                      inputTokens,
                      outputTokens,
                      cacheCreateTokens,
                      cacheReadTokens,
                    },
                    model,
                    'ccr-stream',
                    _apiKeyIdCcr,
                    'ccr',
                    costs,
                  )
                })
                .catch((error) => {
                  logger.error('Failed to record CCR stream usage:', error)
                  queueRateLimitUpdate(
                    _rateLimitInfoCcr,
                    {
                      inputTokens,
                      outputTokens,
                      cacheCreateTokens,
                      cacheReadTokens,
                    },
                    model,
                    'ccr-stream',
                    _apiKeyIdCcr,
                    'ccr',
                  )
                })

              usageDataCaptured = true
              logger.debug(
                `CCR stream usage recorded (real) - Model: ${model}, Input: ${inputTokens}, Output: ${outputTokens}, Cache Create: ${cacheCreateTokens}, Cache Read: ${cacheReadTokens}, Total: ${inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens} tokens`,
              )
            } else {
              logger.warn('CCR usage callback triggered but data is incomplete:', JSON.stringify(usageData))
            }
          },
          accountId,
        )
      }

      // 流式请求完成后 - 如果没有捕获到usage数据，记录警告但不进行估算
      setTimeout(() => {
        if (!usageDataCaptured) {
          logger.warn('No usage data captured from SSE stream - no statistics recorded (official data only)')
        }
      }, 1000) // 1秒后检查
    } else {
      // 内存优化：提取需要的值，避免后续回调捕获整个 req
      const _apiKeyIdNonStream = req.apiKey.id
      const _apiKeyNameNonStream = req.apiKey.name
      const _rateLimitInfoNonStream = req.rateLimitInfo
      const _requestBodyNonStream = req.body
      const _apiKeyNonStream = req.apiKey
      const _headersNonStream = req.headers

      // 检查客户端连接是否仍然有效（可能在并发排队等待期间断开）
      if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
        logger.warn(
          `Client disconnected before non-stream request could start for key: ${_apiKeyNameNonStream || 'unknown'}`,
        )
        return undefined
      }

      // 非流式响应 - 只使用官方真实usage数据
      logger.debug('Starting non-streaming request', {
        apiKeyId: _apiKeyIdNonStream,
        apiKeyName: _apiKeyNameNonStream,
      })

      // 监听 socket 事件以追踪连接状态变化
      const nonStreamSocket = res.socket
      let _clientClosedConnection = false
      let _socketCloseTime = null

      if (nonStreamSocket) {
        const onSocketEnd = () => {
          _clientClosedConnection = true
          _socketCloseTime = Date.now()
          logger.warn(
            ` [NON-STREAM] Socket 'end'event - client sent FIN | key: ${req.apiKey?.name}, ` +
              `requestId: ${req.requestId}, elapsed: ${Date.now() - startTime}ms`,
          )
        }
        const onSocketClose = () => {
          _clientClosedConnection = true
          logger.warn(
            ` [NON-STREAM] Socket 'close'event | key: ${req.apiKey?.name}, ` +
              `requestId: ${req.requestId}, elapsed: ${Date.now() - startTime}ms, ` +
              `hadError: ${nonStreamSocket.destroyed}`,
          )
        }
        const onSocketError = (err) => {
          logger.error(
            ` [NON-STREAM] Socket error | key: ${req.apiKey?.name}, ` +
              `requestId: ${req.requestId}, error: ${err.message}`,
          )
        }

        nonStreamSocket.once('end', onSocketEnd)
        nonStreamSocket.once('close', onSocketClose)
        nonStreamSocket.once('error', onSocketError)

        // 清理监听器（在响应结束后）
        res.once('finish', () => {
          nonStreamSocket.removeListener('end', onSocketEnd)
          nonStreamSocket.removeListener('close', onSocketClose)
          nonStreamSocket.removeListener('error', onSocketError)
        })
      }

      // 生成会话哈希用于sticky会话
      const sessionHash = sessionHelper.generateSessionHash(req.body)

      // 全局会话绑定验证（非流式）
      let forcedAccountNonStream = null
      let needSessionBindingNonStream = false
      let originalSessionIdForBindingNonStream = null

      try {
        const globalBindingEnabled = await claudeRelayConfigService.isGlobalSessionBindingEnabled()

        if (globalBindingEnabled) {
          const originalSessionId = claudeRelayConfigService.extractOriginalSessionId(req.body)

          if (originalSessionId) {
            const validation = await claudeRelayConfigService.validateNewSession(req.body, originalSessionId)

            if (!validation.valid) {
              logger.api(
                `Session binding validation failed (non-stream): ${validation.code} for session ${originalSessionId}`,
              )
              return res.status(403).json(
                buildGatewayClientError({
                  req,
                  protocol: 'anthropic',
                  statusCode: 403,
                  type: 'permission_error',
                  code: 'session_binding_error',
                  message: validation.error,
                }).body,
              )
            }

            if (validation.binding) {
              forcedAccountNonStream = validation.binding
              logger.debug(
                `Using bound account for session (non-stream) ${originalSessionId}: ${forcedAccountNonStream.accountId}`,
              )
            }

            if (validation.isNewSession) {
              needSessionBindingNonStream = true
              originalSessionIdForBindingNonStream = originalSessionId
              logger.debug(`New session detected (non-stream), will create binding: ${originalSessionId}`)
            }
          }
        }
      } catch (error) {
        logger.error('Error in global session binding check (non-stream):', error)
      }

      // 使用统一调度选择账号（传递请求的模型）
      const requestedModel = req.body.model
      let accountId
      let accountType
      try {
        req.apiKey._isClaudeCode = claudeRelayService.isRealClaudeCodeRequest(req.body) === true
        const selection = await trackRequestTiming(req, 'scheduling', () =>
          unifiedClaudeScheduler.selectAccountForApiKey(
            req.apiKey,
            sessionHash,
            requestedModel,
            forcedAccountNonStream,
          ),
        )
        ;({ accountId, accountType } = selection)
        // 失败明细归属：选号成功即写入，finish 钩子可带上账户
        // DEC_20260905_155232
        req._crsAccountId = accountId || null
        req._crsAccountType = accountType || null
      } catch (error) {
        if (error.code === 'SESSION_BINDING_ACCOUNT_UNAVAILABLE') {
          const errorMessage = await claudeRelayConfigService.getSessionBindingErrorMessage()
          return res.status(403).json(
            buildGatewayClientError({
              req,
              protocol: 'anthropic',
              statusCode: 403,
              type: 'permission_error',
              code: 'session_binding_error',
              message: errorMessage,
            }).body,
          )
        }
        if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
          // 失败明细：专属限流在选号前抛错，须先写账户再响应
          // DEC_20260905_161107
          req._crsAccountId = error.accountId || null
          req._crsAccountType = error.accountType || 'claude-official'
          const limitMessage = claudeRelayService._buildStandardRateLimitMessage(error.rateLimitEndAt)
          return res.status(429).json(
            buildAnthropicClientErrorBody({
              statusCode: 429,
              fallbackMessage: limitMessage,
            }),
          )
        }
        throw error
      }

      // 在成功调度后建立会话绑定（非流式，仅 claude-official 类型）
      // claude-official 只接受：1) 新会话 2) 已绑定的会话
      if (
        needSessionBindingNonStream &&
        originalSessionIdForBindingNonStream &&
        accountId &&
        accountType === 'claude-official'
      ) {
        // 允许新 session ID 创建绑定（支持 Claude Code /clear 等场景）
        // 信任客户端的 session ID 作为新会话的标识，不再检查请求内容
        logger.debug(
          `Creating new session binding (non-stream): sessionId=${originalSessionIdForBindingNonStream}, ` +
            `messages.length=${req.body?.messages?.length}, tools.length=${req.body?.tools?.length || 0}, ` +
            `accountId=${accountId}, accountType=${accountType}`,
        )

        // 创建绑定
        try {
          await claudeRelayConfigService.setOriginalSessionBinding(
            originalSessionIdForBindingNonStream,
            accountId,
            accountType,
          )
        } catch (bindingError) {
          logger.warn(`Failed to create session binding (non-stream):`, bindingError)
        }
      }

      // 预热请求拦截检查（非流式，在转发之前）
      if (accountType === 'claude-official' || accountType === 'claude-console') {
        const account =
          accountType === 'claude-official'
            ? await claudeAccountService.getAccount(accountId)
            : await claudeConsoleAccountService.getAccount(accountId)

        if (account?.interceptWarmup === 'true' && isWarmupRequest(_requestBodyNonStream)) {
          logger.api(`Warmup request intercepted (non-stream) for account: ${account.name} (${accountId})`)
          return res.json(buildMockWarmupResponse(_requestBodyNonStream.model))
        }
      }

      // 根据账号类型选择对应的转发服务
      let response
      logger.debug(`[DEBUG] Request query params: ${JSON.stringify(req.query)}`)
      logger.debug(`[DEBUG] Request URL: ${req.url}`)
      logger.debug(`[DEBUG] Request path: ${req.path}`)

      if (accountType === 'claude-official') {
        // 官方Claude账号使用原有的转发服务
        response = await claudeRelayService.relayRequest(
          _requestBodyNonStream,
          _apiKeyNonStream,
          req, // clientRequest 用于断开检测，保留但服务层已优化
          res,
          _headersNonStream,
        )
      } else if (accountType === 'claude-console') {
        // Claude Console账号使用Console转发服务
        logger.debug(`[DEBUG] Calling claudeConsoleRelayService.relayRequest with accountId: ${accountId}`)
        response = await claudeConsoleRelayService.relayRequest(
          _requestBodyNonStream,
          _apiKeyNonStream,
          req, // clientRequest 保留用于断开检测
          res,
          _headersNonStream,
          accountId,
        )
      } else if (accountType === 'bedrock') {
        // Bedrock账号使用Bedrock转发服务
        try {
          const bedrockAccountResult = await bedrockAccountService.getAccount(accountId)
          if (!bedrockAccountResult.success) {
            throw new Error('Failed to get Bedrock account details')
          }

          const result = await bedrockRelayService.handleNonStreamRequest(
            _requestBodyNonStream,
            bedrockAccountResult.data,
            req.apiKey,
          )

          if (!result.success) {
            return res.status(result.statusCode).set(result.headers).json(JSON.parse(result.body))
          }
          response = {
            statusCode: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(result.usage ? { ...result.data, usage: result.usage } : result.data),
            accountId,
          }
        } catch (error) {
          logger.error('Bedrock non-stream request failed:', error)
          return sendBedrockFailure(res, error)
        }
      } else if (accountType === 'ccr') {
        // CCR账号使用CCR转发服务
        logger.debug(`[DEBUG] Calling ccrRelayService.relayRequest with accountId: ${accountId}`)
        response = await ccrRelayService.relayRequest(
          _requestBodyNonStream,
          _apiKeyNonStream,
          req, // clientRequest 保留用于断开检测
          res,
          _headersNonStream,
          accountId,
        )
      }

      logger.debug('Claude API response received', {
        statusCode: response.statusCode,
        headers: JSON.stringify(response.headers),
        bodyLength: response.body ? response.body.length : 0,
      })

      // 检查客户端连接是否仍然有效
      // 在长时间请求过程中，客户端可能已经断开连接（超时、用户取消等）
      if (res.destroyed || res.socket?.destroyed || res.writableEnded) {
        logger.warn(
          `Client disconnected before non-stream response could be sent for key: ${req.apiKey?.name || 'unknown'}`,
        )
        return undefined
      }

      res.status(response.statusCode)

      // 设置响应头，避免 Content-Length 和 Transfer-Encoding 冲突
      const skipHeaders = ['content-encoding', 'transfer-encoding', 'content-length']
      Object.keys(response.headers).forEach((key) => {
        if (!skipHeaders.includes(key.toLowerCase())) {
          res.setHeader(key, response.headers[key])
        }
      })

      let usageRecorded = false

      // 尝试解析JSON响应并提取usage信息
      try {
        const jsonData = JSON.parse(response.body)
        req._crsUpstreamResponseId = jsonData?.id
        req._crsProtocolTerminal =
          response.statusCode >= 400 || jsonData?.type === 'error'
            ? 'error'
            : jsonData?.type === 'message'
              ? 'message'
              : null

        if (response.statusCode >= 400) {
          logger.info(
            `Parsed Claude API error response status=${response.statusCode} message=${extractSafeMessage(jsonData) || 'n/a'}`,
          )
        }
        const bridgeResult = response.statusCode < 400 ? req._crsObserveResponsesProviderMessage?.(jsonData) : null

        // 从Claude API响应中提取usage信息（完整的token分类体系）
        if (jsonData.usage && jsonData.usage.input_tokens !== undefined && jsonData.usage.output_tokens !== undefined) {
          const inputTokens = jsonData.usage.input_tokens || 0
          const outputTokens = jsonData.usage.output_tokens || 0
          let cacheCreateTokens = jsonData.usage.cache_creation_input_tokens || 0
          let ephemeral5mTokens = 0
          let ephemeral1hTokens = 0

          if (jsonData.usage.cache_creation && typeof jsonData.usage.cache_creation === 'object') {
            ephemeral5mTokens = jsonData.usage.cache_creation.ephemeral_5m_input_tokens || 0
            ephemeral1hTokens = jsonData.usage.cache_creation.ephemeral_1h_input_tokens || 0
            cacheCreateTokens = ephemeral5mTokens + ephemeral1hTokens
          }

          const cacheReadTokens = jsonData.usage.cache_read_input_tokens || 0
          // Parse the model to remove vendor prefix if present (e.g., "ccr,gemini-2.5-pro" -> "gemini-2.5-pro")
          const rawModel = jsonData.model || _requestBodyNonStream.model || 'unknown'
          const { baseModel: usageBaseModel } = parseVendorPrefixedModel(rawModel)
          const model = usageBaseModel || rawModel

          // 构建 usage 对象以传递给 recordUsageWithDetails
          const usageObject = {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_creation_input_tokens: cacheCreateTokens,
            cache_read_input_tokens: cacheReadTokens,
          }

          // 添加请求元信息
          const requestBetaHeader =
            _headersNonStream['anthropic-beta'] ||
            _headersNonStream['Anthropic-Beta'] ||
            _headersNonStream['ANTHROPIC-BETA']
          if (requestBetaHeader) {
            usageObject.request_anthropic_beta = requestBetaHeader
          }
          if (typeof _requestBodyNonStream?.speed === 'string' && _requestBodyNonStream.speed.trim()) {
            usageObject.request_speed = _requestBodyNonStream.speed.trim().toLowerCase()
          }
          if (typeof jsonData.usage.speed === 'string' && jsonData.usage.speed.trim()) {
            usageObject.speed = jsonData.usage.speed.trim().toLowerCase()
          }

          // 添加 cache_creation 子对象
          if (ephemeral5mTokens > 0 || ephemeral1hTokens > 0) {
            usageObject.cache_creation = {
              ephemeral_5m_input_tokens: ephemeral5mTokens,
              ephemeral_1h_input_tokens: ephemeral1hTokens,
            }
          }

          // 记录真实的token使用量（包含模型信息和所有4种token以及账户ID）
          const { accountId: responseAccountId } = response
          const nonStreamCosts = await apiKeyService.recordUsageWithDetails(
            _apiKeyIdNonStream,
            usageObject,
            model,
            responseAccountId,
            accountType,
            createRequestDetailMeta(req, {
              requestBody: _requestBodyNonStream,
              stream: false,
              statusCode: response.statusCode,
              ...bridgeResult,
            }),
          )

          await queueRateLimitUpdate(
            _rateLimitInfoNonStream,
            {
              inputTokens,
              outputTokens,
              cacheCreateTokens,
              cacheReadTokens,
            },
            model,
            'claude-non-stream',
            _apiKeyIdNonStream,
            accountType,
            nonStreamCosts,
          )

          usageRecorded = true
          logger.debug(
            `Non-stream usage recorded (real) - Model: ${model}, Input: ${inputTokens}, Output: ${outputTokens}, Cache Create: ${cacheCreateTokens} (5m: ${ephemeral5mTokens}, 1h: ${ephemeral1hTokens}), Cache Read: ${cacheReadTokens}, Total: ${inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens} tokens`,
          )
        } else {
          logger.warn('No usage data found in Claude API JSON response')
        }

        // 错误响应：Anthropic 信封 + 白名单 type；relay 已脱敏时仍再归一一次
        // DEC_20260905_155232
        if (response.statusCode >= 400) {
          res.json(
            buildAnthropicClientErrorBody({
              statusCode: response.statusCode,
              upstreamBody: jsonData,
              fallbackMessage: `Claude API error: ${response.statusCode}`,
            }),
          )
        } else {
          res.json(jsonData)
        }
      } catch (parseError) {
        logger.warn('Failed to parse Claude API response as JSON:', parseError.message)
        // 禁止 logger 输出上游原文
        if (response.statusCode >= 400) {
          res.status(response.statusCode).json(
            buildAnthropicClientErrorBody({
              statusCode: response.statusCode,
              upstreamBody: typeof response.body === 'string' ? response.body : null,
              fallbackMessage: `Claude API error: ${response.statusCode}`,
            }),
          )
        } else {
          res.send(response.body)
        }
      }

      // 如果没有记录usage，只记录警告，不进行估算
      if (!usageRecorded) {
        logger.warn('No usage data recorded for non-stream request - no statistics recorded (official data only)')
      }
    }

    const duration = Date.now() - startTime
    logger.debug(`Request completed in ${duration}ms for key: ${req.apiKey.name}`)
    return undefined
  } catch (error) {
    let handledError = error
    if (error.param === 'tool_choice' && !res.headersSent) {
      return res.status(400).json(
        buildGatewayClientError({
          protocol: 'anthropic',
          statusCode: 400,
          code: error.code,
          message: error.message,
        }).body,
      )
    }
    if (error.code === 'model_not_allowed' && !res.headersSent) {
      return res.status(403).json(modelAccessErrorBody(req, error))
    }

    // 并发满额降级处理：捕获CONSOLE_ACCOUNT_CONCURRENCY_FULL错误
    if (handledError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL' && !req._concurrencyRetryAttempted) {
      req._concurrencyRetryAttempted = true
      logger.warn(
        `Console account ${handledError.accountId} concurrency full, attempting fallback to other accounts...`,
      )

      // 只有在响应头未发送时才能重试
      if (!res.headersSent) {
        try {
          // 清理粘性会话映射（如果存在）
          const sessionHash = sessionHelper.generateSessionHash(req.body)
          await unifiedClaudeScheduler.clearSessionMapping(sessionHash)

          logger.info('Session mapping cleared, retrying handleMessagesRequest...')

          // 递归重试整个请求处理（会选择新账户）
          return await handleMessagesRequest(req, res)
        } catch (retryError) {
          // 重试失败
          if (retryError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL') {
            logger.error('All Console accounts reached concurrency limit after retry')
            return res.status(503).json(
              buildAnthropicClientErrorBody({
                statusCode: 503,
                fallbackMessage:
                  '当前所有可用账户并发已满，请稍后重试 / All available accounts have reached their concurrency limit. Please try again later.',
              }),
            )
          }
          // 其他错误继续向下处理
          handledError = retryError
        }
      } else {
        // 响应头已发送，无法重试
        logger.error('Cannot retry concurrency full error - response headers already sent')
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return undefined
      }
    }

    // 第二次并发满额错误：已经重试过，直接返回503
    if (handledError.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL' && req._concurrencyRetryAttempted) {
      logger.error('All Console accounts reached concurrency limit (retry already attempted)')
      if (!res.headersSent) {
        return res.status(503).json(
          buildAnthropicClientErrorBody({
            statusCode: 503,
            fallbackMessage:
              '当前所有可用账户并发已满，请稍后重试 / All available accounts have reached their concurrency limit. Please try again later.',
          }),
        )
      } else {
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return undefined
      }
    }

    logger.error('Claude relay error', {
      message: extractSafeMessage(handledError.message),
      name: handledError.name,
      code: handledError.code,
      stack: handledError.stack?.replace(handledError.message, extractSafeMessage(handledError.message)),
      requestId: req.requestId ?? req.id,
      accountId: req._crsAccountId,
      accountType: req._crsAccountType,
      statusCode: handledError.statusCode,
    })

    // 确保在任何情况下都能返回有效的JSON响应
    if (!res.headersSent) {
      // 根据错误类型设置适当的状态码
      let statusCode = Number.isInteger(handledError.statusCode) ? handledError.statusCode : 500
      let errorType = 'Relay service error'
      if (handledError.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
        statusCode = 429
      } else if (handledError.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
        statusCode = 503
      }

      if (handledError.message.includes('Connection reset') || handledError.message.includes('socket hang up')) {
        statusCode = 502
        errorType = 'Upstream connection error'
      } else if (handledError.message.includes('Connection refused')) {
        statusCode = 502
        errorType = 'Upstream service unavailable'
      } else if (handledError.message.includes('timeout')) {
        statusCode = 504
        errorType = 'Upstream timeout'
      } else if (handledError.message.includes('resolve') || handledError.message.includes('ENOTFOUND')) {
        statusCode = 502
        errorType = 'Upstream hostname resolution failed'
      }

      return res.status(statusCode).json(
        buildAnthropicClientErrorBody({
          statusCode,
          fallbackMessage:
            statusCode < 500 && handledError.message
              ? extractSafeMessage(handledError.message)
              : `${errorType}: ${extractSafeMessage(handledError.message) || 'An unexpected error occurred'}`,
        }),
      )
    } else {
      // 如果响应头已经发送，尝试结束响应
      if (!res.destroyed && !res.finished) {
        res.end()
      }
      return undefined
    }
  } finally {
    releaseRequestResources?.()
  }
}

// Claude API messages 端点 - /api/v1/messages
apiRoutes.post('/v1/messages', authenticateApiKey, handleMessagesRequest)

// Claude API messages 端点 - /claude/v1/messages (别名)
apiRoutes.post('/claude/v1/messages', authenticateApiKey, handleMessagesRequest)

// 模型列表端点 - 支持 Claude, OpenAI, Gemini
apiRoutes.get('/v1/models', authenticateApiKey, async (req, res) => {
  try {
    const provider =
      req._anthropicVendor === 'antigravity'
        ? 'antigravity'
        : req._anthropicVendor === 'gemini-cli'
          ? 'gemini'
          : 'claude'
    const models = await getLegacyProviderModels(req.apiKey, provider, 'claude-messages')
    return res.json({ object: 'list', data: models })
  } catch (error) {
    logger.error('Models list error:', error)
    return res
      .status(500)
      .json(
        buildGatewayClientError({ req, statusCode: 500, message: '获取模型列表失败 / Failed to retrieve models.' })
          .body,
      )
  }
})

// API Key状态检查端点 - /api/v1/key-info
apiRoutes.get('/v1/key-info', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      keyInfo: {
        id: req.apiKey.id,
        name: req.apiKey.name,
        tokenLimit: req.apiKey.tokenLimit,
        usage,
      },
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    logger.error('Key info error:', error)
    res
      .status(500)
      .json(
        buildGatewayClientError({ req, statusCode: 500, message: '获取API Key 信息失败 / Failed to get key info.' })
          .body,
      )
  }
})

// 使用统计端点 - /api/v1/usage
apiRoutes.get('/v1/usage', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      usage,
      limits: {
        tokens: req.apiKey.tokenLimit,
        requests: 0, // 请求限制已移除
      },
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    logger.error('Usage stats error:', error)
    res
      .status(500)
      .json(
        buildGatewayClientError({ req, statusCode: 500, message: '获取使用统计失败 / Failed to get usage stats.' })
          .body,
      )
  }
})

// 用户信息端点 - Claude Code 客户端需要
apiRoutes.get('/v1/me', authenticateApiKey, async (req, res) => {
  try {
    // 返回基础用户信息
    res.json({
      id: `user_${req.apiKey.id}`,
      type: 'user',
      display_name: req.apiKey.name || 'API User',
      created_at: new Date().toISOString(),
    })
  } catch (error) {
    logger.error('User info error:', error)
    res
      .status(500)
      .json(
        buildGatewayClientError({ req, statusCode: 500, message: '获取用户信息失败 / Failed to get user info.' }).body,
      )
  }
})

// 余额/限制端点 - Claude Code 客户端需要
apiRoutes.get('/v1/organizations/:org_id/usage', authenticateApiKey, async (req, res) => {
  try {
    const usage = await apiKeyService.getUsageStats(req.apiKey.id)

    res.json({
      object: 'usage',
      data: [
        {
          type: 'credit_balance',
          credit_balance: req.apiKey.tokenLimit - (usage.totalTokens || 0),
        },
      ],
    })
  } catch (error) {
    logger.error('Organization usage error:', error)
    res
      .status(500)
      .json(
        buildGatewayClientError({ req, statusCode: 500, message: '获取组织用量失败 / Failed to get usage info.' }).body,
      )
  }
})

// Token计数端点 - count_tokens beta API
export const handleCountTokensRequest = async (req, res) => {
  // 按路径强制分流到 Gemini OAuth 账户（避免 model 前缀混乱）
  const forcedVendor = req._anthropicVendor || null
  const requiredService = forcedVendor === 'gemini-cli' || forcedVendor === 'antigravity' ? 'gemini' : 'claude'

  if (!apiKeyService.hasPermission(req.apiKey?.permissions, requiredService)) {
    return res.status(403).json(
      buildGatewayClientError({
        req,
        protocol: 'anthropic',
        statusCode: 403,
        type: 'permission_error',
        message:
          requiredService === 'gemini'
            ? '此 API Key 无权访问 Gemini 服务 / This API key does not have permission to access Gemini.'
            : '此 API Key 无权访问 Claude 服务 / This API key does not have permission to access Claude.',
      }).body,
    )
  }

  if (requiredService === 'gemini') {
    return await handleAnthropicCountTokensToGemini(req, res, { vendor: forcedVendor })
  }

  // 会话绑定验证（与 messages 端点保持一致）
  const originalSessionId = claudeRelayConfigService.extractOriginalSessionId(req.body)
  const sessionValidation = await claudeRelayConfigService.validateNewSession(req.body, originalSessionId)

  if (!sessionValidation.valid) {
    logger.warn(
      `Session binding validation failed (count_tokens): ${sessionValidation.code} for session ${originalSessionId}`,
    )
    return res.status(400).json(
      buildGatewayClientError({
        req,
        protocol: 'anthropic',
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'session_binding_error',
        message: sessionValidation.error,
      }).body,
    )
  }

  // 检测旧会话（污染的会话）- 仅对需要绑定的新会话检查
  if (sessionValidation.isNewSession && originalSessionId) {
    if (isOldSession(req.body)) {
      const cfg = await claudeRelayConfigService.getConfig()
      logger.warn(
        `Old session rejected (count_tokens): sessionId=${originalSessionId}, messages.length=${req.body?.messages?.length}, tools.length=${req.body?.tools?.length || 0}, isOldSession=true`,
      )
      return res.status(400).json(
        buildGatewayClientError({
          req,
          protocol: 'anthropic',
          statusCode: 400,
          type: 'invalid_request_error',
          code: 'session_binding_error',
          message: cfg.sessionBindingErrorMessage || '你的本地session已污染，请清理后使用。',
        }).body,
      )
    }
  }

  logger.debug(`Processing token count request for key: ${req.apiKey.name}`)

  const sessionHash = sessionHelper.generateSessionHash(req.body)
  const requestedModel = req.body.model
  const maxAttempts = 2
  let attempt = 0

  req.apiKey._isClaudeCode = claudeRelayService.isRealClaudeCodeRequest(req.body) === true
  const processRequest = async () => {
    const { accountId, accountType } = await trackRequestTiming(req, 'scheduling', () =>
      unifiedClaudeScheduler.selectAccountForApiKey(req.apiKey, sessionHash, requestedModel),
    )

    if (accountType === 'ccr') {
      // CCR 无可靠 count_tokens：本地启发式（与 Bedrock 同口径）
      const estimate = await countAnthropicEstimate(req.body, req.apiKey._relayRoute?.tokenizerOverride)
      logger.debug(
        `[count_tokens] ccr local estimate input_tokens=${estimate.contentTokens} key=${req.apiKey?.name || ''}`,
      )
      if (!res.headersSent) {
        res.status(200).json({
          ...anthropicEstimateResponse(estimate),
          _crs_account_type: 'ccr',
        })
      }
      return { fallbackResponse: false, handled: true }
    }

    if (accountType === 'bedrock') {
      // Bedrock 无官方 count_tokens：本地启发式估算（不假装上游精确值）
      const estimate = await countAnthropicEstimate(req.body, req.apiKey._relayRoute?.tokenizerOverride)
      logger.debug(
        `[count_tokens] bedrock local estimate input_tokens=${estimate.contentTokens} key=${req.apiKey?.name || ''}`,
      )
      if (!res.headersSent) {
        res.status(200).json({
          ...anthropicEstimateResponse(estimate),
        })
      }
      return { fallbackResponse: false, handled: true }
    }

    // claude-console 账户特殊处理：检查 count_tokens 端点是否可用
    if (accountType === 'claude-console') {
      const isUnavailable = await claudeConsoleAccountService.isCountTokensUnavailable(accountId)
      if (isUnavailable) {
        logger.info(`count_tokens unavailable for Claude Console account ${accountId}, returning fallback response`)
        return { fallbackResponse: true }
      }
    }

    const relayOptions = {
      skipUsageRecord: true,
      customPath: '/v1/messages/count_tokens',
      isCountTokens: true,
    }

    const response =
      accountType === 'claude-official'
        ? await claudeRelayService.relayRequest(req.body, req.apiKey, req, res, req.headers, relayOptions)
        : await claudeConsoleRelayService.relayRequest(
            req.body,
            req.apiKey,
            req,
            res,
            req.headers,
            accountId,
            relayOptions,
          )

    // claude-console 账户：检测上游 404 响应并标记
    if (accountType === 'claude-console' && response.statusCode === 404) {
      logger.warn(`count_tokens endpoint returned 404 for Claude Console account ${accountId}, marking as unavailable`)
      // 标记失败不应影响 fallback 响应
      try {
        await claudeConsoleAccountService.markCountTokensUnavailable(accountId)
      } catch (markError) {
        logger.error(
          `Failed to mark count_tokens unavailable for account ${accountId}, but will still return fallback:`,
          markError,
        )
      }
      return { fallbackResponse: true }
    }

    res.status(response.statusCode)

    const skipHeaders = ['content-encoding', 'transfer-encoding', 'content-length']
    Object.keys(response.headers).forEach((key) => {
      if (!skipHeaders.includes(key.toLowerCase())) {
        res.setHeader(key, response.headers[key])
      }
    })

    if (response.statusCode >= 400) {
      const { data, parseError } = parseHttpErrorBody(response.body, response.headers['content-type'])
      res.json(
        buildAnthropicClientErrorBody({
          statusCode: response.statusCode,
          upstreamBody: parseError || response.statusCode >= 500 ? null : data,
          fallbackMessage: 'Token 计数失败，请稍后重试 / Failed to count tokens.',
        }),
      )
    } else {
      try {
        res.json(JSON.parse(response.body))
      } catch {
        res.send(response.body)
      }
    }

    logger.debug(`Token count request completed for key: ${req.apiKey.name}`)
    return { fallbackResponse: false }
  }

  while (attempt < maxAttempts) {
    try {
      const result = await processRequest()

      // 处理 fallback 响应（claude-console 账户 count_tokens 不可用）
      if (result && result.fallbackResponse) {
        if (!res.headersSent) {
          return res.status(200).json({ input_tokens: 0 })
        }
        return
      }

      return
    } catch (error) {
      if (error.code === 'CONSOLE_ACCOUNT_CONCURRENCY_FULL') {
        logger.warn(`Console account concurrency full during count_tokens (attempt ${attempt + 1}/${maxAttempts})`)
        if (attempt < maxAttempts - 1) {
          try {
            await unifiedClaudeScheduler.clearSessionMapping(sessionHash)
          } catch (clearError) {
            logger.error('Failed to clear session mapping for count_tokens retry:', clearError)
            if (!res.headersSent) {
              return res.status(500).json(
                buildAnthropicClientErrorBody({
                  statusCode: 500,
                  fallbackMessage: 'Token 计数失败，请稍后重试 / Failed to count tokens.',
                }),
              )
            }
            if (!res.destroyed && !res.finished) {
              res.end()
            }
            return
          }
          attempt += 1
          continue
        }
        if (!res.headersSent) {
          return res.status(503).json(
            buildAnthropicClientErrorBody({
              statusCode: 503,
              fallbackMessage:
                '当前所有可用 Claude Console 账号并发已满，请稍后重试 / All available Claude Console accounts have reached their concurrency limit. Please try again later.',
            }),
          )
        }
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return
      }

      if (error.httpStatus) {
        return res
          .status(error.httpStatus)
          .json(buildAnthropicClientErrorBody({ statusCode: error.httpStatus, upstreamBody: error.errorPayload }))
      }

      // 客户端断开连接不是错误，使用 INFO 级别
      if (error.message === 'Client disconnected') {
        logger.info('Client disconnected during token count request')
        if (!res.headersSent) {
          return res.status(499).end() // 499 Client Closed Request
        }
        if (!res.destroyed && !res.finished) {
          res.end()
        }
        return
      }

      logger.error('Token count error:', error)
      if (!res.headersSent) {
        return res.status(500).json(
          buildAnthropicClientErrorBody({
            statusCode: 500,
            fallbackMessage: 'Token 计数失败，请稍后重试 / Failed to count tokens.',
          }),
        )
      }

      if (!res.destroyed && !res.finished) {
        res.end()
      }
      return
    }
  }
}

apiRoutes.post('/v1/messages/count_tokens', authenticateApiKey, handleCountTokensRequest)

// Claude Code 客户端遥测端点 - 返回成功响应避免 404 日志
apiRoutes.post('/api/event_logging/batch', (req, res) => {
  res.status(200).json({ success: true })
})

// 转换注册表可观测（管理/调试）
apiRoutes.get('/v1/translator-registry', authenticateApiKey, (req, res) => {
  try {
    initTranslatorRegistry()
    const entries = listTranslators()
    res.json({
      object: 'list',
      data: entries,
      counts: {
        total: entries.length,
        good: entries.filter((e) => e.quality === 'good').length,
        fair: entries.filter((e) => e.quality === 'fair').length,
        discouraged: entries.filter((e) => e.quality === 'discouraged').length,
      },
    })
  } catch (error) {
    console.error(error)
    res.status(500).json(
      buildGatewayClientError({
        req,
        statusCode: 500,
        message: '获取协议转换列表失败 / Failed to retrieve translators.',
      }).body,
    )
  }
})
