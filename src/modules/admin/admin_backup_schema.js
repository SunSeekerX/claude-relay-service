import { validateUserSnapshot } from '../user/user_backup.js'
import { RedisKeys } from '../../infra/redis_key.js'

export const accountingKeyOwner = (key) => {
  const match = /^usage:(?:cost|opus):(?:real:)?(?:total|daily|monthly|hourly|weekly):([^:]+)(?::.+)?$/.exec(key)
  return match?.[1] ?? null
}

export const ACCOUNT_PLATFORMS = [
  { key: 'claude', pattern: RedisKeys.accounts.claudePattern, re: /^claude:account:([^:]+)$/, type: 'hash' },
  {
    key: 'claudeConsole',
    pattern: RedisKeys.accounts.claudeConsolePattern,
    re: /^claude_console_account:([^:]+)$/,
    type: 'hash',
  },
  { key: 'ccr', pattern: RedisKeys.accounts.ccrPattern, re: /^ccr_account:([^:]+)$/, type: 'hash' },
  { key: 'openai', pattern: RedisKeys.accounts.openaiPattern, re: /^openai:account:([^:]+)$/, type: 'hash' },
  {
    key: 'openaiResponses',
    pattern: RedisKeys.accounts.openaiResponsesPattern,
    re: /^openai_responses_account:([^:]+)$/,
    type: 'hash',
  },
  { key: 'gemini', pattern: RedisKeys.accounts.geminiPattern, re: /^gemini_account:([^:]+)$/, type: 'hash' },
  {
    key: 'geminiApi',
    pattern: RedisKeys.accounts.geminiApiPattern,
    re: /^gemini_api_account:([^:]+)$/,
    type: 'hash',
  },
  {
    key: 'azureOpenai',
    pattern: RedisKeys.accounts.azureOpenaiPattern,
    re: /^azure_openai:account:([^:]+)$/,
    type: 'hash',
  },
  { key: 'bedrock', pattern: RedisKeys.accounts.bedrockPattern, re: /^bedrock_account:([^:]+)$/, type: 'string' },
  { key: 'droid', pattern: RedisKeys.accounts.droidPattern, re: /^droid:account:([^:]+)$/, type: 'hash' },
  { key: 'grok', pattern: RedisKeys.accounts.grokPattern, re: /^grok:account:([^:]+)$/, type: 'hash' },
]

export const SYSTEM_CONFIG_SPECS = [
  { name: 'oemSettings', key: RedisKeys.oemSettings, type: 'json' },
  { name: 'webhookConfig', key: RedisKeys.webhook.configDefault, type: 'json' },
  { name: 'relayConfig', key: RedisKeys.relayConfig, type: 'json' },
  { name: 'relayRequestResources', key: RedisKeys.relayRequestResources.config, type: 'hash' },
  { name: 'relayRoutes', key: RedisKeys.relayRoutes, type: 'hashJson' },
  { name: 'serviceRates', key: RedisKeys.system.serviceRates, type: 'json' },
  { name: 'grokMediaPricing', key: RedisKeys.system.grokMediaPricing, type: 'json' },
  { name: 'quotaCardLimits', key: RedisKeys.system.quotaCardLimits, type: 'json' },
  { name: 'pricingSource', key: RedisKeys.pricingSource, type: 'json' },
  { name: 'importedModels', key: RedisKeys.importedModels, type: 'hashJson' },
  { name: 'modelPromos', key: RedisKeys.modelPromos, type: 'hashJson', optional: true },
  { name: 'testModelConfig', key: RedisKeys.testModelConfig, type: 'json' },
  { name: 'testPromptConfig', key: RedisKeys.testPromptConfig, type: 'json' },
  { name: 'adminLoginSettings', key: RedisKeys.adminLogin.settings, type: 'json' },
  { name: 'apiKeyQuickAdjustSettings', key: RedisKeys.apiKey.quickAdjustSettings, type: 'json' },
  { name: 'apiKeySelfRenewalSettings', key: RedisKeys.apiKey.selfRenewalSettings, type: 'json', optional: true },
  { name: 'proxySettings', key: RedisKeys.proxy.settings, type: 'json' },
  { name: 'tokenizerSettings', key: RedisKeys.tokenizer.settings, type: 'json' },
]

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const requireObject = (value, label) => {
  if (!object(value)) {
    throw new Error(`备份预检失败：${label} 必须是对象`)
  }
}
const requireRows = (value, field, label) => {
  if (!Array.isArray(value)) {
    throw new Error(`备份预检失败：${label} 必须是数组`)
  }
  const ids = new Set()
  for (const row of value) {
    requireObject(row, label)
    const id = row[field]
    if (typeof id !== 'string' || !id || id.includes('\0') || ids.has(id)) {
      throw new Error(`备份预检失败：${label}.${field} 缺失或重复`)
    }
    ids.add(id)
  }
  return ids
}
const numericOrNull = (value, label) => {
  if (
    value !== null &&
    (value === '' || !['string', 'number'].includes(typeof value) || !Number.isFinite(Number(value)))
  ) {
    throw new Error(`备份预检失败：${label} 金额无效`)
  }
}
const validateHash = (value, label) => {
  requireObject(value, label)
  for (const item of Object.values(value)) {
    if (item === undefined || item === null) {
      throw new Error(`备份预检失败：${label} 包含空字段`)
    }
  }
}

