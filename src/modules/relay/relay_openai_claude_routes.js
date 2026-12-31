import { trackRequestTiming } from '../../common/request_timing.js'
import express from 'express'
import { relayResponsesViaProvider } from './relay_responses_gateway.js'
import { getLegacyProviderModels } from './relay_routing_service.js'
import { modelAccessErrorBody } from './relay_model_access.js'
import { logger } from '../../common/logger.js'
import { buildGatewayClientError } from '../../common/client_error_builder.js'
import { authenticateApiKey } from '../../infra/middleware_auth.js'
import { claudeRelayService } from './relay_claude_relay_service.js'
import { claudeConsoleRelayService } from './relay_claude_console_relay_service.js'
import { openaiToClaude } from './relay_openai_to_claude.js'
import { buildClaudeBetaHeader } from './relay_claude_beta.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { unifiedClaudeScheduler } from './relay_unified_claude_scheduler.js'
import { claudeCodeHeadersService } from './relay_claude_code_headers_service.js'
import { getSafeMessage } from '../../common/error_sanitizer.js'
import { sessionHelper } from './relay_session_helper.js'
import { updateRateLimitCounters } from './relay_rate_limit_helper.js'
import { pricingService } from '../pricing/pricing_service.js'
import { getEffectiveModel } from './relay_model_helper.js'
import { createRequestDetailMeta } from './relay_request_detail_helper.js'
/**
 * OpenAI 兼容的 Claude API 路由
 * 提供 OpenAI 格式的 API 接口，内部转发到 Claude
 */

export const openaiClaudeRoutes = express.Router()
for (const path of ['/responses', '/v1/responses', '/responses/compact', '/v1/responses/compact']) {
  openaiClaudeRoutes.post(path, authenticateApiKey, async (req, res) => {
    const { handleMessagesRequest } = await import('./relay_api_routes.js')
    return relayResponsesViaProvider(req, res, { provider: 'claude', handle: handleMessagesRequest })
  })
}

// 辅助函数：检查 API Key 权限
const checkPermissions = (apiKeyData, requiredPermission = 'claude') =>
  apiKeyService.hasPermission(apiKeyData?.permissions, requiredPermission)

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
    return
  }

  const label = context ? ` (${context})` : ''

  updateRateLimitCounters(rateLimitInfo, usageSummary, model, keyId, accountType, preCalculatedCost)
    .then(({ totalTokens, totalCost }) => {
      if (totalTokens > 0) {
        logger.api(`Updated rate limit token count${label}: +${totalTokens} tokens`)
      }
      if (typeof totalCost === 'number' && totalCost > 0) {
        logger.api(`Updated rate limit cost count${label}: +$${totalCost.toFixed(6)}`)
      }
    })
    .catch((error) => {
      logger.error(`Failed to update rate limit counters${label}:`, error)
    })
}

// OpenAI 兼容的模型列表端点
openaiClaudeRoutes.get('/v1/models', authenticateApiKey, async (req, res) => {
  try {
    const apiKeyData = req.apiKey

    // 检查权限
    if (!checkPermissions(apiKeyData, 'claude')) {
      const err = buildGatewayClientError({
        req,
        protocol: 'openai',
        statusCode: 403,
        code: 'permission_denied',
        message: '当前 API Key 无权访问 Claude 服务 / This API key does not have permission to access Claude.',
      })
      return res.status(err.statusCode).json(err.body)
    }

    let models = await getLegacyProviderModels(apiKeyData, 'claude', 'openai-chat')

    // 如果启用了模型限制，视为黑名单：过滤掉受限模型
    if (apiKeyData.enableModelRestriction && apiKeyData.restrictedModels?.length > 0) {
      models = models.filter((model) => !apiKeyData.restrictedModels.includes(model.id))
    }

    res.json({
      object: 'list',
      data: models,
    })
  } catch (error) {
    logger.error('Failed to get OpenAI-Claude models:', error)
    res.status(500).json({
      error: {
        message: 'Failed to retrieve models',
        type: 'server_error',
        code: 'internal_error',
      },
    })
  }
  return undefined
})

