import { normalizeAccountModelRange } from './account_model_policy.js'
import { isSubscriptionExpired, isRateLimited } from './account_status_helper.js'
import { parseStoredAccountModels } from '../../common/compat_account_models.js'
import { redis as redisClient } from '../../infra/redis.js'
import crypto from 'node:crypto'
import https from 'node:https'
import { logger } from '../../common/logger.js'
import { OAuth2Client } from 'google-auth-library'
import { maskToken } from '../../common/token_mask.js'
import { ProxyHelper } from '../proxy/proxy_helper.js'
import * as upstreamErrorHelper from '../relay/relay_upstream_error_helper.js'
import { tokenRefreshService } from './account_token_refresh_service.js'
import { createEncryptor } from '../../common/account_crypto_vault.js'
import * as antigravityClient from '../relay/relay_antigravity_client.js'
import { RedisKeys } from '../../infra/redis_key.js'
import { webhookNotifier } from '../webhook/webhook_notifier.js'
import axios from 'axios'
import * as tokenRefreshLogger from '../../common/token_refresh_logger.js'
import {
  getAntigravityModelAlias,
  getAntigravityModelMetadata,
  normalizeAntigravityModelInput,
} from '../relay/relay_antigravity_model.js'
import { env, hasEnv } from '../../../config/env.js'
import { OAUTH_PROVIDER_GEMINI_CLI, OAUTH_PROVIDER_ANTIGRAVITY } from './account_platform_registry.js'
// Gemini OAuth 配置 - 支持 Gemini CLI、Antigravity 消费版与 Unified OAuth 客户端
export { OAUTH_PROVIDER_GEMINI_CLI, OAUTH_PROVIDER_ANTIGRAVITY }
const ANTIGRAVITY_AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode'
const GOOGLE_OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'

const GEMINI_CLI_SCOPES = ['https://www.googleapis.com/auth/cloud-platform']
const ANTIGRAVITY_BASE_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]
const ANTIGRAVITY_UNIFIED_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  ANTIGRAVITY_AICODE_SCOPE,
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]

// 对齐 CLIProxyAPI internal/auth/antigravity/oauth_grant.go：Google OAuth 8 种 scope 拒签错误码
const UNIFIED_OAUTH_SCOPE_REFUSAL_CODES = new Set([
  'org_internal',
  'access_denied',
  'invalid_scope',
  'policy_enforced',
  'restricted_client',
  'access_not_configured',
  'admin_policy_enforced',
  'insufficient_scope_authorize',
])

const isUnifiedAntigravityAccount = (accountMeta) => {
  if (!accountMeta || typeof accountMeta !== 'object') {
    return false
  }
  if (typeof accountMeta.oauthClient === 'string') {
    const client = accountMeta.oauthClient.trim().toLowerCase()
    if (client === 'unified' || client === 'enterprise' || client === 'gcp') {
      return true
    }
    if (client === 'consumer' || client === 'legacy') {
      return false
    }
  }
  if (accountMeta.unified === true || accountMeta.unified === 'true') {
    return true
  }
  return typeof accountMeta.accountTrack === 'string' && accountMeta.accountTrack.trim().length > 0
}

export const resolveAntigravityAccountTrack = (accountMeta) => {
  if (!isUnifiedAntigravityAccount(accountMeta)) {
    return null
  }
  if (typeof accountMeta.accountTrack === 'string') {
    const normalized = accountMeta.accountTrack.trim().toLowerCase()
    if (normalized === 'business' || normalized === 'consumer') {
      return normalized
    }
  }
  return 'consumer'
}

export const isUnifiedOAuthScopeRefusal = (status, body) => {
  if (status !== 400 && status !== 403) {
    return false
  }
  let parsed = body
  if (Buffer.isBuffer(parsed)) {
    parsed = parsed.toString('utf8')
  }
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return false
    }
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.error !== 'string') {
    return false
  }
  return UNIFIED_OAUTH_SCOPE_REFUSAL_CODES.has(parsed.error.trim().toLowerCase())
}

export const normalizeOauthProvider = (oauthProvider) => {
  if (!oauthProvider) {
    return OAUTH_PROVIDER_GEMINI_CLI
  }
  return oauthProvider === OAUTH_PROVIDER_ANTIGRAVITY ? OAUTH_PROVIDER_ANTIGRAVITY : OAUTH_PROVIDER_GEMINI_CLI
}

// OAuth clientId/clientSecret 只从环境变量读取，禁止硬编码
// requireCredentials=true：授权/换 token/刷新 等真 OAuth 路径必须有完整 env
// requireCredentials=false：允许双空（无凭证直转发）；半套 env 一律 fail-fast，禁止静默降级
const getOauthProviderConfig = (oauthProvider, { requireCredentials = true, accountMeta = null } = {}) => {
  const normalized = normalizeOauthProvider(oauthProvider)

  if (normalized === OAUTH_PROVIDER_ANTIGRAVITY && isUnifiedAntigravityAccount(accountMeta)) {
    const unifiedClientId = env.ANTIGRAVITY_UNIFIED_OAUTH_CLIENT_ID
    const unifiedClientSecret = env.ANTIGRAVITY_UNIFIED_OAUTH_CLIENT_SECRET
    const hasUnifiedId = Boolean(unifiedClientId)
    const hasUnifiedSecret = Boolean(unifiedClientSecret)
    if (hasUnifiedId !== hasUnifiedSecret) {
      throw new Error(
        'ANTIGRAVITY_UNIFIED_OAUTH_CLIENT_ID / ANTIGRAVITY_UNIFIED_OAUTH_CLIENT_SECRET 必须成对配置，当前只配置了其中一个',
      )
    }
    if (requireCredentials && !hasUnifiedId) {
      throw new Error('未配置 Antigravity Unified OAuth 客户端凭据')
    }
    return {
      clientId: unifiedClientId,
      clientSecret: unifiedClientSecret,
      scopes: ANTIGRAVITY_UNIFIED_SCOPES,
      isUnified: true,
    }
  }

  const config =
    normalized === OAUTH_PROVIDER_ANTIGRAVITY
      ? {
          clientId: env.ANTIGRAVITY_OAUTH_CLIENT_ID,
          clientSecret: env.ANTIGRAVITY_OAUTH_CLIENT_SECRET,
          scopes: ANTIGRAVITY_BASE_SCOPES,
          isUnified: false,
        }
      : {
          clientId: env.GEMINI_OAUTH_CLIENT_ID,
          clientSecret: env.GEMINI_OAUTH_CLIENT_SECRET,
          scopes: GEMINI_CLI_SCOPES,
          isUnified: false,
        }

  const hasClientId = !!config.clientId
  const hasClientSecret = !!config.clientSecret
  const envPrefix = normalized === OAUTH_PROVIDER_ANTIGRAVITY ? 'ANTIGRAVITY_OAUTH' : 'GEMINI_OAUTH'

  // 半套配置（只配了 ID 或只配了 SECRET）一律报错，避免被当成“无凭证”静默降级
  if (hasClientId !== hasClientSecret) {
    throw new Error(`${envPrefix}_CLIENT_ID / ${envPrefix}_CLIENT_SECRET 必须成对配置，当前只配置了其中一个`)
  }

  if (requireCredentials && (!hasClientId || !hasClientSecret)) {
    throw new Error(`${envPrefix}_CLIENT_ID / ${envPrefix}_CLIENT_SECRET 未配置，无法进行 Gemini OAuth`)
  }
  return config
}

// TCP Keep-Alive Agent 配置
// 解决长时间流式请求中 NAT/防火墙空闲超时导致的连接中断问题
const keepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000, // 每30秒发送一次 keep-alive 探测
  timeout: 120000, // 120秒连接超时
  maxSockets: 4096, // 最大并发连接数
  maxFreeSockets: 256, // 保持的空闲连接数
})

logger.info('Gemini HTTPS Agent initialized with TCP Keep-Alive support')

// 使用 commonHelper 的加密器
export const encryptor = createEncryptor('gemini-account-salt')
const { encrypt, decrypt } = encryptor

