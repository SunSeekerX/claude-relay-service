import { readUserBackup, collectUserBackupIds } from '../user/user_backup.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { badRequest } from '../../common/http_result.js'
import { recordAdminAudit } from './admin_audit_service.js'
import { ACCOUNT_PLATFORMS, SYSTEM_CONFIG_SPECS, validateWebBackup, accountingKeyOwner } from './admin_backup_schema.js'
import { checkedRedisResults, withRedisReadSnapshot } from '../../infra/redis_transaction.js'

// DEC_20261205_163303 后台仅提供一键备份下载（脱敏版与密码确认后的完整版），恢复导入保留 CLI

const SCAN_COUNT = 200
const PIPELINE_CHUNK = 200
const REDACTED = '[REDACTED]'

const API_KEY_EXCLUDE_PREFIXES = [
  RedisKeys.apiKey.hashMap,
  RedisKeys.apiKey.idx.prefix,
  RedisKeys.apiKey.set.prefix,
  RedisKeys.apiKey.tagsPrefix,
  RedisKeys.apiKey.indexPrefix,
]

const NON_SENSITIVE_FIELDS = new Set([
  'apikeyid',
  'apikeyname',
  'apikeycount',
  'keyid',
  'keyname',
  'keysuffix',
  'providerkey',
  'tokenlimit',
  'totaltokens',
  'inputtokens',
  'outputtokens',
  'cachetokens',
  'maxtokens',
  'totalusedtokens',
  'publickey',
  'alipaypublickey',
  'haspassword',
  'passwordrequired',
  'tokenexpiresat',
  'tokenizer',
  'tokenizers',
])

const EXACT_SENSITIVE_FIELDS = new Set([
  'key',
  'secret',
  'token',
  'password',
  'pass',
  'passwd',
  'pwd',
  'passphrase',
  'cookie',
  'cookies',
  'credential',
  'credentials',
  'authorization',
  'auth',
  'sso',
  'email',
  'devicekey',
  'bottoken',
  'webhooksecret',
  'signingsecret',
  'secretkey',
  'accesskey',
  'privatekey',
  'apikey',
  'sessionkey',
])