// OpenAI 兼容的模型详情端点
openaiClaudeRoutes.get('/v1/models/:model', authenticateApiKey, async (req, res) => {
  try {
    const apiKeyData = req.apiKey
    const modelId = req.params.model

    // 检查权限
    if (!checkPermissions(apiKeyData, 'claude')) {
      const err = buildGatewayClientError({
        req,
        protocol: 'openai',
        statusCode: 403,
        code: 'permission_denied',
        message: '当前 API Key 无权访问 Claude 服务 / This API key does not have permission to access Claude.',
      })
      return res.status(err.statusCode).json(err.body)
    }

    // 模型限制（黑名单）：命中则直接拒绝
    if (apiKeyData.enableModelRestriction && apiKeyData.restrictedModels?.length > 0) {
      if (apiKeyData.restrictedModels.includes(modelId)) {
        const err = buildGatewayClientError({
          req,
          protocol: 'openai',
          statusCode: 404,
          code: 'model_not_found',
          message: `未找到模型 '${modelId}' / Model '${modelId}' not found.`,
        })
        return res.status(err.statusCode).json(err.body)
      }
    }

    // 从 model_pricing.json 获取模型信息
    const modelData = pricingService.getModelPricing(modelId)

    // 构建标准 OpenAI 格式的模型响应
    let modelInfo

    if (modelData) {
      // 如果在 pricing 文件中找到了模型
      modelInfo = {
        id: modelId,
        object: 'model',
        created: 1736726400, // 2025-01-13
        owned_by: 'anthropic',
        permission: [],
        root: modelId,
        parent: null,
      }
    } else {
      // 如果没找到，返回默认信息（但仍保持正确格式）
      modelInfo = {
        id: modelId,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'anthropic',
        permission: [],
        root: modelId,
        parent: null,
      }
    }

    res.json(modelInfo)
  } catch (error) {
    logger.error('Failed to get model details:', error)
    res.status(500).json({
      error: {
        message: 'Failed to retrieve model details',
        type: 'server_error',
        code: 'internal_error',
      },
    })
  }
  return undefined
})

