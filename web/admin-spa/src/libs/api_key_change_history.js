import { formatDateTime } from '@/libs/tools'

export const SCOPE_OPTIONS = [
  { value: 'quota', label: '仅额度变化', icon: 'i-lucide-dollar-sign' },
  { value: 'all', label: '全部变更', icon: 'i-lucide-scroll-text' }
]

export const ACTION_OPTIONS = [
  { value: '', label: '全部类型', icon: 'i-lucide-layers' },
  { value: 'add_cost_limit', label: '快捷增额', icon: 'i-lucide-circle-plus' },
  { value: 'update_cost_limit', label: '编辑改额', icon: 'i-lucide-sliders-horizontal' },
  { value: 'deduct_cost_limit', label: '扣减额度', icon: 'i-lucide-circle-minus' },
  { value: 'quota_card_redeem', label: '额度卡核销', icon: 'i-lucide-ticket' },
  { value: 'quota_card_revoke', label: '额度卡撤销', icon: 'i-lucide-undo-2' },
  { value: 'prepaid_credit', label: '预付费充值', icon: 'i-lucide-wallet' },
  { value: 'prepaid_refund', label: '预付费退款', icon: 'i-lucide-rotate-ccw' },
  { value: 'prepaid_manual_credit', label: '预付费手工入账', icon: 'i-lucide-circle-plus' },
  { value: 'prepaid_manual_debit', label: '预付费手工扣减', icon: 'i-lucide-circle-minus' },
  { value: 'extend_expiry', label: '延长有效期', icon: 'i-lucide-clock' },
  { value: 'update_expiry', label: '修改过期时间', icon: 'i-lucide-calendar-clock' },
  { value: 'enable', label: '激活启用', icon: 'i-lucide-circle-check' },
  { value: 'disable', label: '禁用', icon: 'i-lucide-ban' }
]

export const SOURCE_OPTIONS = [
  { value: '', label: '全部来源', icon: 'i-lucide-compass' },
  { value: 'quick_adjust', label: '快捷调整', icon: 'i-lucide-zap' },
  { value: 'edit_key', label: '编辑 Key', icon: 'i-lucide-pen-line' },
  { value: 'batch_edit', label: '批量编辑', icon: 'i-lucide-list-checks' },
  { value: 'quota_card', label: '额度卡', icon: 'i-lucide-ticket' },
  { value: 'payment_order', label: '支付订单', icon: 'i-lucide-credit-card' },
  { value: 'expiration', label: '过期/激活', icon: 'i-lucide-clock' },
  { value: 'self_renewal', label: '自助续期', icon: 'i-lucide-calendar-plus' },
  { value: 'system', label: '系统', icon: 'i-lucide-cpu' }
]

export const DIRECTION_OPTIONS = [
  { value: '', label: '全部方向', icon: 'i-lucide-arrow-up-down' },
  { value: 'increase', label: '增加', icon: 'i-lucide-trending-up' },
  { value: 'decrease', label: '减少 / 扣回', icon: 'i-lucide-trending-down' },
  { value: 'change', label: '策略调整', icon: 'i-lucide-sliders-horizontal' }
]

const ACTION_META = {
  add_cost_limit: {
    label: '快捷增额',
    icon: 'i-lucide-circle-plus',
    badgeClass: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  },
  update_cost_limit: {
    label: '编辑改额',
    icon: 'i-lucide-sliders-horizontal',
    badgeClass: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  },
  deduct_cost_limit: {
    label: '扣减额度',
    icon: 'i-lucide-circle-minus',
    badgeClass: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
  },
  quota_card_redeem: {
    label: '额度卡核销',
    icon: 'i-lucide-ticket',
    badgeClass: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300'
  },
  quota_card_revoke: {
    label: '额度卡撤销',
    icon: 'i-lucide-undo-2',
    badgeClass: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  },
  prepaid_credit: {
    label: '预付费充值',
    icon: 'i-lucide-wallet',
    badgeClass: 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300'
  },
  prepaid_refund: {
    label: '预付费退款',
    icon: 'i-lucide-rotate-ccw',
    badgeClass: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  },
  prepaid_manual_credit: {
    label: '预付费手工入账',
    icon: 'i-lucide-circle-plus',
    badgeClass: 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300'
  },
  prepaid_manual_debit: {
    label: '预付费手工扣减',
    icon: 'i-lucide-circle-minus',
    badgeClass: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
  },
  extend_expiry: {
    label: '延长有效期',
    icon: 'i-lucide-clock',
    badgeClass: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  },
  update_expiry: {
    label: '修改过期时间',
    icon: 'i-lucide-calendar-clock',
    badgeClass: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
  },
  enable: {
    label: '激活启用',
    icon: 'i-lucide-circle-check',
    badgeClass: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
  },
  disable: {
    label: '禁用',
    icon: 'i-lucide-ban',
    badgeClass: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'
  }
}