export const fetchAvailableModelsAntigravity = async (
  accessToken,
  proxyConfig = null,
  refreshToken = null,
  accountMeta = null,
) => {
  try {
    let effectiveToken = accessToken
    if (refreshToken) {
      try {
        const client = await getOauthClient(
          accessToken,
          refreshToken,
          proxyConfig,
          OAUTH_PROVIDER_ANTIGRAVITY,
          accountMeta,
        )
        if (client && client.getAccessToken) {
          const latest = await client.getAccessToken()
          if (latest?.token) {
            effectiveToken = latest.token
          }
        }
      } catch (error) {
        logger.warn('Failed to refresh Antigravity access token for models list:', {
          message: error.message,
        })
      }
    }

    const data = await antigravityClient.fetchAvailableModels({
      accessToken: effectiveToken,
      proxyConfig,
      accountTrack: resolveAntigravityAccountTrack(accountMeta),
    })
    const modelsDict = data?.models
    const created = Math.floor(Date.now() / 1000)

    const models = []
    const seen = new Set()
    const pushModel = (modelId) => {
      if (!modelId || seen.has(modelId)) {
        return
      }
      seen.add(modelId)
      const metadata = getAntigravityModelMetadata(modelId)
      const entry = {
        id: modelId,
        object: 'model',
        created,
        owned_by: 'antigravity',
      }
      if (metadata?.name) {
        entry.name = metadata.name
      }
      if (metadata?.maxCompletionTokens) {
        entry.max_completion_tokens = metadata.maxCompletionTokens
      }
      if (metadata?.thinking) {
        entry.thinking = metadata.thinking
      }
      models.push(entry)
    }

    if (modelsDict && typeof modelsDict === 'object') {
      for (const modelId of Object.keys(modelsDict)) {
        const normalized = normalizeAntigravityModelInput(modelId)
        const alias = getAntigravityModelAlias(normalized)
        if (!alias) {
          continue
        }
        pushModel(alias)

        if (alias.endsWith('-thinking')) {
          pushModel(alias.replace(/-thinking$/, ''))
        }

        if (alias.startsWith('gemini-claude-')) {
          pushModel(alias.replace(/^gemini-/, ''))
        }
      }
    }

    return models
  } catch (error) {
    logger.error('Failed to fetch Antigravity models:', error.response?.data || error.message)
    return [
      {
        id: 'gemini-2.5-flash',
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'antigravity',
      },
    ]
  }
}

export const countTokensAntigravity = async (client, contents, model, proxyConfig = null, accountTrack = null) => {
  const { token } = await client.getAccessToken()
  const response = await antigravityClient.countTokens({
    accessToken: token,
    proxyConfig,
    contents,
    model,
    accountTrack,
  })
  return response
}

// 解密缓存清理已由共享 account_crypto_vault 统一调度

// 创建 OAuth2 客户端（支持代理配置）
// requireCredentials：授权/换 token/刷新 必须 true；持有现成 access_token 的转发可为 false
const createOAuth2Client = (
  redirectUri = null,
  proxyConfig = null,
  oauthProvider = null,
  { requireCredentials = true, accountMeta = null } = {},
) => {
  // 如果没有提供 redirectUri，使用默认值
  const uri = redirectUri || 'http://localhost:45462'
  const oauthConfig = getOauthProviderConfig(oauthProvider, { requireCredentials, accountMeta })

  // 准备客户端选项
  const clientOptions = {
    clientId: oauthConfig.clientId,
    clientSecret: oauthConfig.clientSecret,
    redirectUri: uri,
  }

  // 如果有代理配置，设置 transporterOptions
  if (proxyConfig) {
    const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
    if (proxyAgent) {
      // 通过 transporterOptions 传递代理配置给底层的 Gaxios
      clientOptions.transporterOptions = {
        agent: proxyAgent,
        httpsAgent: proxyAgent,
      }
      logger.debug('Created OAuth2Client with proxy configuration')
    }
  }

  return new OAuth2Client(clientOptions)
}

// 生成授权 URL (支持 PKCE 和代理；支持 Antigravity Unified OAuth 双客户端)
export const generateAuthUrl = async (
  state = null,
  redirectUri = null,
  proxyConfig = null,
  oauthProvider = null,
  accountMeta = null,
) => {
  // 使用新的 redirect URI
  const finalRedirectUri = redirectUri || 'https://codeassist.google.com/authcode'
  const normalizedProvider = normalizeOauthProvider(oauthProvider)
  const oauthConfig = getOauthProviderConfig(normalizedProvider, { accountMeta })
  const oAuth2Client = createOAuth2Client(finalRedirectUri, proxyConfig, normalizedProvider, { accountMeta })

  if (proxyConfig) {
    logger.info(`Using proxy for Gemini auth URL generation: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    logger.debug('No proxy configured for Gemini auth URL generation')
  }

  // 生成 PKCE code verifier
  const codeVerifier = await oAuth2Client.generateCodeVerifierAsync()
  const stateValue = state || crypto.randomBytes(32).toString('hex')

  const authUrl = oAuth2Client.generateAuthUrl({
    redirect_uri: finalRedirectUri,
    access_type: 'offline',
    scope: oauthConfig.scopes,
    code_challenge_method: 'S256',
    code_challenge: codeVerifier.codeChallenge,
    state: stateValue,
    prompt: 'select_account',
  })

  return {
    authUrl,
    state: stateValue,
    codeVerifier: codeVerifier.codeVerifier,
    redirectUri: finalRedirectUri,
    oauthProvider: normalizedProvider,
  }
}

// 交换授权码获取 tokens (支持 PKCE 和代理；支持 Antigravity Unified OAuth 双客户端)
export const exchangeCodeForTokens = async (
  code,
  redirectUri = null,
  codeVerifier = null,
  proxyConfig = null,
  oauthProvider = null,
  accountMeta = null,
) => {
  try {
    const normalizedProvider = normalizeOauthProvider(oauthProvider)
    const oauthConfig = getOauthProviderConfig(normalizedProvider, { accountMeta })
    // 创建带代理配置的 OAuth2Client
    const oAuth2Client = createOAuth2Client(redirectUri, proxyConfig, normalizedProvider, { accountMeta })

    if (proxyConfig) {
      logger.info(`Using proxy for Gemini token exchange: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
    } else {
      logger.debug('No proxy configured for Gemini token exchange')
    }

    const tokenParams = {
      code,
      redirect_uri: redirectUri,
    }

    // 如果提供了 codeVerifier，添加到参数中
    if (codeVerifier) {
      tokenParams.codeVerifier = codeVerifier
    }

    const { tokens } = await oAuth2Client.getToken(tokenParams)

    // 转换为兼容格式
    return {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      scope: tokens.scope || oauthConfig.scopes.join(' '),
      token_type: tokens.token_type || 'Bearer',
      expiry_date: tokens.expiry_date || Date.now() + tokens.expires_in * 1000,
    }
  } catch (error) {
    logger.error('Error exchanging code for tokens:', error)
    throw new Error('Failed to exchange authorization code', { cause: error })
  }
}

const postUnifiedOAuthRefresh = async ({ refreshToken, clientId, clientSecret, scopes, proxyConfig }) => {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    scope: scopes.join(' '),
  })
  const axiosConfig = {
    url: GOOGLE_OAUTH_TOKEN_ENDPOINT,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    data: form.toString(),
    timeout: 30000,
    maxRedirects: 0,
  }
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  if (proxyAgent) {
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
  }
  const response = await axios(axiosConfig)
  const { data: payload } = response
  if (!payload || !payload.access_token) {
    throw new Error('No access token returned from unified refresh')
  }
  const expiresIn = Number(payload.expires_in)
  return {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token || refreshToken,
    scope: payload.scope || scopes.join(' '),
    token_type: payload.token_type || 'Bearer',
    expiry_date: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Date.now() + 3600000,
  }
}

