import { redis } from '../../infra/redis.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { parseBody, z } from '../../common/parse_body.js'
import { logger } from '../../common/logger.js'

// DEC_20261222_105827 API Key 自助续期默认关闭，管理员可配置全局开关、单次天数、冷却天数与最大有效期上限
export const DEFAULT_API_KEY_SELF_RENEWAL_SETTINGS = Object.freeze({
  enabled: false,
  renewalDays: 30,
  cooldownDays: 7,
  maxExpiryDays: 90,
})

const settingsSchema = z.object({
  enabled: z.boolean(),
  renewalDays: z.number().int().min(1).max(3650),
  cooldownDays: z.number().int().min(0).max(365),
  maxExpiryDays: z.number().int().min(0).max(36500),
})

export const apiKeySelfRenewalSettingsService = {
  async getSettings() {
    const raw = await redis.getClientSafe().get(RedisKeys.apiKey.selfRenewalSettings)
    return raw === null
      ? { ...DEFAULT_API_KEY_SELF_RENEWAL_SETTINGS }
      : parseBody(settingsSchema, JSON.parse(raw), 'API Key 自助续期设置')
  },

  async saveSettings(value, updatedBy) {
    const settings = parseBody(settingsSchema, value, 'API Key 自助续期设置')
    await redis.getClientSafe().set(RedisKeys.apiKey.selfRenewalSettings, JSON.stringify(settings))
    logger.info('API Key self-renewal settings updated', { updatedBy, ...settings })
    return settings
  },

  // 仅用于 401 过期提示文案的只读布尔探测；读取异常时回退 false，避免影响鉴权错误返回
  async isEnabledSafe() {
    try {
      const settings = await this.getSettings()
      return settings.enabled === true
    } catch {
      return false
    }
  },
}
