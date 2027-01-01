import { buildGatewayClientError } from '../common/client_error_builder.js'

const capacityErrorBody = (req) =>
  buildGatewayClientError({
    req,
    statusCode: 503,
    type: 'server_error',
    code: 'server_overloaded',
    message: '服务器在途请求容量已达上限，请稍后重试 / Server request capacity reached, please retry later.',
  }).body

export const createRequestResourceBudget = ({ maxRequests, maxBodyBytes, maxInflightBodyBytes }) => {
  const exceedsBodyBudget = (bytes) => maxInflightBodyBytes > 0 && bytes > maxInflightBodyBytes
  let activeRequests = 0
  let activeBodyBytes = 0
  const middleware = (req, res, next) => {
    // 异步前置中间件（如 preBodyRelayAuthGuard）期间客户端若已断开，close 不会再触发，绝不预占容量
    if (res.destroyed || res.writableEnded || res.closed || req.aborted || req.destroyed) {
      return undefined
    }
    const hasBody = req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined
    if (!hasBody && !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return next()
    }
    const length = Number(req.headers['content-length'])
    const encoding = String(req.headers['content-encoding'] ?? 'identity')
      .trim()
      .toLowerCase()
    // 未知长度及压缩请求先预留单包上限，避免解压或解析完成后才发现容量不足。
    let reservedBytes = !hasBody
      ? 0
      : encoding === 'identity' && Number.isSafeInteger(length) && length >= 0
        ? length
        : maxBodyBytes
    if (reservedBytes > maxBodyBytes) {
      return next(Object.assign(new Error('Request body size exceeds limit'), { statusCode: 413 }))
    }
    if ((maxRequests > 0 && activeRequests >= maxRequests) || exceedsBodyBudget(activeBodyBytes + reservedBytes)) {
      res.setHeader('Retry-After', '1')
      res.setHeader('Connection', 'close')
      return res.status(503).json(capacityErrorBody(req))
    }
    activeRequests++
    activeBodyBytes += reservedBytes
    req._crsRequestResourcesActive = true
    let responseDone = false
    let retained = 1
    let released = false
    const release = () => {
      if (released || !responseDone || retained > 0) {
        return
      }
      released = true
      activeRequests--
      activeBodyBytes -= reservedBytes
      req._crsRequestResourcesActive = false
      res.removeListener('finish', onResponseDone)
      res.removeListener('close', onResponseDone)
      req._crsFinalizeRequestLog?.()
    }
    const onResponseDone = () => {
      responseDone = true
      release()
    }
    let bodyProcessingDone = false
    req._crsReleaseRequestBodyProcessing = () => {
      if (bodyProcessingDone) {
        return
      }
      bodyProcessingDone = true
      retained--
      release()
    }
    req._crsRetainRequestResources = () => {
      retained++
      let settled = false
      return () => {
        if (settled) {
          return
        }
        settled = true
        retained--
        release()
      }
    }
    req._crsRecordRequestBodyBytes = (bytes) => {
      if (released) {
        return
      }
      if (
        bytes > maxBodyBytes ||
        (bytes > reservedBytes && exceedsBodyBudget(activeBodyBytes - reservedBytes + bytes))
      ) {
        throw Object.assign(new Error('Request body size exceeds its reserved capacity'), { statusCode: 413 })
      }
      activeBodyBytes += bytes - reservedBytes
      reservedBytes = bytes
      req._crsRequestBodyBytes = bytes
    }
    res.once('finish', onResponseDone)
    res.once('close', onResponseDone)
    next()
  }
  return {
    middleware,
    setLimits: ({ maxRequests: requestLimit, maxInflightBodyBytes: bodyLimit }) => {
      maxRequests = requestLimit
      maxInflightBodyBytes = bodyLimit
    },
    status: () => ({ activeRequests, activeBodyBytes, maxRequests, maxInflightBodyBytes }),
  }
}
