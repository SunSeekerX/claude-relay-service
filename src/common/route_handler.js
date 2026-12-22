import { logger } from './logger.js'
import { sanitizeUrlForLog } from './http_access_log.js'
import { ok, isEnvelope, sendResult, sendError, resolveStatusCode } from './http_result.js'
import { ensureBilingualMessage } from './client_error_builder.js'

// handler 已自行写完响应（流式/文件）时返回此哨兵，asyncRoute 不再 json
export const SEND_RAW = Symbol('SEND_RAW')

const BILINGUAL_INTERNAL_ERROR_MSG = '服务器内部错误，请稍后重试 / Internal server error, please retry later.'

// 公开与用户自助面（/apiStats、用户侧 /payment、非管理员 /users）错误 msg 统一保证中英双语；管理后台保持中文
const shouldBilingualizeManagementError = (req) => {
  if (req?.admin) {
    return false
  }
  const url = String(req?.originalUrl ?? req?.url ?? '').split('?')[0]
  if (url.startsWith('/admin') || url.startsWith('/web') || url.startsWith('/payment/admin')) {
    return false
  }
  return url.startsWith('/apiStats') || url.startsWith('/payment') || url.startsWith('/users')
}

// 管理 JSON 路由壳：return 数据 → 信封；throw → statusCode 识别后信封
// label 用于错误日志
export const asyncRoute = (labelOrHandler, maybeHandler) => {
  const hasLabel = typeof maybeHandler === 'function'
  const label = hasLabel ? labelOrHandler : null
  const handler = hasLabel ? maybeHandler : labelOrHandler

  return async (req, res, next) => {
    try {
      const result = await handler(req, res, next)
      await req.captureAdminAuditAfter?.()
      if (res.headersSent || result === SEND_RAW) {
        return
      }
      // handler 调用了 next(err) 且未结束响应时交给后续；通常管理路由不混用 next
      if (result === undefined && res.headersSent) {
        return
      }
      if (isEnvelope(result)) {
        if (result.code >= 400 && shouldBilingualizeManagementError(req)) {
          return sendResult(
            res,
            {
              ...result,
              msg: ensureBilingualMessage(result.msg, {
                statusCode: result.code,
                code: result.data?.reason || '',
              }),
            },
            undefined,
            { serverMsg: BILINGUAL_INTERNAL_ERROR_MSG },
          )
        }
        return sendResult(res, result)
      }
      if (result === undefined) {
        return sendResult(res, ok())
      }
      return sendResult(res, ok(result))
    } catch (error) {
      await req.captureAdminAuditAfter?.()
      const logLabel = label || `${req.method} ${sanitizeUrlForLog(req.originalUrl)}`
      const statusCode = resolveStatusCode(error, 500)
      if (statusCode >= 500) {
        logger.error(logLabel, error)
      } else {
        logger.warn(`${logLabel}: ${error.message}`)
      }
      if (res.headersSent) {
        return
      }
      if (shouldBilingualizeManagementError(req)) {
        const rawMsg =
          statusCode >= 500 && !error?.expose
            ? BILINGUAL_INTERNAL_ERROR_MSG
            : error?.message || '请求失败 / Request failed.'
        return sendError(res, error, {
          msg: ensureBilingualMessage(rawMsg, { statusCode, code: error?.reason || '' }),
          serverMsg: BILINGUAL_INTERNAL_ERROR_MSG,
        })
      }
      return sendError(res, error)
    }
  }
}
