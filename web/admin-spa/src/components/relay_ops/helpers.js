import { isOk, msgOf } from '@/libs/http_envelope'
import { formatDate } from '@/libs/tools'
export const unwrap = async (promise) => {
  const response = await promise
  if (!isOk(response)) throw new Error(msgOf(response, '读取监控数据失败'))
  return response.data
}
export const when = (at) => (at ? formatDate(new Date(at).toISOString()) : '—')
export const duration = (ms) =>
  ms == null ? '—' : ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'
export const percent = (v) => (v == null ? '—' : v.toFixed(1) + '%')
export const money = (v) =>
  v == null ? '—' : '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 8 })
export const label = {
  ok: '完成',
  failed: '失败',
  limited: '限流',
  cancelled: '断开',
  unconfirmed: '待确认',
  ready: '可用',
  blocked: '不可用',
  unknown: '待复检',
  health: '健康告警',
  billing: '计费巡检',
  catalog: '目录',
  price: '价格与能力',
  request: '请求异常'
}
export const dimension = { model: '模型', platform: '平台', account: '账户', route: '入口' }
export const windows = { '5m': '5 分钟', '1h': '1 小时', '24h': '24 小时', '7d': '7 天' }