const SENSITIVE_FIELD_PATTERN =
  /(password|passphrase|passwd|secret|private[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?(?:key|secret)|webhook[-_]?secret|device[-_]?key|bot[-_]?token|access[-_]?token|refresh[-_]?token|session[-_]?key|session[-_]?token|id[-_]?token|csrf[-_]?token|auth[-_]?token|bearer[-_]?token|cookie|credential|api[-_]?key|apiv3[-_]?key|oauth|client[-_]?secret|config[-_]?snapshot|setup[-_]?token|sso[-_]?token|(?:^|[-_])pass$|(?:smtp|proxy|mail|redis|db|auth)[-_]?pass$)/i

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(?:key|token|secret|sign|signature|access[-_]?token|auth|auth[-_]?token|password|pass|pwd|api[-_]?key|device[-_]?key|bot[-_]?token|webhook[-_]?secret|signing[-_]?secret|secret[-_]?key|private[-_]?key|credential|session|session[-_]?key|cookie|ticket|ak|sk)$/i

const BARK_PUBLIC_SEGMENTS = new Set(['push', 'ping', 'info', 'register', 'health', 'healthz'])
const WEBHOOK_ACTION_SEGMENTS = new Set(['send', 'config', 'platforms', 'test', 'health', 'status'])
const EMBEDDED_URL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g

const isSensitiveField = (fieldName) => {
  const lower = String(fieldName || '')
    .trim()
    .toLowerCase()
  const normalized = lower.replace(/[-_]/g, '')
  if (!normalized || NON_SENSITIVE_FIELDS.has(normalized)) {
    return false
  }
  if (EXACT_SENSITIVE_FIELDS.has(normalized)) {
    return true
  }
  return SENSITIVE_FIELD_PATTERN.test(lower)
}

const maskUrlPathname = (hostname, pathname) => {
  if (!pathname || pathname === '/') {
    return pathname
  }
  const lowerHost = String(hostname || '').toLowerCase()
  let masked = pathname

  // Telegram Bot API: /bot<token>/...
  masked = masked.replace(/\/bot\d+:[A-Za-z0-9_-]+/gi, `/bot${REDACTED}`)
  if (lowerHost.includes('telegram')) {
    masked = masked.replace(/\/bot[^/]+/gi, `/bot${REDACTED}`)
  }

  // 飞书 Webhook: /open-apis/bot/v2/hook/<token>
  masked = masked.replace(/(\/open-apis\/bot\/v\d+\/hook\/)([^/]+)/gi, `$1${REDACTED}`)

  // Slack Incoming Webhook: hooks.slack.com/services/...
  if (lowerHost.includes('slack.com')) {
    masked = masked.replace(/(\/services\/).+/i, `$1${REDACTED}`)
  }

  // Discord Webhook: /api/webhooks/<id>/<token>
  masked = masked.replace(/(\/api\/webhooks\/[^/]+\/)([^/]+)/gi, `$1${REDACTED}`)

  // Bark URL: api.day.app/<deviceKey>[/...] 或 bark.* 域名或 /<deviceKey>/push、/push/<deviceKey>
  const isBarkHost = /(^|\.)day\.app$/i.test(lowerHost) || /(^|[.-])bark([.-]|$)/i.test(lowerHost)
  if (isBarkHost) {
    const segments = masked.split('/')
    if (segments.length > 1 && segments[1]) {
      const firstSeg = segments[1].toLowerCase()
      if (!BARK_PUBLIC_SEGMENTS.has(firstSeg)) {
        segments[1] = REDACTED
      } else if (firstSeg === 'push' && segments.length > 2 && segments[2]) {
        segments[2] = REDACTED
      }
      masked = segments.join('/')
    }
  } else {
    masked = masked.replace(/^\/([^/]{12,})\/push(\/.*)?$/i, `/${REDACTED}/push$2`)
    masked = masked.replace(/^\/push\/([^/]{12,})(\/.*)?$/i, `/push/${REDACTED}$2`)
  }

  // 通用 /webhook(s)/<secret> 或 /hook(s)/<secret>
  masked = masked.replace(/(\/(?:web)?hooks?\/)([^/]+)/gi, (full, prefix, token) => {
    if (token === REDACTED || WEBHOOK_ACTION_SEGMENTS.has(token.toLowerCase())) {
      return full
    }
    return `${prefix}${REDACTED}`
  })

  return masked
}

const maskQueryString = (search) => {
  if (!search || search === '?') {
    return ''
  }
  const raw = search.startsWith('?') ? search.slice(1) : search
  const maskedParts = raw.split('&').map((pair) => {
    if (!pair) {
      return pair
    }
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1) {
      return pair
    }
    const rawKey = pair.slice(0, eqIdx)
    const rawVal = pair.slice(eqIdx + 1)
    let decodedKey = rawKey
    try {
      decodedKey = decodeURIComponent(rawKey)
    } catch {
      // 保留原始 key
    }
    if (SENSITIVE_QUERY_PARAM_PATTERN.test(decodedKey.trim())) {
      return `${rawKey}=${rawVal ? REDACTED : ''}`
    }
    return pair
  })
  return `?${maskedParts.join('&')}`
}

const maskHashString = (hash) => {
  if (!hash || hash === '#' || !hash.includes('=')) {
    return hash
  }
  return `#${maskQueryString(hash.slice(1)).slice(1)}`
}

const maskSingleUrl = (rawUrl) => {
  try {
    const parsed = new URL(rawUrl)
    let authPart = ''
    if (parsed.password) {
      authPart = `${parsed.username}:${REDACTED}@`
    } else if (parsed.username) {
      authPart = `${REDACTED}@`
    }
    const rawHasSlashAfterHost = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+\//.test(rawUrl)
    const maskedPath = maskUrlPathname(parsed.hostname, parsed.pathname)
    const finalPath = maskedPath === '/' && !rawHasSlashAfterHost ? '' : maskedPath
    const maskedSearch = maskQueryString(parsed.search)
    const maskedHash = maskHashString(parsed.hash)
    return `${parsed.protocol}//${authPart}${parsed.host}${finalPath}${maskedSearch}${maskedHash}`
  } catch {
    return rawUrl
      .replace(/:\/\/([^:/@\s]+):([^@\s]+)@/, `://$1:${REDACTED}@`)
      .replace(/:\/\/([^:/@\s]+)@/, `://${REDACTED}@`)
      .replace(
        /([?&#](?:key|token|secret|sign|signature|access_token|auth|password|pass|api_key|device_key|bot_token)=)([^&#\s]+)/gi,
        `$1${REDACTED}`,
      )
      .replace(/\/bot\d+:[A-Za-z0-9_-]+/gi, `/bot${REDACTED}`)
  }
}

export const maskUrlCredentials = (rawUrl) => {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('://')) {
    return rawUrl
  }
  const trimmed = rawUrl.trim()
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/.test(trimmed) && trimmed === rawUrl) {
    return maskSingleUrl(rawUrl)
  }
  return rawUrl.replace(EMBEDDED_URL_PATTERN, (matched) => maskSingleUrl(matched))
}

