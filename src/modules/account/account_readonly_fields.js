import { RATE_LIMITED_MODEL_FAMILIES } from '../relay/relay_model_helper.js'

// 账户"状态类"字段：仅由系统内部（调度/限流/自动保护）写入，外部更新请求禁止写入，防止伪造自动停用证据
// [人工决策-2026-06-02 23:30:05] review#3：账户更新入口字段白名单——剥离这些状态字段，只允许写配置类字段
export const READONLY_ACCOUNT_STATE_FIELDS = new Set([
  'modelCatalog',
  'modelIdentityVersion',
  'status',
  'errorMessage',
  'rateLimitStatus',
  'rateLimitedAt',
  'rateLimitEndAt',
  'rateLimitResetAt',
  'quotaStoppedAt',
  'overloadStatus',
  'overloadedAt',
  'blockedStatus',
  'blockedAt',
  'autoStoppedAt',
  'stoppedReason',
  'rateLimitAutoStopped',
  'fiveHourAutoStopped',
  'fiveHourStoppedAt',
  'quotaAutoStopped',
  'tempErrorAutoStopped',
  'blockedAutoStopped',
  'unauthorizedAt',
  // 各模型家族限流字段（opus/sonnet/haiku/fable 的 ${f}RateLimitedAt / ${f}RateLimitEndAt）
  // 由限流流程写入，外部更新入口禁止伪造/清除，防止排除账号或抹掉真实限流
  ...RATE_LIMITED_MODEL_FAMILIES.flatMap((family) => [`${family}RateLimitedAt`, `${family}RateLimitEndAt`]),
])

// 剥离外部更新请求里的状态类字段（不修改原对象），返回新对象
export const stripReadonlyAccountFields = (updates) => {
  if (!updates || typeof updates !== 'object') {
    return updates
  }
  const cleaned = {}
  for (const [key, value] of Object.entries(updates)) {
    if (!READONLY_ACCOUNT_STATE_FIELDS.has(key)) {
      cleaned[key] = value
    }
  }
  return cleaned
}