// 处理聊天完成请求的核心函数
export const handleChatCompletion = async (req, res, apiKeyData) => {
  const startTime = Date.now()

  try {
    // 检查权限
    if (!checkPermissions(apiKeyData, 'claude')) {
      const err = buildGatewayClientError({
        req,
        protocol: 'openai',
        statusCode: 403,
        code: 'permission_denied',
        message: '当前 API Key 无权访问 Claude 服务 / This API key does not have permission to access Claude.',
      })
      return res.status(err.statusCode).json(err.body)
    }

    // 记录原始请求
    logger.debug('Received OpenAI format request:', {
      model: req.body.model,
      messageCount: req.body.messages?.length,
      stream: req.body.stream,
      maxTokens: req.body.max_tokens,
    })

    // 转换 OpenAI 请求为 Claude 格式
    const claudeRequest = openaiToClaude.convertRequest(req.body)

    // 模型限制（黑名单）：命中受限模型则拒绝
    if (apiKeyData.enableModelRestriction && apiKeyData.restrictedModels?.length > 0) {
      const effectiveModel = getEffectiveModel(claudeRequest.model || '')
      if (apiKeyData.restrictedModels.includes(effectiveModel)) {
        const err = buildGatewayClientError({
          req,
          protocol: 'openai',
          statusCode: 403,
          code: 'model_not_allowed',
          message: `此 API Key 无权使用模型 ${req.body.model} / Model ${req.body.model} is not allowed for this API key.`,
        })
        return res.status(err.statusCode).json(err.body)
      }
    }

    // 生成会话哈希用于sticky会话
    const sessionHash = sessionHelper.generateSessionHash(claudeRequest)

    // 选择可用的Claude账户
    let accountSelection
    try {
      // OpenAI 兼容入口不是 Claude Code 客户端；直接传 apiKeyData 以保留分组 hold 归属
      apiKeyData._isClaudeCode = false
      accountSelection = await trackRequestTiming(req, 'scheduling', () =>
        unifiedClaudeScheduler.selectAccountForApiKey(apiKeyData, sessionHash, claudeRequest.model),
      )
    } catch (error) {
      if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
        const limitMessage = claudeRelayService._buildStandardRateLimitMessage(error.rateLimitEndAt)
        return res.status(429).json({
          error: 'upstream_rate_limited',
          message: limitMessage,
        })
      }
      throw error
    }
    const { accountId, accountType } = accountSelection

    // 获取该账号存储的 Claude Code headers
    const claudeCodeHeaders = await claudeCodeHeadersService.getAccountHeaders(accountId)

    logger.debug(`Using Claude Code headers for account ${accountId}:`, {
      userAgent: claudeCodeHeaders['user-agent'],
    })

    const usageCallback = async (usage, result = {}) => {
      const model = usage.model ?? claudeRequest.model
      const cache = usage.cache_creation
      const summary = {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        cacheCreateTokens: cache
          ? (cache.ephemeral_5m_input_tokens ?? 0) + (cache.ephemeral_1h_input_tokens ?? 0)
          : (usage.cache_creation_input_tokens ?? 0),
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      }
      const requestUsage = { ...usage }
      if (req.headers['anthropic-beta']) {
        requestUsage.request_anthropic_beta = req.headers['anthropic-beta']
      }
      if (claudeRequest.speed) {
        requestUsage.request_speed = claudeRequest.speed.trim().toLowerCase()
      }
      let costs
      try {
        costs = await apiKeyService.recordUsageWithDetails(
          apiKeyData.id,
          requestUsage,
          model,
          accountId,
          accountType,
          createRequestDetailMeta(req, { stream: claudeRequest.stream, statusCode: res.statusCode, ...result }),
        )
      } catch (error) {
        logger.error('Failed to record Claude usage', { error, requestId: req.requestId, accountId, model })
      }
      queueRateLimitUpdate(
        req.rateLimitInfo,
        summary,
        model,
        `openai-${accountType}-${claudeRequest.stream ? 'stream' : 'non-stream'}`,
        apiKeyData.id,
        accountType,
        costs,
      )
    }

    if (claudeRequest.stream) {
      logger.info(`Processing OpenAI stream request for model: ${req.body.model}`)

      // 设置 SSE 响应头
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      if (!res.getHeader?.('Connection')) {
        res.setHeader('Connection', 'keep-alive')
      }
      res.setHeader('X-Accel-Buffering', 'no')

      // 创建流转换器
      const sessionId = `chatcmpl-${Math.random().toString(36).substring(2, 15)}${Math.random().toString(36).substring(2, 15)}`
      const options = {
        includeUsage: req.body.stream_options?.include_usage === true,
        guardTools: Boolean(claudeRequest.output_config?.format || claudeRequest.tools?.some((tool) => tool.strict)),
      }
      const streamTransformer = (chunk) => openaiToClaude.convertStreamChunk(chunk, req.body.model, sessionId, options)

      try {
        // 根据账户类型选择转发服务
        if (accountType === 'claude-console') {
          // Claude Console 账户使用 Console 转发服务
          await claudeConsoleRelayService.relayStreamRequestWithUsageCapture(
            claudeRequest,
            apiKeyData,
            res,
            claudeCodeHeaders,
            usageCallback,
            accountId,
            streamTransformer,
          )
        } else {
          // Claude Official 账户使用标准转发服务
          await claudeRelayService.relayStreamRequestWithUsageCapture(
            claudeRequest,
            apiKeyData,
            res,
            claudeCodeHeaders,
            usageCallback,
            streamTransformer,
            {
              betaHeader: buildClaudeBetaHeader({
                modelId: claudeRequest.model || req.body.model,
                accountType: 'claude-official',
                clientBetaHeader: req.headers['anthropic-beta'],
                body: claudeRequest,
                isRealClaudeCode: false,
                oauthMimic: true,
              }),
            },
          )
        }
      } finally {
        openaiToClaude.streamUsage.delete(sessionId)
      }
    } else {
      // 非流式请求
      logger.info(`Processing OpenAI non-stream request for model: ${req.body.model}`)

      // 根据账户类型选择转发服务
      let claudeResponse
      if (accountType === 'claude-console') {
        // Claude Console 账户使用 Console 转发服务
        claudeResponse = await claudeConsoleRelayService.relayRequest(
          claudeRequest,
          apiKeyData,
          req,
          res,
          claudeCodeHeaders,
          accountId,
        )
      } else {
        // Claude Official 账户使用标准转发服务
        claudeResponse = await claudeRelayService.relayRequest(claudeRequest, apiKeyData, req, res, claudeCodeHeaders, {
          betaHeader: buildClaudeBetaHeader({
            modelId: claudeRequest.model || req.body.model,
            accountType: 'claude-official',
            clientBetaHeader: req.headers['anthropic-beta'],
            body: claudeRequest,
            isRealClaudeCode: false,
            oauthMimic: true,
          }),
        })
      }

      // 解析 Claude 响应
      let claudeData
      try {
        claudeData = JSON.parse(claudeResponse.body)
      } catch (error) {
        logger.error('Failed to parse Claude response:', error)
        const err = buildGatewayClientError({
          req,
          protocol: 'openai',
          statusCode: 502,
          code: 'invalid_response',
          message: '上游 Claude 响应格式无效 / Invalid response from Claude API.',
        })
        return res.status(err.statusCode).json(err.body)
      }

      // 处理错误响应
      if (claudeResponse.statusCode >= 400) {
        const err = buildGatewayClientError({
          req,
          protocol: 'openai',
          statusCode: claudeResponse.statusCode,
          code: claudeData.error?.code || 'unknown_error',
          message: claudeData.error?.message || '上游 Claude API 返回错误 / Claude API error.',
        })
        return res.status(err.statusCode).json(err.body)
      }

      req._crsUpstreamResponseId = claudeData.id
      const openaiResponse = openaiToClaude.convertResponse(claudeData, req.body.model)
      req._crsProtocolTerminal = openaiResponse.error ? 'error' : 'message'
      if (openaiResponse.error) {
        res.status(502)
      }
      if (claudeData.usage) {
        req._crsUsageDetailHandled = true
        await usageCallback(claudeData.usage, {
          errorCode: openaiResponse.error?.code,
          errorMessage: openaiResponse.error?.message,
        })
      }
      res.json(openaiResponse)
    }

    const duration = Date.now() - startTime
    logger.info(`OpenAI-Claude request completed in ${duration}ms`)
  } catch (error) {
    if (error.param === 'tool_choice' && !res.headersSent) {
      return res.status(400).json(
        buildGatewayClientError({
          protocol: 'openai',
          statusCode: 400,
          code: error.code,
          param: error.param,
          message: error.message,
        }).body,
      )
    }
    if (error.message === 'Client disconnected') {
      logger.info('OpenAI-Claude stream ended: Client disconnected')
    } else {
      logger.error('OpenAI-Claude request error:', error)
    }

    // 检查响应是否已发送（流式响应场景），避免 ERR_HTTP_HEADERS_SENT
    if (!res.headersSent) {
      if (error.code === 'model_not_allowed') {
        return res.status(403).json(modelAccessErrorBody(req, error))
      }
      // 客户端断开使用 499 状态码 (Client Closed Request)
      if (error.message === 'Client disconnected') {
        res.status(499).end()
      } else {
        const status = error.status || 500
        const err = buildGatewayClientError({
          req,
          protocol: 'openai',
          statusCode: status,
          code: 'internal_error',
          message: getSafeMessage(error),
        })
        res.status(err.statusCode).json(err.body)
      }
    }
  }
  return undefined
}