const sanitizeDeep = (value, depth = 0) => {
  if (value === null || value === undefined || depth > 8) {
    return value
  }
  if (typeof value === 'string') {
    return maskUrlCredentials(value)
  }
  if (typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeep(item, depth + 1))
  }
  const output = {}
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveField(k)) {
      output[k] = v ? REDACTED : ''
    } else if (k === 'proxy' && typeof v === 'string' && v.trim().startsWith('{')) {
      try {
        output[k] = JSON.stringify(sanitizeDeep(JSON.parse(v), depth + 1))
      } catch {
        output[k] = maskUrlCredentials(v)
      }
    } else {
      output[k] = sanitizeDeep(v, depth + 1)
    }
  }
  return output
}

const maskQuotaCardCode = (code) => {
  const str = String(code || '')
  if (str.length <= 8) {
    return REDACTED
  }
  return `${str.slice(0, 4)}****${str.slice(-4)}`
}

const sanitizePaymentProvider = (provider) => {
  const next = sanitizeDeep(provider)
  if (next && Object.hasOwn(next, 'config')) {
    next.config = REDACTED
  }
  return next
}

const sanitizePaymentOrder = (order) => {
  const next = { ...order }
  delete next.providerConfigSnapshot
  if (next.payUrl) {
    next.payUrl = REDACTED
  }
  return sanitizeDeep(next)
}

const sanitizeWebhookConfig = (webhookConfig) => {
  if (!webhookConfig || typeof webhookConfig !== 'object') {
    return webhookConfig
  }
  const next = sanitizeDeep(webhookConfig)
  if (Array.isArray(next.platforms)) {
    next.platforms = next.platforms.map((platform) => {
      const sanitizedPlatform = sanitizeDeep(platform)
      if (sanitizedPlatform && typeof sanitizedPlatform === 'object') {
        if (sanitizedPlatform.url) {
          sanitizedPlatform.url = REDACTED
        }
        if (sanitizedPlatform.webhookUrl) {
          sanitizedPlatform.webhookUrl = REDACTED
        }
        if (sanitizedPlatform.headers) {
          sanitizedPlatform.headers = REDACTED
        }
        if (sanitizedPlatform.pass) {
          sanitizedPlatform.pass = REDACTED
        }
        if (sanitizedPlatform.deviceKey) {
          sanitizedPlatform.deviceKey = REDACTED
        }
        if (sanitizedPlatform.botToken) {
          sanitizedPlatform.botToken = REDACTED
        }
        if (sanitizedPlatform.secret) {
          sanitizedPlatform.secret = REDACTED
        }
        if (sanitizedPlatform.serverUrl) {
          sanitizedPlatform.serverUrl = maskUrlCredentials(sanitizedPlatform.serverUrl)
        }
        if (sanitizedPlatform.proxyUrl) {
          sanitizedPlatform.proxyUrl = maskUrlCredentials(sanitizedPlatform.proxyUrl)
        }
        if (sanitizedPlatform.apiBaseUrl) {
          sanitizedPlatform.apiBaseUrl = maskUrlCredentials(sanitizedPlatform.apiBaseUrl)
        }
      }
      return sanitizedPlatform
    })
  }
  return next
}

const BALANCE_LEDGER_SUBKEYS = new Set(['credit', 'refunded', 'baseline', 'applied', 'reversed', 'tx', 'operations'])
const BALANCE_LEDGER_KEY_PATTERN = /^payment:balance:(?:credit|refunded|baseline|applied|reversed|tx|operations):(.+)$/
const BALANCE_PIPELINE_CHUNK = 50

const extractPrepaidLedgerKeyId = (redisKey) => {
  const match = BALANCE_LEDGER_KEY_PATTERN.exec(redisKey)
  if (match && match[1]) {
    return match[1]
  }
  if (redisKey.startsWith('payment:balance:')) {
    const rest = redisKey.slice('payment:balance:'.length)
    if (rest && !rest.includes(':') && !BALANCE_LEDGER_SUBKEYS.has(rest)) {
      return rest
    }
  }
  return ''
}

