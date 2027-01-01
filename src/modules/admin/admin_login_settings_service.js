import { config } from '../../../config/config.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { isValidAdminSessionToken } from '../../infra/redis_session_store.js'
import { parseBody, z } from '../../common/parse_body.js'
import { unauthorized } from '../../common/http_result.js'
import { logger } from '../../common/logger.js'

const settingsSchema = z.object({ sessionTimeoutHours: z.number().int().min(1).max(8760).nullable() })

// config.security.adminSessionTimeout 单位为毫秒，传给 Redis EXPIRE 前显式换算为秒（最小 60s）
export const defaultAdminSessionTtlSeconds = () => {
  const ms = Number(config.security.adminSessionTimeout)
  return Number.isFinite(ms) && ms > 0 ? Math.max(60, Math.floor(ms / 1000)) : TTL.adminSession
}

export const adminLoginSettingsService = {
  async getSettings() {
    const raw = await redis.getClientSafe().get(RedisKeys.adminLogin.settings)
    return raw === null ? { sessionTimeoutHours: null } : parseBody(settingsSchema, JSON.parse(raw), '管理员登录设置')
  },

  async saveSettings(value, updatedBy) {
    const settings = parseBody(settingsSchema, value, '管理员登录设置')
    await redis.getClientSafe().set(RedisKeys.adminLogin.settings, JSON.stringify(settings))
    logger.info('Admin login settings updated', { updatedBy, ...settings })
    return settings
  },

  async newSessionFields() {
    const { sessionTimeoutHours } = await this.getSettings()
    return sessionTimeoutHours === null ? {} : { sessionTimeoutSeconds: TTL.adminSessionHours(sessionTimeoutHours) }
  },
}

// 登录/刷新签发策略：ttlSeconds 始终为秒（用于 Redis EXPIRE），expiresIn 始终为毫秒（用于前端响应）
export const adminSessionIssuePolicy = (session) => {
  if (session.sessionTimeoutSeconds === undefined) {
    const ttlSeconds = defaultAdminSessionTtlSeconds()
    return { ttlSeconds, expiresIn: ttlSeconds * 1000 }
  }
  const ttlSeconds = Number(session.sessionTimeoutSeconds)
  return { ttlSeconds, expiresIn: ttlSeconds * 1000 }
}

export const adminSessionActivitySeconds = (session) =>
  session.sessionTimeoutSeconds === undefined ? defaultAdminSessionTtlSeconds() : Number(session.sessionTimeoutSeconds)

export const assertAdminSessionActive = async (token, session, checkDefaultInactivity = true) => {
  if (!isValidAdminSessionToken(token)) {
    throw unauthorized('Session expired or invalid')
  }
  if (!session || Object.keys(session).length === 0) {
    throw unauthorized('Session expired or invalid')
  }
  if (!session.username || !session.loginTime) {
    await redis.deleteSession(token)
    throw unauthorized('Session data corrupted or incomplete')
  }
  const custom = session.sessionTimeoutSeconds !== undefined
  if (!custom && !checkDefaultInactivity) {
    return
  }
  const seconds = adminSessionActivitySeconds(session)
  const lastActivity = Date.parse(session.lastActivity ?? session.loginTime)
  const invalidLifetime = custom
    ? !Number.isSafeInteger(seconds) || seconds < TTL.adminSessionHours(1) || seconds > TTL.adminSessionHours(8760)
    : !Number.isSafeInteger(seconds) || seconds < 60
  if (invalidLifetime || !Number.isFinite(lastActivity) || Date.now() - lastActivity > seconds * 1000) {
    await redis.deleteSession(token)
    throw unauthorized('Admin session has expired due to inactivity')
  }
}
