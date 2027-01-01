export const ERROR_TYPE_LABELS = {
  rate_limit: '限流',
  auth_error: '鉴权失败',
  unauthorized: '鉴权失败',
  overload: '过载',
  service_unavailable: '服务不可用',
  server_error: '上游 5xx',
  timeout: '超时',
  token_refresh_failed: 'Token 刷新失败',
  unknown: '未知'
}

export const REASON_LABELS = {
  auto_protection_disabled_rate_limit: '自动防护已关 · 上游限流（仅记历史）',
  auto_protection_disabled_unauthorized: '自动防护已关 · 上游鉴权失败（仅记历史）',
  account_auto_protection_disabled: '自动防护已关 · 跳过暂停（仍记历史）',
  token_refresh_failed: 'Token 刷新失败'
}

export const formatStructuredText = (value) => {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2)
    } catch {
      return value
    }
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
