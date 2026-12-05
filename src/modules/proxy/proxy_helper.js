import { SocksProxyAgent } from 'socks-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { logger } from '../../common/logger.js'
import { config } from '../../../config/config.js'
/**
 * 统一的代理创建工具
 * 支持 SOCKS5 和 HTTP/HTTPS 代理，可配置 IPv4/IPv6
 */
export class ProxyHelper {
  // 有界 LRU 缓存代理 Agent，避免长跑实例无限增长且淘汰时销毁连接池
  static _agentCache = new Map()
  static _maxAgentCacheSize = 512

  /**
   * 创建代理 Agent
   * @param {object|string|null} proxyConfig - 代理配置对象或 JSON 字符串
   * @param {object} options - 额外选项
   * @param {boolean|number} options.useIPv4 - 是否使用 IPv4 (true=IPv4, false=IPv6, undefined=auto)
   * @returns {Agent|null} 代理 Agent 实例或 null
   */
  static createProxyAgent(proxyConfig, options = {}) {
    if (!proxyConfig) {
      return null
    }

    try {
      // 解析代理配置
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig

      // 验证必要字段
      if (!proxy.type || !proxy.host || !proxy.port) {
        logger.warn('Invalid proxy configuration: missing required fields (type, host, port)')
        return null
      }

      // 获取 IPv4/IPv6 配置
      const useIPv4 = ProxyHelper._getIPFamilyPreference(options.useIPv4)

      // 配置连接池与 Keep-Alive
      const proxySettings = config.proxy || {}
      const agentCommonOptions = {}

      if (typeof proxySettings.keepAlive === 'boolean') {
        agentCommonOptions.keepAlive = proxySettings.keepAlive
      }

      if (
        typeof proxySettings.maxSockets === 'number' &&
        Number.isFinite(proxySettings.maxSockets) &&
        proxySettings.maxSockets > 0
      ) {
        agentCommonOptions.maxSockets = proxySettings.maxSockets
      }

      if (
        typeof proxySettings.maxFreeSockets === 'number' &&
        Number.isFinite(proxySettings.maxFreeSockets) &&
        proxySettings.maxFreeSockets >= 0
      ) {
        agentCommonOptions.maxFreeSockets = proxySettings.maxFreeSockets
      }

      if (
        typeof proxySettings.timeout === 'number' &&
        Number.isFinite(proxySettings.timeout) &&
        proxySettings.timeout > 0
      ) {
        agentCommonOptions.timeout = proxySettings.timeout
      }

      // 缓存键：使用 JSON 数组避免凭据含分隔符时的键碰撞
      const cacheKey = JSON.stringify([
        proxy.type,
        proxy.host,
        proxy.port,
        proxy.username ?? null,
        proxy.password ?? null,
        useIPv4,
        agentCommonOptions.keepAlive ?? null,
        agentCommonOptions.maxSockets ?? null,
        agentCommonOptions.maxFreeSockets ?? null,
        agentCommonOptions.timeout ?? null,
      ])

      const cachedAgent = ProxyHelper._agentCache.get(cacheKey)
      if (cachedAgent) {
        // 刷新 LRU 顺序
        ProxyHelper._agentCache.delete(cacheKey)
        ProxyHelper._agentCache.set(cacheKey, cachedAgent)
        return cachedAgent
      }

      // 构建认证信息
      const auth = proxy.username && proxy.password ? `${proxy.username}:${proxy.password}@` : ''
      let agent = null

      // 根据代理类型创建 Agent
      if (proxy.type === 'socks5' || proxy.type === 'socks4') {
        const scheme = proxy.type === 'socks5' ? 'socks5h' : 'socks4'
        const socksUrl = `${scheme}://${auth}${proxy.host}:${proxy.port}`
        const socksOptions = { ...agentCommonOptions }

        // 设置 IP 协议族（如果指定）
        if (useIPv4 !== null) {
          socksOptions.family = useIPv4 ? 4 : 6
        }

        agent = new SocksProxyAgent(socksUrl, socksOptions)
      } else if (proxy.type === 'http' || proxy.type === 'https') {
        const proxyUrl = `${proxy.type}://${auth}${proxy.host}:${proxy.port}`
        const httpOptions = { ...agentCommonOptions }

        // HttpsProxyAgent 支持 family 参数（通过底层的 agent-base）
        if (useIPv4 !== null) {
          httpOptions.family = useIPv4 ? 4 : 6
        }

        agent = new HttpsProxyAgent(proxyUrl, httpOptions)
      } else {
        logger.warn(`Unsupported proxy type: ${proxy.type}`)
        return null
      }

      if (agent) {
        if (ProxyHelper._agentCache.size >= ProxyHelper._maxAgentCacheSize) {
          const oldestKey = ProxyHelper._agentCache.keys().next().value
          const oldestAgent = ProxyHelper._agentCache.get(oldestKey)
          ProxyHelper._agentCache.delete(oldestKey)
          ProxyHelper._retireEvictedAgent(oldestAgent)
        }
        ProxyHelper._agentCache.set(cacheKey, agent)
      }

      return agent
    } catch (error) {
      logger.warn('Failed to create proxy agent:', error.message)
      return null
    }
  }

  static _hasActiveSockets(agent) {
    if (!agent || typeof agent !== 'object') {
      return false
    }
    for (const bucket of [agent.sockets, agent.requests]) {
      if (!bucket || typeof bucket !== 'object') {
        continue
      }
      for (const list of Object.values(bucket)) {
        if (Array.isArray(list) ? list.length > 0 : Boolean(list)) {
          return true
        }
      }
    }
    return false
  }