const scanPrepaidLedgerKeyIds = async (client, rawApiKeys = []) => {
  const keyIdSet = new Set()
  const balanceKeys = await scanKeys(client, 'payment:balance:*')
  for (const key of balanceKeys) {
    const keyId = extractPrepaidLedgerKeyId(key)
    if (keyId) {
      keyIdSet.add(keyId)
    }
  }
  for (const apiKey of rawApiKeys || []) {
    if (apiKey && apiKey.id) {
      keyIdSet.add(apiKey.id)
    }
  }
  return [...keyIdSet].sort()
}

const readPaymentBalanceLedgers = async (client, keyIds, isSanitized) => {
  const ledgers = []
  for (let i = 0; i < keyIds.length; i += BALANCE_PIPELINE_CHUNK) {
    const chunk = keyIds.slice(i, i + BALANCE_PIPELINE_CHUNK)
    const pipe = client.pipeline()
    for (const keyId of chunk) {
      pipe.get(RedisKeys.payment.balanceCredit(keyId))
      pipe.get(RedisKeys.payment.balanceRefunded(keyId))
      pipe.get(RedisKeys.payment.balanceBaseline(keyId))
      pipe.smembers(RedisKeys.payment.balanceApplied(keyId))
      pipe.hgetall(RedisKeys.payment.balanceReversed(keyId))
      pipe.lrange(RedisKeys.payment.balanceTx(keyId), 0, -1)
      pipe.get(RedisKeys.usage.costTotal(keyId))
      pipe.hgetall(RedisKeys.payment.balanceOperations(keyId))
    }
    const rows = checkedRedisResults(await pipe.exec(), '读取资金账本')
    for (let j = 0; j < chunk.length; j++) {
      const keyId = chunk[j]
      const base = j * 8
      const [errCredit, credit] = rows[base] || []
      const [errRefunded, refunded] = rows[base + 1] || []
      const [errBaseline, baseline] = rows[base + 2] || []
      const [errApplied, applied] = rows[base + 3] || []
      const [errReversed, reversed] = rows[base + 4] || []
      const [errTx, txRaw] = rows[base + 5] || []
      const [errUsage, usageCostTotal] = rows[base + 6] || []
      const [, operations] = rows[base + 7]

      const parsedTx = (!errTx && Array.isArray(txRaw) ? txRaw : []).map((line) => {
        const parsed = parseJsonOrRaw(line)
        return isSanitized ? sanitizeDeep(parsed) : parsed
      })

      ledgers.push({
        keyId,
        credit: !errCredit && credit !== undefined ? credit : null,
        refunded: !errRefunded && refunded !== undefined ? refunded : null,
        baseline: !errBaseline && baseline !== undefined ? baseline : null,
        applied: !errApplied && Array.isArray(applied) ? applied : [],
        reversed: !errReversed && reversed && typeof reversed === 'object' ? reversed : {},
        tx: parsedTx,
        usageCostTotal: !errUsage && usageCostTotal !== undefined ? usageCostTotal : null,
        operations: isSanitized ? sanitizeDeep(operations) : operations,
      })
    }
  }
  return ledgers
}

const scanKeys = async (client, pattern, matcher = null) => {
  const seen = new Set()
  const matched = []
  let cursor = '0'
  do {
    const [nextCursor, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT)
    cursor = nextCursor
    if (Array.isArray(batch)) {
      for (const key of batch) {
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        if (!matcher || matcher(key)) {
          matched.push(key)
        }
      }
    }
  } while (cursor !== '0')
  return matched
}

const isApiKeyMainHashKey = (key) => {
  if (API_KEY_EXCLUDE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false
  }
  return key.split(':').length === 2
}

const scanAccountEntries = async (client, platformSpec) => {
  const entries = []
  const keys = await scanKeys(client, platformSpec.pattern, (key) => {
    const match = platformSpec.re.exec(key)
    return Boolean(match && match[1] && match[1] !== 'index')
  })
  for (const key of keys) {
    const match = platformSpec.re.exec(key)
    if (match && match[1]) {
      entries.push({ id: match[1], key })
    }
  }
  return entries
}

