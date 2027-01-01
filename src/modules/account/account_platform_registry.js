import { RedisKeys } from '../../infra/redis_key.js'
import { logger } from '../../common/logger.js'

export const OAUTH_PROVIDER_GEMINI_CLI = 'gemini-cli'
export const OAUTH_PROVIDER_ANTIGRAVITY = 'antigravity'

// 全平台账户渠道统一注册表：单一权威源（显示名、Redis Key 构造器、按平台查找账户）
export const ACCOUNT_TYPE_NAMES = {
  claude: 'Claude官方',
  'claude-official': 'Claude官方',
  'claude-console': 'Claude Console',
  ccr: 'Claude Console Relay',
  openai: 'OpenAI',
  'openai-responses': 'OpenAI Responses',
  gemini: 'Gemini',
  'gemini-api': 'Gemini API',
  'gemini-antigravity': 'Gemini Antigravity',
  'azure-openai': 'Azure OpenAI',
  azure_openai: 'Azure OpenAI',
  droid: 'Droid',
  grok: 'Grok',
  bedrock: 'AWS Bedrock',
  unknown: '未知渠道',
}

export const getAccountTypeName = (accountType) =>
  ACCOUNT_TYPE_NAMES[accountType] || ACCOUNT_TYPE_NAMES.unknown

// Hash 存储（client.hget / hgetall）的账号类型 -> Redis Key 构造器
export const ACCOUNT_REDIS_KEY_BUILDERS = {
  'claude-official': RedisKeys.accounts.claude,
  'claude-oauth': RedisKeys.accounts.claude,
  claude: RedisKeys.accounts.claude,
  'claude-console': RedisKeys.accounts.claudeConsole,
  ccr: RedisKeys.accounts.ccr,
  openai: RedisKeys.accounts.openai,
  'openai-responses': RedisKeys.accounts.openaiResponses,
  gemini: RedisKeys.accounts.gemini,
  'gemini-api': RedisKeys.accounts.geminiApi,
  'gemini-antigravity': RedisKeys.accounts.gemini,
  'azure-openai': RedisKeys.accounts.azureOpenai,
  azure_openai: RedisKeys.accounts.azureOpenai,
  droid: RedisKeys.accounts.droid,
  grok: RedisKeys.accounts.grok,
}

// JSON 字符串存储（client.get + JSON.parse）的账号类型 -> Redis Key 构造器
export const JSON_ACCOUNT_REDIS_KEY_BUILDERS = {
  bedrock: RedisKeys.accounts.bedrock,
}

export const getAccountRedisKey = (accountType, accountId) => {
  const jsonBuilder = JSON_ACCOUNT_REDIS_KEY_BUILDERS[accountType]
  if (jsonBuilder) {
    return { key: jsonBuilder(accountId), storage: 'json' }
  }
  const hashBuilder = ACCOUNT_REDIS_KEY_BUILDERS[accountType]
  if (hashBuilder) {
    return { key: hashBuilder(accountId), storage: 'hash' }
  }
  return null
}

// Bedrock / Azure 部分查询返回 { success, data } 包装，其余服务返回裸对象
export const unwrapAccountResult = (account) => {
  if (account && typeof account === 'object' && 'success' in account) {
    return account.success ? account.data : null
  }
  return account || null
}

// 懒加载全平台账户服务映射：避免静态引入在仅需常量/Key 的模块与单测中产生循环依赖或额外副作用
let _serviceMapPromise = null
export const getAccountPlatformServices = async () => {
  if (!_serviceMapPromise) {
    _serviceMapPromise = Promise.all([
      import('./account_claude_service.js'),
      import('./account_claude_console_service.js'),
      import('./account_ccr_service.js'),
      import('./account_gemini_service.js'),
      import('./account_gemini_api_service.js'),
      import('./account_openai_service.js'),
      import('./account_openai_responses_service.js'),
      import('./account_azure_openai_service.js'),
      import('./account_droid_service.js'),
      import('./account_bedrock_service.js'),
      import('./account_grok_service.js'),
    ])
      .then(
        ([
          { claudeAccountService },
          { claudeConsoleAccountService },
          { ccrAccountService },
          geminiAccountService,
          { geminiApiAccountService },
          openaiAccountService,
          { openaiResponsesAccountService },
          azureOpenaiAccountService,
          { droidAccountService },
          { bedrockAccountService },
          { grokAccountService },
        ]) => ({
          claude: claudeAccountService,
          'claude-official': claudeAccountService,
          'claude-console': claudeConsoleAccountService,
          ccr: ccrAccountService,
          gemini: geminiAccountService,
          'gemini-api': geminiApiAccountService,
          'gemini-antigravity': geminiAccountService,
          openai: openaiAccountService,
          'openai-responses': openaiResponsesAccountService,
          'azure-openai': azureOpenaiAccountService,
          azure_openai: azureOpenaiAccountService,
          droid: droidAccountService,
          bedrock: bedrockAccountService,
          grok: grokAccountService,
        }),
      )
      .catch((error) => {
        _serviceMapPromise = null
        throw error
      })
  }
  return _serviceMapPromise
}

// 规范遍历顺序（不含别名，避免同一服务重复查询）
const CANONICAL_PLATFORM_ORDER = [
  'claude',
  'claude-console',
  'ccr',
  'openai',
  'openai-responses',
  'gemini',
  'gemini-api',
  'azure-openai',
  'droid',
  'bedrock',
  'grok',
]

export const resolveAccountByPlatform = async (accountId, platform = null) => {
  if (!accountId) {
    return null
  }
  const serviceMap = await getAccountPlatformServices()
  const triedServices = new Set()

  if (platform && serviceMap[platform]) {
    const preferred = serviceMap[platform]
    triedServices.add(preferred)
    if (typeof preferred.getAccount === 'function') {
      try {
        const account = unwrapAccountResult(await preferred.getAccount(accountId))
        if (account) {
          return { ...account, platform }
        }
      } catch (error) {
        logger.debug(`Failed to get account ${accountId} from ${platform}: ${error.message}`)
      }
    }
  }

  for (const platformName of CANONICAL_PLATFORM_ORDER) {
    const service = serviceMap[platformName]
    if (!service || triedServices.has(service) || typeof service.getAccount !== 'function') {
      continue
    }
    triedServices.add(service)
    try {
      const account = unwrapAccountResult(await service.getAccount(accountId))
      if (account) {
        return { ...account, platform: platformName }
      }
    } catch (error) {
      logger.debug(`Failed to get account ${accountId} from ${platformName}: ${error.message}`)
    }
  }

  return null
}
