import {
  localDateTimeInputToISOString,
  localDateTimeInputToEndOfMinuteISOString
} from './time.js'

// 构建管理端订单列表与导出的统一查询参数：结束分钟按包含式上界扩展至该分钟最后一毫秒（:59.999）
export const buildPaymentOrderQueryParams = ({
  status = '',
  paymentType = '',
  search = '',
  dateRange = null,
  extra = {}
} = {}) => {
  const params = { ...extra }
  if (status) params.status = status
  if (paymentType) params.paymentType = paymentType
  const keyword = String(search || '').trim()
  if (keyword) params.search = keyword
  if (Array.isArray(dateRange) && dateRange.length === 2) {
    const startIso = localDateTimeInputToISOString(dateRange[0])
    const endIso = localDateTimeInputToEndOfMinuteISOString(dateRange[1])
    if (startIso) params.startTime = startIso
    if (endIso) params.endTime = endIso
  }
  return params
}
