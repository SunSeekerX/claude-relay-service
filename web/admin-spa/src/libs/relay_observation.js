// 诊断、请求明细与导出使用相同的分段名称和顺序。
export const timingFields = [
  {
    key: 'afterBodyFirstTokenMs',
    label: '解析后首字',
    description: '正文解析完成至首字写出，用于模型告警'
  },
  { key: 'bodyReadMs', label: '接收与解压', description: '开始记录请求至正文读取、解压完成' },
  { key: 'bodyParseMs', label: '正文解析', description: '正文校验与解析' },
  { key: 'preAuthWaitMs', label: '鉴权前等待', description: '正文解析完成至开始鉴权' },
  { key: 'authenticationMs', label: '鉴权与限流', description: 'API Key 鉴权、额度及并发检查' },
  { key: 'preScheduleWaitMs', label: '调度前等待', description: '鉴权结束至首次账户调度' },
  { key: 'schedulingMs', label: '账户调度', description: '本请求已观测账户选择的累计耗时' },
  { key: 'localPreparationMs', label: '本地准备', description: '调度或鉴权结束至第一次上游发送' },
  { key: 'upstreamHeadersMs', label: '上游响应头', description: '最近一次上游发送至收到响应头' },
  {
    key: 'firstContentWaitMs',
    label: '头后首正文',
    description: '收到上游响应头至首次正文写出，含解析和背压等待'
  },
  {
    key: 'unattributedFirstMs',
    label: '未归因首字',
    description: '首字总耗时中未被分段覆盖的时间，可能包括先前尝试'
  },
  {
    key: 'upstreamResponseMs',
    label: '上游完整响应',
    description: '非流式最近一次发送至收到完整响应'
  }
]

export const upstreamIds = (record) =>
  [
    ['上游请求 ID', record.upstreamRequestId],
    ['上游响应 ID', record.upstreamResponseId]
  ].filter(([, id]) => id)

export const meteringLabel = (record) =>
  record.unmeteredFailure ? '未计量失败' : record.tokenCountEstimate ? '估算扣费' : ''

export const formatServiceTier = (tier) => {
  if (typeof tier !== 'string' || !tier.trim()) return ''
  const value = tier.trim().toLowerCase()
  return value[0].toUpperCase() + value.slice(1)
}
export const serviceTierClass = (tier) => {
  const normalized = typeof tier === 'string' ? tier.trim().toLowerCase() : ''
  if (['fast', 'priority', 'ultrafast'].includes(normalized)) {
    return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
  }
  if (normalized === 'flex') {
    return 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300'
  }
  return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'
}
export const tierChangeLabel = (record) => {
  const requested = record?.requestedServiceTier
  const upstream = record?.upstreamServiceTier
  if (!requested || !upstream || requested === upstream) return ''
  const priority = (tier) => tier === 'fast' || tier === 'priority'
  if (priority(requested) && priority(upstream)) return ''
  const downgraded =
    (priority(requested) && ['auto', 'default', 'flex'].includes(upstream)) ||
    (requested === 'ultrafast' &&
      ['auto', 'default', 'flex', 'priority', 'fast'].includes(upstream))
  return downgraded ? '上游降档' : '档位变化'
}
export const tierChange = (record) => {
  const label = tierChangeLabel(record)
  if (!label) return ''
  return `${formatServiceTier(record.requestedServiceTier)} → ${formatServiceTier(record.upstreamServiceTier)} · ${label}`
}