const batchReadHashes = async (client, entries) => {
  const records = []
  for (let i = 0; i < entries.length; i += PIPELINE_CHUNK) {
    const chunk = entries.slice(i, i + PIPELINE_CHUNK)
    const pipeline = client.pipeline()
    for (const entry of chunk) {
      pipeline.hgetall(entry.key)
    }
    const rows = checkedRedisResults(await pipeline.exec(), '读取备份数据')
    if (!rows) {
      continue
    }
    for (let j = 0; j < chunk.length; j++) {
      const [err, data] = rows[j] || []
      if (err || !data || Object.keys(data).length === 0) {
        throw new Error(`备份对象缺失: ${chunk[j].key}`)
      }
      records.push({ id: chunk[j].id, ...data })
    }
  }
  return records
}

const batchReadJsonStrings = async (client, entries) => {
  const records = []
  for (let i = 0; i < entries.length; i += PIPELINE_CHUNK) {
    const chunk = entries.slice(i, i + PIPELINE_CHUNK)
    const pipeline = client.pipeline()
    for (const entry of chunk) {
      pipeline.get(entry.key)
    }
    const rows = checkedRedisResults(await pipeline.exec(), '读取备份数据')
    if (!rows) {
      continue
    }
    for (let j = 0; j < chunk.length; j++) {
      const [err, raw] = rows[j] || []
      if (err || !raw) {
        throw new Error(`备份对象缺失: ${chunk[j].key}`)
      }
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('账户内容必须是对象')
        }
        records.push({ id: chunk[j].id, ...parsed })
      } catch (error) {
        throw new Error(`备份对象 JSON 损坏: ${chunk[j].key}`, { cause: error })
      }
    }
  }
  return records
}

const parseJsonOrRaw = (raw) => {
  if (raw === null || raw === undefined) {
    return null
  }
  return JSON.parse(raw)
}

const readHashJsonValues = async (client, redisKey) => {
  const rawHash = await client.hgetall(redisKey)
  const items = []
  for (const [id, raw] of Object.entries(rawHash || {})) {
    const parsed = parseJsonOrRaw(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      items.push({ id, ...parsed })
    } else {
      items.push({ id, value: parsed })
    }
  }
  return items
}

const readSystemConfigs = async (client, isSanitized) => {
  const configs = {}
  for (const spec of SYSTEM_CONFIG_SPECS) {
    configs[spec.name] = null
    if (spec.type === 'json') {
      const raw = await client.get(spec.key)
      if (raw !== null && raw !== undefined) {
        let parsed = parseJsonOrRaw(raw)
        if (isSanitized) {
          parsed = spec.name === 'webhookConfig' ? sanitizeWebhookConfig(parsed) : sanitizeDeep(parsed)
        }
        configs[spec.name] = parsed
      }
    } else if (spec.type === 'hash') {
      const hash = await client.hgetall(spec.key)
      if (hash && Object.keys(hash).length > 0) {
        configs[spec.name] = isSanitized ? sanitizeDeep(hash) : hash
      }
    } else if (spec.type === 'hashJson') {
      const hash = await client.hgetall(spec.key)
      if (hash && Object.keys(hash).length > 0) {
        const parsedMap = {}
        for (const [field, raw] of Object.entries(hash)) {
          const parsed = parseJsonOrRaw(raw)
          parsedMap[field] = isSanitized ? sanitizeDeep(parsed) : parsed
        }
        configs[spec.name] = parsedMap
      }
    }
  }
  return configs
}