const SOURCE_LABELS = {
  quick_adjust: '快捷调整',
  edit_key: '编辑 Key',
  batch_edit: '批量编辑',
  quota_card: '额度卡',
  payment_order: '支付订单',
  expiration: '过期/激活',
  self_renewal: '自助续期',
  system: '系统'
}

export const FIELD_LABELS = {
  name: '名称',
  totalCostLimit: '总额度',
  dailyCostLimit: '日额度',
  weeklyOpusCostLimit: 'Claude 周额度',
  weeklyCostLimit: '周额度',
  balance: '预付费余额',
  expiresAt: '过期时间',
  isActive: '启用状态',
  concurrencyLimit: '并发限制',
  rateLimitRequests: '速率限制',
  description: '备注'
}

export const actionLabel = (action) => ACTION_META[action]?.label || action || '变更'

export const actionIcon = (action) => ACTION_META[action]?.icon || 'i-lucide-arrow-left-right'

export const actionBadgeClass = (action) =>
  ACTION_META[action]?.badgeClass || 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'

export const sourceLabel = (source) => SOURCE_LABELS[source] || source || ''

export const formatNumberTrimmed = (value) => {
  const num = Number(value)
  if (!Number.isFinite(num)) return '0'
  return String(Math.round(num * 1e6) / 1e6)
}

export const formatMoney = (value) => {
  if (value === null || value === undefined || value === '') return '无限制'
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return '无限制'
  return `$${formatNumberTrimmed(num)}`
}

export const formatBalance = (value) => {
  if (value === null || value === undefined || value === '') return '-'
  const num = Number(value)
  if (!Number.isFinite(num)) return '-'
  if (num < 0) return `-$${formatNumberTrimmed(Math.abs(num))}`
  return `$${formatNumberTrimmed(num)}`
}

export const formatSignedMoney = (value) => {
  const num = Number(value)
  if (!Number.isFinite(num) || num === 0) return ''
  return num > 0 ? `+$${formatNumberTrimmed(num)}` : `-$${formatNumberTrimmed(Math.abs(num))}`
}

export const formatDeltaMoney = (value) => {
  const signed = formatSignedMoney(value)
  return signed ? `（${signed}）` : ''
}

export const formatExpiry = (value) => {
  if (!value) return '永不过期'
  return formatDateTime(value) || String(value)
}

export const unitLabel = (unit) => {
  if (unit === 'hours') return '小时'
  if (unit === 'months') return '月'
  return '天'
}

export const formatOperator = (item) => {
  const name = item?.operator
  if (item?.operatorType === 'system') {
    if (!name || name === 'system') return '系统'
    return `${name}（系统）`
  }
  if (item?.operatorType === 'user') {
    if (!name) return '用户'
    return `${name}（用户）`
  }
  return name || '系统'
}

export const formatFieldValue = (key, value) => {
  if (key === 'expiresAt') return formatExpiry(value)
  if (key === 'balance') return formatBalance(value)
  if (key.endsWith('CostLimit')) return formatMoney(value)
  if (value === null || value === undefined || value === '') return '-'
  if (typeof value === 'boolean') return value ? '启用' : '禁用'
  return String(value)
}