// 刷新访问令牌（Unified 账号支持 6-scope 刷新及 8 种拒签错误码自动降级 5-scope 重试）
export const refreshAccessToken = async (
  refreshToken,
  proxyConfig = null,
  oauthProvider = null,
  accountMeta = null,
) => {
  const normalizedProvider = normalizeOauthProvider(oauthProvider)
  const oauthConfig = getOauthProviderConfig(normalizedProvider, { accountMeta })

  if (oauthConfig.isUnified) {
    const alreadyDowngraded =
      accountMeta?.aicodeScopeDowngraded === true ||
      accountMeta?.aicodeScopeDowngraded === 'true' ||
      resolveAntigravityAccountTrack(accountMeta) === 'business'
    const initialScopes = alreadyDowngraded ? ANTIGRAVITY_BASE_SCOPES : ANTIGRAVITY_UNIFIED_SCOPES

    try {
      const refreshed = await postUnifiedOAuthRefresh({
        refreshToken,
        clientId: oauthConfig.clientId,
        clientSecret: oauthConfig.clientSecret,
        scopes: initialScopes,
        proxyConfig,
      })
      logger.info(
        `Successfully refreshed Antigravity unified token. New expiry: ${new Date(refreshed.expiry_date).toISOString()}`,
      )
      return {
        ...refreshed,
        aicodeScopeDowngraded: alreadyDowngraded,
      }
    } catch (error) {
      const status = error?.response?.status
      const body = error?.response?.data
      if (!alreadyDowngraded && isUnifiedOAuthScopeRefusal(status, body)) {
        logger.warn(
          `Antigravity unified token refresh refused 6-scope (status=${status}), retrying with 5-scope without auth/aicode`,
        )
        try {
          const downgraded = await postUnifiedOAuthRefresh({
            refreshToken,
            clientId: oauthConfig.clientId,
            clientSecret: oauthConfig.clientSecret,
            scopes: ANTIGRAVITY_BASE_SCOPES,
            proxyConfig,
          })
          logger.info(
            `Successfully refreshed Antigravity unified token with downgraded 5-scope. New expiry: ${new Date(downgraded.expiry_date).toISOString()}`,
          )
          return {
            ...downgraded,
            aicodeScopeDowngraded: true,
          }
        } catch (retryError) {
          logger.error('Error refreshing Antigravity unified token after 5-scope downgrade:', {
            message: retryError.message,
            code: retryError.code,
            response: retryError.response?.data,
          })
          throw new Error(`Failed to refresh access token: ${retryError.message}`, { cause: retryError })
        }
      }
      logger.error('Error refreshing Antigravity unified access token:', {
        message: error.message,
        code: error.code,
        response: error.response?.data,
        hasProxy: !!proxyConfig,
        proxy: proxyConfig ? ProxyHelper.maskProxyInfo(proxyConfig) : 'No proxy',
      })
      throw new Error(`Failed to refresh access token: ${error.message}`, { cause: error })
    }
  }

  // 创建带代理配置的 OAuth2Client
  const oAuth2Client = createOAuth2Client(null, proxyConfig, normalizedProvider, { accountMeta })

  try {
    // 设置 refresh_token
    oAuth2Client.setCredentials({
      refresh_token: refreshToken,
    })

    if (proxyConfig) {
      logger.info(`Using proxy for Gemini token refresh: ${ProxyHelper.maskProxyInfo(proxyConfig)}`)
    } else {
      logger.debug('No proxy configured for Gemini token refresh')
    }

    // 调用 refreshAccessToken 获取新的 tokens
    const response = await oAuth2Client.refreshAccessToken()
    const { credentials } = response

    // 检查是否成功获取了新的 access_token
    if (!credentials || !credentials.access_token) {
      throw new Error('No access token returned from refresh')
    }

    logger.info(`Successfully refreshed Gemini token. New expiry: ${new Date(credentials.expiry_date).toISOString()}`)

    return {
      access_token: credentials.access_token,
      refresh_token: credentials.refresh_token || refreshToken, // 保留原 refresh_token 如果没有返回新的
      scope: credentials.scope || oauthConfig.scopes.join(' '),
      token_type: credentials.token_type || 'Bearer',
      expiry_date: credentials.expiry_date || Date.now() + 3600000, // 默认1小时过期
    }
  } catch (error) {
    logger.error('Error refreshing access token:', {
      message: error.message,
      code: error.code,
      response: error.response?.data,
      hasProxy: !!proxyConfig,
      proxy: proxyConfig ? ProxyHelper.maskProxyInfo(proxyConfig) : 'No proxy',
    })
    throw new Error(`Failed to refresh access token: ${error.message}`, { cause: error })
  }
}

// 创建 Gemini 账户
export const createAccount = async (accountData) => {
  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  const oauthProvider = normalizeOauthProvider(accountData.oauthProvider)
  // 创建/导入只需要 scopes，不强制 OAuth 凭证 env
  const oauthConfig = getOauthProviderConfig(oauthProvider, {
    requireCredentials: false,
    accountMeta: accountData,
  })

  // 处理凭证数据
  let geminiOauth = null
  let accessToken = ''
  let refreshToken = ''
  let expiresAt = ''

  if (accountData.geminiOauth || accountData.accessToken) {
    // 如果提供了完整的 OAuth 数据
    if (accountData.geminiOauth) {
      geminiOauth =
        typeof accountData.geminiOauth === 'string' ? accountData.geminiOauth : JSON.stringify(accountData.geminiOauth)

      const oauthData =
        typeof accountData.geminiOauth === 'string' ? JSON.parse(accountData.geminiOauth) : accountData.geminiOauth

      accessToken = oauthData.access_token || ''
      refreshToken = oauthData.refresh_token || ''
      expiresAt = oauthData.expiry_date ? new Date(oauthData.expiry_date).toISOString() : ''
    } else {
      // 如果只提供了 access token
      ;({ accessToken } = accountData)
      refreshToken = accountData.refreshToken || ''

      // 构造完整的 OAuth 数据
      geminiOauth = JSON.stringify({
        access_token: accessToken,
        refresh_token: refreshToken,
        scope: accountData.scope || oauthConfig.scopes.join(' '),
        token_type: accountData.tokenType || 'Bearer',
        expiry_date: accountData.expiryDate || Date.now() + 3600000, // 默认1小时
      })

      expiresAt = new Date(accountData.expiryDate || Date.now() + 3600000).toISOString()
    }
  }

  const account = {
    id,
    platform: 'gemini', // 标识为 Gemini 账户
    name: accountData.name || 'Gemini Account',
    description: accountData.description || '',
    accountType: accountData.accountType || 'shared',
    isActive: 'true',
    status: 'active',

    // 调度相关
    schedulable: accountData.schedulable !== undefined ? String(accountData.schedulable) : 'true',
    priority: accountData.priority || 50, // 调度优先级 (1-100，数字越小优先级越高)

    // OAuth 相关字段（加密存储）
    geminiOauth: geminiOauth ? encrypt(geminiOauth) : '',
    accessToken: accessToken ? encrypt(accessToken) : '',
    refreshToken: refreshToken ? encrypt(refreshToken) : '',
    expiresAt, // OAuth Token 过期时间（技术字段，自动刷新）
    // 只有OAuth方式才有scopes，手动添加的没有
    scopes: accountData.geminiOauth ? accountData.scopes || oauthConfig.scopes.join(' ') : '',
    oauthProvider,
    oauthClient: accountData.oauthClient ? String(accountData.oauthClient) : '',
    accountTrack: accountData.accountTrack ? String(accountData.accountTrack) : '',
    aicodeScopeDowngraded:
      accountData.aicodeScopeDowngraded === true || accountData.aicodeScopeDowngraded === 'true' ? 'true' : 'false',

    // 新增：账户订阅到期时间（业务字段，手动管理）
    subscriptionExpiresAt: accountData.subscriptionExpiresAt || null,

    // 代理设置
    proxy: accountData.proxy ? JSON.stringify(accountData.proxy) : '',

    // 项目 ID（Google Cloud/Workspace 账号需要）
    projectId: accountData.projectId || '',

    // 临时项目 ID（从 loadCodeAssist 接口自动获取）
    tempProjectId: accountData.tempProjectId || '',

    // 支持的模型列表（可选）
    supportedModels: JSON.stringify(normalizeAccountModelRange(accountData.supportedModels ?? [])),

    // 自动防护开关
    disableAutoProtection:
      accountData.disableAutoProtection === true || accountData.disableAutoProtection === 'true' ? 'true' : 'false',

    // 时间戳
    createdAt: now,
    updatedAt: now,
    lastUsedAt: '',
    lastRefreshAt: '',
  }

  // 保存到 Redis
  const client = redisClient.getClientSafe()
  await client.hset(RedisKeys.accounts.gemini(id), account)
  await redisClient.addToIndex(RedisKeys.accounts.geminiIndex, id)

  // 如果是共享账户，添加到共享账户集合
  if (account.accountType === 'shared') {
    await client.sadd(RedisKeys.accounts.sharedGemini, id)
  }

  logger.info(`Created Gemini account: ${id}`)

  // 返回时解析代理配置
  const returnAccount = { ...account }
  if (returnAccount.proxy) {
    try {
      returnAccount.proxy = JSON.parse(returnAccount.proxy)
    } catch (e) {
      returnAccount.proxy = null
    }
  }

  return returnAccount
}

// 获取账户
export const getAccount = async (accountId) => {
  const client = redisClient.getClientSafe()
  const accountData = await client.hgetall(RedisKeys.accounts.gemini(accountId))

  if (!accountData || Object.keys(accountData).length === 0) {
    return null
  }

  // 解密敏感字段
  if (accountData.geminiOauth) {
    accountData.geminiOauth = decrypt(accountData.geminiOauth)
  }
  if (accountData.accessToken) {
    accountData.accessToken = decrypt(accountData.accessToken)
  }
  if (accountData.refreshToken) {
    accountData.refreshToken = decrypt(accountData.refreshToken)
  }

  // 解析代理配置
  if (accountData.proxy) {
    try {
      accountData.proxy = JSON.parse(accountData.proxy)
    } catch (e) {
      // 如果解析失败，保持原样或设置为null
      accountData.proxy = null
    }
  }

  // 转换 schedulable 字符串为布尔值（与 claudeConsoleAccountService 保持一致）
  accountData.schedulable = accountData.schedulable !== 'false' // 默认为true，只有明确设置为'false'才为false

  if (typeof accountData.supportedModels === 'string') {
    accountData.supportedModels = parseStoredAccountModels(accountData.supportedModels)
  }

  return accountData
}

