import { defineStore } from 'pinia'

import { createHttp } from '@/libs/http'
import { isOk, msgOf, dataOf } from '@/libs/http_envelope'
import { showToast, APP_CONFIG } from '@/libs/tools'

// 清除前台用户的本地存储
const clearUserStorage = () => {
  localStorage.removeItem('userToken')
  localStorage.removeItem('userData')
  localStorage.removeItem('userConfig')
}

// 前台用户专用 fetch 客户端: 注入 x-user-token，非 2xx 抛错（携带 status/data）
const userHttp = createHttp({
  baseURL: `${APP_CONFIG.apiPrefix}/users`,
  onRequest: (_config, init) => {
    const token = localStorage.getItem('userToken')
    if (token) init.headers['x-user-token'] = token
  },
  onResponse: (res, json) => {
    // 网络异常 / 超时 / 取消
    if (!res) throw Object.assign(new Error(msgOf(json, '请求失败')), { status: json.status })
    // 全局: 仅用户账号本身被停用时清理并跳转登录页（避免把“API Key 已禁用 / 功能未开启”误判为账号停用）
    if (res.status === 403) {
      const message = msgOf(json, '')
      if (
        message &&
        (message.includes('Your account has been disabled') ||
          message.includes('Account disabled') ||
          message.includes('用户账号已被停用'))
      ) {
        clearUserStorage()
        showToast(message, 'error')
        // 跳转地址需带上 SPA 的 basePath（生产为 /web/admin/），否则会打到站点根
        const userLoginPath = APP_CONFIG.basePath.replace(/\/$/, '') + '/user-login'
        if (window.location.pathname !== userLoginPath) {
          window.location.href = userLoginPath
        }
      }
    }
    if (!res.ok) {
      throw Object.assign(new Error(msgOf(json, `HTTP ${res.status}`)), {
        status: res.status,
        data: json
      })
    }
    return json
  }
})

export const useUserStore = defineStore('user', {
  state: () => ({
    user: null,
    isAuthenticated: false,
    sessionToken: null,
    loading: false,
    config: null
  }),

  getters: {
    isLoggedIn: (state) => state.isAuthenticated && state.user,
    userName: (state) => state.user?.displayName || state.user?.username,
    userRole: (state) => state.user?.role
  },

  actions: {
    // 用户登录
    async login(credentials) {
      this.loading = true
      try {
        const body = await userHttp({ url: '/login', method: 'POST', data: credentials })

        if (isOk(body)) {
          const data = dataOf(body, {})
          this.user = data.user
          this.sessionToken = data.sessionToken || data.token
          this.isAuthenticated = true

          // 保存到 localStorage（后续请求由 userHttp 自动注入 token）
          localStorage.setItem('userToken', this.sessionToken)
          localStorage.setItem('userData', JSON.stringify(this.user))

          return body
        }
        throw new Error(msgOf(body, 'Login failed'))
      } catch (error) {
        this.clearAuth()
        throw error
      } finally {
        this.loading = false
      }
    },

    // 用户登出
    async logout() {
      try {
        if (this.sessionToken) {
          await userHttp({ url: '/logout', method: 'POST', data: {} })
        }
      } catch (error) {
        console.error('Logout request failed:', error)
      } finally {
        this.clearAuth()
      }
    },

    // 检查认证状态
    async checkAuth() {
      const token = localStorage.getItem('userToken')
      const userData = localStorage.getItem('userData')
      const userConfig = localStorage.getItem('userConfig')

      if (!token || !userData) {
        this.clearAuth()
        return false
      }

      try {
        this.sessionToken = token
        this.user = JSON.parse(userData)
        this.config = userConfig ? JSON.parse(userConfig) : null
        this.isAuthenticated = true

        // 验证 token 是否仍然有效
        await this.getUserProfile()
        return true
      } catch (error) {
        console.error('Auth check failed:', error)
        this.clearAuth()
        return false
      }
    },

    // 获取用户资料
    async getUserProfile() {
      try {
        const body = await userHttp({ url: '/profile', method: 'GET' })

        if (isOk(body)) {
          const data = dataOf(body, {})
          this.user = data.user
          this.config = data.config
          localStorage.setItem('userData', JSON.stringify(this.user))
          localStorage.setItem('userConfig', JSON.stringify(this.config))
          return data.user
        }
      } catch (error) {
        if (error.status === 401 || error.status === 403) {
          // 401: 会话无效/过期, 403: 账户被禁用
          this.clearAuth()
          if (error.status === 403) {
            throw new Error(msgOf(error.data, 'Your account has been disabled'))
          }
        }
        throw error
      }
    },

    // 获取用户API Keys
    async getUserApiKeys(includeDeleted = false) {
      try {
        const params = includeDeleted ? { includeDeleted: 'true' } : undefined
        const body = await userHttp({ url: '/api-keys', method: 'GET', params })
        if (!isOk(body)) return []
        const data = dataOf(body, {})
        return data.apiKeys || []
      } catch (error) {
        console.error('Failed to fetch API keys:', error)
        throw error
      }
    },

    // 创建API Key
    async createApiKey(keyData) {
      try {
        return await userHttp({ url: '/api-keys', method: 'POST', data: keyData })
      } catch (error) {
        console.error('Failed to create API key:', error)
        throw error
      }
    },

    // 删除API Key
    async deleteApiKey(keyId) {
      try {
        return await userHttp({ url: `/api-keys/${keyId}`, method: 'DELETE' })
      } catch (error) {
        console.error('Failed to delete API key:', error)
        throw error
      }
    },

    // 自助续期用户所属 API Key（走专用 userHttp，不携带管理员 Authorization 头）
    async selfRenewApiKey(keyId) {
      return userHttp({
        url: `/api-keys/${encodeURIComponent(keyId)}/self-renew`,
        method: 'POST',
        data: {}
      })
    },

    // 获取使用统计
    async getUserUsageStats(params = {}) {
      try {
        const body = await userHttp({ url: '/usage-stats', method: 'GET', params })
        if (!isOk(body)) return null
        const data = dataOf(body, {})
        return data.stats ?? null
      } catch (error) {
        console.error('Failed to fetch usage stats:', error)
        throw error
      }
    },

    // 清除认证信息
    clearAuth() {
      this.user = null
      this.sessionToken = null
      this.isAuthenticated = false
      this.config = null

      clearUserStorage()
    }
  }
})
