import { assertOutboundModelAccess } from './relay_model_access.js'
import axios from 'axios'
import { ccrAccountService } from '../account/account_ccr_service.js'
import { logger } from '../../common/logger.js'
import { onClientDisconnect } from '../../common/client_disconnect.js'
import { config } from '../../../config/config.js'
import { parseVendorPrefixedModel } from './relay_model_helper.js'
import { userMessageQueueService } from '../user/user_message_queue_service.js'
import { isStreamWritable } from '../../common/stream_helper.js'
import { getHttpsAgentForStream, getHttpsAgentForNonStream } from '../../common/performance_optimizer.js'
import * as upstreamErrorHelper from './relay_upstream_error_helper.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { redis } from '../../infra/redis.js'
import { sanitizeClaudeBodyFallbacks } from './translator/relay_translator_body_sanitize.js'
import {
  buildAnthropicClientErrorBody,
  buildClientError,
  extractSafeMessage,
} from '../../common/client_error_builder.js'
class CcrRelayService {
  constructor() {
    this.defaultUserAgent = 'claude-relay-service/1.0.0'
  }

  // 流式错误写客户端：OpenAI 转换 vs Anthropic 信封
  // DEC_20260905_162636
  _writeStreamClientError(
    responseStream,
    { statusCode = 500, rawBody = null, streamTransformer = null, fallbackMessage = 'Stream error' } = {},
  ) {
    if (!isStreamWritable(responseStream)) {
      return
    }
    if (streamTransformer && typeof streamTransformer === 'function') {
      const clientError = buildClientError({
        statusCode,
        protocol: 'openai',
        upstreamBody: rawBody,
      })
      responseStream.write(`data: ${JSON.stringify(clientError.body)}\n\n`)
      return
    }
    const anthropicBody = buildAnthropicClientErrorBody({
      statusCode,
      upstreamBody: rawBody,
      fallbackMessage,
    })
    responseStream.write(`event: error\ndata: ${JSON.stringify(anthropicBody)}\n\n`)
  }