// 更新账户
export const updateAccount = async (accountId, updates) => {
  const existingAccount = await getAccount(accountId)
  if (!existingAccount) {
    throw new Error('Account not found')
  }

  const now = new Date().toISOString()
  updates.updatedAt = now

  // 检查是否新增了 refresh token
  // existingAccount.refreshToken 已经是解密后的值了（从 getAccount 返回）
  const oldRefreshToken = existingAccount.refreshToken || ''
  let needUpdateExpiry = false

  // 处理代理设置
  if (updates.proxy !== undefined) {
    updates.proxy = updates.proxy ? JSON.stringify(updates.proxy) : ''
  }

  // 处理 schedulable 字段，确保正确转换为字符串存储
  if (updates.schedulable !== undefined) {
    updates.schedulable = updates.schedulable.toString()
  }

  if (updates.oauthProvider !== undefined) {
    updates.oauthProvider = normalizeOauthProvider(updates.oauthProvider)
  }

  // 加密敏感字段
  if (updates.geminiOauth) {
    updates.geminiOauth = encrypt(
      typeof updates.geminiOauth === 'string' ? updates.geminiOauth : JSON.stringify(updates.geminiOauth),
    )
  }
  if (updates.accessToken) {
    updates.accessToken = encrypt(updates.accessToken)
  }
  if (updates.refreshToken) {
    updates.refreshToken = encrypt(updates.refreshToken)
    // 如果之前没有 refresh token，现在有了，标记需要更新过期时间
    if (!oldRefreshToken && updates.refreshToken) {
      needUpdateExpiry = true
    }
  }

  // 更新账户类型时处理共享账户集合
  const client = redisClient.getClientSafe()
  if (updates.accountType && updates.accountType !== existingAccount.accountType) {
    if (updates.accountType === 'shared') {
      await client.sadd(RedisKeys.accounts.sharedGemini, accountId)
    } else {
      await client.srem(RedisKeys.accounts.sharedGemini, accountId)
    }
  }

  // 关键：如果新增了 refresh token，只更新 token 过期时间
  // 不要覆盖 subscriptionExpiresAt
  if (needUpdateExpiry) {
    const newExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    updates.expiresAt = newExpiry // 只更新 OAuth Token 过期时间
    // 重要：不要修改 subscriptionExpiresAt
    logger.info(`New refresh token added for Gemini account ${accountId}, setting token expiry to 10 minutes`)
  }

  // 如果通过路由映射更新了 subscriptionExpiresAt，直接保存
  // subscriptionExpiresAt 是业务字段，与 token 刷新独立
  if (updates.subscriptionExpiresAt !== undefined) {
    // 直接保存，不做任何调整
  }

  // 自动防护开关
  if (updates.disableAutoProtection !== undefined) {
    updates.disableAutoProtection =
      updates.disableAutoProtection === true || updates.disableAutoProtection === 'true' ? 'true' : 'false'
  }

  // 开启 disableAutoProtection 时立即清理已有自动停用状态并恢复调度（手动停用不受影响）
  const enablingAutoProtection = updates.disableAutoProtection === 'true'
  if (enablingAutoProtection) {
    const recoveryPatch = upstreamErrorHelper.buildAutoProtectionRecoveryPatch(existingAccount)
    if (recoveryPatch) {
      Object.assign(updates, recoveryPatch)
    }
  }

  // 如果通过 geminiOauth 更新，也要检查是否新增了 refresh token
  if (updates.geminiOauth && !oldRefreshToken) {
    const oauthData =
      typeof updates.geminiOauth === 'string' ? JSON.parse(decrypt(updates.geminiOauth)) : updates.geminiOauth

    if (oauthData.refresh_token) {
      // 如果 expiry_date 设置的时间过长（超过1小时），调整为10分钟
      const providedExpiry = oauthData.expiry_date || 0
      const currentTime = Date.now()
      const oneHour = 60 * 60 * 1000

      if (providedExpiry - currentTime > oneHour) {
        const newExpiry = new Date(currentTime + 10 * 60 * 1000).toISOString()
        updates.expiresAt = newExpiry
        logger.info(`Adjusted expiry time to 10 minutes for Gemini account ${accountId} with refresh token`)
      }
    }
  }

  // 检查是否手动禁用了账号，如果是则发送webhook通知
  if (updates.isActive === 'false' && existingAccount.isActive !== 'false') {
    try {
      await webhookNotifier.sendAccountAnomalyNotification({
        accountId,
        accountName: updates.name || existingAccount.name || 'Unknown Account',
        platform: 'gemini',
        status: 'disabled',
        errorCode: 'GEMINI_MANUALLY_DISABLED',
        reason: 'Account manually disabled by administrator',
      })
    } catch (webhookError) {
      logger.error('Failed to send webhook notification for manual account disable:', webhookError)
    }
  }

  if (updates.supportedModels !== undefined) {
    updates.supportedModels = JSON.stringify(normalizeAccountModelRange(updates.supportedModels))
  }
  await client.hset(RedisKeys.accounts.gemini(accountId), updates)

  if (enablingAutoProtection) {
    await upstreamErrorHelper.clearAutoProtectionCooldowns(accountId, 'gemini')
  }

  logger.info(`Updated Gemini account: ${accountId}`)

  // 合并更新后的账户数据
  const updatedAccount = { ...existingAccount, ...updates }

  // 返回时解析代理配置
  if (updatedAccount.proxy && typeof updatedAccount.proxy === 'string') {
    try {
      updatedAccount.proxy = JSON.parse(updatedAccount.proxy)
    } catch (e) {
      updatedAccount.proxy = null
    }
  }

  return updatedAccount
}

// 删除账户
export const deleteAccount = async (accountId) => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  // 从 Redis 删除
  const client = redisClient.getClientSafe()
  await client.del(RedisKeys.accounts.gemini(accountId))
  await redisClient.removeFromIndex(RedisKeys.accounts.geminiIndex, accountId)

  // 从共享账户集合中移除
  if (account.accountType === 'shared') {
    await client.srem(RedisKeys.accounts.sharedGemini, accountId)
  }

  // 清理会话映射（使用反向索引）
  const sessionHashes = await client.smembers(RedisKeys.session.geminiAccountSessions(accountId))
  if (sessionHashes.length > 0) {
    const pipeline = client.pipeline()
    sessionHashes.forEach((hash) => pipeline.del(RedisKeys.session.geminiMapping(hash)))
    pipeline.del(RedisKeys.session.geminiAccountSessions(accountId))
    await pipeline.exec()
  }

  logger.info(`Deleted Gemini account: ${accountId}`)
  return true
}

const buildRateLimitInfoFromAccount = (account) => {
  if (!account) {
    return null
  }
  if (account.rateLimitStatus === 'limited' && account.rateLimitedAt) {
    const rateLimitedAt = new Date(account.rateLimitedAt)
    const now = new Date()
    const minutesSinceRateLimit = Math.floor((now - rateLimitedAt) / (1000 * 60))
    const minutesRemaining = Math.max(0, 60 - minutesSinceRateLimit)
    const rateLimitEndAt = new Date(rateLimitedAt.getTime() + 60 * 60 * 1000).toISOString()
    return {
      isRateLimited: minutesRemaining > 0,
      rateLimitedAt: account.rateLimitedAt,
      minutesSinceRateLimit,
      minutesRemaining,
      rateLimitEndAt,
    }
  }
  return {
    isRateLimited: false,
    rateLimitedAt: null,
    minutesSinceRateLimit: 0,
    minutesRemaining: 0,
    rateLimitEndAt: null,
  }
}

// 获取所有账户
export const getAllAccounts = async () => {
  const _client = redisClient.getClientSafe()
  const accountIds = await redisClient.getAllIdsByIndex(
    RedisKeys.accounts.geminiIndex,
    RedisKeys.accounts.geminiPattern,
    /^gemini_account:(.+)$/,
  )
  const keys = accountIds.map((id) => RedisKeys.accounts.gemini(id))
  const accounts = []
  const dataList = await redisClient.batchHgetallChunked(keys)

  for (let i = 0; i < keys.length; i++) {
    const accountData = dataList[i]
    if (accountData && Object.keys(accountData).length > 0) {
      const rateLimitInfo = buildRateLimitInfoFromAccount(accountData)

      // 解析代理配置
      if (accountData.proxy) {
        try {
          accountData.proxy = JSON.parse(accountData.proxy)
        } catch (e) {
          // 如果解析失败，设置为null
          accountData.proxy = null
        }
      }

      // 转换 schedulable 字符串为布尔值（与 getAccount 保持一致）
      accountData.schedulable = accountData.schedulable !== 'false' // 默认为true，只有明确设置为'false'才为false

      if (typeof accountData.supportedModels === 'string') {
        accountData.supportedModels = parseStoredAccountModels(accountData.supportedModels)
      }

      const tokenExpiresAt = accountData.expiresAt || null
      const subscriptionExpiresAt =
        accountData.subscriptionExpiresAt && accountData.subscriptionExpiresAt !== ''
          ? accountData.subscriptionExpiresAt
          : null

      // 不解密敏感字段，只返回基本信息
      accounts.push({
        ...accountData,
        geminiOauth: accountData.geminiOauth ? '[ENCRYPTED]' : '',
        accessToken: accountData.accessToken ? '[ENCRYPTED]' : '',
        refreshToken: accountData.refreshToken ? '[ENCRYPTED]' : '',

        // 前端显示订阅过期时间（业务字段）
        // 注意：前端看到的 expiresAt 实际上是 subscriptionExpiresAt
        tokenExpiresAt,
        subscriptionExpiresAt,
        expiresAt: subscriptionExpiresAt,

        // 添加 scopes 字段用于判断认证方式
        // 处理空字符串和默认值的情况
        scopes: accountData.scopes && accountData.scopes.trim() ? accountData.scopes.split(' ') : [],
        // 添加 hasRefreshToken 标记
        hasRefreshToken: !!accountData.refreshToken,
        // 添加限流状态信息（统一格式）
        rateLimitStatus: rateLimitInfo
          ? {
              isRateLimited: rateLimitInfo.isRateLimited,
              rateLimitedAt: rateLimitInfo.rateLimitedAt,
              minutesRemaining: rateLimitInfo.minutesRemaining,
            }
          : {
              isRateLimited: false,
              rateLimitedAt: null,
              minutesRemaining: 0,
            },
      })
    }
  }

  return accounts
}

