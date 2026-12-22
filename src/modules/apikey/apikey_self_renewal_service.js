import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL, LIMITS } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'
import { logger } from '../../common/logger.js'
import { badRequest, conflict, forbidden, notFound, tooManyRequests } from '../../common/http_result.js'
import { DAY_MS, isPendingApiKeyActivation, planTimeCredit } from './apikey_expiry.js'
import { isApiKeyDeleted } from './apikey_status.js'
import { computeApiKeyCandidateHashes } from './apikey_lookup.js'
import { apiKeySelfRenewalSettingsService } from './apikey_self_renewal_settings_service.js'
import { apiKeyService } from './apikey_service.js'
import { userService } from '../user/user_service.js'

const isKeyActive = (keyData) => keyData?.isActive === 'true' || keyData?.isActive === true

// 对齐 llysc 天级上限口径：剩余天数按向上取整满 maxExpiryDays 即视为已达上限（避免毫秒流逝导致按钮不置灰或微秒级空转续期）
const hasReachedMaxExpiryDays = (keyData, maxExpiryDays, nowMs) => {
  if (!(maxExpiryDays > 0) || !keyData?.expiresAt) {
    return false
  }
  const expiresAtMs = Date.parse(keyData.expiresAt)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    return false
  }
  return Math.ceil((expiresAtMs - nowMs) / DAY_MS) >= maxExpiryDays
}

// 构建返回给公开统计页与用户门户的自助续期状态快照（不含敏感 userId）
export const buildPublicSelfRenewalStatus = (
  keyData,
  settings,
  { forLoggedInOwner = false, nowMs = Date.now() } = {},
) => {
  const enabled = settings?.enabled === true
  const renewalDays = Number(settings?.renewalDays ?? 30)
  const cooldownDays = Number(settings?.cooldownDays ?? 7)
  const maxExpiryDays = Number(settings?.maxExpiryDays ?? 90)
  const lastSelfRenewalAt = keyData?.lastSelfRenewalAt || null
  const cooldownMs = cooldownDays > 0 ? cooldownDays * DAY_MS : 0
  const lastRenewalMs = lastSelfRenewalAt ? Date.parse(lastSelfRenewalAt) : NaN
  const nextRenewalMs =
    cooldownMs > 0 && Number.isFinite(lastRenewalMs) && lastRenewalMs + cooldownMs > nowMs
      ? lastRenewalMs + cooldownMs
      : null
  const nextRenewalAt = nextRenewalMs ? new Date(nextRenewalMs).toISOString() : null
  const requiresUserLogin = Boolean(keyData?.userId) && !forLoggedInOwner

  let disabledReason = ''
  if (!enabled) {
    disabledReason = 'disabled_by_admin'
  } else if (!keyData || isApiKeyDeleted(keyData)) {
    disabledReason = 'key_deleted'
  } else if (!isKeyActive(keyData)) {
    disabledReason = 'key_disabled'
  } else if (requiresUserLogin) {
    disabledReason = 'requires_user_login'
  } else if (isPendingApiKeyActivation(keyData)) {
    disabledReason = 'pending_activation'
  } else if (!keyData.expiresAt) {
    disabledReason = 'no_expiry'
  } else if (nextRenewalAt) {
    disabledReason = 'cooldown'
  } else if (hasReachedMaxExpiryDays(keyData, maxExpiryDays, nowMs)) {
    disabledReason = 'max_expiry_reached'
  }

  return {
    enabled,
    canRenew: enabled && disabledReason === '',
    disabledReason,
    renewalDays,
    cooldownDays,
    maxExpiryDays,
    lastSelfRenewalAt,
    nextRenewalAt,
    requiresUserLogin,
  }
}