export const getBackupSummary = async () => {
  const client = redis.getClientSafe()

  const apiKeyKeys = await scanKeys(client, RedisKeys.apiKey.allPattern, isApiKeyMainHashKey)

  const accountsByPlatform = {}
  let accounts = 0
  for (const spec of ACCOUNT_PLATFORMS) {
    const entries = await scanAccountEntries(client, spec)
    accountsByPlatform[spec.key] = entries.length
    accounts += entries.length
  }

  const [
    accountGroups,
    proxyConfigs,
    proxyGroups,
    quotaCards,
    redemptions,
    paymentOrders,
    paymentPlans,
    paymentProviders,
    changeHistoryCount,
    prepaidLedgerIds,
  ] = await Promise.all([
    client.scard(RedisKeys.accountGroup.groups),
    client.hlen(RedisKeys.proxy.configs),
    client.hlen(RedisKeys.proxy.groups),
    client.scard(RedisKeys.quotaCard.all),
    client.scard(RedisKeys.redemption.all),
    client.zcard(RedisKeys.payment.orderIdxCreated),
    client.scard(RedisKeys.payment.plansAll),
    client.scard(RedisKeys.payment.providersAll),
    client.zcard(RedisKeys.apiKey.changeHistoryIndex),
    scanPrepaidLedgerKeyIds(
      client,
      apiKeyKeys.map((key) => ({ id: key.slice(RedisKeys.apiKey.idPrefix.length) })),
    ),
  ])

  const cfgPipe = client.pipeline()
  for (const spec of SYSTEM_CONFIG_SPECS) {
    cfgPipe.exists(spec.key)
  }
  const cfgRows = checkedRedisResults(await cfgPipe.exec(), '读取备份配置')
  let systemConfigs = 0
  for (const row of cfgRows) {
    const [err, exists] = row || []
    if (!err && Number(exists) === 1) {
      systemConfigs += 1
    }
  }

  return {
    apiKeys: apiKeyKeys.length,
    users: (await collectUserBackupIds(client)).length,
    accounts,
    accountsByPlatform,
    accountGroups,
    proxyConfigs,
    proxyGroups,
    quotaCards,
    redemptions,
    paymentOrders,
    paymentPlans,
    paymentProviders,
    prepaidLedgers: prepaidLedgerIds.length,
    changeHistoryCount,
    systemConfigs,
    generatedAt: new Date().toISOString(),
  }
}