// 选择可用账户（支持专属和共享账户）
export const selectAvailableAccount = async (apiKeyId, sessionHash = null) => {
  // 首先检查是否有粘性会话
  const client = redisClient.getClientSafe()
  if (sessionHash) {
    const mappedAccountId = await client.get(RedisKeys.session.geminiMapping(sessionHash))

    if (mappedAccountId) {
      const account = await getAccount(mappedAccountId)
      if (account && account.isActive === 'true' && !isTokenExpired(account)) {
        logger.debug(`Using sticky session account: ${mappedAccountId}`)
        return account
      }
    }
  }

  // 获取 API Key 信息
  const apiKeyData = await client.hgetall(RedisKeys.apiKey.legacyData(apiKeyId))

  // 检查是否绑定了 Gemini 账户
  if (apiKeyData.geminiAccountId) {
    const account = await getAccount(apiKeyData.geminiAccountId)
    if (account && account.isActive === 'true') {
      // 检查 token 是否过期
      const isExpired = isTokenExpired(account)

      // 记录token使用情况
      tokenRefreshLogger.logTokenUsage(account.id, account.name, 'gemini', account.expiresAt, isExpired)

      if (isExpired) {
        await refreshAccountToken(account.id)
        return await getAccount(account.id)
      }

      // 创建粘性会话映射
      if (sessionHash) {
        await client.setex(
          RedisKeys.session.geminiMapping(sessionHash),
          3600, // 1小时过期
          account.id,
        )
        await client.sadd(RedisKeys.session.geminiAccountSessions(account.id), sessionHash)
        await client.expire(RedisKeys.session.geminiAccountSessions(account.id), 3600)
      }

      return account
    }
  }

  // 从共享账户池选择
  const sharedAccountIds = await client.smembers(RedisKeys.accounts.sharedGemini)
  const availableAccounts = []

  for (const accountId of sharedAccountIds) {
    const account = await getAccount(accountId)
    if (account && account.isActive === 'true' && !isRateLimited(account) && !isSubscriptionExpired(account)) {
      availableAccounts.push(account)
    } else if (account && isSubscriptionExpired(account)) {
      logger.debug(`Skipping expired Gemini account: ${account.name}, expired at ${account.subscriptionExpiresAt}`)
    }
  }

  if (availableAccounts.length === 0) {
    throw new Error('No available Gemini accounts')
  }

  // 选择最少使用的账户
  availableAccounts.sort((a, b) => {
    const aLastUsed = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0
    const bLastUsed = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0
    return aLastUsed - bLastUsed
  })

  const selectedAccount = availableAccounts[0]

  // 检查并刷新 token
  const isExpired = isTokenExpired(selectedAccount)

  // 记录token使用情况
  tokenRefreshLogger.logTokenUsage(
    selectedAccount.id,
    selectedAccount.name,
    'gemini',
    selectedAccount.expiresAt,
    isExpired,
  )

  if (isExpired) {
    await refreshAccountToken(selectedAccount.id)
    return await getAccount(selectedAccount.id)
  }

  // 创建粘性会话映射
  if (sessionHash) {
    await client.setex(RedisKeys.session.geminiMapping(sessionHash), 3600, selectedAccount.id)
    await client.sadd(RedisKeys.session.geminiAccountSessions(selectedAccount.id), sessionHash)
    await client.expire(RedisKeys.session.geminiAccountSessions(selectedAccount.id), 3600)
  }

  return selectedAccount
}

// 检查 token 是否过期（兼容 getAllAccounts 返回的 tokenExpiresAt 字段，避免误用 subscriptionExpiresAt）
export const isTokenExpired = (account) => {
  const tokenExpiry = Object.hasOwn(account, 'tokenExpiresAt') ? account.tokenExpiresAt : account.expiresAt
  if (!tokenExpiry) {
    return true
  }

  const expiryTime = new Date(tokenExpiry).getTime()
  const now = Date.now()
  const buffer = 10 * 1000 // 10秒缓冲

  return now >= expiryTime - buffer
}

// 刷新账户 token
export const refreshAccountToken = async (accountId) => {
  let lockAcquired = false
  let account = null

  try {
    account = await getAccount(accountId)
    if (!account) {
      throw new Error('Account not found')
    }

    if (!account.refreshToken) {
      throw new Error('No refresh token available')
    }

    // 尝试获取分布式锁（返回本次独占 lockId）
    lockAcquired = await tokenRefreshService.acquireRefreshLock(accountId, 'gemini')

    if (!lockAcquired) {
      // 如果无法获取锁，说明另一个进程正在刷新
      logger.info(`Token refresh already in progress for Gemini account: ${account.name} (${accountId})`)
      tokenRefreshLogger.logRefreshSkipped(accountId, account.name, 'gemini', 'already_locked')

      // 等待一段时间后返回，期望其他进程已完成刷新
      await new Promise((resolve) => setTimeout(resolve, 2000))

      // 重新获取账户数据（可能已被其他进程刷新）
      const updatedAccount = await getAccount(accountId)
      if (updatedAccount && updatedAccount.accessToken) {
        // 仅回填 scope，不触发凭证校验（真正刷新走 refreshAccessToken）
        const oauthConfig = getOauthProviderConfig(updatedAccount.oauthProvider, {
          requireCredentials: false,
          accountMeta: updatedAccount,
        })
        const accessToken = decrypt(updatedAccount.accessToken)
        return {
          access_token: accessToken,
          refresh_token: updatedAccount.refreshToken ? decrypt(updatedAccount.refreshToken) : '',
          expiry_date: updatedAccount.expiresAt ? new Date(updatedAccount.expiresAt).getTime() : 0,
          scope: updatedAccount.scopes || oauthConfig.scopes.join(' '),
          token_type: 'Bearer',
        }
      }

      throw new Error('Token refresh in progress by another process')
    }

    // 锁内 Double-Check：重读最新账户数据，避免并发协程重复刷新已更新的 token
    const prevExpiresAt = account.expiresAt
    const prevRefreshToken = account.refreshToken
    const freshAccount = await getAccount(accountId)
    if (!freshAccount) {
      throw new Error('Account not found')
    }
    account = freshAccount
    if (
      !isTokenExpired(account) &&
      account.accessToken &&
      (account.expiresAt !== prevExpiresAt || account.refreshToken !== prevRefreshToken)
    ) {
      const oauthConfig = getOauthProviderConfig(account.oauthProvider, {
        requireCredentials: false,
        accountMeta: account,
      })
      logger.info(
        `Skip token refresh for Gemini account ${account.name} (${accountId}): already refreshed by another worker`,
      )
      tokenRefreshLogger.logRefreshSkipped(accountId, account.name, 'gemini', 'already_refreshed')
      return {
        access_token: decrypt(account.accessToken),
        refresh_token: account.refreshToken ? decrypt(account.refreshToken) : '',
        expiry_date: account.expiresAt ? new Date(account.expiresAt).getTime() : 0,
        scope: account.scopes || oauthConfig.scopes.join(' '),
        token_type: 'Bearer',
      }
    }
    if (!account.refreshToken) {
      throw new Error('No refresh token available')
    }

    // 记录开始刷新
    tokenRefreshLogger.logRefreshStart(accountId, account.name, 'gemini', 'manual_refresh')
    logger.info(`Starting token refresh for Gemini account: ${account.name} (${accountId})`)

    // account.refreshToken 已经是解密后的值（从 getAccount 返回）
    // 传入账户的代理配置与元数据（用于 Unified 双客户端与降级）
    const newTokens = await refreshAccessToken(account.refreshToken, account.proxy, account.oauthProvider, account)

    // 更新账户信息
    const updates = {
      accessToken: newTokens.access_token,
      refreshToken: newTokens.refresh_token || account.refreshToken,
      expiresAt: new Date(newTokens.expiry_date).toISOString(),
      lastRefreshAt: new Date().toISOString(),
      geminiOauth: JSON.stringify(newTokens),
      status: 'active', // 刷新成功后，将状态更新为 active
      errorMessage: '', // 清空错误信息
    }
    if (newTokens.scope) {
      updates.scopes = newTokens.scope
    }
    if (newTokens.aicodeScopeDowngraded) {
      updates.aicodeScopeDowngraded = 'true'
    }

    await updateAccount(accountId, updates)

    // 记录刷新成功
    tokenRefreshLogger.logRefreshSuccess(accountId, account.name, 'gemini', {
      accessToken: newTokens.access_token,
      refreshToken: newTokens.refresh_token,
      expiresAt: newTokens.expiry_date,
      scopes: newTokens.scope,
    })

    logger.info(`Refreshed token for Gemini account: ${accountId} - Access Token: ${maskToken(newTokens.access_token)}`)

    return newTokens
  } catch (error) {
    // 记录刷新失败
    tokenRefreshLogger.logRefreshError(accountId, account ? account.name : 'Unknown', 'gemini', error)

    logger.error(`Failed to refresh token for account ${accountId}:`, error)

    // 标记账户为错误状态（只有在账户存在时）
    if (account) {
      try {
        // disableAutoProtection：关闭自动防护时不把账户写成 error（保持可调度、透传上游错误）
        if (account.disableAutoProtection === true || account.disableAutoProtection === 'true') {
          logger.info(
            ` Gemini account ${accountId} has auto-protection disabled, skipping error status on token refresh failure`,
          )
          upstreamErrorHelper
            .recordErrorHistory(
              accountId,
              'gemini',
              0,
              'token_refresh_failed',
              upstreamErrorHelper.buildErrorContext({
                reason: 'token_refresh_failed',
                message: error.message,
              }),
            )
            .catch(() => {})
        } else {
          await updateAccount(accountId, {
            status: 'error',
            errorMessage: error.message,
          })
        }

        // 发送Webhook通知
        try {
          await webhookNotifier.sendAccountAnomalyNotification({
            accountId,
            accountName: account.name,
            platform: 'gemini',
            status: 'error',
            errorCode: 'GEMINI_ERROR',
            reason: `Token refresh failed: ${error.message}`,
          })
        } catch (webhookError) {
          logger.error('Failed to send webhook notification:', webhookError)
        }
      } catch (updateError) {
        logger.error('Failed to update account status after refresh error:', updateError)
      }
    }

    throw error
  } finally {
    // Owner-CAS 释放本次持有的锁
    if (lockAcquired) {
      await tokenRefreshService.releaseRefreshLock(accountId, 'gemini', lockAcquired)
    }
  }
}

