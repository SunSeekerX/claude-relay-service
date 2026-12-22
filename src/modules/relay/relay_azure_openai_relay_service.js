import axios from 'axios'
import { buildAzureOpenAIRequest, assertAzureModelAccess } from './relay_azure_openai_request.js'
import { forwardOpenAIStream, readOpenAIJson, recordOpenAIUsage } from './relay_openai_response.js'
import { parseHttpErrorBody, readHttpErrorBody } from './relay_http_error_body.js'
import * as azureAccountService from '../account/account_azure_openai_service.js'
import { proxyResolver } from '../proxy/proxy_resolver.js'
import { logger } from '../../common/logger.js'
import { buildClientError, summarizeErrorForLog } from '../../common/client_error_builder.js'
import { modelAccessErrorBody } from './relay_model_access.js'
import { timedUpstreamRequest } from '../../common/request_timing.js'
import { config } from '../../../config/config.js'
import * as upstreamErrorHelper from './relay_upstream_error_helper.js'

const sendAzureRequest = async (req, account, endpoint, stream, sessionId) => {
  const { url, headers, body } = buildAzureOpenAIRequest(account, endpoint, req.body)
  headers.accept = stream ? 'text/event-stream' : 'application/json'
  const proxy = proxyResolver.resolveAgent(account, 'azure_openai')
  const timeout = config.requestTimeout ?? 600000
  const protect = account.disableAutoProtection !== true && account.disableAutoProtection !== 'true'
  const pause = async (status, response, message) => {
    if (!protect) {
      return
    }
    const context = upstreamErrorHelper.buildErrorContext({
      url,
      method: 'POST',
      requestHeaders: req.headers,
      requestBody: req.body,
      model: req.body.model,
      sessionId,
      responseStatus: status,
      responseHeaders: response?.headers,
      responseBody: response?.data,
      message,
    })
    const ttl = status === 429 ? upstreamErrorHelper.parseRetryAfter(response.headers) : null
    await upstreamErrorHelper
      .markTempUnavailable(account.id, 'azure-openai', status, ttl, context)
      .catch((error) => logger.error('Failed to record Azure upstream error', { error, accountId: account.id }))
  }

  let response
  try {
    response = await timedUpstreamRequest(req, () =>
      axios({
        url,
        headers,
        method: 'POST',
        data: body,
        responseType: stream ? 'stream' : 'json',
        timeout,
        maxRedirects: 5,
        validateStatus: () => true,
        ...(proxy.agent && { httpAgent: proxy.agent, httpsAgent: proxy.agent, proxy: false }),
      }),
    )
  } catch (error) {
    proxyResolver.report(proxy.proxyId, proxy.contextKey, error)
    await pause(error.response?.status ?? 503, error.response, error.message)
    throw error
  }
  proxyResolver.report(proxy.proxyId, proxy.contextKey, null)
  req._crsUpstreamHeaders = response.headers
  req._crsUpstreamRequestIdHeader = account.upstreamRequestIdHeader
  if (response.status >= 400) {
    await readHttpErrorBody(response, { timeoutMs: timeout })
    response.data = parseHttpErrorBody(response.data, response.headers['content-type']).data
    if ([401, 403, 429].includes(response.status) || response.status >= 500) {
      await pause(response.status, response)
    }
  }
  return response
}

export const relayAzureOpenAI = async (req, res, endpoint) => {
  const sessionId = req.sessionId ?? req.headers['x-session-id'] ?? null
  const stream = endpoint !== 'embeddings' && req.body.stream === true
  const release = req._crsRetainRequestResources?.()
  try {
    const account = await azureAccountService.selectAvailableAccount(
      sessionId,
      req.apiKey.azureOpenaiAccountId,
      req.body.model,
    )
    assertAzureModelAccess(req.apiKey, req.body.model, account)
    req._crsAccountId = account.id
    req._crsAccountType = 'azure-openai'
    req._serviceTier = req.body.service_tier
    const response = await sendAzureRequest(req, account, endpoint, stream, sessionId)
    if (response.status >= 400) {
      const error = buildClientError({ statusCode: response.status, protocol: 'openai', upstreamBody: response.data })
      return res.status(error.statusCode).json(error.body)
    }
    for (const key of ['x-request-id', 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-tokens']) {
      if (response.headers[key] !== undefined) {
        res.setHeader(key, response.headers[key])
      }
    }
    res.status(response.status)
    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
      res.flushHeaders?.()
    }
    const protocol = endpoint === 'chat/completions' ? 'chat' : 'responses'
    const observation = stream
      ? await forwardOpenAIStream(req, res, response, req.body.model, protocol)
      : await readOpenAIJson(req, response, req.body.model, protocol)
    try {
      const recorded = await recordOpenAIUsage(req, req.apiKey.id, account.id, 'azure-openai', observation)
      if (recorded && !recorded.settlement?.duplicate) {
        await azureAccountService.updateAccountUsage(account.id, recorded.totalTokens)
      }
    } catch (error) {
      logger.error('Azure usage recording failed', { error, requestId: req.requestId, accountId: account.id })
    }
    if (!res.destroyed && !res.writableEnded) {
      return stream ? res.end() : res.json(response.data)
    }
  } catch (error) {
    logger.error('Azure OpenAI request failed', { ...summarizeErrorForLog(error), requestId: req.requestId, endpoint })
    if (!res.headersSent && !res.destroyed) {
      if (error.code === 'model_not_allowed') {
        return res.status(403).json(modelAccessErrorBody(req, error))
      }
      const clientError = buildClientError({
        statusCode: error.statusCode ?? error.response?.status ?? 502,
        protocol: 'openai',
        upstreamBody: error.response?.data,
      })
      return res.status(clientError.statusCode).json(clientError.body)
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end()
    }
  } finally {
    release?.()
  }
}
