import { env } from '../../config/env.js'
import { requestResourcesConfig } from '../../config/request_resources.js'
import { logger } from '../common/logger.js'
import * as httpAccessLog from '../common/http_access_log.js'
import { sendAuthFail, sendError, resolveStatusCode } from '../common/http_result.js'
import { buildGatewayClientError } from '../common/client_error_builder.js'

// 管理 JSON 面 vs 中转/运维面划分
// 用 originalUrl（去 query）匹配前缀，避免子路由 req.path 变成相对路径导致误判
export const stripQuery = (url) => {
  if (!url || typeof url !== 'string') {
    return ''
  }
  const q = url.indexOf('?')
  return q === -1 ? url : url.slice(0, q)
}

// 管理端 SPA / 用户门户 / 支付用户 JSON 等套 { code, msg, data } 的路径
export const isManagementJsonPath = (req) => {
  const path = stripQuery(req?.originalUrl || req?.url || '')
  if (path.startsWith('/admin')) {
    return true
  }
  if (path.startsWith('/users')) {
    return true
  }
  if (path.startsWith('/web')) {
    return true
  }
  if (path.startsWith('/apiStats')) {
    return true
  }
  // /payment/* 管理/用户 JSON；webhook 渠道纯文本除外
  if (path.startsWith('/payment') && !path.startsWith('/payment/webhook')) {
    return true
  }
  return false
}

// 安全中间件（增强版）
export const securityMiddleware = (req, res, next) => {
  // 设置基础安全头
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-XSS-Protection', '1; mode=block')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')

  // 添加更多安全头
  res.setHeader('X-DNS-Prefetch-Control', 'off')
  res.setHeader('X-Download-Options', 'noopen')
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none')

  // Cross-Origin-Opener-Policy (仅对可信来源设置)
  const host = req.get('host') || ''
  const isLocalhost = host.includes('localhost') || host.includes('127.0.0.1') || host.includes('0.0.0.0')
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https'

  if (isLocalhost || isHttps) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Origin-Agent-Cluster', '?1')
  }

  // Content Security Policy (适用于 web 界面)
  if (req.path.startsWith('/web') || req.path === '/') {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://cdn.bootcdn.net",
        "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.bootcdn.net",
        "font-src 'self' https://cdnjs.cloudflare.com https://cdn.bootcdn.net",
        "img-src 'self' data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; '),
    )
  }

  // Strict Transport Security (HTTPS)
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  }

  // 移除泄露服务器信息的头
  res.removeHeader('X-Powered-By')
  res.removeHeader('Server')

  // 防止信息泄露
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')

  next()
}