// 标记账户被使用（直写 lastUsedAt，消除全量 HGETALL+解密+回写，同时保持同优先级轮转顺序）
export const markAccountUsed = async (accountId) => {
  const client = redisClient.getClientSafe()
  const key = RedisKeys.accounts.gemini(accountId)
  if (await client.exists(key)) {
    await client.hset(key, 'lastUsedAt', new Date(Date.now()).toISOString())
  }
}

// 设置账户限流状态
export const setAccountRateLimited = async (accountId, isLimited = true) => {
  // disableAutoProtection 检查（仅在设置限流时）：跳过限流标记，仅记录错误历史
  if (isLimited) {
    const account = await getAccount(accountId)
    if (account && (account.disableAutoProtection === true || account.disableAutoProtection === 'true')) {
      logger.info(`Account ${accountId} has auto-protection disabled, skipping setAccountRateLimited`)
      // 详细错误历史由 relay 层 markTempUnavailable 写入，此处只跳过自动暂停
      return
    }
  }

  const updates = isLimited
    ? {
        rateLimitStatus: 'limited',
        rateLimitedAt: new Date().toISOString(),
      }
    : {
        rateLimitStatus: '',
        rateLimitedAt: '',
      }

  await updateAccount(accountId, updates)
}

// 获取账户的限流信息（参考 claudeAccountService 的实现）
export const getAccountRateLimitInfo = async (accountId) => {
  try {
    const account = await getAccount(accountId)
    return buildRateLimitInfoFromAccount(account)
  } catch (error) {
    logger.error(`Failed to get rate limit info for Gemini account: ${accountId}`, error)
    return null
  }
}

// 获取配置的OAuth客户端 - 参考GeminiCliSimulator的getOauthClient方法（支持代理）
// 有 CLIENT_ID/SECRET 时：强制 refresh 拿新 token（旧行为）
// 无凭证 env 时：不触发 refresh，直接使用账户已有 access_token 转发（secret 移除后的兼容）
export const getOauthClient = async (
  accessToken,
  refreshToken,
  proxyConfig = null,
  oauthProvider = null,
  accountMeta = null,
) => {
  const normalizedProvider = normalizeOauthProvider(oauthProvider)
  const oauthConfig = getOauthProviderConfig(normalizedProvider, {
    requireCredentials: false,
    accountMeta,
  })
  const hasClientCreds = !!(oauthConfig.clientId && oauthConfig.clientSecret)
  const client = createOAuth2Client(null, proxyConfig, normalizedProvider, {
    requireCredentials: false,
    accountMeta,
  })

  const creds = {
    access_token: accessToken,
    refresh_token: refreshToken,
    scope: oauthConfig.scopes.join(' '),
    token_type: 'Bearer',
    // 有 client 凭证时设过去时间，驱动 google-auth-library 走 refresh
    // 无凭证时设未来时间，避免 isTokenExpiring 触发无 client_secret 的 refresh
    expiry_date: hasClientCreds ? 1754269905646 : Date.now() + 60 * 60 * 1000,
  }

  if (proxyConfig) {
    logger.info(`Using proxy for Gemini OAuth client: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    logger.debug('No proxy configured for Gemini OAuth client')
  }

  // 设置凭据
  client.setCredentials(creds)

  // 验证凭据本地有效性
  const { token } = await client.getAccessToken()

  if (!token) {
    return false
  }

  // 验证服务器端token状态（检查是否被撤销）
  await client.getTokenInfo(token)

  logger.info('OAuth客户端已创建')
  return client
}

// DEC_20261001_114137 Code Assist 出站 UA 对齐 gemini-cli contentGenerator.ts
// 官方 gemini-cli package.json 当前构建号；GEMINI_CLI_VERSION 为可选外部覆盖，非法值告警并回落基线
const GEMINI_CLI_BASELINE_VERSION = '0.62.0-nightly.20260918.g9450ade79'
const resolveGeminiCliVersion = () => {
  if (!hasEnv('GEMINI_CLI_VERSION')) {
    return GEMINI_CLI_BASELINE_VERSION
  }
  const override = String(env.GEMINI_CLI_VERSION).trim()
  if (/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(override)) {
    return override
  }
  logger.warn(
    `[GeminiCLI] ignore invalid GEMINI_CLI_VERSION override value=${override} baseline=${GEMINI_CLI_BASELINE_VERSION}`,
  )
  return GEMINI_CLI_BASELINE_VERSION
}
const GEMINI_CLI_VERSION = resolveGeminiCliVersion()
const DEFAULT_GEMINI_CLI_UA_MODEL = 'gemini-2.5-pro'
const buildGeminiCliUserAgent = (model = DEFAULT_GEMINI_CLI_UA_MODEL) => {
  const modelName = String(model || DEFAULT_GEMINI_CLI_UA_MODEL).replace(/^models\//, '')
  return `GeminiCLI/${GEMINI_CLI_VERSION}/${modelName} (linux; x64; terminal)`
}

// 通用的 Code Assist API 转发函数（用于简单的请求/响应端点）
// 适用于：loadCodeAssist, onboardUser, countTokens, listExperiments 等不需要特殊处理的端点
export const forwardToCodeAssist = async (client, apiMethod, requestBody, proxyConfig = null, options = {}) => {
  const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
  const CODE_ASSIST_API_VERSION = 'v1internal'

  const { token } = await client.getAccessToken()
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)

  logger.info(`${apiMethod} API调用开始`)

  const axiosConfig = {
    url: options.operationName
      ? `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}/${options.operationName}`
      : `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:${apiMethod}`,
    method: options.method ?? 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': buildGeminiCliUserAgent(),
    },
    data: options.method === 'GET' ? undefined : requestBody,
    signal: options.signal,
    timeout: 30000,
  }

  // 添加代理配置
  if (proxyAgent) {
    // 目标 URL 为 HTTPS，仅设置 httpsAgent (cloudcode-pa.googleapis.com)
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
    logger.info(`Using proxy for ${apiMethod}: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    logger.debug(`No proxy configured for ${apiMethod}`)
  }

  const response = await axios(axiosConfig)

  logger.info(`${apiMethod} API调用成功`)
  return response.data
}

