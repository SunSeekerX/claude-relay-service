// App 配置
export const APP_CONFIG = {
  basePath: import.meta.env.VITE_APP_BASE_URL || (import.meta.env.DEV ? '/admin/' : '/admin-next/'),
  apiPrefix: import.meta.env.DEV ? '/webapi' : ''
}

export const getAppUrl = (path = '') => {
  const cleanPath = path ? (path.startsWith('/') ? path : '/' + path) : ''
  return APP_CONFIG.basePath.replace(/\/$/, '') + cleanPath
}

export const getLoginUrl = () => getAppUrl('/login')