export const validateWebBackup = (archive) => {
  requireObject(archive.metadata, 'metadata')
  requireObject(archive.data, 'data')
  if (archive.metadata.sanitized !== false) {
    throw new Error('脱敏快照不能用于完整恢复，请使用密码确认导出的完整备份')
  }
  if (archive.metadata.version !== '1.3') {
    throw new Error('旧网页快照缺少完整用户或撤回幂等数据，不能保证无损恢复；请重新导出 1.3 格式完整备份')
  }
  const { data } = archive
  const keyIds = requireRows(data.apiKeys, 'id', 'apiKeys')
  const { users } = data
  const userIds = requireRows(users, 'id', 'users')
  const userNames = new Set()
  for (const user of users) {
    validateUserSnapshot(user)
    if (userNames.has(user.username)) {
      throw new Error('备份预检失败：存在重复用户名')
    }
    userNames.add(user.username)
  }
  for (const key of data.apiKeys) {
    if (key.userId && !userIds.has(key.userId)) {
      throw new Error(`备份预检失败：Key ${key.id} 缺少所属用户 ${key.userId}，请重新导出包含用户档案的完整备份`)
    }
  }

  const ledgerIds = requireRows(data.paymentBalanceLedger, 'keyId', 'paymentBalanceLedger')
  requireRows(data.apiKeyAccounting, 'key', 'apiKeyAccounting')
  for (const item of data.apiKeyAccounting) {
    if (accountingKeyOwner(item.key) !== item.keyId || !ledgerIds.has(item.keyId)) {
      throw new Error('备份预检失败：消费记录归属不匹配')
    }
    numericOrNull(item.value, item.key)
    if (item.value === null || (item.expiresAt !== null && !Number.isFinite(item.expiresAt))) {
      throw new Error('备份预检失败：消费记录内容或到期时间无效')
    }
  }
  for (const id of keyIds) {
    if (!ledgerIds.has(id)) {
      throw new Error(`备份预检失败：Key ${id} 缺少计费账本`)
    }
  }
  for (const ledger of data.paymentBalanceLedger) {
    for (const field of ['credit', 'refunded', 'baseline', 'usageCostTotal']) {
      numericOrNull(ledger[field], `${ledger.keyId}.${field}`)
    }
    validateHash(ledger.reversed, 'reversed')
    validateHash(ledger.operations, 'operations')
    if (!Array.isArray(ledger.applied) || !ledger.applied.every((id) => typeof id === 'string')) {
      throw new Error('备份预检失败：applied 必须是请求编号数组')
    }
    if (!Array.isArray(ledger.tx)) {
      throw new Error('备份预检失败：tx 必须是交易数组')
    }
    for (const amount of Object.values(ledger.reversed)) {
      numericOrNull(amount, 'reversed')
    }
    for (const raw of Object.values(ledger.operations)) {
      const receipt = JSON.parse(raw)
      if (receipt.status !== 'OK' || receipt.history?.keyId !== ledger.keyId) {
        throw new Error('备份预检失败：交易回执与 Key 不匹配')
      }
    }
  }
  requireObject(data.accounts, 'accounts')
  for (const spec of ACCOUNT_PLATFORMS) {
    requireRows(data.accounts[spec.key], 'id', `accounts.${spec.key}`)
  }
  for (const name of [
    'accountGroups',
    'proxyConfigs',
    'proxyGroups',
    'quotaCards',
    'redemptions',
    'paymentPlans',
    'paymentProviders',
    'paymentOrders',
    'changeHistory',
  ]) {
    requireRows(data[name], 'id', name)
  }
  for (const group of [...data.accountGroups, ...data.proxyGroups]) {
    if (!Array.isArray(group.members) || !group.members.every((id) => typeof id === 'string')) {
      throw new Error(`备份预检失败：分组 ${group.id} 缺少成员数组`)
    }
  }
  for (const item of [...data.apiKeys, ...data.paymentOrders]) {
    for (const field of ['createdAt', 'lastUsedAt', 'deletedAt', 'expiresAt']) {
      if (item[field] && !Number.isFinite(Date.parse(item[field]))) {
        throw new Error(`备份预检失败：${item.id}.${field} 时间无效`)
      }
    }
  }
  for (const item of data.changeHistory) {
    if (!item.keyId || !Number.isFinite(Date.parse(item.time))) {
      throw new Error('备份预检失败：额度历史缺少 Key 或时间')
    }
  }
  validateHash(data.changeHistoryRevoked, 'changeHistoryRevoked')
  const revokeResults = data.changeHistoryRevokeResults
  requireObject(revokeResults, 'changeHistoryRevokeResults')
  const historyById = new Map(data.changeHistory.map((entry) => [entry.id, entry]))
  for (const [id, result] of Object.entries(revokeResults)) {
    if (historyById.has(id) && typeof result === 'string' && /^(pending|done):.+$/.test(result)) {
      continue
    }
    if (
      !object(result) ||
      result.status !== 'OK' ||
      result.entryId !== id ||
      result.keyId !== historyById.get(id)?.keyId ||
      data.changeHistoryRevoked[id] !== result.revokeEntryId
    ) {
      throw new Error(`备份预检失败：撤回回执与额度历史不一致 ${id}`)
    }
  }

  requireObject(data.systemConfigs, 'systemConfigs')
  for (const spec of SYSTEM_CONFIG_SPECS) {
    if (!spec.optional && !Object.hasOwn(data.systemConfigs, spec.name)) {
      throw new Error(`备份预检失败：缺少配置项 ${spec.name}`)
    }
  }
  for (const [name, value] of Object.entries(data.systemConfigs)) {
    const spec = SYSTEM_CONFIG_SPECS.find((item) => item.name === name)
    if (!spec) {
      throw new Error(`备份预检失败：未知配置 ${name}`)
    }
    if (value !== null && spec.type !== 'json') {
      requireObject(value, name)
    }
  }
  if (data.paymentConfig !== null) {
    requireObject(data.paymentConfig, 'paymentConfig')
  }
  return data
}