// 调用 Google Code Assist API 的 loadCodeAssist 方法（支持代理）
export const loadCodeAssist = async (client, projectId = null, proxyConfig = null) => {
  const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
  const CODE_ASSIST_API_VERSION = 'v1internal'

  const { token } = await client.getAccessToken()
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  // 只有个人账户（无 projectId）才需要调用 tokeninfo/userinfo
  // 这些调用有助于 Google 获取临时 projectId
  if (!projectId) {
    const tokenInfoConfig = {
      url: 'https://oauth2.googleapis.com/tokeninfo',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data: new URLSearchParams({ access_token: token }).toString(),
      timeout: 15000,
    }

    if (proxyAgent) {
      tokenInfoConfig.httpAgent = proxyAgent
      tokenInfoConfig.httpsAgent = proxyAgent
      tokenInfoConfig.proxy = false
    }

    try {
      await axios(tokenInfoConfig)
      logger.info('tokeninfo 接口验证成功')
    } catch (error) {
      logger.warn('tokeninfo 接口调用失败:', error.message)
    }

    const userInfoConfig = {
      url: 'https://www.googleapis.com/oauth2/v2/userinfo',
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: '*/*',
      },
      timeout: 15000,
    }

    if (proxyAgent) {
      userInfoConfig.httpAgent = proxyAgent
      userInfoConfig.httpsAgent = proxyAgent
      userInfoConfig.proxy = false
    }

    try {
      await axios(userInfoConfig)
      logger.info('userinfo 接口获取成功')
    } catch (error) {
      logger.warn('userinfo 接口调用失败:', error.message)
    }
  }

  // 创建ClientMetadata
  const clientMetadata = {
    ideType: 'IDE_UNSPECIFIED',
    platform: 'PLATFORM_UNSPECIFIED',
    pluginType: 'GEMINI',
  }

  // 只有当projectId存在时才添加duetProject
  if (projectId) {
    clientMetadata.duetProject = projectId
  }

  const request = {
    metadata: clientMetadata,
  }

  // 只有当projectId存在时才添加cloudaicompanionProject
  if (projectId) {
    request.cloudaicompanionProject = projectId
  }

  const axiosConfig = {
    url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:loadCodeAssist`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': buildGeminiCliUserAgent(),
    },
    data: request,
    timeout: 30000,
  }

  // 添加代理配置
  if (proxyAgent) {
    // 目标 URL 为 HTTPS，仅设置 httpsAgent (cloudcode-pa.googleapis.com)
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
    logger.info(`Using proxy for Gemini loadCodeAssist: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    logger.debug('No proxy configured for Gemini loadCodeAssist')
  }

  const response = await axios(axiosConfig)

  logger.info('loadCodeAssist API调用成功')
  return response.data
}

// 获取onboard层级 - 参考GeminiCliSimulator的getOnboardTier方法
export const getOnboardTier = (loadRes) => {
  // 用户层级枚举
  // 与 gemini-cli code_assist/types.ts UserTierId 一致
  const UserTierId = {
    LEGACY: 'legacy-tier',
    FREE: 'free-tier',
    STANDARD: 'standard-tier',
  }

  if (loadRes.currentTier) {
    return loadRes.currentTier
  }

  for (const tier of loadRes.allowedTiers || []) {
    if (tier.isDefault) {
      return tier
    }
  }

  return {
    name: '',
    description: '',
    id: UserTierId.LEGACY,
    userDefinedCloudaicompanionProject: true,
  }
}

// 调用 Google Code Assist API 的 onboardUser 方法（包含轮询逻辑，支持代理）
export const onboardUser = async (client, tierId, projectId, clientMetadata, proxyConfig = null) => {
  const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
  const CODE_ASSIST_API_VERSION = 'v1internal'

  const { token } = await client.getAccessToken()

  const onboardReq = {
    tierId,
    metadata: clientMetadata,
  }

  // free-tier 使用托管项目，带 cloudaicompanionProject 会 Precondition Failed（gemini-cli setup.ts）
  const isFreeTier = tierId === 'free-tier'
  if (projectId && !isFreeTier) {
    onboardReq.cloudaicompanionProject = projectId
    onboardReq.metadata = { ...(clientMetadata || {}), duetProject: projectId }
  }

  // 创建基础axios配置
  const baseAxiosConfig = {
    url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:onboardUser`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': buildGeminiCliUserAgent(),
    },
    data: onboardReq,
    timeout: 30000,
  }

  // 添加代理配置
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  if (proxyAgent) {
    baseAxiosConfig.httpAgent = proxyAgent
    baseAxiosConfig.httpsAgent = proxyAgent
    baseAxiosConfig.proxy = false
    logger.info(`Using proxy for Gemini onboardUser: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    logger.debug('No proxy configured for Gemini onboardUser')
  }

  logger.info('开始onboardUser API调用', {
    tierId,
    projectId,
    hasProjectId: !!projectId,
    isFreeTier: tierId === 'free-tier' || tierId === 'FREE',
  })

  // 对齐 gemini-cli setup.ts：首调 POST onboardUser，未完成则 GET operation 轮询
  let lroRes = await axios(baseAxiosConfig)
  const operationName = typeof lroRes.data?.name === 'string' ? lroRes.data.name : ''

  let attempts = 0
  const maxAttempts = 12 // 最多等待1分钟（5秒 * 12次）

  while (!lroRes.data.done && operationName && attempts < maxAttempts) {
    logger.info(`等待onboardUser完成... (${attempts + 1}/${maxAttempts}) operation=${operationName}`)
    await new Promise((resolve) => setTimeout(resolve, 5000))

    lroRes = await axios({
      ...baseAxiosConfig,
      url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}/${operationName}`,
      method: 'GET',
      data: undefined,
    })
    attempts++
  }

  if (!lroRes.data.done) {
    throw new Error('onboardUser操作超时')
  }

  logger.info('onboardUser API调用完成')
  return lroRes.data
}

// 完整的用户设置流程 - 参考setup.ts的逻辑（支持代理）
export const setupUser = async (client, initialProjectId = null, clientMetadata = null, proxyConfig = null) => {
  logger.info('setupUser 开始', { initialProjectId, hasClientMetadata: !!clientMetadata })

  let projectId = initialProjectId || env.GOOGLE_CLOUD_PROJECT || null
  logger.info('初始项目ID', { projectId, fromEnv: !!env.GOOGLE_CLOUD_PROJECT })

  // 默认的ClientMetadata
  if (!clientMetadata) {
    clientMetadata = {
      ideType: 'IDE_UNSPECIFIED',
      platform: 'PLATFORM_UNSPECIFIED',
      pluginType: 'GEMINI',
      duetProject: projectId,
    }
    logger.info('使用默认 ClientMetadata')
  }

  // 调用loadCodeAssist
  logger.info('调用 loadCodeAssist...')
  const loadRes = await loadCodeAssist(client, projectId, proxyConfig)
  logger.info('loadCodeAssist 完成', {
    hasCloudaicompanionProject: !!loadRes.cloudaicompanionProject,
  })

  // 如果没有projectId，尝试从loadRes获取
  if (!projectId && loadRes.cloudaicompanionProject) {
    projectId = loadRes.cloudaicompanionProject
    logger.info('从 loadCodeAssist 获取项目ID', { projectId })
  }

  const tier = getOnboardTier(loadRes)
  logger.info('获取用户层级', {
    tierId: tier.id,
    userDefinedProject: tier.userDefinedCloudaicompanionProject,
  })

  if (tier.userDefinedCloudaicompanionProject && !projectId) {
    throw new Error('此账号需要设置GOOGLE_CLOUD_PROJECT环境变量或提供projectId')
  }

  // 已有 currentTier 视为已 onboard，不再调用 onboardUser；缺项目则报错（gemini-cli setup.ts throwIneligibleOrProjectIdError）
  if (loadRes.currentTier) {
    if (!projectId) {
      throw new Error('此账号已开通但缺少项目ID，请设置GOOGLE_CLOUD_PROJECT环境变量或提供projectId')
    }
    const userTier = loadRes.paidTier?.id || loadRes.currentTier.id || 'standard-tier'
    logger.info('setupUser 已 onboard，跳过 onboardUser', { projectId, userTier })
    return { projectId, userTier, loadRes, onboardRes: {} }
  }

  // 调用onboardUser
  logger.info('调用 onboardUser...', { tierId: tier.id, projectId })
  const lroRes = await onboardUser(client, tier.id, projectId, clientMetadata, proxyConfig)
  logger.info('onboardUser 完成', { hasDone: !!lroRes.done, hasResponse: !!lroRes.response })

  const result = {
    projectId: lroRes.response?.cloudaicompanionProject?.id || projectId || '',
    userTier: tier.id,
    loadRes,
    onboardRes: lroRes.response || {},
  }

  logger.info('setupUser 完成', { resultProjectId: result.projectId, userTier: result.userTier })
  return result
}

// 调用 Code Assist API 计算 token 数量（支持代理）
export const countTokens = async (client, contents, model = 'gemini-2.5-flash', proxyConfig = null) => {
  const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
  const CODE_ASSIST_API_VERSION = 'v1internal'

  const { token } = await client.getAccessToken()

  // 按照 gemini-cli 的转换格式构造请求
  const request = {
    request: {
      model: `models/${model}`,
      contents,
    },
  }

  logger.info('countTokens API调用开始', { model, contentsLength: contents.length })

  const axiosConfig = {
    url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:countTokens`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': buildGeminiCliUserAgent(model),
    },
    data: request,
    timeout: 30000,
  }

  // 添加代理配置
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  if (proxyAgent) {
    // 目标 URL 为 HTTPS，仅设置 httpsAgent (cloudcode-pa.googleapis.com)
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
    logger.info(`Using proxy for Gemini countTokens: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    logger.debug('No proxy configured for Gemini countTokens')
  }

  const response = await axios(axiosConfig)

  logger.info('countTokens API调用成功', { totalTokens: response.data.totalTokens })
  return response.data
}

// 调用 Code Assist API 生成内容（非流式）
// 按 gemini-cli converter.ts toGenerateContentRequest 构造 Code Assist 包装
// 客户端自带 request.session_id 优先；enabled_credit_types（AI Credits 超额）透传
const buildCodeAssistGenerateRequest = (requestData, userPromptId, projectId, sessionId) => {
  const innerRequest = requestData.request || {}
  const request = {
    model: requestData.model,
    request: {
      ...innerRequest,
      session_id: innerRequest.session_id || sessionId,
    },
  }
  if (userPromptId) {
    request.user_prompt_id = userPromptId
  }
  if (projectId) {
    request.project = projectId
  }
  if (Array.isArray(requestData.enabled_credit_types) && requestData.enabled_credit_types.length > 0) {
    request.enabled_credit_types = requestData.enabled_credit_types
  }
  return request
}

export const generateContent = async (
  client,
  requestData,
  userPromptId,
  projectId = null,
  sessionId = null,
  proxyConfig = null,
  signal = null,
) => {
  const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
  const CODE_ASSIST_API_VERSION = 'v1internal'

  const { token } = await client.getAccessToken()

  const request = buildCodeAssistGenerateRequest(requestData, userPromptId, projectId, sessionId)

  logger.info('generateContent API调用开始', {
    model: requestData.model,
    userPromptId,
    projectId,
    sessionId,
  })

  // 添加详细的请求日志
  logger.info('generateContent 请求详情', {
    url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:generateContent`,
    requestBody: JSON.stringify(request, null, 2),
  })

  const axiosConfig = {
    url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:generateContent`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': buildGeminiCliUserAgent(requestData.model),
    },
    data: request,
    timeout: 600000, // 生成内容可能需要更长时间
    signal,
  }

  // 添加代理配置
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  if (proxyAgent) {
    // 目标 URL 为 HTTPS，仅设置 httpsAgent (cloudcode-pa.googleapis.com)
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
    logger.info(`Using proxy for Gemini generateContent: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    // 没有代理时，使用 keepAlive agent 防止长时间请求被中断
    axiosConfig.httpsAgent = keepAliveAgent
    logger.debug('Using keepAlive agent for Gemini generateContent')
  }

  const response = await axios(axiosConfig)

  logger.info('generateContent API调用成功')
  return response.data
}

