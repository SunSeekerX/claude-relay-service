import { redis } from '../../infra/redis.js'
import { isValidAdminSessionToken } from '../../infra/redis_session_store.js'
import { logger } from '../../common/logger.js'
import * as httpAccessLog from '../../common/http_access_log.js'
import { sendAuthFail } from '../../common/http_result.js'
import { userService } from '../user/user_service.js'
import { adminSessionActivitySeconds, assertAdminSessionActive } from './admin_login_settings_service.js'

// 管理员验证中间件（优化版）
export const authenticateAdmin = async (req, res, next) => {
  const startTime = Date.now()

  try {
    // 安全提取 token，支持多种方式
    const token =
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
      req.cookies?.adminToken ||
      req.headers['x-admin-token']

    if (!token) {
      logger.security(`Missing admin token attempt from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, 'Please provide an admin token')
    }

    // 严格校验管理员会话 token 格式（64 位十六进制，拒绝 admin_credentials 等非会话标识）
    if (!isValidAdminSessionToken(token)) {
      logger.security(`Invalid admin token format from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, 'Admin token format is invalid')
    }

    // 获取管理员会话（带超时处理）
    let lookupTimer
    const adminSession = await Promise.race([
      redis.getSession(token),
      new Promise((_, reject) => {
        lookupTimer = setTimeout(() => reject(new Error('Session lookup timeout')), 5000)
      }),
    ]).finally(() => clearTimeout(lookupTimer))

    await assertAdminSessionActive(token, adminSession, true)
    const now = new Date()

    // 更新最后活动时间（异步，不阻塞请求）
    redis
      .setSession(
        token,
        {
          ...adminSession,
          lastActivity: now.toISOString(),
        },
        adminSessionActivitySeconds(adminSession),
      )
      .catch((error) => {
        logger.error('Failed to update admin session activity:', error)
      })

    // 设置管理员信息（只包含必要信息）
    req.admin = {
      username: adminSession.username,
      sessionId: token,
      loginTime: adminSession.loginTime,
    }

    const authDuration = Date.now() - startTime
    req._authInfo = `${adminSession.username} ${authDuration}ms`
    logger.debug(`Admin authenticated: ${adminSession.username} in ${authDuration}ms`)

    return next()
  } catch (error) {
    if (error.statusCode === 401) {
      logger.security(`Rejected admin session from ${req.ip ?? 'unknown'}: ${error.message}`)
      return sendAuthFail(res, 401, error.message)
    }
    const authDuration = Date.now() - startTime
    logger.error(`Admin authentication error (${authDuration}ms):`, {
      error: error.message,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return sendAuthFail(res, 500, 'Internal server error during admin authentication')
  }
}

// 用户验证中间件
export const authenticateUser = async (req, res, next) => {
  const startTime = Date.now()

  try {
    // 优先读取显式用户令牌 x-user-token / userToken cookie，避免同浏览器登录管理后台时被管理员 Authorization 头覆盖
    const sessionToken =
      req.headers['x-user-token'] || req.cookies?.userToken || req.headers['authorization']?.replace(/^Bearer\s+/i, '')

    if (!sessionToken) {
      logger.security(`Missing user session token attempt from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, '请先登录用户账号 / Please sign in to access this resource.')
    }

    // 基本 token 格式验证
    if (typeof sessionToken !== 'string' || sessionToken.length < 32 || sessionToken.length > 128) {
      logger.security(`Invalid user session token format from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, '登录会话凭证格式无效 / Session token format is invalid.')
    }

    // 验证用户会话
    const sessionValidation = await userService.validateUserSession(sessionToken)

    if (!sessionValidation) {
      logger.security(`Invalid user session token attempt from ${req.ip || 'unknown'}`)
      return sendAuthFail(res, 401, '登录会话无效或已过期，请重新登录 / Invalid or expired user session.')
    }

    const { session, user } = sessionValidation

    // 检查用户是否被禁用
    if (!user.isActive) {
      logger.security(`Disabled user login attempt: ${user.username} from ${req.ip || 'unknown'}`)
      return sendAuthFail(
        res,
        403,
        '您的用户账号已被停用，请联系管理员 / Your account has been disabled. Please contact administrator.',
      )
    }

    // 设置用户信息（只包含必要信息）
    req.user = {
      id: user.id,
      username: user.username,
      email: user.email,
      displayName: user.displayName,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      sessionToken,
      sessionCreatedAt: session.createdAt,
    }

    const authDuration = Date.now() - startTime
    logger.info(`User authenticated: ${user.username} (${user.id}) in ${authDuration}ms`)

    return next()
  } catch (error) {
    const authDuration = Date.now() - startTime
    logger.error(`User authentication error (${authDuration}ms):`, {
      error: error.message,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return sendAuthFail(
      res,
      500,
      '用户认证服务内部错误，请稍后重试 / Internal server error during user authentication.',
    )
  }
}

// 用户或管理员验证中间件（支持两种身份）
export const authenticateUserOrAdmin = async (req, res, next) => {
  const startTime = Date.now()

  try {
    // 检查是否有管理员 token
    const adminToken =
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
      req.cookies?.adminToken ||
      req.headers['x-admin-token']

    // 检查是否有用户 session token
    const userToken =
      req.headers['x-user-token'] ||
      req.cookies?.userToken ||
      (!adminToken ? req.headers['authorization']?.replace(/^Bearer\s+/i, '') : null)

    // 优先尝试管理员认证（仅对合法 64 位十六进制会话 token 查询 Redis）
    if (adminToken && isValidAdminSessionToken(adminToken)) {
      try {
        const adminSession = await redis.getSession(adminToken)
        await assertAdminSessionActive(adminToken, adminSession, true)
        await redis.setSession(
          adminToken,
          { ...adminSession, lastActivity: new Date().toISOString() },
          adminSessionActivitySeconds(adminSession),
        )
        req.admin = {
          username: adminSession.username,
          sessionId: adminToken,
          loginTime: adminSession.loginTime,
        }
        req.userType = 'admin'

        const authDuration = Date.now() - startTime
        req._authInfo = `${adminSession.username} ${authDuration}ms`
        logger.debug(`Admin authenticated: ${adminSession.username} in ${authDuration}ms`)
        return next()
      } catch (error) {
        logger.debug('Admin authentication failed, trying user authentication:', error.message)
      }
    }

    // 尝试用户认证
    if (userToken) {
      try {
        const sessionValidation = await userService.validateUserSession(userToken)
        if (sessionValidation) {
          const { session, user } = sessionValidation

          if (user.isActive) {
            req.user = {
              id: user.id,
              username: user.username,
              email: user.email,
              displayName: user.displayName,
              firstName: user.firstName,
              lastName: user.lastName,
              role: user.role,
              sessionToken: userToken,
              sessionCreatedAt: session.createdAt,
            }
            req.userType = 'user'

            const authDuration = Date.now() - startTime
            logger.info(`User authenticated: ${user.username} (${user.id}) in ${authDuration}ms`)
            return next()
          }
        }
      } catch (error) {
        logger.debug('User authentication failed:', error.message)
      }
    }

    // 如果都失败了，返回未授权
    logger.security(`Authentication failed from ${req.ip || 'unknown'}`)
    return sendAuthFail(res, 401, 'Please login as user or admin to access this resource')
  } catch (error) {
    const authDuration = Date.now() - startTime
    logger.error(`User/Admin authentication error (${authDuration}ms):`, {
      error: error.message,
      ip: req.ip,
      userAgent: req.get('User-Agent'),
      url: httpAccessLog.sanitizeUrlForLog(req.originalUrl),
    })

    return sendAuthFail(res, 500, 'Internal server error during authentication')
  }
}

// 管理员权限检查中间件
export const requireAdmin = (req, res, next) => {
  if (req.admin) {
    return next()
  }

  // 检查是否是 admin 角色的用户
  if (req.user && req.user.role === 'admin') {
    return next()
  }

  logger.security(`Admin access denied for ${req.user?.username || 'unknown'} from ${req.ip || 'unknown'}`)
  return sendAuthFail(res, 403, 'This resource requires administrator privileges')
}
