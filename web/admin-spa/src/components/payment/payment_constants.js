// 支付管理页共享样式常量、枚举配置与格式化纯函数

export const TH =
  'px-4 py-3 text-left text-sm font-medium uppercase tracking-wider text-gray-500 dark:text-gray-300'
export const TD = 'whitespace-nowrap px-4 py-3 text-sm text-gray-700 dark:text-gray-200'
export const TD_EMPTY = 'px-4 py-5 text-center text-sm text-gray-400'
export const INPUT = 'form-input w-full'
export const LABEL = 'mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300'
export const CHECKBOX =
  'h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700'
export const TOGGLE = 'app-toggle-track'
export const BTN_PRIMARY =
  'btn btn-primary h-10 inline-flex items-center justify-center rounded-xl px-4 text-sm font-medium text-white shadow-sm transition-colors disabled:opacity-50'
export const BTN_SECONDARY =
  'toolbar-btn h-10 inline-flex items-center justify-center px-4 text-sm font-medium disabled:opacity-50'
export const LINK =
  'mx-0.5 inline-flex min-h-8 items-center rounded-md border border-gray-200 px-2 py-1 text-sm text-blue-500 hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-800'
export const BADGE_ON = 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
export const BADGE_OFF = 'bg-gray-100 text-gray-500 dark:bg-gray-700'
export const STAT_CARD =
  'flex items-center justify-between gap-3 rounded-xl bg-[var(--surface-muted)] px-3 py-2.5 dark:bg-gray-800/80'
export const STAT_LABEL = 'text-sm text-gray-500 dark:text-gray-400'
export const STAT_VALUE = 'text-base font-bold tabular-nums text-gray-800 dark:text-gray-100'

export const PAYMENT_TABS = [
  { key: 'dashboard', name: '数据看板', icon: 'i-lucide-chart-pie' },
  { key: 'plans', name: '充值商品', icon: 'i-lucide-box' },
  { key: 'providers', name: '支付渠道', icon: 'i-lucide-plug' },
  { key: 'orders', name: '订单管理', icon: 'i-lucide-list' }
]

export const ALL_PAYMENT_TYPES = ['alipay', 'wxpay', 'stripe', 'mock']
export const PROVIDER_KEYS = ['epay', 'xunhupay', 'stripe', 'alipay', 'wxpay']
export const SUPPORTED_TYPES = ['alipay', 'wxpay', 'stripe', 'card']

export const LB_STRATEGY_OPTIONS = [
  { value: 'least_amount', label: '最少金额' },
  { value: 'round_robin', label: '轮询' }
]

export const CURRENCY_OPTIONS = [
  { value: 'CNY', label: '人民币 (CNY)' },
  { value: 'USD', label: '美元 (USD)' },
  { value: 'HKD', label: '港币 (HKD)' },
  { value: 'EUR', label: '欧元 (EUR)' }
]

export const ORDER_STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  { value: 'pending', label: '待支付' },
  { value: 'paid', label: '已支付' },
  { value: 'completed', label: '已完成' },
  { value: 'refunding', label: '退款中' },
  { value: 'refunded', label: '已退款' },
  { value: 'expired', label: '已过期' },
  { value: 'cancelled', label: '已取消' },
  { value: 'failed', label: '失败' }
]

export const ORDER_PAYMENT_TYPE_OPTIONS = [
  { value: '', label: '全部方式' },
  { value: 'alipay', label: '支付宝' },
  { value: 'wxpay', label: '微信支付' },
  { value: 'stripe', label: 'Stripe/卡' },
  { value: 'card', label: '银行卡' },
  { value: 'mock', label: '测试通道' }
]

// 各渠道配置字段表（字段模式按此渲染表单；JSON 模式占位提示也由它派生，单一事实源）
export const CONFIG_FIELDS = {
  epay: [
    { key: 'apiUrl', label: 'API 地址' },
    { key: 'pid', label: '商户 PID' },
    { key: 'key', label: '商户密钥', type: 'password' },
    { key: 'notifyUrl', label: '异步通知地址' },
    { key: 'returnUrl', label: '同步跳转地址' }
  ],
  xunhupay: [
    { key: 'appid', label: 'AppID' },
    { key: 'appSecret', label: 'AppSecret', type: 'password' },
    { key: 'gateway', label: '支付网关' },
    { key: 'notifyUrl', label: '异步通知地址' },
    { key: 'returnUrl', label: '同步跳转地址' },
    { key: 'callbackUrl', label: '回调地址' }
  ],
  stripe: [
    { key: 'secretKey', label: 'Secret Key', type: 'password' },
    { key: 'webhookSecret', label: 'Webhook Secret', type: 'password' },
    { key: 'successUrl', label: '成功跳转地址' },
    { key: 'cancelUrl', label: '取消跳转地址' }
  ],
  alipay: [
    { key: 'appId', label: '应用 ID' },
    { key: 'privateKey', label: '商户私钥', type: 'textarea' },
    { key: 'alipayPublicKey', label: '支付宝公钥', type: 'textarea' },
    { key: 'notifyUrl', label: '异步通知地址' }
  ],
  wxpay: [
    { key: 'appId', label: '应用 ID' },
    { key: 'mchId', label: '商户号' },
    { key: 'serialNo', label: '证书序列号' },
    { key: 'privateKey', label: '商户私钥', type: 'textarea' },
    { key: 'apiV3Key', label: 'APIv3 密钥', type: 'password' },
    { key: 'notifyUrl', label: '异步通知地址' }
  ]
}

