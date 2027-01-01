import { redis } from '../../infra/redis.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { logger } from '../../common/logger.js'
import { badRequest } from '../../common/http_result.js'
import crypto from 'node:crypto'

// DEC_20261205_163301 Webhook 全部打通 quotaWarning（Key 额度 80%/95% 可配阈值 + 到期前 3 天提醒，周期去重）、securityAlert 与 systemError（冷却去重）
const DEFAULT_QUOTA_WARNING_SETTINGS = {
  thresholds: [80, 95],
  expiryDays: 3,
  prepaidLowBalance: 5,
}
const MAX_QUOTA_THRESHOLDS = 5
const MAX_EXPIRY_DAYS = 90

class WebhookConfigService {
  constructor() {
    this.KEY_PREFIX = RedisKeys.webhook.configPrefix
    this.DEFAULT_CONFIG_KEY = RedisKeys.webhook.configDefault
    // 单实例内串行化配置读改写，避免开关保存与渠道 CRUD 交错覆盖 platforms
    this._mutateChain = Promise.resolve()
    this._configVersion = 0
    this._lastKnownConfig = null
  }

  getConfigVersion() {
    return this._configVersion
  }

  _cloneConfig(config) {
    return structuredClone(config)
  }

  validateAndNormalizeQuotaWarningSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw badRequest('配额预警配置格式无效')
    }

    const { thresholds: rawThresholds, expiryDays: rawExpiryDays, prepaidLowBalance: rawPrepaidLowBalance } = settings

    if (!Array.isArray(rawThresholds)) {
      throw badRequest('配额预警阈值必须为数组')
    }

    const parsedThresholds = []
    for (const item of rawThresholds) {
      if (typeof item === 'boolean' || item === null || item === '' || item === undefined) {
        throw badRequest('配额预警阈值必须为 1~100 的正整数')
      }
      const num = typeof item === 'number' ? item : Number(item)
      if (!Number.isInteger(num) || num < 1 || num > 100) {
        throw badRequest('配额预警阈值必须为 1~100 的正整数')
      }
      parsedThresholds.push(num)
    }

    const thresholds = [...new Set(parsedThresholds)].sort((a, b) => a - b)
    if (thresholds.length > MAX_QUOTA_THRESHOLDS) {
      throw badRequest(`配额预警阈值最多配置 ${MAX_QUOTA_THRESHOLDS} 档`)
    }

    if (
      typeof rawExpiryDays === 'boolean' ||
      rawExpiryDays === null ||
      rawExpiryDays === '' ||
      rawExpiryDays === undefined
    ) {
      throw badRequest(`到期前提醒天数必须为 0~${MAX_EXPIRY_DAYS} 的整数`)
    }
    const expiryDays = typeof rawExpiryDays === 'number' ? rawExpiryDays : Number(rawExpiryDays)
    if (!Number.isInteger(expiryDays) || expiryDays < 0 || expiryDays > MAX_EXPIRY_DAYS) {
      throw badRequest(`到期前提醒天数必须为 0~${MAX_EXPIRY_DAYS} 的整数`)
    }

    if (
      typeof rawPrepaidLowBalance === 'boolean' ||
      rawPrepaidLowBalance === null ||
      rawPrepaidLowBalance === '' ||
      rawPrepaidLowBalance === undefined
    ) {
      throw badRequest('预付费低余额预警线必须为大于等于 0 的数字')
    }
    const prepaidLowBalance =
      typeof rawPrepaidLowBalance === 'number' ? rawPrepaidLowBalance : Number(rawPrepaidLowBalance)
    if (!Number.isFinite(prepaidLowBalance) || prepaidLowBalance < 0) {
      throw badRequest('预付费低余额预警线必须为大于等于 0 的数字')
    }

    return {
      thresholds,
      expiryDays,
      prepaidLowBalance,
    }
  }

  // 从 Redis 读配置；无数据返回默认。抛错不吞，交给 mutate/getConfig 各自处理
  async _loadStoredOrDefault() {
    const configStr = await redis.client.get(this.DEFAULT_CONFIG_KEY)
    if (!configStr) {
      const defaultConfig = this.getDefaultConfig()
      this._lastKnownConfig = this._cloneConfig(defaultConfig)
      return defaultConfig
    }

    const storedConfig = JSON.parse(configStr)
    const defaultConfig = this.getDefaultConfig()

    storedConfig.notificationTypes = {
      ...defaultConfig.notificationTypes,
      ...(storedConfig.notificationTypes || {}),
    }
    storedConfig.retrySettings = {
      ...defaultConfig.retrySettings,
      ...(storedConfig.retrySettings || {}),
    }
    try {
      storedConfig.quotaWarningSettings = this.validateAndNormalizeQuotaWarningSettings({
        ...defaultConfig.quotaWarningSettings,
        ...(storedConfig.quotaWarningSettings && typeof storedConfig.quotaWarningSettings === 'object'
          ? storedConfig.quotaWarningSettings
          : {}),
      })
    } catch {
      storedConfig.quotaWarningSettings = {
        ...defaultConfig.quotaWarningSettings,
        thresholds: [...defaultConfig.quotaWarningSettings.thresholds],
      }
    }
    if (!Array.isArray(storedConfig.platforms)) {
      storedConfig.platforms = []
    }
    this._lastKnownConfig = this._cloneConfig(storedConfig)
    return storedConfig
  }

  async _persistConfig(config) {
    const defaultConfig = this.getDefaultConfig()

    config.notificationTypes = {
      ...defaultConfig.notificationTypes,
      ...(config.notificationTypes || {}),
    }
    config.quotaWarningSettings = this.validateAndNormalizeQuotaWarningSettings({
      ...defaultConfig.quotaWarningSettings,
      ...(config.quotaWarningSettings || {}),
    })

    this.validateConfig(config)
    config.updatedAt = new Date().toISOString()

    await redis.client.set(this.DEFAULT_CONFIG_KEY, JSON.stringify(config))
    this._configVersion += 1
    this._lastKnownConfig = this._cloneConfig(config)
    logger.info('Webhook配置已保存')
    return config
  }

  // 串行执行配置变更；失败不堵后续任务
  async _mutateConfig(mutator) {
    const run = this._mutateChain.then(async () => {
      const config = await this._loadStoredOrDefault()
      const result = await mutator(config)
      await this._persistConfig(config)
      return result === undefined ? config : result
    })
    this._mutateChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 获取webhook配置
   */
  async getConfig() {
    if (redis.isConnected === false || !redis.client) {
      if (this._lastKnownConfig) {
        return this._cloneConfig(this._lastKnownConfig)
      }
      return this.getDefaultConfig()
    }
    try {
      return await this._loadStoredOrDefault()
    } catch (error) {
      logger.error('获取webhook配置失败:', error)
      if (this._lastKnownConfig) {
        return this._cloneConfig(this._lastKnownConfig)
      }
      return this.getDefaultConfig()
    }
  }

  /**
   * 保存 webhook 全局设置（enabled / notificationTypes / retrySettings / quotaWarningSettings）
   * 不覆盖 platforms：渠道增删改走专用方法，避免前端旧快照并发写回导致渠道丢失
   */
  async saveConfig(incoming) {
    try {
      return await this._mutateConfig((config) => {
        if (typeof incoming?.enabled === 'boolean') {
          config.enabled = incoming.enabled
        }

        if (incoming?.notificationTypes && typeof incoming.notificationTypes === 'object') {
          const defaultConfig = this.getDefaultConfig()
          config.notificationTypes = {
            ...defaultConfig.notificationTypes,
            ...(config.notificationTypes || {}),
            ...incoming.notificationTypes,
          }
        }

        if (incoming?.retrySettings && typeof incoming.retrySettings === 'object') {
          config.retrySettings = {
            ...(config.retrySettings || {}),
            ...incoming.retrySettings,
          }
        }

        if (incoming?.quotaWarningSettings !== undefined) {
          if (
            !incoming.quotaWarningSettings ||
            typeof incoming.quotaWarningSettings !== 'object' ||
            Array.isArray(incoming.quotaWarningSettings)
          ) {
            throw badRequest('配额预警配置格式无效')
          }
          const { quotaWarningSettings: defaultQuotaSettings } = this.getDefaultConfig()
          config.quotaWarningSettings = this.validateAndNormalizeQuotaWarningSettings({
            ...defaultQuotaSettings,
            ...(config.quotaWarningSettings || {}),
            ...incoming.quotaWarningSettings,
          })
        }

        return config
      })
    } catch (error) {
      logger.error('保存webhook配置失败:', error)
      throw error
    }
  }

  /**
   * 验证配置
   */
  validateConfig(config) {
    if (!config || typeof config !== 'object') {
      throw new Error('无效的配置格式')
    }

    if (config.quotaWarningSettings !== undefined) {
      this.validateAndNormalizeQuotaWarningSettings(config.quotaWarningSettings)
    }

    // 验证平台配置
    if (config.platforms) {
      const validPlatforms = [
        'wechat_work',
        'dingtalk',
        'feishu',
        'slack',
        'discord',
        'telegram',
        'custom',
        'bark',
        'smtp',
      ]

      for (const platform of config.platforms) {
        if (!validPlatforms.includes(platform.type)) {
          throw new Error(`不支持的平台类型: ${platform.type}`)
        }

        // Bark和SMTP平台不使用标准URL
        if (!['bark', 'smtp', 'telegram'].includes(platform.type)) {
          if (!platform.url || !this.isValidUrl(platform.url)) {
            throw new Error(`无效的webhook URL: ${platform.url}`)
          }
        }

        // 验证平台特定的配置
        this.validatePlatformConfig(platform)
      }
    }
  }

  /**
   * 验证平台特定配置
   */
  validatePlatformConfig(platform) {
    switch (platform.type) {
      case 'wechat_work':
        // 企业微信不需要额外配置
        break
      case 'dingtalk':
        // 钉钉可能需要secret用于签名
        if (platform.enableSign && !platform.secret) {
          throw new Error('钉钉启用签名时必须提供secret')
        }
        break
      case 'feishu':
        // 飞书可能需要签名
        if (platform.enableSign && !platform.secret) {
          throw new Error('飞书启用签名时必须提供secret')
        }
        break
      case 'slack':
        // Slack webhook URL通常包含token
        if (!platform.url.includes('hooks.slack.com')) {
          logger.warn('Slack webhook URL格式可能不正确')
        }
        break
      case 'discord':
        // Discord webhook URL格式检查
        if (!platform.url.includes('discord.com/api/webhooks')) {
          logger.warn('Discord webhook URL格式可能不正确')
        }
        break
      case 'telegram':
        if (!platform.botToken) {
          throw new Error('Telegram 平台必须提供机器人 Token')
        }
        if (!platform.chatId) {
          throw new Error('Telegram 平台必须提供 Chat ID')
        }

        if (!platform.botToken.includes(':')) {
          logger.warn('Telegram 机器人 Token 格式可能不正确')
        }

        if (!/^[-\d]+$/.test(String(platform.chatId))) {
          logger.warn('Telegram Chat ID 应该是数字，如为频道请确认已获取正确ID')
        }

        if (platform.apiBaseUrl) {
          if (!this.isValidUrl(platform.apiBaseUrl)) {
            throw new Error('Telegram API 基础地址格式无效')
          }
          const { protocol } = new URL(platform.apiBaseUrl)
          if (!['http:', 'https:'].includes(protocol)) {
            throw new Error('Telegram API 基础地址仅支持 http 或 https 协议')
          }
        }

        if (platform.proxyUrl) {
          if (!this.isValidUrl(platform.proxyUrl)) {
            throw new Error('Telegram 代理地址格式无效')
          }
          const proxyProtocol = new URL(platform.proxyUrl).protocol
          const supportedProtocols = ['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:']
          if (!supportedProtocols.includes(proxyProtocol)) {
            throw new Error('Telegram 代理仅支持 http/https/socks 协议')
          }
        }
        break
      case 'custom':
        // 自定义webhook，用户自行负责格式
        break
      case 'bark':
        // 验证设备密钥
        if (!platform.deviceKey) {
          throw new Error('Bark平台必须提供设备密钥')
        }

        // 验证设备密钥格式（通常是22-24位字符）
        if (platform.deviceKey.length < 20 || platform.deviceKey.length > 30) {
          logger.warn('Bark设备密钥长度可能不正确，请检查是否完整复制')
        }

        // 验证服务器URL（如果提供）
        if (platform.serverUrl) {
          if (!this.isValidUrl(platform.serverUrl)) {
            throw new Error('Bark服务器URL格式无效')
          }
          if (!platform.serverUrl.includes('/push')) {
            logger.warn('Bark服务器URL应该以/push结尾')
          }
        }

        // 验证声音参数（如果提供）
        if (platform.sound) {
          const validSounds = [
            'default',
            'alarm',
            'anticipate',
            'bell',
            'birdsong',
            'bloom',
            'calypso',
            'chime',
            'choo',
            'descent',
            'electronic',
            'fanfare',
            'glass',
            'gotosleep',
            'healthnotification',
            'horn',
            'ladder',
            'mailsent',
            'minuet',
            'multiwayinvitation',
            'newmail',
            'newsflash',
            'noir',
            'paymentsuccess',
            'shake',
            'sherwoodforest',
            'silence',
            'spell',
            'suspense',
            'telegraph',
            'tiptoes',
            'typewriters',
            'update',
            'alert',
          ]
          if (!validSounds.includes(platform.sound)) {
            logger.warn(`未知的Bark声音: ${platform.sound}`)
          }
        }

        // 验证级别参数
        if (platform.level) {
          const validLevels = ['active', 'timeSensitive', 'passive', 'critical']
          if (!validLevels.includes(platform.level)) {
            throw new Error(`无效的Bark通知级别: ${platform.level}`)
          }
        }

        // 验证图标URL（如果提供）
        if (platform.icon && !this.isValidUrl(platform.icon)) {
          logger.warn('Bark图标URL格式可能不正确')
        }

        // 验证点击跳转URL（如果提供）
        if (platform.clickUrl && !this.isValidUrl(platform.clickUrl)) {
          logger.warn('Bark点击跳转URL格式可能不正确')
        }
        break
      case 'smtp': {
        // 验证SMTP必需配置
        if (!platform.host) {
          throw new Error('SMTP平台必须提供主机地址')
        }
        if (!platform.user) {
          throw new Error('SMTP平台必须提供用户名')
        }
        if (!platform.pass) {
          throw new Error('SMTP平台必须提供密码')
        }
        if (!platform.to) {
          throw new Error('SMTP平台必须提供接收邮箱')
        }

        // 验证端口
        if (platform.port && (platform.port < 1 || platform.port > 65535)) {
          throw new Error('SMTP端口必须在1-65535之间')
        }

        // 验证邮箱格式
        // 支持两种格式：1. 纯邮箱 user@domain.com  2. 带名称 Name <user@domain.com>
        const simpleEmailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

        // 验证接收邮箱
        const toEmails = Array.isArray(platform.to) ? platform.to : [platform.to]
        for (const email of toEmails) {
          // 提取实际邮箱地址（如果是 Name <email> 格式）
          const actualEmail = email.includes('<') ? email.match(/<([^>]+)>/)?.[1] : email
          if (!actualEmail || !simpleEmailRegex.test(actualEmail)) {
            throw new Error(`无效的接收邮箱格式: ${email}`)
          }
        }

        // 验证发送邮箱（支持 Name <email> 格式）
        if (platform.from) {
          const actualFromEmail = platform.from.includes('<') ? platform.from.match(/<([^>]+)>/)?.[1] : platform.from
          if (!actualFromEmail || !simpleEmailRegex.test(actualFromEmail)) {
            throw new Error(`无效的发送邮箱格式: ${platform.from}`)
          }
        }
        break
      }
    }
  }

  /**
   * 验证URL格式
   */
  isValidUrl(url) {
    try {
      new URL(url)
      return true
    } catch {
      return false
    }
  }

  /**
   * 获取默认配置
   */
  getDefaultConfig() {
    return {
      enabled: false,
      platforms: [],
      notificationTypes: {
        accountAnomaly: true, // 账号异常
        quotaWarning: true, // 配额警告
        systemError: true, // 系统错误
        securityAlert: true, // 安全警报
        rateLimitRecovery: true, // 限流恢复
        test: true, // 测试通知
      },
      retrySettings: {
        maxRetries: 3,
        retryDelay: 1000, // 毫秒
        timeout: 10000, // 毫秒
      },
      quotaWarningSettings: {
        thresholds: [...DEFAULT_QUOTA_WARNING_SETTINGS.thresholds], // 总额度/日额度使用率阈值(%)，正整数 1~100 升序去重，最多 5 档
        expiryDays: DEFAULT_QUOTA_WARNING_SETTINGS.expiryDays, // 到期前提醒天数（0 表示关闭到期提醒，1~90）
        prepaidLowBalance: DEFAULT_QUOTA_WARNING_SETTINGS.prepaidLowBalance, // 预付费余额低于该美元值时预警（0 表示关闭）
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
  }

  /**
   * 添加webhook平台
   */
  async addPlatform(platform) {
    try {
      return await this._mutateConfig((config) => {
        platform.id = platform.id || crypto.randomUUID()
        platform.enabled = platform.enabled !== false
        platform.createdAt = new Date().toISOString()

        this.validatePlatformConfig(platform)

        config.platforms = config.platforms || []
        config.platforms.push(platform)
        return platform
      })
    } catch (error) {
      logger.error('添加webhook平台失败:', error)
      throw error
    }
  }

  /**
   * 更新webhook平台
   */
  async updatePlatform(platformId, updates) {
    try {
      return await this._mutateConfig((config) => {
        const index = config.platforms.findIndex((item) => item.id === platformId)
        if (index === -1) {
          throw new Error('找不到指定的webhook平台')
        }

        config.platforms[index] = {
          ...config.platforms[index],
          ...updates,
          updatedAt: new Date().toISOString(),
        }

        this.validatePlatformConfig(config.platforms[index])
        return config.platforms[index]
      })
    } catch (error) {
      logger.error('更新webhook平台失败:', error)
      throw error
    }
  }

  /**
   * 删除webhook平台
   */
  async deletePlatform(platformId) {
    try {
      return await this._mutateConfig((config) => {
        config.platforms = (config.platforms || []).filter((item) => item.id !== platformId)
        logger.info(`已删除webhook平台: ${platformId}`)
        return true
      })
    } catch (error) {
      logger.error('删除webhook平台失败:', error)
      throw error
    }
  }

  /**
   * 切换webhook平台启用状态
   */
  async togglePlatform(platformId) {
    try {
      return await this._mutateConfig((config) => {
        const platform = (config.platforms || []).find((item) => item.id === platformId)
        if (!platform) {
          throw new Error('找不到指定的webhook平台')
        }

        platform.enabled = !platform.enabled
        platform.updatedAt = new Date().toISOString()
        logger.info(`Webhook平台 ${platformId} 已${platform.enabled ? '启用' : '禁用'}`)
        return platform
      })
    } catch (error) {
      logger.error('切换webhook平台状态失败:', error)
      throw error
    }
  }

  /**
   * 获取启用的平台列表
   */
  async getEnabledPlatforms() {
    try {
      const config = await this.getConfig()

      if (!config.enabled || !config.platforms) {
        return []
      }

      return config.platforms.filter((p) => p.enabled)
    } catch (error) {
      logger.error('获取启用的webhook平台失败:', error)
      return []
    }
  }
}

export const webhookConfigService = new WebhookConfigService()