// 调用 Antigravity 上游生成内容（非流式）
export const generateContentAntigravity = async (
  client,
  requestData,
  userPromptId,
  projectId = null,
  sessionId = null,
  proxyConfig = null,
  signal = null,
  accountTrack = null,
) => {
  const { token } = await client.getAccessToken()
  const { model } = antigravityClient.buildAntigravityEnvelope({
    requestData,
    projectId,
    sessionId,
  })

  logger.info('Antigravity generateContent API调用开始', {
    model,
    userPromptId,
    projectId,
    sessionId,
  })

  const { response } = await antigravityClient.request({
    accessToken: token,
    proxyConfig,
    requestData,
    projectId,
    sessionId,
    stream: false,
    signal,
    accountTrack,
  })
  logger.info('Antigravity generateContent API调用成功')
  return response.data
}

// 调用 Code Assist API 生成内容（流式）
export const generateContentStream = async (
  client,
  requestData,
  userPromptId,
  projectId = null,
  sessionId = null,
  signal = null,
  proxyConfig = null,
) => {
  const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
  const CODE_ASSIST_API_VERSION = 'v1internal'

  const { token } = await client.getAccessToken()

  const request = buildCodeAssistGenerateRequest(requestData, userPromptId, projectId, sessionId)

  logger.info('streamGenerateContent API调用开始', {
    model: requestData.model,
    userPromptId,
    projectId,
    sessionId,
  })

  const axiosConfig = {
    url: `${CODE_ASSIST_ENDPOINT}/${CODE_ASSIST_API_VERSION}:streamGenerateContent`,
    method: 'POST',
    params: {
      alt: 'sse',
    },
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': buildGeminiCliUserAgent(requestData.model),
    },
    data: request,
    responseType: 'stream',
    timeout: 0, // 流式请求不设置超时限制，由 keepAlive 和 AbortSignal 控制
  }

  // 添加代理配置
  const proxyAgent = ProxyHelper.createProxyAgent(proxyConfig)
  if (proxyAgent) {
    // 目标 URL 为 HTTPS，仅设置 httpsAgent (cloudcode-pa.googleapis.com)
    // 同时设置 httpAgent 和 httpsAgent 可能导致 axios/follow-redirects 选择错误的协议
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
    logger.info(`Using proxy for Gemini streamGenerateContent: ${ProxyHelper.getProxyDescription(proxyConfig)}`)
  } else {
    // 没有代理时，使用 keepAlive agent 防止长时间流式请求被中断
    axiosConfig.httpsAgent = keepAliveAgent
    logger.debug('Using keepAlive agent for Gemini streamGenerateContent')
  }

  // 如果提供了中止信号，添加到配置中
  if (signal) {
    axiosConfig.signal = signal
  }

  const response = await axios(axiosConfig)

  logger.info('streamGenerateContent API调用成功，开始流式传输')
  return response.data // 返回流对象
}

// 调用 Antigravity 上游生成内容（流式）
export const generateContentStreamAntigravity = async (
  client,
  requestData,
  userPromptId,
  projectId = null,
  sessionId = null,
  signal = null,
  proxyConfig = null,
  accountTrack = null,
) => {
  const { token } = await client.getAccessToken()
  const { model } = antigravityClient.buildAntigravityEnvelope({
    requestData,
    projectId,
    sessionId,
  })

  logger.info('Antigravity streamGenerateContent API调用开始', {
    model,
    userPromptId,
    projectId,
    sessionId,
  })

  const { response } = await antigravityClient.request({
    accessToken: token,
    proxyConfig,
    requestData,
    projectId,
    sessionId,
    stream: true,
    signal,
    params: { alt: 'sse' },
    accountTrack,
  })
  logger.info('Antigravity streamGenerateContent API调用成功，开始流式传输')
  return response.data
}

// 更新账户的临时项目 ID
export const updateTempProjectId = async (accountId, tempProjectId) => {
  if (!tempProjectId) {
    return
  }

  try {
    const account = await getAccount(accountId)
    if (!account) {
      logger.warn(`Account ${accountId} not found when updating tempProjectId`)
      return
    }

    // 只有在没有固定项目 ID 的情况下才更新临时项目 ID
    if (!account.projectId && tempProjectId !== account.tempProjectId) {
      await updateAccount(accountId, { tempProjectId })
      logger.info(`Updated tempProjectId for account ${accountId}: ${tempProjectId}`)
    }
  } catch (error) {
    logger.error(`Failed to update tempProjectId for account ${accountId}:`, error)
  }
}

// 重置账户状态（清除所有异常状态）
export const resetAccountStatus = async (accountId) => {
  const account = await getAccount(accountId)
  if (!account) {
    throw new Error('Account not found')
  }

  const updates = {
    // 根据是否有有效的 refreshToken 来设置 status
    status: account.refreshToken ? 'active' : 'created',
    // 恢复可调度状态
    schedulable: 'true',
    // 清除错误相关字段
    errorMessage: '',
    rateLimitedAt: '',
    rateLimitStatus: '',
  }

  await updateAccount(accountId, updates)
  logger.info(`Reset all error status for Gemini account ${accountId}`)

  // 清除临时不可用状态
  await upstreamErrorHelper.clearTempUnavailable(accountId, 'gemini').catch(() => {})

  // 发送 Webhook 通知
  try {
    await webhookNotifier.sendAccountAnomalyNotification({
      accountId,
      accountName: account.name || accountId,
      platform: 'gemini',
      status: 'recovered',
      errorCode: 'STATUS_RESET',
      reason: 'Account status manually reset',
      timestamp: new Date().toISOString(),
    })
    logger.info(`Webhook notification sent for Gemini account ${account.name} status reset`)
  } catch (webhookError) {
    logger.error('Failed to send status reset webhook notification:', webhookError)
  }

  return {
    success: true,
    message: 'Account status reset successfully',
  }
}