  // 转发请求到CCR API
  async relayRequest(requestBody, apiKeyData, clientRequest, clientResponse, clientHeaders, accountId, options = {}) {
    let abortController = null
    let account = null
    let queueLockAcquired = false
    let queueRequestId = null
    let proxyResolution

    try {
      // 用户消息队列处理
      if (userMessageQueueService.isUserMessageRequest(requestBody)) {
        // 校验 accountId 非空，避免空值污染队列锁键
        if (!accountId || accountId === '') {
          logger.error('accountId missing for queue lock in CCR relayRequest')
          throw new Error('accountId missing for queue lock')
        }
        const queueResult = await userMessageQueueService.acquireQueueLock(accountId)
        if (!queueResult.acquired && !queueResult.skipped) {
          // 区分 Redis 后端错误和队列超时
          const isBackendError = queueResult.error === 'queue_backend_error'
          const errorCode = isBackendError ? 'QUEUE_BACKEND_ERROR' : 'QUEUE_TIMEOUT'
          const errorType = isBackendError ? 'queue_backend_error' : 'queue_timeout'
          const errorMessage = isBackendError
            ? 'Queue service temporarily unavailable, please retry later'
            : 'User message queue wait timeout, please retry later'
          const statusCode = isBackendError ? 500 : 503

          // 结构化性能日志，用于后续统计
          logger.performance('user_message_queue_error', {
            errorType,
            errorCode,
            accountId,
            statusCode,
            backendError: isBackendError ? queueResult.errorMessage : undefined,
          })

          logger.warn(
            `User message queue ${errorType} for CCR account ${accountId}`,
            isBackendError ? { backendError: queueResult.errorMessage } : {},
          )
          return {
            statusCode,
            headers: {
              'Content-Type': 'application/json',
              'x-user-message-queue-error': errorType,
            },
            body: JSON.stringify({
              type: 'error',
              error: {
                type: errorType,
                code: errorCode,
                message: errorMessage,
              },
            }),
            accountId,
          }
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(`User message queue lock acquired for CCR account ${accountId}, requestId: ${queueRequestId}`)
        }
      }

      // 获取账户信息
      account = await ccrAccountService.getAccount(accountId)
      if (!account) {
        throw new Error('CCR account not found')
      }

      logger.info(
        `Processing CCR API request for key: ${apiKeyData.name || apiKeyData.id}, account: ${account.name} (${accountId})`,
      )
      logger.debug(`Account API URL: ${account.apiUrl}`)
      logger.debug(`Account supportedModels: ${JSON.stringify(account.supportedModels)}`)
      logger.debug(`Account has apiKey: ${!!account.apiKey}`)
      logger.debug(`Request model: ${requestBody.model}`)

      // 处理模型前缀解析和映射
      const { baseModel } = parseVendorPrefixedModel(requestBody.model)
      logger.debug(`Parsed base model: ${baseModel} from original: ${requestBody.model}`)

      let mappedModel = baseModel
      if (
        account.supportedModels &&
        typeof account.supportedModels === 'object' &&
        !Array.isArray(account.supportedModels)
      ) {
        const newModel = ccrAccountService.getMappedModel(account.supportedModels, baseModel)
        if (newModel !== baseModel) {
          logger.info(`Mapping model from ${baseModel} to ${newModel}`)
          mappedModel = newModel
        }
      }

      // 创建修改后的请求体，使用去前缀后的模型名
      const modifiedRequestBody = {
        ...requestBody,
        model: mappedModel,
      }
      await assertOutboundModelAccess(apiKeyData, mappedModel, 'ccr')
      sanitizeClaudeBodyFallbacks(modifiedRequestBody, { vendor: 'ccr' })

      // 创建代理agent（保留 proxyId/contextKey 供被动健康检查上报）
      proxyResolution = proxyResolver.resolveAgent(account, 'ccr')
      const proxyAgent = proxyResolution.agent

      // 创建AbortController用于取消请求
      abortController = new AbortController()

      // 客户端断开必须清理上游：非流式 abort；只用 res 判据
      let detachClientDisconnect = () => {}
      const handleClientDisconnect = () => {
        logger.info('Client disconnected during CCR request; aborting upstream')
        if (abortController && !abortController.signal.aborted) {
          abortController.abort()
        }
      }
      if (clientResponse) {
        detachClientDisconnect = onClientDisconnect(clientResponse, handleClientDisconnect, 'CCR request')
      }

      // 构建完整的API URL
      const cleanUrl = account.apiUrl.replace(/\/$/, '') // 移除末尾斜杠
      let apiEndpoint

      if (options.customPath) {
        // 如果指定了自定义路径（如 count_tokens），使用它
        const baseUrl = cleanUrl.replace(/\/v1\/messages$/, '') // 移除已有的 /v1/messages
        apiEndpoint = `${baseUrl}${options.customPath}`
      } else {
        // 默认使用 messages 端点
        apiEndpoint = cleanUrl.endsWith('/v1/messages') ? cleanUrl : `${cleanUrl}/v1/messages`
      }

      if (logger.isDebugEnabled?.()) {
        logger.debug(`Final API endpoint: ${apiEndpoint}`)
        logger.debug(`[DEBUG] Options passed to relayRequest: ${JSON.stringify(options)}`)
        logger.debug(`[DEBUG] Client headers received: ${JSON.stringify(clientHeaders)}`)
      }

      // 过滤客户端请求头
      const filteredHeaders = this._filterClientHeaders(clientHeaders)
      if (logger.isDebugEnabled?.()) {
        logger.debug(`[DEBUG] Filtered client headers: ${JSON.stringify(filteredHeaders)}`)
      }

      // 决定使用的 User-Agent：优先使用账户自定义的，否则透传客户端的，最后才使用默认值
      const userAgent =
        account.userAgent || clientHeaders?.['user-agent'] || clientHeaders?.['User-Agent'] || this.defaultUserAgent

      // 准备请求配置
      const requestConfig = {
        method: 'POST',
        url: apiEndpoint,
        data: modifiedRequestBody,
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          'User-Agent': userAgent,
          ...filteredHeaders,
        },
        timeout: config.requestTimeout || 600000,
        signal: abortController.signal,
        validateStatus: () => true, // 接受所有状态码
      }

      if (proxyAgent) {
        requestConfig.httpAgent = proxyAgent
        requestConfig.httpsAgent = proxyAgent
        requestConfig.proxy = false
      } else {
        requestConfig.httpsAgent = getHttpsAgentForNonStream()
      }

      // 根据 API Key 格式选择认证方式
      if (account.apiKey && account.apiKey.startsWith('sk-ant-')) {
        // Anthropic 官方 API Key 使用 x-api-key
        requestConfig.headers['x-api-key'] = account.apiKey
        logger.debug('[DEBUG] Using x-api-key authentication for sk-ant-* API key')
      } else {
        // 其他 API Key (包括CCR API Key) 使用 Authorization Bearer
        requestConfig.headers['Authorization'] = `Bearer ${account.apiKey}`
        logger.debug('[DEBUG] Using Authorization Bearer authentication')
      }

      if (logger.isDebugEnabled?.()) {
        logger.debug(`[DEBUG] Initial headers before beta: ${JSON.stringify(requestConfig.headers, null, 2)}`)
      }

      // 添加beta header如果需要
      if (options.betaHeader) {
        logger.debug(`[DEBUG] Adding beta header: ${options.betaHeader}`)
        requestConfig.headers['anthropic-beta'] = options.betaHeader
      } else {
        logger.debug('[DEBUG] No beta header to add')
      }

      // 发送请求
      if (logger.isDebugEnabled?.()) {
        logger.debug('Sending request to CCR API with headers:', JSON.stringify(requestConfig.headers, null, 2))
      }
      const response = await axios(requestConfig)

      // 请求已发送成功，立即释放队列锁（无需等待响应处理完成）
      // Claude API 限流基于请求发送时刻计算（RPM），不是请求完成时刻
      if (queueLockAcquired && queueRequestId && accountId) {
        try {
          await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
          queueLockAcquired = false // 标记已释放，防止 finally 重复释放
          logger.debug(
            `User message queue lock released early for CCR account ${accountId}, requestId: ${queueRequestId}`,
          )
        } catch (releaseError) {
          logger.error(
            `Failed to release user message queue lock early for CCR account ${accountId}:`,
            releaseError.message,
          )
        }
      }

      // 移除监听器（请求成功完成）
      detachClientDisconnect()

      if (logger.isDebugEnabled?.()) {
        logger.debug(`CCR API response: ${response.status}`)
        logger.debug(`[DEBUG] Response headers: ${JSON.stringify(response.headers)}`)
        logger.debug(`[DEBUG] Response data type: ${typeof response.data}`)
        logger.debug(
          `[DEBUG] Response data length: ${response.data ? (typeof response.data === 'string' ? response.data.length : JSON.stringify(response.data).length) : 0}`,
        )
        logger.debug(
          `[DEBUG] Response data preview: ${typeof response.data === 'string' ? response.data.substring(0, 200) : JSON.stringify(response.data).substring(0, 200)}`,
        )
      }

      // 检查错误状态并相应处理
      const errorContext =
        response.status >= 400
          ? upstreamErrorHelper.buildErrorContext({
              url: requestConfig.url,
              method: requestConfig.method,
              requestHeaders: requestConfig.headers,
              requestBody: requestConfig.data,
              model: requestConfig.data?.model,
              responseStatus: response.status,
              responseHeaders: response.headers,
              responseBody: response.data,
            })
          : null
      if (response.status === 401) {
        logger.warn(`Unauthorized error detected for CCR account ${accountId}`)

        await upstreamErrorHelper.markTempUnavailable(accountId, 'ccr', 401, null, errorContext).catch(() => {})
      } else if (response.status === 429) {
        logger.warn(`Rate limit detected for CCR account ${accountId}`)
        // 收到429先检查是否超过手动配置的每日额度
        await ccrAccountService.checkQuotaUsage(accountId).catch((err) => {
          logger.error('Failed to check quota after 429 error:', err)
        })

        const autoProtectionDisabled =
          account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
        if (!autoProtectionDisabled) {
          await ccrAccountService.markAccountRateLimited(accountId)
        }

        await upstreamErrorHelper
          .markTempUnavailable(
            accountId,
            'ccr',
            429,
            upstreamErrorHelper.parseRetryAfter(response.headers),
            errorContext,
          )
          .catch(() => {})
      } else if (response.status === 529) {
        logger.warn(`Overload error detected for CCR account ${accountId}`)
        const autoProtectionDisabled =
          account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'
        if (!autoProtectionDisabled) {
          await ccrAccountService.markAccountOverloaded(accountId)
        }

        await upstreamErrorHelper.markTempUnavailable(accountId, 'ccr', 529, null, errorContext).catch(() => {})
      } else if (response.status >= 500) {
        logger.warn(`Server error (${response.status}) detected for CCR account ${accountId}`)

        await upstreamErrorHelper
          .markTempUnavailable(accountId, 'ccr', response.status, null, errorContext)
          .catch(() => {})
      } else if (response.status === 200 || response.status === 201) {
        // 如果请求成功，检查并移除错误状态
        const isRateLimited = await ccrAccountService.isAccountRateLimited(accountId)
        if (isRateLimited) {
          await ccrAccountService.removeAccountRateLimit(accountId)
        }
        const isOverloaded = await ccrAccountService.isAccountOverloaded(accountId)
        if (isOverloaded) {
          await ccrAccountService.removeAccountOverload(accountId)
        }
      }

      // 更新最后使用时间
      await this._updateLastUsedTime(accountId)

      // 被动健康检查：拿到 HTTP 响应即代理传输成功（含 4xx/5xx，不归咎代理）
      proxyResolver.report(proxyResolution.proxyId, proxyResolution.contextKey, null)

      // 错误 body 走 Anthropic 信封；成功原样
      // DEC_20260905_161107
      let responseBody
      if (response.status < 200 || response.status >= 300) {
        responseBody = JSON.stringify(
          buildAnthropicClientErrorBody({
            statusCode: response.status,
            upstreamBody: response.data,
            fallbackMessage: `CCR error: ${response.status}`,
          }),
        )
        logger.error(
          `CCR upstream error account=${account?.name || accountId} status=${response.status} message=${extractSafeMessage(response.data) || '(n/a)'}`,
        )
      } else {
        responseBody = typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
        logger.debug(`[DEBUG] Final response body to return: ${responseBody.substring(0, 200)}`)
      }

      return {
        statusCode: response.status,
        headers: response.headers,
        body: responseBody,
        accountId,
      }
    } catch (error) {
      // 被动健康检查：上报连接级故障（classifyBusinessTraffic 内会区分传输错误 vs 上游响应）
      proxyResolver.report(proxyResolution?.proxyId, proxyResolution?.contextKey, error)
      // 处理特定错误
      if (error.name === 'AbortError' || error.code === 'ECONNABORTED') {
        logger.info('Request aborted due to client disconnect')
        throw new Error('Client disconnected', { cause: error })
      }

      logger.error(`CCR relay request failed (Account: ${account?.name || accountId}):`, error.message)

      // 网络错误标记临时不可用
      if (accountId && !error.response && error.code !== 'model_not_allowed') {
        const errorContext = upstreamErrorHelper.buildErrorContext({
          url: error.config?.url,
          method: error.config?.method,
          requestHeaders: error.config?.headers,
          requestBody: error.config?.data,
          model: error.config?.data?.model,
          responseStatus: 503,
          message: error.message,
        })
        await upstreamErrorHelper.markTempUnavailable(accountId, 'ccr', 503, null, errorContext).catch(() => {})
      }

      throw error
    } finally {
      // 释放用户消息队列锁（兜底，正常情况下已在请求发送后提前释放）
      if (queueLockAcquired && queueRequestId && accountId) {
        try {
          await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
          logger.debug(
            `User message queue lock released in finally for CCR account ${accountId}, requestId: ${queueRequestId}`,
          )
        } catch (releaseError) {
          logger.error(`Failed to release user message queue lock for CCR account ${accountId}:`, releaseError.message)
        }
      }
    }
  }

  // 处理流式响应
  async relayStreamRequestWithUsageCapture(
    requestBody,
    apiKeyData,
    responseStream,
    clientHeaders,
    usageCallback,
    accountId,
    streamTransformer = null,
    options = {},
  ) {
    let account = null
    let queueLockAcquired = false
    let queueRequestId = null
    let proxyResolution

    try {
      // 用户消息队列处理
      if (userMessageQueueService.isUserMessageRequest(requestBody)) {
        // 校验 accountId 非空，避免空值污染队列锁键
        if (!accountId || accountId === '') {
          logger.error('accountId missing for queue lock in CCR relayStreamRequestWithUsageCapture')
          throw new Error('accountId missing for queue lock')
        }
        const queueResult = await userMessageQueueService.acquireQueueLock(accountId)
        if (!queueResult.acquired && !queueResult.skipped) {
          // 区分 Redis 后端错误和队列超时
          const isBackendError = queueResult.error === 'queue_backend_error'
          const errorCode = isBackendError ? 'QUEUE_BACKEND_ERROR' : 'QUEUE_TIMEOUT'
          const errorType = isBackendError ? 'queue_backend_error' : 'queue_timeout'
          const errorMessage = isBackendError
            ? 'Queue service temporarily unavailable, please retry later'
            : 'User message queue wait timeout, please retry later'
          const statusCode = isBackendError ? 500 : 503

          // 结构化性能日志，用于后续计
          logger.performance('user_message_queue_error', {
            errorType,
            errorCode,
            accountId,
            statusCode,
            stream: true,
            backendError: isBackendError ? queueResult.errorMessage : undefined,
          })

          logger.warn(
            `User message queue ${errorType} for CCR account ${accountId} (stream)`,
            isBackendError ? { backendError: queueResult.errorMessage } : {},
          )
          if (!responseStream.headersSent) {
            const existingConnection = responseStream.getHeader ? responseStream.getHeader('Connection') : null
            responseStream.writeHead(statusCode, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: existingConnection || 'keep-alive',
              'x-user-message-queue-error': errorType,
            })
          }
          const errorEvent = `event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: {
              type: errorType,
              code: errorCode,
              message: errorMessage,
            },
          })}\n\n`
          responseStream.write(errorEvent)
          responseStream.write('data: [DONE]\n\n')
          responseStream.end()
          return
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(
            `User message queue lock acquired for CCR account ${accountId} (stream), requestId: ${queueRequestId}`,
          )
        }
      }

      // 获取账户信息
      account = await ccrAccountService.getAccount(accountId)
      if (!account) {
        throw new Error('CCR account not found')
      }

      logger.info(
        `Processing streaming CCR API request for key: ${apiKeyData.name || apiKeyData.id}, account: ${account.name} (${accountId})`,
      )
      logger.debug(`Account API URL: ${account.apiUrl}`)

      // 处理模型前缀解析和映射
      const { baseModel } = parseVendorPrefixedModel(requestBody.model)
      logger.debug(`Parsed base model: ${baseModel} from original: ${requestBody.model}`)

      let mappedModel = baseModel
      if (
        account.supportedModels &&
        typeof account.supportedModels === 'object' &&
        !Array.isArray(account.supportedModels)
      ) {
        const newModel = ccrAccountService.getMappedModel(account.supportedModels, baseModel)
        if (newModel !== baseModel) {
          logger.info(`[Stream] Mapping model from ${baseModel} to ${newModel}`)
          mappedModel = newModel
        }
      }

      // 创建修改后的请求体，使用去前缀后的模型名
      const modifiedRequestBody = {
        ...requestBody,
        model: mappedModel,
      }
      await assertOutboundModelAccess(apiKeyData, mappedModel, 'ccr')
      sanitizeClaudeBodyFallbacks(modifiedRequestBody, { vendor: 'ccr' })

      // 创建代理agent
      // 创建代理agent（保留 proxyId/contextKey 供被动健康检查上报）
      proxyResolution = proxyResolver.resolveAgent(account, 'ccr')
      const proxyAgent = proxyResolution.agent

      // 发送流式请求
      await this._makeCcrStreamRequest(
        modifiedRequestBody,
        account,
        proxyAgent,
        clientHeaders,
        responseStream,
        accountId,
        usageCallback,
        streamTransformer,
        options,
        // 回调：在收到响应头时释放队列锁
        async () => {
          if (queueLockAcquired && queueRequestId && accountId) {
            try {
              await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
              queueLockAcquired = false // 标记已释放，防止 finally 重复释放
              logger.debug(
                `User message queue lock released early for CCR stream account ${accountId}, requestId: ${queueRequestId}`,
              )
            } catch (releaseError) {
              logger.error(
                `Failed to release user message queue lock early for CCR stream account ${accountId}:`,
                releaseError.message,
              )
            }
          }
        },
      )

      // 更新最后使用时间
      await this._updateLastUsedTime(accountId)
    } catch (error) {
      // 客户端主动断开连接是正常情况，使用 INFO 级别
      if (error.message === 'Client disconnected') {
        logger.info(`CCR stream relay ended: Client disconnected (Account: ${account?.name || accountId})`)
      } else {
        logger.error(`CCR stream relay failed (Account: ${account?.name || accountId}):`, error)
        // 网络错误标记临时不可用
        if (accountId && !error.response && error.code !== 'model_not_allowed') {
          const errorContext = upstreamErrorHelper.buildErrorContext({
            url: error.config?.url,
            method: error.config?.method,
            requestHeaders: error.config?.headers,
            requestBody: error.config?.data,
            model: error.config?.data?.model,
            responseStatus: 503,
            message: error.message,
          })
          await upstreamErrorHelper.markTempUnavailable(accountId, 'ccr', 503, null, errorContext).catch(() => {})
        }
      }
      throw error
    } finally {
      // 释放用户消息队列锁（兜底，正常情况下已在收到响应头后提前释放）
      if (queueLockAcquired && queueRequestId && accountId) {
        try {
          await userMessageQueueService.releaseQueueLock(accountId, queueRequestId)
          logger.debug(
            `User message queue lock released in finally for CCR stream account ${accountId}, requestId: ${queueRequestId}`,
          )
        } catch (releaseError) {
          logger.error(
            `Failed to release user message queue lock for CCR stream account ${accountId}:`,
            releaseError.message,
          )
        }
      }
    }
  }

  // 发送流式请求到CCR API
  async _makeCcrStreamRequest(
    body,
    account,
    proxyAgent,
    clientHeaders,
    responseStream,
    accountId,
    usageCallback,
    streamTransformer = null,
    requestOptions = {},
    onResponseHeaderReceived = null,
  ) {
    return new Promise((resolve, reject) => {
      let aborted = false

      // 构建完整的API URL
      const cleanUrl = account.apiUrl.replace(/\/$/, '') // 移除末尾斜杠
      const apiEndpoint = cleanUrl.endsWith('/v1/messages') ? cleanUrl : `${cleanUrl}/v1/messages`

      logger.debug(`Final API endpoint for stream: ${apiEndpoint}`)

      // 过滤客户端请求头
      const filteredHeaders = this._filterClientHeaders(clientHeaders)
      if (logger.isDebugEnabled?.()) {
        logger.debug(`[DEBUG] Filtered client headers: ${JSON.stringify(filteredHeaders)}`)
      }

      // 决定使用的 User-Agent：优先使用账户自定义的，否则透传客户端的，最后才使用默认值
      const userAgent =
        account.userAgent || clientHeaders?.['user-agent'] || clientHeaders?.['User-Agent'] || this.defaultUserAgent

      // 准备请求配置
      const requestConfig = {
        method: 'POST',
        url: apiEndpoint,
        data: body,
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          'User-Agent': userAgent,
          ...filteredHeaders,
        },
        timeout: config.requestTimeout || 600000,
        responseType: 'stream',
        validateStatus: () => true, // 接受所有状态码
      }

      if (proxyAgent) {
        requestConfig.httpAgent = proxyAgent
        requestConfig.httpsAgent = proxyAgent
        requestConfig.proxy = false
      } else {
        requestConfig.httpsAgent = getHttpsAgentForStream()
      }

      // 根据 API Key 格式选择认证方式
      if (account.apiKey && account.apiKey.startsWith('sk-ant-')) {
        // Anthropic 官方 API Key 使用 x-api-key
        requestConfig.headers['x-api-key'] = account.apiKey
        logger.debug('[DEBUG] Using x-api-key authentication for sk-ant-* API key')
      } else {
        // 其他 API Key (包括CCR API Key) 使用 Authorization Bearer
        requestConfig.headers['Authorization'] = `Bearer ${account.apiKey}`
        logger.debug('[DEBUG] Using Authorization Bearer authentication')
      }

      // 添加beta header如果需要
      if (requestOptions.betaHeader) {
        requestConfig.headers['anthropic-beta'] = requestOptions.betaHeader
      }

      // 发送请求
      const request = axios(requestConfig)

      // 注意：使用 .then(async ...) 模式处理响应
      // - 内部的 releaseQueueLock 有独立的 try-catch，不会导致未捕获异常
      // - queueLockAcquired = false 的赋值会在 finally 执行前完成（JS 单线程保证）
      request
        .then(async (response) => {
          logger.debug(`CCR stream response status: ${response.status}`)

          // 错误响应处理
          if (response.status !== 200) {
            logger.error(`CCR API returned error status: ${response.status} | Account: ${account?.name || accountId}`)

            const autoProtectionDisabled =
              account?.disableAutoProtection === true || account?.disableAutoProtection === 'true'

            // 流式：响应体为流，此处未读取，记录请求与响应状态/头
            const errorContext = upstreamErrorHelper.buildErrorContext({
              url: requestConfig.url,
              method: requestConfig.method,
              requestHeaders: requestConfig.headers,
              requestBody: requestConfig.data,
              model: requestConfig.data?.model,
              responseStatus: response.status,
              responseHeaders: response.headers,
            })

            // skipHistory：响应体为流，待 end 处收齐后带响应体补记一条，避免重复
            if (response.status === 401) {
              upstreamErrorHelper.markTempUnavailable(accountId, 'ccr', 401, null, errorContext, true).catch(() => {})
            } else if (response.status === 429) {
              if (!autoProtectionDisabled) {
                ccrAccountService.markAccountRateLimited(accountId)
              }

              upstreamErrorHelper
                .markTempUnavailable(
                  accountId,
                  'ccr',
                  429,
                  upstreamErrorHelper.parseRetryAfter(response.headers),
                  errorContext,
                  true,
                )
                .catch(() => {})

              // 检查是否超过每日额度
              ccrAccountService.checkQuotaUsage(accountId).catch((err) => {
                logger.error('Failed to check quota after 429 error:', err)
              })
            } else if (response.status === 529) {
              if (!autoProtectionDisabled) {
                ccrAccountService.markAccountOverloaded(accountId)
              }

              upstreamErrorHelper.markTempUnavailable(accountId, 'ccr', 529, null, errorContext, true).catch(() => {})
            } else if (response.status >= 500) {
              upstreamErrorHelper
                .markTempUnavailable(accountId, 'ccr', response.status, null, errorContext, true)
                .catch(() => {})
            }

            // 设置错误响应的状态码和响应头
            if (!responseStream.headersSent) {
              const existingConnection = responseStream.getHeader ? responseStream.getHeader('Connection') : null
              const errorHeaders = {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: existingConnection || 'keep-alive',
              }
              // 避免 Transfer-Encoding 冲突，让 Express 自动处理
              delete errorHeaders['Transfer-Encoding']
              delete errorHeaders['Content-Length']
              responseStream.writeHead(response.status, errorHeaders)
            }

            // 错误不透传原文：累积后写 Anthropic/OpenAI 信封
            // DEC_20260905_161107
            let ccrErrorBody = ''
            let ccrErrorRecorded = false
            // 保证补记：无论 end 还是 close（含上游中断）都记一条带“已收到响应体”的历史，避免中断时整条丢失
            const recordCcrErrorHistoryOnce = () => {
              const shouldRecord =
                response.status === 401 || response.status === 429 || response.status === 529 || response.status >= 500
              // 关闭自动防护也必须补记错误历史（skipHistory 路径的唯一落点）
              if (ccrErrorRecorded || !shouldRecord) {
                return
              }
              ccrErrorRecorded = true
              upstreamErrorHelper
                .recordErrorHistory(
                  accountId,
                  'ccr',
                  response.status,
                  null,
                  upstreamErrorHelper.buildErrorContext({
                    url: requestConfig.url,
                    method: requestConfig.method,
                    requestHeaders: requestConfig.headers,
                    requestBody: requestConfig.data,
                    model: requestConfig.data?.model,
                    responseStatus: response.status,
                    responseHeaders: response.headers,
                    responseBody: ccrErrorBody,
                  }),
                )
                .catch(() => {})
            }
            response.data.on('data', (chunk) => {
              if (ccrErrorBody.length < 65536) {
                ccrErrorBody += chunk.toString()
              }
            })

            // close 一定会触发（正常结束或中断），作为补记兜底
            response.data.on('close', () => {
              recordCcrErrorHistoryOnce()
            })

            response.data.on('end', () => {
              recordCcrErrorHistoryOnce()
              if (isStreamWritable(responseStream)) {
                if (streamTransformer && typeof streamTransformer === 'function') {
                  const clientError = buildClientError({
                    statusCode: response.status,
                    protocol: 'openai',
                    upstreamBody: ccrErrorBody,
                  })
                  responseStream.write(`data: ${JSON.stringify(clientError.body)}\n\n`)
                } else {
                  const anthropicBody = buildAnthropicClientErrorBody({
                    statusCode: response.status,
                    upstreamBody: ccrErrorBody,
                    fallbackMessage: `CCR error: ${response.status}`,
                  })
                  responseStream.write(`event: error\ndata: ${JSON.stringify(anthropicBody)}\n\n`)
                }
                responseStream.end()
              }
              resolve() // 不抛出异常，正常完成流处理
            })

            // error 直出：补记 + 终端错误帧，禁止空断流
            // DEC_20260905_162636
            response.data.on('error', (err) => {
              logger.error(`CCR error-stream data error | account: ${accountId}:`, err)
              recordCcrErrorHistoryOnce()
              this._writeStreamClientError(responseStream, {
                statusCode: response.status || 500,
                rawBody: ccrErrorBody || null,
                streamTransformer,
                fallbackMessage: 'Upstream stream error',
              })
              if (isStreamWritable(responseStream)) {
                responseStream.end()
              }
              resolve()
            })
            return
          }

          // 收到成功响应头（HTTP 200），调用回调释放队列锁
          // 此时请求已被 Claude API 接受并计入 RPM 配额，无需等待响应完成
          if (onResponseHeaderReceived && typeof onResponseHeaderReceived === 'function') {
            try {
              await onResponseHeaderReceived()
            } catch (callbackError) {
              logger.error(
                `Failed to execute onResponseHeaderReceived callback for CCR stream account ${accountId}:`,
                callbackError.message,
              )
            }
          }

          // 成功响应，检查并移除错误状态
          ccrAccountService.isAccountRateLimited(accountId).then((isRateLimited) => {
            if (isRateLimited) {
              ccrAccountService.removeAccountRateLimit(accountId)
            }
          })
          ccrAccountService.isAccountOverloaded(accountId).then((isOverloaded) => {
            if (isOverloaded) {
              ccrAccountService.removeAccountOverload(accountId)
            }
          })

          // 设置响应头
          // 关键修复：尊重 auth.js 提前设置的 Connection: close
          if (!responseStream.headersSent) {
            const existingConnection = responseStream.getHeader ? responseStream.getHeader('Connection') : null
            if (existingConnection) {
              logger.debug(`[CCR Stream] Preserving existing Connection header: ${existingConnection}`)
            }
            const headers = {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: existingConnection || 'keep-alive',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Headers': 'Cache-Control',
            }
            responseStream.writeHead(200, headers)
          }

          // 处理流数据和使用统计收集
          let rawBuffer = ''
          const collectedUsage = {}

          response.data.on('data', (chunk) => {
            // 断连后仍解析 usage，仅停止写客户端
            try {
              const chunkStr = chunk.toString('utf8')
              rawBuffer += chunkStr

              // 按行分割处理 SSE 数据
              const lines = rawBuffer.split('\n')
              rawBuffer = lines.pop() // 保留最后一个可能不完整的行

              for (const line of lines) {
                if (line.trim()) {
                  // 解析 SSE 数据并收集使用统计（无论客户端是否断开）
                  const usageData = this._parseSSELineForUsage(line)
                  if (usageData) {
                    Object.assign(collectedUsage, usageData)
                  }

                  // 应用流转换器（如果提供）
                  let outputLine = line
                  if (streamTransformer && typeof streamTransformer === 'function') {
                    outputLine = streamTransformer(line)
                  }

                  // 写入到响应流（客户端已断则跳过写）
                  if (aborted || responseStream.destroyed) {
                    continue
                  }
                  if (outputLine && isStreamWritable(responseStream)) {
                    responseStream.write(`${outputLine}\n`)
                  } else if (outputLine) {
                    logger.warn(`[CCR] Client disconnected during stream, skipping write for account: ${accountId}`)
                  }
                } else if (!aborted && isStreamWritable(responseStream)) {
                  // 空行也需要传递
                  responseStream.write('\n')
                }
              }
            } catch (err) {
              logger.error('Error processing SSE chunk:', err)
            }
          })

          response.data.on('end', () => {
            // 如果收集到使用统计数据，调用回调
            if (usageCallback && Object.keys(collectedUsage).length > 0) {
              try {
                logger.debug(`Collected usage data: ${JSON.stringify(collectedUsage)}`)
                // 在 usage 回调中包含模型信息
                usageCallback({ ...collectedUsage, accountId, model: body.model })
              } catch (err) {
                logger.error('Error in usage callback:', err)
              }
            }

            if (isStreamWritable(responseStream)) {
              // 等待数据完全 flush 到客户端后再 resolve
              responseStream.end(() => {
                logger.debug(
                  `CCR stream response completed and flushed | bytesWritten: ${responseStream.bytesWritten || 'unknown'}`,
                )
                resolve()
              })
            } else {
              // 连接已断开，记录警告
              logger.warn(
                ` [CCR] Client disconnected before stream end, data may not have been received | account: ${accountId}`,
              )
              resolve()
            }
          })

          response.data.on('error', (err) => {
            logger.error('Stream data error:', err)
            // DEC_20260905_162636 200 流中断也要终端错误帧
            this._writeStreamClientError(responseStream, {
              statusCode: 500,
              streamTransformer,
              fallbackMessage: 'Upstream stream interrupted',
            })
            if (isStreamWritable(responseStream)) {
              responseStream.end()
            }
            reject(err)
          })

          // 客户端断开：不 destroy 上游流，继续 drain 收 usage
          responseStream.on('close', () => {
            if (!responseStream.writableEnded) {
              logger.info('Client disconnected from CCR stream; draining upstream for usage capture')
            }
            aborted = true
          })

          responseStream.on('error', (err) => {
            logger.error('Response stream error:', err)
            aborted = true
          })
        })
        .catch((error) => {
          if (!responseStream.headersSent) {
            responseStream.writeHead(500, { 'Content-Type': 'application/json' })
          }

          const errorResponse = {
            error: {
              type: 'internal_error',
              message: 'CCR API request failed',
            },
          }

          if (isStreamWritable(responseStream)) {
            responseStream.write(`data: ${JSON.stringify(errorResponse)}\n\n`)
            responseStream.end()
          }

          reject(error)
        })
    })
  }

  // 解析SSE行以提取使用统计信息
  _parseSSELineForUsage(line) {
    try {
      if (line.startsWith('data: ')) {
        const data = line.substring(6).trim()
        if (data === '[DONE]') {
          return null
        }

        const jsonData = JSON.parse(data)

        // 检查是否包含使用统计信息
        if (jsonData.usage) {
          return {
            input_tokens: jsonData.usage.input_tokens || 0,
            output_tokens: jsonData.usage.output_tokens || 0,
            cache_creation_input_tokens: jsonData.usage.cache_creation_input_tokens || 0,
            cache_read_input_tokens: jsonData.usage.cache_read_input_tokens || 0,
            // 支持 ephemeral cache 字段
            cache_creation_input_tokens_ephemeral_5m: jsonData.usage.cache_creation_input_tokens_ephemeral_5m || 0,
            cache_creation_input_tokens_ephemeral_1h: jsonData.usage.cache_creation_input_tokens_ephemeral_1h || 0,
          }
        }

        // 检查 message_delta 事件中的使用统计
        if (jsonData.type === 'message_delta' && jsonData.delta && jsonData.delta.usage) {
          return {
            input_tokens: jsonData.delta.usage.input_tokens || 0,
            output_tokens: jsonData.delta.usage.output_tokens || 0,
            cache_creation_input_tokens: jsonData.delta.usage.cache_creation_input_tokens || 0,
            cache_read_input_tokens: jsonData.delta.usage.cache_read_input_tokens || 0,
            cache_creation_input_tokens_ephemeral_5m:
              jsonData.delta.usage.cache_creation_input_tokens_ephemeral_5m || 0,
            cache_creation_input_tokens_ephemeral_1h:
              jsonData.delta.usage.cache_creation_input_tokens_ephemeral_1h || 0,
          }
        }
      }
    } catch (err) {
      // 忽略解析错误，不是所有行都包含 JSON
    }

    return null
  }

  // 过滤客户端请求头
  _filterClientHeaders(clientHeaders) {
    if (!clientHeaders) {
      return {}
    }

    const filteredHeaders = {}
    const allowedHeaders = ['accept-language', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access']

    // 只保留允许的头部信息
    for (const [key, value] of Object.entries(clientHeaders)) {
      const lowerKey = key.toLowerCase()
      if (allowedHeaders.includes(lowerKey)) {
        filteredHeaders[key] = value
      }
    }

    return filteredHeaders
  }

  // 更新账户最后使用时间
  async _updateLastUsedTime(accountId) {
    try {
      const client = redis.getClientSafe()
      await client.hset(RedisKeys.accounts.ccr(accountId), 'lastUsedAt', new Date().toISOString())
    } catch (error) {
      logger.error(`Failed to update last used time for CCR account ${accountId}:`, error)
    }
  }
}

export const ccrRelayService = new CcrRelayService()