export const formatAmountBadge = (item) => {
  if (!item) return { text: '-', toneClass: 'text-gray-500 dark:text-gray-400' }
  const action = item.action

  if (action === 'extend_expiry') {
    const amount = item.delta?.amount
    const unit = unitLabel(item.delta?.unit)
    return {
      text: amount ? `+${amount}${unit}` : '延长',
      toneClass: 'text-blue-600 dark:text-blue-400'
    }
  }
  if (action === 'update_expiry') {
    return {
      text: item.after?.expiresAt ? '改到期日' : '设为永不过期',
      toneClass: 'text-indigo-600 dark:text-indigo-400'
    }
  }
  if (action === 'enable') {
    return { text: '恢复启用', toneClass: 'text-green-600 dark:text-green-400' }
  }
  if (action === 'disable') {
    return { text: '手动禁用', toneClass: 'text-orange-600 dark:text-orange-400' }
  }

  const net = Number(item.netAmount)
  if (
    item.netAmount !== null &&
    item.netAmount !== undefined &&
    Number.isFinite(net) &&
    net !== 0
  ) {
    return {
      text: formatSignedMoney(net),
      toneClass:
        net > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
    }
  }

  const deltaAmount = Number(item.delta?.amount)
  if (Number.isFinite(deltaAmount) && deltaAmount !== 0) {
    return {
      text: formatSignedMoney(deltaAmount),
      toneClass:
        deltaAmount > 0
          ? 'text-emerald-600 dark:text-emerald-400'
          : 'text-rose-600 dark:text-rose-400'
    }
  }

  if (action === 'update_cost_limit') {
    const afterTotal = item.after?.totalCostLimit
    const beforeTotal = item.before?.totalCostLimit
    if (afterTotal !== undefined && beforeTotal !== undefined) {
      if (Number(afterTotal) === 0 && Number(beforeTotal) > 0) {
        return { text: '设为无限制', toneClass: 'text-amber-600 dark:text-amber-400' }
      }
      if (Number(beforeTotal) === 0 && Number(afterTotal) > 0) {
        return {
          text: `设上限 $${formatNumberTrimmed(afterTotal)}`,
          toneClass: 'text-blue-600 dark:text-blue-400'
        }
      }
    }
    const fieldDeltas = ['dailyCostLimit', 'weeklyOpusCostLimit']
      .map((field) => ({ field, diff: Number(item.delta?.[field]) }))
      .filter((entry) => Number.isFinite(entry.diff) && entry.diff !== 0)
    if (fieldDeltas.length === 1) {
      const [{ diff }] = fieldDeltas
      return {
        text: formatSignedMoney(diff),
        toneClass:
          diff > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
      }
    }
    return { text: '限额调整', toneClass: 'text-amber-600 dark:text-amber-400' }
  }

  return { text: '-', toneClass: 'text-gray-500 dark:text-gray-400' }
}

