import * as httpApis from '@/libs/http_apis'
import { isOk } from '@/libs/http_envelope'

// API Keys 页面关联账号查找缓存（60s TTL + 并发去重），避免切换路由时反复并发 10 个接口
const ACCOUNT_LOOKUP_TTL_MS = 60 * 1000

let cachedSnapshot = null
let cachedAt = 0
let inFlightPromise = null

const fetchAccountLookupSnapshot = async () => {
  const [
    claudeData,
    claudeConsoleData,
    geminiData,
    geminiApiData,
    openaiData,
    openaiResponsesData,
    bedrockData,
    droidData,
    grokData,
    groupsData
  ] = await Promise.all([
    httpApis.getClaudeAccountsApi(),
    httpApis.getClaudeConsoleAccountsApi(),
    httpApis.getGeminiAccountsApi(),
    httpApis.getGeminiApiAccountsApi(),
    httpApis.getOpenAIAccountsApi(),
    httpApis.getOpenAIResponsesAccountsApi(),
    httpApis.getBedrockAccountsApi(),
    httpApis.getDroidAccountsApi(),
    httpApis.getGrokAccountsApi(),
    httpApis.getAccountGroupsApi()
  ])

  const claude = []
  if (isOk(claudeData)) {
    claudeData.data?.forEach((account) => {
      claude.push({
        ...account,
        platform: 'claude-oauth',
        isDedicated: account.accountType === 'dedicated'
      })
    })
  }
  if (isOk(claudeConsoleData)) {
    claudeConsoleData.data?.forEach((account) => {
      claude.push({
        ...account,
        platform: 'claude-console',
        isDedicated: account.accountType === 'dedicated'
      })
    })
  }

  const gemini = []
  if (isOk(geminiData)) {
    ;(geminiData.data || []).forEach((account) => {
      gemini.push({
        ...account,
        platform: 'gemini',
        isDedicated: account.accountType === 'dedicated'
      })
    })
  }

  const geminiApi = isOk(geminiApiData)
    ? (geminiApiData.data || []).map((account) => ({
        ...account,
        platform: 'gemini-api',
        isDedicated: account.accountType === 'dedicated'
      }))
    : []
  geminiApi.forEach((account) => gemini.push(account))

  const openai = isOk(openaiData)
    ? (openaiData.data || []).map((account) => ({
        ...account,
        platform: 'openai',
        isDedicated: account.accountType === 'dedicated'
      }))
    : []

  const openaiResponses = isOk(openaiResponsesData)
    ? (openaiResponsesData.data || []).map((account) => ({
        ...account,
        platform: 'openai-responses',
        isDedicated: account.accountType === 'dedicated'
      }))
    : []

  const bedrock = isOk(bedrockData)
    ? (bedrockData.data || []).map((account) => ({
        ...account,
        isDedicated: account.accountType === 'dedicated'
      }))
    : []

  const droid = isOk(droidData)
    ? (droidData.data || []).map((account) => ({
        ...account,
        platform: 'droid',
        isDedicated: account.accountType === 'dedicated'
      }))
    : []

  const grok = isOk(grokData)
    ? (grokData.data || []).map((account) => ({
        ...account,
        platform: 'grok',
        isDedicated: account.accountType === 'dedicated'
      }))
    : []

  const allGroups = isOk(groupsData) ? groupsData.data || [] : []

  return {
    claude,
    gemini,
    geminiApi,
    openai,
    openaiResponses,
    bedrock,
    droid,
    grok,
    claudeGroups: allGroups.filter((g) => g.platform === 'claude'),
    geminiGroups: allGroups.filter(
      (g) => g.platform === 'gemini' || g.platform === 'antigravity'
    ),
    openaiGroups: allGroups.filter((g) => g.platform === 'openai'),
    droidGroups: allGroups.filter((g) => g.platform === 'droid'),
    grokGroups: allGroups.filter((g) => g.platform === 'grok')
  }
}

// 归一化弹窗账号快照（合并 openai + openaiResponses 到 openai 供 AccountSelector 使用）
export const normalizeModalAccountsSnapshot = (source = {}) => {
  const gemini = (source.gemini || []).map((account) => ({
    ...account,
    platform: account.platform || 'gemini'
  }))

  const openai = [
    ...(source.openai || []).map((account) => ({
      ...account,
      platform: account.platform || 'openai'
    })),
    ...(source.openaiResponses || []).map((account) => ({
      ...account,
      platform: account.platform || 'openai-responses'
    }))
  ]

  return {
    claude: source.claude || [],
    gemini,
    openai,
    bedrock: source.bedrock || [],
    droid: (source.droid || []).map((account) => ({
      ...account,
      platform: account.platform || 'droid'
    })),
    grok: (source.grok || []).map((account) => ({
      ...account,
      platform: account.platform || 'grok'
    })),
    claudeGroups: source.claudeGroups || [],
    geminiGroups: source.geminiGroups || [],
    openaiGroups: source.openaiGroups || [],
    droidGroups: source.droidGroups || [],
    grokGroups: source.grokGroups || []
  }
}

export const loadApiKeyAccountLookup = async ({ forceRefresh = false } = {}) => {
  const now = Date.now()
  if (!forceRefresh && cachedSnapshot && now - cachedAt < ACCOUNT_LOOKUP_TTL_MS) {
    return cachedSnapshot
  }
  if (!forceRefresh && inFlightPromise) {
    return inFlightPromise
  }
  const promise = fetchAccountLookupSnapshot().then((snapshot) => {
    cachedSnapshot = snapshot
    cachedAt = Date.now()
    return snapshot
  })
  inFlightPromise = promise
  try {
    return await promise
  } finally {
    if (inFlightPromise === promise) {
      inFlightPromise = null
    }
  }
}
