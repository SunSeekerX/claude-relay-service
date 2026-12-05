// 兼容层台账(Compatibility Layer Registry)
//
// 收拢所有"兼容旧数据格式"的代码,在册有主、标注下线条件。统一出口 + 台账索引。
// 各函数的来源/收拢日期/原始语义/下线条件见对应子模块头注释。
//
// | 兼容点              | 位置                          | 类型                          | 下线条件                          |
// |--------------------|-------------------------------|-------------------------------|-----------------------------------|
// | permissions        | compat_permissions.js         | 权限旧格式(字符串/逗号/JSON)  | 所有 Key permissions 为规范数组   |
// | tokenStats         | compat_token_stats.js         | usage token 旧单字段(30/70)   | 所有 usage 写分离字段             |
// | apiKeyHash         | compat_api_key_hash.js        | apikey_hash 新旧双结构        | 旧结构清退、hash_map 完整         |
// | auth rate-limit    | src/infra/middleware_auth.js  | tokenLimit 优先 rateLimitCost | 所有 Key 用 rateLimitCost         |
// | Interactions usage | relay_gemini_interactions_service.js poll | 缺少 usageFinal 的待结算记录 | 旧记录已核实或转人工对账，且 55 天旧记录 TTL 已耗尽 |
// 旧版已掉队记录由 scripts/migrate-gemini-interactions-pending.js 默认只读检查，--apply 仅幂等恢复入队。
//
// 在册不搬:middleware_auth.js 的 token/cost 优先级判断与 res.status(429) HTTP 响应高度耦合,
// 抽取需拆分决策与响应、改动认证中间件,风险高收益低,故保留原地、仅在此登记。

export * from './compat_permissions.js'
export * from './compat_token_stats.js'
export * from './compat_api_key_hash.js'
// account model CSV: remove after all historical nonempty Redis ranges have been saved as JSON.
// Console/CCR mapping-derived ranges: remove once every account has an explicit allowedModels field.
export * from './compat_account_models.js'
// tokenizer absolute paths: remove after all applied assets use relative blob paths.
export * from './compat_tokenizer_path.js'
// tokenizer state v1: tokenizer_assets.js/readTokenizerState imports legacy applied.json on the first v2 write.
// Remove this upgrade read after every installed data directory and retained recovery backup uses manifest schema v2.
// payment operation receipts: applyBalanceChange recognizes pre-receipt applied entries without replaying money.
// Remove the upgrade branch after all retained applied transactions have matching balanceOperations receipts.

// Old pending:/done: revoke guards stay opaque in backups until their original 180-day retention expires.