export const TYPE_LABELS = {
  alipay: '支付宝',
  wxpay: '微信支付',
  stripe: 'Stripe/卡',
  card: '银行卡',
  mock: '测试通道'
}

export const paymentTypeLabel = (t) => TYPE_LABELS[t] || t

export const PROVIDER_LABELS = {
  epay: '易支付',
  xunhupay: '虎皮椒',
  stripe: 'Stripe',
  alipay: '支付宝官方',
  wxpay: '微信支付官方'
}

export const providerLabel = (k) => PROVIDER_LABELS[k] || k

export const PROVIDER_KEY_OPTIONS = PROVIDER_KEYS.map((k) => ({
  value: k,
  label: PROVIDER_LABELS[k] || k
}))

export const configHint = (k) => {
  const fields = CONFIG_FIELDS[k]
  if (!fields) return '{}'
  return JSON.stringify(Object.fromEntries(fields.map((f) => [f.key, ''])))
}

// 与后端 supportsRefund 对齐：epay 无标准退款 API，仅线下
export const REFUND_SUPPORTED = new Set(['alipay', 'wxpay', 'stripe', 'xunhupay', 'mock'])
export const canRefundProvider = (providerKey) => REFUND_SUPPORTED.has(providerKey)
export const canVerifyOrder = (status) =>
  ['pending', 'paid', 'expired', 'cancelled', 'refunding'].includes(status)
export const canManualComplete = (status) =>
  ['pending', 'paid', 'expired', 'cancelled'].includes(status)

export const PAID_ORDER_STATUSES = new Set(['paid', 'completed', 'refunding', 'refunded'])
export const isPaidOrder = (order) => PAID_ORDER_STATUSES.has(order?.status)
export const getOrderPaidAmount = (order) => {
  if (!isPaidOrder(order)) return 0
  const paid = Number(order?.paidAmount)
  if (Number.isFinite(paid) && paid > 0) return paid
  const pay = Number(order?.payAmount)
  return Number.isFinite(pay) && pay > 0 ? pay : 0
}

export const formatMoney = (value) => {
  const num = Number(value ?? 0)
  return Number.isFinite(num) ? num.toFixed(2) : '0.00'
}

export const ORDER_STATUS = {
  pending: ['待支付', 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300'],
  paid: ['已支付', 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'],
  completed: ['已完成', 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'],
  refunding: ['退款中', 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'],
  refunded: ['已退款', 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'],
  expired: ['已过期', 'bg-gray-100 text-gray-500 dark:bg-gray-700'],
  cancelled: ['已取消', 'bg-gray-100 text-gray-500 dark:bg-gray-700'],
  failed: ['失败', 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300']
}

export const orderStatusLabel = (s) => (ORDER_STATUS[s] ? ORDER_STATUS[s][0] : s)
export const orderStatusClass = (s) =>
  ORDER_STATUS[s] ? ORDER_STATUS[s][1] : 'bg-gray-100 text-gray-600 dark:bg-gray-700'

export const AUDIT_ACTION_LABELS = {
  ORDER_CREATED: '创建订单',
  ORDER_PAID: '支付成功',
  ORDER_FULFILLED: '入账完成',
  ORDER_MANUAL_FULFILL: '管理员补入账',
  ORDER_MANUAL_COMPLETE: '管理员手工确认收款',
  ORDER_FULFILL_STUCK_RETRY: '重试未完成入账',
  ORDER_FULFILL_RETRY: '入账失败待重试',
  ORDER_RECOVERED_ON_EXPIRE: '超时查单确认收款',
  ORDER_RECOVERED_FROM_EXPIRED: '已过期订单确认收款',
  ORDER_RECOVERED_FROM_CANCELLED: '已取消订单确认收款',
  ORDER_EXPIRED: '订单超时过期',
  ORDER_EXPIRED_QUERY_FAILED: '查单失败后订单过期',
  REFUND_PROCESSING: '渠道退款处理中',
  REFUND_FAILED: '渠道退款失败并恢复额度',
  REFUND_RESOLVED: '退款人工裁决',
  REFUND_ROLLBACK_FAILED: '退款额度回滚失败',
  REFUND_IN_DOUBT: '退款结果待核实',
  REFUNDED: '退款完成'
}

export const AUDIT_FIELD_LABELS = {
  reason: '原因',
  tradeNo: '渠道交易号',
  outTradeNo: '商户订单号',
  status: '状态',
  fromStatus: '变更前状态',
  toStatus: '变更后状态',
  payAmount: '应付金额',
  refundAmount: '退款金额',
  quotaAmount: '充值额度',
  currency: '货币',
  providerKey: '支付渠道',
  outcome: '裁决结果',
  error: '错误信息',
  message: '说明'
}

export const auditActionLabel = (action) => AUDIT_ACTION_LABELS[action] || action || '状态记录'
export const formatAuditOperator = (op) => {
  if (!op || op === 'system') return '系统自动'
  if (op === 'webhook') return '渠道回调'
  return op
}

export const auditDetailEntries = (detail) => {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return []
  return Object.entries(detail)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => ({
      key,
      label: AUDIT_FIELD_LABELS[key] || key,
      value:
        key === 'status' || key === 'fromStatus' || key === 'toStatus'
          ? orderStatusLabel(String(value))
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value)
    }))
}