const buildBackupArchiveData = async ({ mode = 'sanitized', operator = 'admin', ip = '' }, client) => {
  const normalizedMode = String(mode || 'sanitized')
    .trim()
    .toLowerCase()
  if (normalizedMode !== 'sanitized' && normalizedMode !== 'full') {
    throw badRequest('备份模式仅支持 sanitized 或 full')
  }
  const isSanitized = normalizedMode === 'sanitized'

  // 导出前写入全站操作审计记录
  await recordAdminAudit({
    module: 'system',
    action: 'backup_export',
    method: 'POST',
    path: '/admin/system/backup/export',
    targetId: normalizedMode,
    targetName: normalizedMode === 'full' ? '完整数据备份' : '脱敏数据备份',
    operator,
    ip,
    statusCode: 200,
    summary: normalizedMode === 'full' ? '导出完整数据备份（密码确认）' : '导出脱敏数据备份',
    detail: { mode: normalizedMode },
  })

  // 1. API Keys
  const apiKeyKeys = await scanKeys(client, RedisKeys.apiKey.allPattern, isApiKeyMainHashKey)
  const rawApiKeys = await batchReadHashes(
    client,
    apiKeyKeys.map((key) => ({ id: key.slice(RedisKeys.apiKey.idPrefix.length), key })),
  )
  const apiKeys = isSanitized ? rawApiKeys.map((item) => sanitizeDeep(item)) : rawApiKeys
  const rawUsers = await readUserBackup(client, rawApiKeys.map((key) => key.userId).filter(Boolean))
  const users = isSanitized ? rawUsers.map((user) => sanitizeDeep(user)) : rawUsers

  // 2. 各平台账户
  const accounts = {}
  let totalAccounts = 0
  for (const spec of ACCOUNT_PLATFORMS) {
    const entries = await scanAccountEntries(client, spec)
    const loaded =
      spec.type === 'string' ? await batchReadJsonStrings(client, entries) : await batchReadHashes(client, entries)
    accounts[spec.key] = isSanitized ? loaded.map((item) => sanitizeDeep(item)) : loaded
    totalAccounts += loaded.length
  }

  // 3. 账户分组 + 成员
  const groupIds = await client.smembers(RedisKeys.accountGroup.groups)
  const rawGroups = await batchReadHashes(
    client,
    groupIds.map((id) => ({ id, key: RedisKeys.accountGroup.group(id) })),
  )
  const accountGroups = []
  for (let i = 0; i < rawGroups.length; i += PIPELINE_CHUNK) {
    const chunk = rawGroups.slice(i, i + PIPELINE_CHUNK)
    const pipe = client.pipeline()
    for (const group of chunk) {
      pipe.smembers(RedisKeys.accountGroup.members(group.id))
    }
    const memberRows = checkedRedisResults(await pipe.exec(), '读取分组成员')
    for (let j = 0; j < chunk.length; j++) {
      const [err, members] = memberRows[j] || []
      accountGroups.push({
        ...chunk[j],
        members: !err && Array.isArray(members) ? members : [],
      })
    }
  }

  // 4. 代理节点与分组
  const rawProxyConfigs = await readHashJsonValues(client, RedisKeys.proxy.configs)
  const proxyConfigs = isSanitized ? rawProxyConfigs.map((item) => sanitizeDeep(item)) : rawProxyConfigs

  const rawProxyGroups = await readHashJsonValues(client, RedisKeys.proxy.groups)
  const proxyGroups = []
  for (let i = 0; i < rawProxyGroups.length; i += PIPELINE_CHUNK) {
    const chunk = rawProxyGroups.slice(i, i + PIPELINE_CHUNK)
    const pipe = client.pipeline()
    for (const group of chunk) {
      pipe.smembers(RedisKeys.proxy.groupMembers(group.id))
    }
    const memberRows = checkedRedisResults(await pipe.exec(), '读取分组成员')
    for (let j = 0; j < chunk.length; j++) {
      const [err, members] = memberRows[j] || []
      proxyGroups.push({
        ...chunk[j],
        members: !err && Array.isArray(members) ? members : [],
      })
    }
  }

  // 5. 额度卡与兑换记录
  const quotaCardIds = await client.smembers(RedisKeys.quotaCard.all)
  const rawQuotaCards = await batchReadHashes(
    client,
    quotaCardIds.map((id) => ({ id, key: RedisKeys.quotaCard.byId(id) })),
  )
  const quotaCards = isSanitized
    ? rawQuotaCards.map((card) => ({
        ...sanitizeDeep(card),
        code: card.code ? maskQuotaCardCode(card.code) : '',
      }))
    : rawQuotaCards

  const redemptionIds = await client.smembers(RedisKeys.redemption.all)
  const rawRedemptions = await batchReadHashes(
    client,
    redemptionIds.map((id) => ({ id, key: RedisKeys.redemption.byId(id) })),
  )
  const redemptions = isSanitized ? rawRedemptions.map((item) => sanitizeDeep(item)) : rawRedemptions

  // 6. 支付配置、商品、渠道与订单
  const rawPaymentConfig = await client.get(RedisKeys.payment.config)
  const paymentConfig = rawPaymentConfig
    ? isSanitized
      ? sanitizeDeep(parseJsonOrRaw(rawPaymentConfig))
      : parseJsonOrRaw(rawPaymentConfig)
    : null

  const planIds = await client.smembers(RedisKeys.payment.plansAll)
  const paymentPlans = await batchReadHashes(
    client,
    planIds.map((id) => ({ id, key: RedisKeys.payment.plan(id) })),
  )

  const providerIds = await client.smembers(RedisKeys.payment.providersAll)
  const rawProviders = await batchReadHashes(
    client,
    providerIds.map((id) => ({ id, key: RedisKeys.payment.provider(id) })),
  )
  const paymentProviders = isSanitized ? rawProviders.map(sanitizePaymentProvider) : rawProviders

  const orderIds = await client.zrevrange(RedisKeys.payment.orderIdxCreated, 0, -1)
  const rawOrders = await batchReadHashes(
    client,
    orderIds.map((id) => ({ id, key: RedisKeys.payment.order(id) })),
  )
  const paymentOrders = isSanitized ? rawOrders.map(sanitizePaymentOrder) : rawOrders

  // 7. 预付费资金账本（含 usage:cost:total 用量真相源）
  const prepaidLedgerKeyIds = await scanPrepaidLedgerKeyIds(client, rawApiKeys)
  const paymentBalanceLedger = await readPaymentBalanceLedgers(client, prepaidLedgerKeyIds, isSanitized)

  const accountingIds = new Set(prepaidLedgerKeyIds)
  const accountingKeys = [
    ...(await scanKeys(client, RedisKeys.usage.costPattern)),
    ...(await scanKeys(client, RedisKeys.usage.opusPattern)),
  ].filter((key) => {
    const owner = accountingKeyOwner(key)
    return owner && accountingIds.has(owner) && key !== RedisKeys.usage.costTotal(owner)
  })
  const apiKeyAccounting = []
  for (let offset = 0; offset < accountingKeys.length; offset += PIPELINE_CHUNK) {
    const batch = accountingKeys.slice(offset, offset + PIPELINE_CHUNK)
    const pipe = client.pipeline()
    for (const key of batch) {
      pipe.get(key)
      pipe.pttl(key)
    }
    const rows = checkedRedisResults(await pipe.exec(), '读取周期费用')
    const capturedAt = Date.now()
    batch.forEach((key, index) => {
      const value = rows[index * 2][1]
      const ttl = Number(rows[index * 2 + 1][1])
      if (value !== null && ttl !== -2) {
        apiKeyAccounting.push({
          key,
          keyId: accountingKeyOwner(key),
          value,
          expiresAt: ttl >= 0 ? capturedAt + ttl : null,
        })
      }
    })
  }

  // 8. 全局额度变更流水
  const changeIds = await client.zrevrange(RedisKeys.apiKey.changeHistoryIndex, 0, -1)
  const changeHistory = []
  for (let i = 0; i < changeIds.length; i += PIPELINE_CHUNK) {
    const chunk = changeIds.slice(i, i + PIPELINE_CHUNK)
    const values = await client.hmget(RedisKeys.apiKey.changeHistoryItems, ...chunk)
    for (let offset = 0; offset < chunk.length; offset++) {
      const raw = values?.[offset]
      if (!raw) {
        throw new Error(`备份额度历史缺失: ${chunk[offset]}`)
      }
      const parsed = parseJsonOrRaw(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`备份额度历史损坏: ${chunk[offset]}`)
      }
      changeHistory.push(isSanitized ? sanitizeDeep(parsed) : parsed)
    }
  }

  const changeHistoryRevoked = await client.hgetall(RedisKeys.apiKey.changeHistoryRevoked)
  const changeHistoryRevokeResults = {}
  for (let offset = 0; offset < changeHistory.length; offset += PIPELINE_CHUNK) {
    const batch = changeHistory.slice(offset, offset + PIPELINE_CHUNK)
    const values = await client.mget(...batch.map((entry) => RedisKeys.apiKey.changeHistoryRevokeResult(entry.id)))
    values.forEach((raw, index) => {
      if (raw !== null) {
        const result = /^(pending|done):.+$/.test(raw) ? raw : parseJsonOrRaw(raw)
        changeHistoryRevokeResults[batch[index].id] = isSanitized ? sanitizeDeep(result) : result
      }
    })
  }

  // 9. 系统配置项
  const systemConfigs = await readSystemConfigs(client, isSanitized)

  const exportedAt = new Date().toISOString()
  const timestamp = Date.now()

  const archive = {
    version: '1.3',
    metadata: {
      version: '1.3',
      exportDate: exportedAt,
      timestamp,
      sanitized: isSanitized,
      decrypted: false,
      format: 'admin-web-backup',
      mode: normalizedMode,
      exportedBy: operator,
    },
    exportedAt,
    mode: normalizedMode,
    exportedBy: operator,
    counts: {
      apiKeys: apiKeys.length,
      users: users.length,
      accounts: totalAccounts,
      accountGroups: accountGroups.length,
      proxyConfigs: proxyConfigs.length,
      proxyGroups: proxyGroups.length,
      quotaCards: quotaCards.length,
      redemptions: redemptions.length,
      paymentOrders: paymentOrders.length,
      paymentPlans: paymentPlans.length,
      paymentProviders: paymentProviders.length,
      prepaidLedgers: paymentBalanceLedger.length,
      changeHistoryCount: changeHistory.length,
      systemConfigs: Object.values(systemConfigs).filter((value) => value !== null).length,
    },
    data: {
      apiKeys,
      users,
      claudeAccounts: accounts.claude || [],
      geminiAccounts: accounts.gemini || [],
      accounts,
      accountGroups,
      proxyConfigs,
      proxyGroups,
      quotaCards,
      redemptions,
      paymentConfig,
      paymentPlans,
      paymentProviders,
      paymentOrders,
      paymentBalanceLedger,
      apiKeyAccounting,
      changeHistory,
      changeHistoryRevoked,
      changeHistoryRevokeResults,
      systemConfigs,
    },
  }
  if (!isSanitized) {
    validateWebBackup(archive)
  }
  return archive
}

export const buildBackupArchive = async (options = {}) =>
  withRedisReadSnapshot(
    [
      RedisKeys.apiKey.idx.all,
      RedisKeys.user.index,
      RedisKeys.quotaCard.all,
      RedisKeys.redemption.all,
      RedisKeys.accountGroup.groups,
      RedisKeys.payment.orderIdxCreated,
      RedisKeys.payment.plansAll,
      RedisKeys.payment.providersAll,
      ...ACCOUNT_PLATFORMS.map((spec) => RedisKeys.accounts[`${spec.key}Index`]),
    ],
    (client) => buildBackupArchiveData(options, client),
  )