export const buildFieldChanges = (item) => {
  if (!item) return []
  const action = item.action

  if (
    action === 'add_cost_limit' ||
    action === 'deduct_cost_limit' ||
    action === 'quota_card_redeem' ||
    action === 'quota_card_revoke'
  ) {
    const hasBeforeAfter =
      item.before?.totalCostLimit !== undefined || item.after?.totalCostLimit !== undefined
    if (hasBeforeAfter) {
      return [
        {
          label: '总额度',
          beforeText: formatMoney(item.before?.totalCostLimit),
          afterText: formatMoney(item.after?.totalCostLimit),
          deltaText: formatSignedMoney(item.delta?.amount)
        }
      ]
    }
    const signed = formatSignedMoney(item.delta?.amount)
    return [
      {
        label: '总额度',
        beforeText: '',
        afterText: signed ? `变动 ${signed}` : '已调整',
        deltaText: ''
      }
    ]
  }

  if (
    action === 'prepaid_credit' ||
    action === 'prepaid_refund' ||
    action === 'prepaid_manual_credit' ||
    action === 'prepaid_manual_debit'
  ) {
    const hasBalances = item.before?.balance !== undefined || item.after?.balance !== undefined
    if (hasBalances) {
      return [
        {
          label: '预付费余额',
          beforeText: formatBalance(item.before?.balance),
          afterText: formatBalance(item.after?.balance),
          deltaText: formatSignedMoney(item.delta?.amount)
        }
      ]
    }
    const signed = formatSignedMoney(item.delta?.amount)
    const verb = action === 'prepaid_refund' || action === 'prepaid_manual_debit' ? '扣减' : '入账'
    return [
      {
        label: '预付费余额',
        beforeText: '',
        afterText: signed ? `${verb} ${signed}` : '余额已变动',
        deltaText: ''
      }
    ]
  }

  if (action === 'extend_expiry') {
    const amount = item.delta?.amount
    const unit = unitLabel(item.delta?.unit)
    return [
      {
        label: '过期时间',
        beforeText: formatExpiry(item.before?.expiresAt),
        afterText: formatExpiry(item.after?.expiresAt),
        deltaText: amount ? `+${amount}${unit}` : ''
      }
    ]
  }

  if (action === 'update_expiry') {
    return [
      {
        label: '过期时间',
        beforeText: formatExpiry(item.before?.expiresAt),
        afterText: formatExpiry(item.after?.expiresAt),
        deltaText: ''
      }
    ]
  }

  if (action === 'enable') {
    return [{ label: '状态', beforeText: '禁用', afterText: '启用', deltaText: '' }]
  }

  if (action === 'disable') {
    return [{ label: '状态', beforeText: '启用', afterText: '禁用', deltaText: '' }]
  }

  const keys = Array.from(
    new Set([...Object.keys(item.before || {}), ...Object.keys(item.after || {})])
  )
  if (keys.length > 0) {
    return keys.map((key) => ({
      label: FIELD_LABELS[key] || key,
      beforeText: formatFieldValue(key, item.before?.[key]),
      afterText: formatFieldValue(key, item.after?.[key]),
      deltaText:
        item.delta && item.delta[key] !== undefined ? formatSignedMoney(item.delta[key]) : ''
    }))
  }

  return [{ label: '变更', beforeText: '', afterText: '配置已更新', deltaText: '' }]
}

export const formatChangeSummary = (item) =>
  buildFieldChanges(item)
    .map((entry) => {
      const valuePart = entry.beforeText
        ? `${entry.beforeText} → ${entry.afterText}`
        : entry.afterText
      const deltaPart = entry.deltaText ? `（${entry.deltaText}）` : ''
      return `${entry.label}：${valuePart}${deltaPart}`
    })
    .join('；')

export const extractMetaEntries = (item) => {
  const meta = item?.meta
  if (!meta || typeof meta !== 'object') return []
  const list = []
  if (meta.cardCode) {
    list.push({ label: '卡号', value: String(meta.cardCode), copyable: true })
  }
  if (meta.outTradeNo) {
    list.push({ label: '单号', value: String(meta.outTradeNo), copyable: true })
  } else if (meta.orderId) {
    list.push({ label: '订单', value: String(meta.orderId), copyable: true })
  }
  if (meta.payAmount !== undefined && Number(meta.payAmount) > 0) {
    list.push({ label: '实付', value: `¥${formatNumberTrimmed(meta.payAmount)}`, copyable: false })
  }
  if (meta.refundAmount !== undefined && Number(meta.refundAmount) > 0) {
    list.push({
      label: '实退',
      value: `¥${formatNumberTrimmed(meta.refundAmount)}`,
      copyable: false
    })
  }
  if (meta.reason) {
    list.push({ label: '说明', value: String(meta.reason), copyable: false })
  }
  const actualAbs = Math.abs(Number(item?.delta?.amount) || 0)
  if (
    meta.requested !== undefined &&
    Number.isFinite(Number(meta.requested)) &&
    Number(meta.requested) > 0 &&
    actualAbs > 0 &&
    Math.abs(Number(meta.requested) - actualAbs) > 1e-6
  ) {
    list.push({
      label: '原请求扣减',
      value: `$${formatNumberTrimmed(meta.requested)}`,
      copyable: false
    })
  }
  return list
}
