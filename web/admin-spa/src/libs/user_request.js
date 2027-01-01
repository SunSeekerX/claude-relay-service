import { createHttp } from '@/libs/http'
import { msgOf } from '@/libs/http_envelope'
import { APP_CONFIG, getAppUrl } from '@/libs/app_config'
import { showToast } from '@/libs/toast'

// 清除前台用户的本地存储
export const clearUserStorage = () => {
  localStorage.removeItem('userToken')
  localStorage.removeItem('userData')
  localStorage.removeItem('userConfig')
}

const handleDisabledAccount = (res, json) => {
  if (res.status !== 403) return
  const message = msgOf(json, '')
  if (
    message &&
    (message.includes('Your account has been disabled') ||
      message.includes('Account disabled') ||
      message.includes('用户账号已被停用'))
  ) {
    clearUserStorage()
    showToast(message, 'error')
    const userLoginPath = getAppUrl('/user-login')
    if (window.location.pathname !== userLoginPath) {
      window.location.href = userLoginPath
    }
  }
}

const injectUserToken = (_config, init) => {
  const token = localStorage.getItem('userToken')
  if (token) init.headers['x-user-token'] = token
}

// 前台用户专用 fetch 客户端：注入 x-user-token，非 2xx 抛错（携带 status/data）
export const userHttp = createHttp({
  baseURL: `${APP_CONFIG.apiPrefix}/users`,
  onRequest: injectUserToken,
  onResponse: (res, json) => {
    if (!res) throw Object.assign(new Error(msgOf(json, '请求失败')), { status: json.status })
    handleDisabledAccount(res, json)
    if (!res.ok) {
      throw Object.assign(new Error(msgOf(json, `HTTP ${res.status}`)), {
        status: res.status,
        data: json
      })
    }
    return json
  }
})

// 前台用户专用信封请求客户端：不携带管理员 Authorization 头、不触发管理员 401 跳转，统一返回信封对象
export const userRequest = createHttp({
  baseURL: `${APP_CONFIG.apiPrefix}/users`,
  timeout: 30000,
  onRequest: injectUserToken,
  onResponse: (res, json) => {
    if (!res) return { code: 0, msg: msgOf(json, '请求失败'), httpStatus: 0 }
    handleDisabledAccount(res, json)
    if (json && typeof json === 'object' && typeof json.code === 'number') {
      return {
        ...json,
        httpStatus: res.status,
        requestId: json.requestId ?? res.headers.get('X-Request-ID') ?? undefined
      }
    }
    return {
      code: res.ok ? res.status : res.status || 500,
      msg: msgOf(json, res.ok ? 'Ok' : `HTTP ${res.status}`),
      data: json?.data,
      httpStatus: res.status
    }
  }
})