// 错误处理中间件（增强版）
export const errorHandler = (error, req, res, _next) => {
  // 流已开始后禁止二次写头/体（SSE/下载后段异常只记日志）
  if (res.headersSent) {
    logger.error('Unhandled error after headers sent:', error)
    return
  }

  const requestId = req.requestId || 'unknown'
  const isDevelopment = env.NODE_ENV === 'development'
  const management = isManagementJsonPath(req)

  // 解析 HTTP status：statusCode 优先于 status（服务层惯例）
  let statusCode = resolveStatusCode(error, 500)
  if (error?.name === 'ValidationError' || error?.name === 'CastError') {
    statusCode = 400
  } else if (error?.name === 'MongoError' || error?.name === 'RedisError') {
    statusCode = 503
  } else if (error?.name === 'TimeoutError') {
    statusCode = 408
  } else if (error?.name === 'SyntaxError' || error?.type === 'entity.parse.failed') {
    // body-parser / express.json 非法 JSON
    statusCode = 400
  } else if (error?.statusCode === 413 || error?.status === 413 || error?.name === 'PayloadTooLargeError') {
    statusCode = 413
  }

  const logPayload = {
    error: error?.message,
    stack: error?.stack,
    url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    method: req.method,
    ip: req.ip || 'unknown',
    userAgent: req.get('User-Agent') || 'unknown',
    apiKey: req.apiKey ? req.apiKey.id : 'none',
    admin: req.admin ? req.admin.username : 'none',
    surface: management ? 'management' : 'other',
  }
  if (statusCode >= 500) {
    logger.error(`[${requestId}] Unhandled error:`, logPayload)
    console.error(error)
  } else {
    logger.warn(`[${requestId}] Request error ${statusCode}: ${error?.message || error}`)
  }

  res.setHeader('X-Request-ID', requestId)

  // 管理 JSON 面：统一 { code, msg, requestId }；/admin 与 /web 保持中文，公开与用户面使用中英双语
  if (management) {
    const requestPath = stripQuery(req?.originalUrl || req?.url || '')
    const adminSurface = requestPath.startsWith('/admin') || requestPath.startsWith('/web')
    let msg
    if (statusCode === 400 && (error?.name === 'SyntaxError' || error?.type === 'entity.parse.failed')) {
      msg = adminSurface ? '请求格式错误' : '请求体 JSON 格式错误 / Invalid JSON request body.'
    } else if (statusCode < 500) {
      const raw = error?.message || (adminSurface ? '请求失败' : '请求失败 / Request failed.')
      msg = adminSurface
        ? raw
        : buildGatewayClientError({ statusCode, protocol: 'openai', message: raw }).body.error.message
    } else if (isDevelopment && error?.message) {
      msg = error.message
    } else {
      msg = adminSurface ? '服务器内部错误' : '服务器内部错误，请稍后重试 / Internal server error, please retry later.'
    }
    return sendError(res, error, {
      msg,
      requestId,
      fallbackStatus: statusCode,
      ...(!adminSurface
        ? { serverMsg: '服务器内部错误，请稍后重试 / Internal server error, please retry later.' }
        : {}),
    })
  }

  // 非管理面（中转协议等）：按入站协议输出标准嵌套 error 信封 + 中英双语文案
  let code = 'internal_server_error'
  let userMessage = '服务器内部错误，请稍后重试 / Something went wrong. Please retry later.'
  if (statusCode === 400) {
    const isJsonSyntax = error?.name === 'SyntaxError' || error?.type === 'entity.parse.failed'
    code = isJsonSyntax ? 'invalid_json' : error?.code || 'invalid_request_error'
    userMessage = isJsonSyntax
      ? '请求体 JSON 格式无效 / Invalid JSON body.'
      : error?.message || '请求参数无效 / Invalid request.'
  } else if (statusCode === 413) {
    code = 'payload_too_large'
    userMessage = '请求体大小超出限制 / Request body size exceeds limit.'
  } else if (statusCode === 408) {
    code = 'request_timeout'
    userMessage = '请求处理超时，请稍后重试 / Request took too long to process.'
  } else if (statusCode === 503) {
    code = 'service_unavailable'
    userMessage = '服务暂时不可用，请稍后重试 / Service temporarily unavailable, please retry later.'
  } else if (isDevelopment && error?.message) {
    userMessage = error.message
  }

  const extra = {
    requestId,
    timestamp: new Date().toISOString(),
  }
  if (isDevelopment) {
    extra.stack = error?.stack
    extra.url = httpAccessLog.sanitizeUrlForLog(req.originalUrl)
    extra.method = req.method
  }
  const gatewayError = buildGatewayClientError({
    req,
    statusCode,
    code,
    message: isDevelopment && error?.message ? error.message : userMessage,
    extra,
  })
  return res.status(gatewayError.statusCode).json(gatewayError.body)
}

// 请求大小限制中间件
export const requestSizeLimit = (req, res, next) => {
  const maxSize = requestResourcesConfig.maxBodyBytes
  const MAX_SIZE_MB = maxSize / 1024 / 1024
  const contentLength = parseInt(req.headers['content-length'] || '0')

  if (contentLength > maxSize) {
    logger.security(`Request too large: ${contentLength} bytes from ${req.ip}`)
    if (isManagementJsonPath(req)) {
      const requestPath = stripQuery(req?.originalUrl || req?.url || '')
      const adminSurface = requestPath.startsWith('/admin') || requestPath.startsWith('/web')
      return sendAuthFail(
        res,
        413,
        adminSurface
          ? `请求体大小超出限制（上限 ${MAX_SIZE_MB}MB）`
          : `请求体大小超出限制（上限 ${MAX_SIZE_MB}MB） / Request body size exceeds limit (${MAX_SIZE_MB}MB).`,
      )
    }
    return res.status(413).json(
      buildGatewayClientError({
        req,
        statusCode: 413,
        code: 'payload_too_large',
        message: `请求体大小超出限制（上限 ${MAX_SIZE_MB}MB） / Request body size exceeds limit (${MAX_SIZE_MB}MB).`,
        extra: { limit: `${MAX_SIZE_MB}MB` },
      }).body,
    )
  }

  return next()
}
