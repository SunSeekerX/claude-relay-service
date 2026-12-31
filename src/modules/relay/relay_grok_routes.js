import crypto from 'node:crypto'
import express from 'express'
import { relayGrokSpeechHttp } from './relay_grok_stt.js'
import { authenticateApiKey } from '../../infra/middleware_auth.js'
import { grokRelayService } from './relay_grok_relay_service.js'
import { apiKeyService } from '../apikey/apikey_service.js'
import { logger } from '../../common/logger.js'
import { buildGatewayClientError } from '../../common/client_error_builder.js'
import { sessionHelper } from './relay_session_helper.js'
import { getLegacyProviderModels } from './relay_routing_service.js'
/**
 * Grok / xAI 公共 API 路由
 * /grok/v1/chat/completions
 * /grok/v1/responses
 * /grok/v1/images/*
 * /grok/v1/videos/*
 * /grok/v1/models
 */

export const router = express.Router()

router.post(['/v1/stt', '/stt'], authenticateApiKey, async (req, res) => {
  if (denyIfNoPermission(req, res)) {
    return
  }
  try {
    await relayGrokSpeechHttp(req, res)
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

const hasGrokPermission = (apiKeyData) => apiKeyService.hasPermission(apiKeyData?.permissions, 'grok')

const firstNonEmptyHeader = (headers, names) => {
  if (!headers || typeof headers !== 'object') {
    return null
  }
  for (const name of names) {
    const raw = headers[name]
    const value = Array.isArray(raw) ? raw[0] : raw
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return null
}

export const resolveSessionHash = (req) => {
  const grokSessionId = firstNonEmptyHeader(req.headers, [
    'x-grok-conv-id',
    'x-grok-conv-group-id',
    'x-grok-session-id',
  ])
  if (grokSessionId) {
    return crypto.createHash('sha256').update(grokSessionId).digest('hex')
  }
  if (typeof sessionHelper.generateSessionHash === 'function' && req.body) {
    try {
      const fromHelper = sessionHelper.generateSessionHash(req.body)
      if (fromHelper) {
        return fromHelper
      }
    } catch {
      // fall through
    }
  }
  const sessionId =
    firstNonEmptyHeader(req.headers, ['session_id', 'x-session-id']) ||
    req.body?.session_id ||
    req.body?.conversation_id ||
    null
  return sessionId ? crypto.createHash('sha256').update(String(sessionId)).digest('hex') : null
}

const denyIfNoPermission = (req, res) => {
  if (hasGrokPermission(req.apiKey)) {
    return false
  }
  logger.security?.(`API Key ${req.apiKey?.id || 'unknown'} 缺少 Grok 权限，拒绝访问 ${req.originalUrl}`)
  const { statusCode, body } = buildGatewayClientError({
    req,
    statusCode: 403,
    code: 'permission_denied',
    message: '此 API Key 未启用 Grok 权限 / This API key does not have permission to use Grok.',
  })
  res.status(statusCode).json(body)
  return true
}

// 模型列表
router.get(['/v1/models', '/models'], authenticateApiKey, async (req, res) => {
  if (denyIfNoPermission(req, res)) {
    return
  }
  try {
    const models = await getLegacyProviderModels(req.apiKey, 'grok')
    res.json({ object: 'list', data: models })
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

// Chat Completions
router.post(['/v1/chat/completions', '/chat/completions'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayChatCompletions(req, res, req.apiKey, resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

// Responses
router.post(['/v1/responses', '/responses'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayResponses(req, res, req.apiKey, resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

// Anthropic Messages 形态（官方 Grok CLI ApiBackend::Messages）
router.post(['/v1/messages', '/messages'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMessages(req, res, req.apiKey, resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

// Responses compact: 仅转发 xAI 原生压缩。
router.post(['/v1/responses/compact', '/responses/compact'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    // 强制走 compact 路径
    req.url = '/v1/responses/compact'
    await grokRelayService.relayResponses(req, res, req.apiKey, resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

// Images
router.post(['/v1/images/generations', '/images/generations'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'images_generations', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

router.post(['/v1/images/edits', '/images/edits'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'images_edits', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

// Videos
router.post(['/v1/videos/generations', '/videos/generations'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'videos_generations', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

router.post(['/v1/videos/edits', '/videos/edits'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'videos_edits', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

router.post(['/v1/videos/extensions', '/videos/extensions'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'videos_extensions', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

router.get(['/v1/videos/:requestId', '/videos/:requestId'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'video_status', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})

router.get(['/v1/videos/:requestId/content', '/videos/:requestId/content'], authenticateApiKey, async (req, res) => {
  try {
    if (denyIfNoPermission(req, res)) {
      return
    }
    await grokRelayService.relayMedia(req, res, req.apiKey, 'video_content', resolveSessionHash(req))
  } catch (error) {
    grokRelayService.sendError(req, res, error)
  }
})