// DEC_20261222_105827 自助续期对齐换 Key 所有权边界：无主裸 Key 凭完整 Key 公开续期，绑定用户账号的 Key 须登录用户中心续期
export const selfRenewApiKey = async ({ keyId = '', apiKey = '', actor }) => {
  if (!actor || !['key', 'user'].includes(actor.kind)) {
    throw badRequest('无效的操作身份 / Invalid actor identity.')
  }

  const client = redis.getClientSafe()
  if (actor.kind === 'key') {
    if (typeof apiKey !== 'string' || apiKey.trim().length < 10 || apiKey.trim().length > 512) {
      throw badRequest('请输入完整有效的 API Key / Please provide a complete and valid API key.')
    }
    if (actor.ip) {
      const attempts = await client.eval(
        RedisLua.apiKeyRotationRate,
        1,
        RedisKeys.apiKey.selfRenewalRate(actor.ip),
        TTL.apiKeySelfRenewalRate,
      )
      if (Number(attempts) > LIMITS.apiKeySelfRenewalAttempts) {
        throw tooManyRequests('请求过于频繁，请稍后再试 / Too many requests, please retry later.')
      }
    }
  } else if (typeof keyId !== 'string' || !keyId.trim() || typeof actor.id !== 'string' || !actor.id.trim()) {
    throw badRequest('请求参数无效 / Invalid request parameters.')
  }

  const settings = await apiKeySelfRenewalSettingsService.getSettings()
  if (!settings.enabled) {
    throw forbidden(
      '管理员未开启 API Key 自助续期功能 / Self-service API key renewal is disabled by the administrator.',
    )
  }

  let matchedHash = ''
  let keyData = null
  if (actor.kind === 'key') {
    const candidateHashes = computeApiKeyCandidateHashes(apiKey)
    for (const hash of candidateHashes) {
      const found = await redis.findApiKeyByHash(hash)
      if (found?.id) {
        keyData = found
        matchedHash = hash
        break
      }
    }
    if (!keyData?.id || isApiKeyDeleted(keyData)) {
      throw forbidden('API Key 不存在或已失效 / API key does not exist or is invalid.')
    }
  } else {
    keyData = await redis.getApiKey(keyId.trim())
    if (!keyData?.id || isApiKeyDeleted(keyData)) {
      throw notFound('API Key 不存在 / API key not found.')
    }
  }

  if (actor.kind === 'key' && keyData.userId) {
    throw forbidden(
      '此 API Key 已绑定用户账号，请登录所属用户账号后在用户中心自助续期 / This API key is bound to a user account. Please sign in to the user portal to renew it.',
    )
  }
  if (actor.kind === 'user' && keyData.userId !== actor.id) {
    throw forbidden('无权操作此 API Key / You are not authorized to renew this API key.')
  }
  if (!isKeyActive(keyData)) {
    throw forbidden(
      'API Key 已被禁用，无法自助续期，请联系管理员 / API key is disabled and cannot be self-renewed. Please contact the administrator.',
    )
  }

  if (keyData.userId) {
    const owner = await userService.getUserById(keyData.userId, false)
    if (!owner || !owner.isActive) {
      throw forbidden(
        '所属用户账号已被停用，请联系管理员 / The owner user account is disabled. Please contact the administrator.',
      )
    }
  }

  if (isPendingApiKeyActivation(keyData)) {
    throw badRequest(
      '当前 API Key 尚未激活，首次调用后才会开始计时，无需提前续期 / This API key is not activated yet and does not need renewal before first use.',
    )
  }
  if (!keyData.expiresAt) {
    throw badRequest('当前 API Key 永不过期，无需续期 / This API key has no expiration date and does not need renewal.')
  }

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const cooldownSeconds = settings.cooldownDays > 0 ? TTL.apiKeySelfRenewalCooldown(settings.cooldownDays) : 0
  const cooldownKey = RedisKeys.apiKey.selfRenewalCooldown(keyData.id)

  // 冷却判定以当前配置的 cooldownDays + Key 的 lastSelfRenewalAt 为唯一权威，确保管理员调短冷却期立即生效
  if (cooldownSeconds > 0) {
    const lastMs = keyData.lastSelfRenewalAt ? Date.parse(keyData.lastSelfRenewalAt) : NaN
    if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownSeconds * 1000) {
      const nextIso = new Date(lastMs + cooldownSeconds * 1000).toISOString()
      throw tooManyRequests(
        `续期冷却中（每 ${settings.cooldownDays} 天可续期一次），下次可续期时间：${nextIso} / Renewal is on cooldown (once every ${settings.cooldownDays} days), next available at ${nextIso}.`,
        { reason: 'self_renewal_cooldown', data: { nextRenewalAt: nextIso } },
      )
    }
  }

  if (hasReachedMaxExpiryDays(keyData, settings.maxExpiryDays, nowMs)) {
    throw badRequest(
      `当前剩余有效期已达到上限（最多 ${settings.maxExpiryDays} 天），无需续期 / Remaining validity has already reached the maximum limit (${settings.maxExpiryDays} days).`,
    )
  }

  const plan = planTimeCredit(keyData, settings.renewalDays, 'days', settings.maxExpiryDays, nowMs)
  if (plan.addedMs <= 0 || !plan.updates.expiresAt) {
    throw badRequest(
      `当前剩余有效期已达到上限（最多 ${settings.maxExpiryDays} 天），无需续期 / Remaining validity has already reached the maximum limit (${settings.maxExpiryDays} days).`,
    )
  }

  const beforeExpiresAt = keyData.expiresAt
  const afterExpiresAt = plan.updates.expiresAt
  const keyTtlSeconds = TTL.apiKeyDataForExpiry(afterExpiresAt, nowMs)
  const luaResult = await client.eval(
    RedisLua.apiKeySelfRenewal,
    2,
    RedisKeys.apiKey.byId(keyData.id),
    cooldownKey,
    actor.kind === 'key' ? matchedHash : '',
    actor.kind,
    actor.id ?? '',
    beforeExpiresAt,
    afterExpiresAt,
    nowIso,
    String(keyTtlSeconds),
    String(cooldownSeconds),
    keyData.lastSelfRenewalAt ?? '',
  )

  if (luaResult === 'not_found') {
    throw notFound('API Key 不存在或已删除 / API key not found.')
  }
  if (luaResult === 'changed') {
    throw conflict(
      'API Key 凭据已更换，请使用最新 Key 重试 / API key has been rotated, please retry with the latest key.',
    )
  }
  if (luaResult === 'disabled') {
    throw forbidden('API Key 已被禁用，无法自助续期 / API key is disabled and cannot be self-renewed.')
  }
  if (luaResult === 'owner_required') {
    throw forbidden(
      '此 API Key 已绑定用户账号，请登录用户中心自助续期 / This API key is bound to a user account. Please sign in to the user portal to renew it.',
    )
  }
  if (luaResult === 'forbidden') {
    throw forbidden('无权操作此 API Key / You are not authorized to renew this API key.')
  }
  if (luaResult !== 'ok') {
    if (cooldownSeconds > 0) {
      const latest = await redis.getApiKey(keyData.id)
      const latestMs = latest?.lastSelfRenewalAt ? Date.parse(latest.lastSelfRenewalAt) : NaN
      if (Number.isFinite(latestMs) && Date.now() - latestMs < cooldownSeconds * 1000) {
        const nextIso = new Date(latestMs + cooldownSeconds * 1000).toISOString()
        throw tooManyRequests(
          `续期冷却中（每 ${settings.cooldownDays} 天可续期一次），下次可续期时间：${nextIso} / Renewal is on cooldown (once every ${settings.cooldownDays} days), next available at ${nextIso}.`,
          { reason: 'self_renewal_cooldown', data: { nextRenewalAt: nextIso } },
        )
      }
    }
    throw conflict(
      'API Key 状态已发生变更，请刷新后重试 / API key state changed concurrently, please refresh and retry.',
    )
  }

  const addedDays = Math.round((plan.addedMs / DAY_MS) * 100) / 100
  const nextRenewalAt = cooldownSeconds > 0 ? new Date(nowMs + cooldownSeconds * 1000).toISOString() : null

  try {
    await apiKeyService.appendChangeHistory(keyData.id, {
      action: 'extend_expiry',
      source: 'self_renewal',
      operator: actor.kind === 'user' ? actor.name || actor.id : 'self',
      operatorType: actor.kind === 'user' ? 'user' : 'self',
      keySnapshot: keyData,
      before: { expiresAt: beforeExpiresAt },
      after: { expiresAt: afterExpiresAt },
      delta: { amount: addedDays, unit: 'days' },
      meta: {
        renewalDays: settings.renewalDays,
        cooldownDays: settings.cooldownDays,
        maxExpiryDays: settings.maxExpiryDays,
        truncated: plan.truncated,
      },
    })
  } catch (historyError) {
    logger.warn(`[SelfRenewal] Failed to append change history for key ${keyData.id}:`, historyError)
  }

  logger.api(`API key self-renewed: ${keyData.name} (${keyData.id}), ${beforeExpiresAt} -> ${afterExpiresAt}`)

  return {
    id: keyData.id,
    name: keyData.name,
    expireBefore: beforeExpiresAt,
    expireAfter: afterExpiresAt,
    addedDays,
    truncated: plan.truncated,
    lastSelfRenewalAt: nowIso,
    nextRenewalAt,
  }
}