  static _retireEvictedAgent(agent) {
    if (!agent || typeof agent !== 'object') {
      return
    }
    if (!ProxyHelper._hasActiveSockets(agent)) {
      agent.destroy?.()
      return
    }
    // 仍有在途请求（如长 SSE 流）：禁止 destroy() 掐断活动 socket，仅释放空闲连接并停用 keepAlive
    agent.keepAlive = false
    if (agent.freeSockets && typeof agent.freeSockets === 'object') {
      for (const list of Object.values(agent.freeSockets)) {
        if (!Array.isArray(list)) {
          continue
        }
        for (const sock of list) {
          sock?.destroy?.()
        }
      }
    }
  }

  /**
   * 获取 IP 协议族偏好设置
   * @param {boolean|number|string} preference - 用户偏好设置
   * @returns {boolean|null} true=IPv4, false=IPv6, null=auto
   * @private
   */
  static _getIPFamilyPreference(preference) {
    // 如果没有指定偏好，使用配置文件或默认值
    if (preference === undefined) {
      // 从配置文件读取默认设置，默认使用 IPv4
      const defaultUseIPv4 = config.proxy?.useIPv4
      if (defaultUseIPv4 !== undefined) {
        return defaultUseIPv4
      }
      // 默认值：IPv4（兼容性更好）
      return true
    }

    // 处理各种输入格式
    if (typeof preference === 'boolean') {
      return preference
    }
    if (typeof preference === 'number') {
      return preference === 4 ? true : preference === 6 ? false : null
    }
    if (typeof preference === 'string') {
      const lower = preference.toLowerCase()
      if (lower === 'ipv4' || lower === '4') {
        return true
      }
      if (lower === 'ipv6' || lower === '6') {
        return false
      }
      if (lower === 'auto' || lower === 'both') {
        return null
      }
    }

    // 无法识别的值，返回默认（IPv4）
    return true
  }

  /**
   * 验证代理配置
   * @param {object|string} proxyConfig - 代理配置
   * @returns {boolean} 是否有效
   */
  static validateProxyConfig(proxyConfig) {
    if (!proxyConfig) {
      return false
    }

    try {
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig

      // 检查必要字段
      if (!proxy.type || !proxy.host || !proxy.port) {
        return false
      }

      // 检查支持的类型
      if (!['socks5', 'socks4', 'http', 'https'].includes(proxy.type)) {
        return false
      }

      // 检查端口范围
      const port = parseInt(proxy.port)
      if (isNaN(port) || port < 1 || port > 65535) {
        return false
      }

      return true
    } catch (error) {
      return false
    }
  }

  /**
   * 获取代理配置的描述信息
   * @param {object|string} proxyConfig - 代理配置
   * @returns {string} 代理描述
   */
  static getProxyDescription(proxyConfig) {
    if (!proxyConfig) {
      return 'No proxy'
    }

    try {
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig
      const hasAuth = proxy.username && proxy.password
      return `${proxy.type}://${proxy.host}:${proxy.port}${hasAuth ? ' (with auth)' : ''}`
    } catch (error) {
      return 'Invalid proxy config'
    }
  }

  /**
   * 脱敏代理配置信息用于日志记录
   * @param {object|string} proxyConfig - 代理配置
   * @returns {string} 脱敏后的代理信息
   */
  static maskProxyInfo(proxyConfig) {
    if (!proxyConfig) {
      return 'No proxy'
    }

    try {
      const proxy = typeof proxyConfig === 'string' ? JSON.parse(proxyConfig) : proxyConfig

      let proxyDesc = `${proxy.type}://${proxy.host}:${proxy.port}`

      // 如果有认证信息，进行脱敏处理
      if (proxy.username && proxy.password) {
        const maskedUsername =
          proxy.username.length <= 2
            ? proxy.username
            : proxy.username[0] + '*'.repeat(Math.max(1, proxy.username.length - 2)) + proxy.username.slice(-1)
        const maskedPassword = '*'.repeat(Math.min(8, proxy.password.length))
        proxyDesc += ` (auth: ${maskedUsername}:${maskedPassword})`
      }

      return proxyDesc
    } catch (error) {
      return 'Invalid proxy config'
    }
  }

  /**
   * 从代理 URL 字符串创建 Agent（支持 http/https/socks4/socks5），用于代理池
   * @param {string} url - 形如 socks5://user:pass@host:port
   * @param {object} options - 额外选项（同 createProxyAgent）
   * @returns {Agent|null} 代理 Agent 实例或 null
   */
  static createProxyAgentFromUrl(url, options = {}) {
    if (!url || typeof url !== 'string') {
      return null
    }
    try {
      const u = new URL(url.trim())
      const type = u.protocol.replace(':', '')
      const proxyConfig = {
        type,
        host: u.hostname,
        port: parseInt(u.port, 10),
        username: u.username ? decodeURIComponent(u.username) : undefined,
        password: u.password ? decodeURIComponent(u.password) : undefined,
      }
      return ProxyHelper.createProxyAgent(proxyConfig, options)
    } catch (error) {
      logger.warn('Failed to create proxy agent from url:', error.message)
      return null
    }
  }

  /**
   * 创建代理 Agent（兼容旧的函数接口）
   * @param {object|string|null} proxyConfig - 代理配置
   * @param {boolean} useIPv4 - 是否使用 IPv4
   * @returns {Agent|null} 代理 Agent 实例或 null
   * @deprecated 使用 createProxyAgent 替代
   */
  static createProxy(proxyConfig, useIPv4 = true) {
    logger.warn('ProxyHelper.createProxy is deprecated, use createProxyAgent instead')
    return ProxyHelper.createProxyAgent(proxyConfig, { useIPv4 })
  }
}