// OpenAI 兼容的聊天完成端点
openaiClaudeRoutes.post('/v1/chat/completions', authenticateApiKey, async (req, res) => {
  await handleChatCompletion(req, res, req.apiKey)
})

// OpenAI 兼容的 completions 端点（传统格式，转换为 chat 格式）
openaiClaudeRoutes.post('/v1/completions', authenticateApiKey, async (req, res) => {
  try {
    const apiKeyData = req.apiKey

    // 验证必需参数
    if (!req.body.prompt) {
      return res.status(400).json({
        error: {
          message: 'Prompt is required',
          type: 'invalid_request_error',
          code: 'invalid_request',
        },
      })
    }

    // 将传统 completions 格式转换为 chat 格式
    const originalBody = req.body
    req.body = {
      model: originalBody.model,
      messages: [
        {
          role: 'user',
          content: originalBody.prompt,
        },
      ],
      max_tokens: originalBody.max_tokens,
      temperature: originalBody.temperature,
      top_p: originalBody.top_p,
      stream: originalBody.stream,
      stop: originalBody.stop,
      n: originalBody.n || 1,
      presence_penalty: originalBody.presence_penalty,
      frequency_penalty: originalBody.frequency_penalty,
      logit_bias: originalBody.logit_bias,
      user: originalBody.user,
    }

    // 使用共享的处理函数
    await handleChatCompletion(req, res, apiKeyData)
  } catch (error) {
    logger.error('OpenAI completions error:', error)
    res.status(500).json({
      error: {
        message: 'Failed to process completion request',
        type: 'server_error',
        code: 'internal_error',
      },
    })
  }
  return undefined
})
