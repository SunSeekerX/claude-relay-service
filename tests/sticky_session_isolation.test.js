import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'

const kvStore = new Map()
const claudeAccounts = new Map()
const openaiAccounts = new Map()
const geminiAccounts = new Map()
const geminiApiAccounts = new Map()
const groups = new Map()
const groupMembers = new Map()

const fakeRedisClient = {
  get: jest.fn(async (key) => (kvStore.has(key) ? kvStore.get(key) : null)),
  setex: jest.fn(async (key, _ttl, value) => {
    kvStore.set(key, value)
    return 'OK'
  }),
  del: jest.fn(async (...keys) => {
    const flat = keys.flat()
    let count = 0
    for (const k of flat) {
      if (kvStore.delete(k)) count += 1
    }
    return count
  }),
  ttl: jest.fn(async (key) => (kvStore.has(key) ? 3600 : -2)),
  expire: jest.fn(async () => 1),
}

await jest.unstable_mockModule('../src/infra/redis.js', () => ({
  redis: {
    getClientSafe: () => fakeRedisClient,
    getClaudeAccount: jest.fn(async (id) => claudeAccounts.get(id) || null),
    getAllClaudeAccounts: jest.fn(async () => [...claudeAccounts.values()]),
    getConsoleAccountConcurrency: jest.fn(async () => 0),
    getOpenaiResponsesAccountConcurrency: jest.fn(async () => 0),
    batchGetAccountDailyCost: jest.fn(async () => new Map()),
    batchGetConcurrency: jest.fn(async () => new Map()),
  },
}))

await jest.unstable_mockModule('../src/common/logger.js', () => ({
  logger: Object.fromEntries(['debug', 'info', 'warn', 'error', 'success'].map((m) => [m, jest.fn()])),
}))

await jest.unstable_mockModule('../src/modules/account/account_group_service.js', () => ({
  accountGroupService: {
    getGroup: jest.fn(async (id) => groups.get(id) || null),
    getGroupMembers: jest.fn(async (id) => groupMembers.get(id) || []),
    getAllGroups: jest.fn(async () => [...groups.values()]),
  },
}))

await jest.unstable_mockModule('../src/modules/relay/relay_upstream_error_helper.js', () => ({
  isTempUnavailable: jest.fn(async () => false),
  batchIsTempUnavailable: jest.fn(async () => new Map()),
  markTempUnavailable: jest.fn(async () => {}),
}))

await jest.unstable_mockModule('../src/modules/account/account_claude_service.js', () => ({
  claudeAccountService: {
    isAccountRateLimited: jest.fn(async () => false),
    isAccountOverloaded: jest.fn(async () => false),
    isAccountModelRateLimited: jest.fn(async () => false),
    getAccountRateLimitInfo: jest.fn(async () => null),
    getAccountModelRateLimitInfo: jest.fn(async () => null),
  },
}))

await jest.unstable_mockModule('../src/modules/account/account_claude_console_service.js', () => ({
  claudeConsoleAccountService: {
    getAccount: jest.fn(async () => null),
    getAllAccounts: jest.fn(async () => []),
  },
}))

await jest.unstable_mockModule('../src/modules/account/account_bedrock_service.js', () => ({
  bedrockAccountService: {
    getAccount: jest.fn(async () => ({ success: false, data: null })),
    getAllAccounts: jest.fn(async () => ({ success: true, data: [] })),
  },
}))

await jest.unstable_mockModule('../src/modules/account/account_ccr_service.js', () => ({
  ccrAccountService: {
    getAccount: jest.fn(async () => null),
    getAllAccounts: jest.fn(async () => []),
  },
}))

await jest.unstable_mockModule('../src/modules/account/account_openai_service.js', () => ({
  getAccount: jest.fn(async (id) => openaiAccounts.get(id) || null),
  getAllAccounts: jest.fn(async () => [...openaiAccounts.values()]),
  isTokenExpired: jest.fn(() => false),
  recordUsage: jest.fn(async () => {}),
  setAccountRateLimited: jest.fn(async () => {}),
}))

await jest.unstable_mockModule('../src/modules/account/account_openai_responses_service.js', () => ({
  openaiResponsesAccountService: {
    getAccount: jest.fn(async () => null),
    getAllAccounts: jest.fn(async () => []),
    recordUsage: jest.fn(async () => {}),
  },
}))

await jest.unstable_mockModule('../src/modules/account/account_gemini_service.js', () => ({
  getAccount: jest.fn(async (id) => geminiAccounts.get(id) || null),
  getAllAccounts: jest.fn(async () => [...geminiAccounts.values()]),
  isTokenExpired: jest.fn(() => false),
  markAccountUsed: jest.fn(async () => {}),
  normalizeOauthProvider: (p) => (p === 'antigravity' ? 'antigravity' : 'gemini-cli'),
}))

await jest.unstable_mockModule('../src/modules/account/account_gemini_api_service.js', () => ({
  geminiApiAccountService: {
    getAccount: jest.fn(async (id) => geminiApiAccounts.get(id) || null),
    getAllAccounts: jest.fn(async () => [...geminiApiAccounts.values()]),
    markAccountUsed: jest.fn(async () => {}),
  },
}))

const { buildStickyScope, scopeStickySessionHash } = await import('../src/modules/relay/relay_sticky_scope.js')
const { invalidateExclusiveMemberCache } = await import('../src/modules/account/account_group_policy.js')
const { unifiedClaudeScheduler } = await import('../src/modules/relay/relay_unified_claude_scheduler.js')
const { unifiedOpenAIScheduler } = await import('../src/modules/relay/relay_unified_openai_scheduler.js')
const { unifiedGeminiScheduler } = await import('../src/modules/relay/relay_unified_gemini_scheduler.js')

const mulberry32 = (seed) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

beforeEach(() => {
  kvStore.clear()
  claudeAccounts.clear()
  openaiAccounts.clear()
  geminiAccounts.clear()
  geminiApiAccounts.clear()
  groups.clear()
  groupMembers.clear()
  invalidateExclusiveMemberCache()
  unifiedClaudeScheduler._stickyTracker.clear()
  unifiedOpenAIScheduler._stickyTracker.clear()
  unifiedGeminiScheduler._stickyTracker.clear()
  jest.clearAllMocks()
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('Sticky session namespace isolation (property + counterexample tests)', () => {
  test('property: 250 random scopes produce strictly isolated session keys across shared, group, and tenant bindings', () => {
    const rand = mulberry32(20270101)
    const token = () => Math.floor(rand() * 1e9).toString(36)

    for (let i = 0; i < 250; i++) {
      const sessionHash = `sess_${token()}`
      const g1 = `grp_${token()}`
      const g2 = `grp_${token()}_alt`
      const k1 = `key_${token()}`
      const k2 = `key_${token()}_other`

      const sGroup1 = scopeStickySessionHash(sessionHash, buildStickyScope({ kind: 'group', groupId: g1, apiKeyId: k1 }))
      const sGroup2 = scopeStickySessionHash(sessionHash, buildStickyScope({ kind: 'group', groupId: g2, apiKeyId: k1 }))
      const sShared1 = scopeStickySessionHash(sessionHash, buildStickyScope({ kind: 'shared', apiKeyId: k1 }))
      const sShared2 = scopeStickySessionHash(sessionHash, buildStickyScope({ kind: 'shared', apiKeyId: k2 }))
      const sCcr1 = scopeStickySessionHash(sessionHash, buildStickyScope({ kind: 'ccr', apiKeyId: k1 }))

      const distinct = new Set([sGroup1, sGroup2, sShared1, sShared2, sCcr1, sessionHash])
      expect(distinct.size).toBe(6)
    }
  })

  test('Claude P0 counterexample: shared-pool key cannot hijack VIP exclusive group account via identical sessionHash or injected Redis sticky entry', async () => {
    groups.set('G_vip', {
      id: 'G_vip',
      name: 'VIP Exclusive',
      platform: 'claude',
      isExclusive: true,
      claudeCodeOnly: true,
      modelWhitelist: ['claude-sonnet-4-5'],
    })
    groupMembers.set('G_vip', ['A_vip'])

    claudeAccounts.set('A_vip', {
      id: 'A_vip',
      name: 'VIP Account',
      isActive: 'true',
      status: 'active',
      schedulable: 'true',
      accountType: 'shared',
      priority: '1',
      lastUsedAt: '0',
    })
    claudeAccounts.set('A_shared', {
      id: 'A_shared',
      name: 'Shared Account',
      isActive: 'true',
      status: 'active',
      schedulable: 'true',
      accountType: 'shared',
      priority: '50',
      lastUsedAt: '0',
    })

    const sharedHash = 'common_system_prompt_hash'
    const vipKey = { id: 'K_vip', name: 'VIP', claudeAccountId: 'group:G_vip', _isClaudeCode: true }
    const freeKey = { id: 'K_free', name: 'Free', _isClaudeCode: false }

    // T1: VIP key creates sticky session in exclusive group
    const vipPick = await unifiedClaudeScheduler.selectAccountForApiKey(vipKey, sharedHash, 'claude-sonnet-4-5')
    expect(vipPick).toEqual({ accountId: 'A_vip', accountType: 'claude-official' })

    // T2: Free shared-pool key sends identical sessionHash -> MUST NOT get A_vip!
    const freePick = await unifiedClaudeScheduler.selectAccountForApiKey(freeKey, sharedHash, 'claude-opus-4-6')
    expect(freePick).toEqual({ accountId: 'A_shared', accountType: 'claude-official' })

    // T3: Defense-in-depth — even if A_vip is forcibly injected into K_free's scoped sticky key, policy re-check rejects & evicts it
    const freeScope = buildStickyScope({ kind: 'shared', apiKeyId: 'K_free' })
    await unifiedClaudeScheduler._setSessionMapping(sharedHash, 'A_vip', 'claude-official', freeScope)
    const freePickAfterPoison = await unifiedClaudeScheduler.selectAccountForApiKey(freeKey, sharedHash, 'claude-opus-4-6')
    expect(freePickAfterPoison).toEqual({ accountId: 'A_shared', accountType: 'claude-official' })

    // T4: Group policy (claudeCodeOnly & modelWhitelist) is re-verified on every sticky hit
    await expect(
      unifiedClaudeScheduler.selectAccountForApiKey({ ...vipKey, _isClaudeCode: false }, sharedHash, 'claude-sonnet-4-5'),
    ).rejects.toMatchObject({ statusCode: 403 })
    await expect(
      unifiedClaudeScheduler.selectAccountForApiKey(vipKey, sharedHash, 'claude-opus-4-6'),
    ).rejects.toMatchObject({ statusCode: 400 })

    // T5: clearSessionMapping(sharedHash) without scope clears tracked scoped entries
    const sizeBeforeClear = kvStore.size
    expect(sizeBeforeClear).toBeGreaterThanOrEqual(2)
    await unifiedClaudeScheduler.clearSessionMapping(sharedHash)
    expect(kvStore.size).toBe(0)
  })

  test('OpenAI P0 counterexample: shared-pool key cannot hijack exclusive group or dedicated account via sticky hash', async () => {
    groups.set('G_oai_vip', {
      id: 'G_oai_vip',
      name: 'OpenAI VIP',
      platform: 'openai',
      isExclusive: true,
    })
    groupMembers.set('G_oai_vip', ['OAI_vip'])

    openaiAccounts.set('OAI_vip', {
      id: 'OAI_vip',
      name: 'VIP OAI',
      isActive: true,
      status: 'active',
      schedulable: true,
      accountType: 'shared',
      priority: 1,
      lastUsedAt: '0',
    })
    openaiAccounts.set('OAI_shared', {
      id: 'OAI_shared',
      name: 'Shared OAI',
      isActive: true,
      status: 'active',
      schedulable: true,
      accountType: 'shared',
      priority: 50,
      lastUsedAt: '0',
    })

    const sharedHash = 'oai_common_hash'
    const vipKey = { id: 'K_oai_vip', name: 'VIP', openaiAccountId: 'group:G_oai_vip' }
    const freeKey = { id: 'K_oai_free', name: 'Free' }

    const vipPick = await unifiedOpenAIScheduler.selectAccountForApiKey(vipKey, sharedHash, 'gpt-5')
    expect(vipPick).toEqual({ accountId: 'OAI_vip', accountType: 'openai' })

    const freePick = await unifiedOpenAIScheduler.selectAccountForApiKey(freeKey, sharedHash, 'gpt-5')
    expect(freePick).toEqual({ accountId: 'OAI_shared', accountType: 'openai' })

    // Poisoned sticky entry pointing to exclusive account is rejected
    const freeScope = buildStickyScope({ kind: 'shared', apiKeyId: 'K_oai_free' })
    await unifiedOpenAIScheduler._setSessionMapping(sharedHash, 'OAI_vip', 'openai', freeScope)
    const freePickAfterPoison = await unifiedOpenAIScheduler.selectAccountForApiKey(freeKey, sharedHash, 'gpt-5')
    expect(freePickAfterPoison).toEqual({ accountId: 'OAI_shared', accountType: 'openai' })
  })

  test('Gemini P0 counterexample: sticky hit enforces namespace isolation, exclusive groups, allowApiAccounts, model support, and pinnedAccountId', async () => {
    groups.set('G_gem_vip', {
      id: 'G_gem_vip',
      name: 'Gemini VIP',
      platform: 'gemini',
      isExclusive: true,
    })
    groupMembers.set('G_gem_vip', ['GEM_vip'])

    geminiAccounts.set('GEM_vip', {
      id: 'GEM_vip',
      name: 'VIP Gemini',
      isActive: true,
      status: 'active',
      schedulable: true,
      accountType: 'shared',
      oauthProvider: 'gemini-cli',
      supportedModels: ['gemini-2.5-pro'],
      priority: 1,
      lastUsedAt: '0',
    })
    geminiAccounts.set('GEM_shared_a', {
      id: 'GEM_shared_a',
      name: 'Shared Gemini A',
      isActive: true,
      status: 'active',
      schedulable: true,
      accountType: 'shared',
      oauthProvider: 'gemini-cli',
      supportedModels: ['gemini-2.5-flash'],
      priority: 10,
      lastUsedAt: '0',
    })
    geminiAccounts.set('GEM_shared_b', {
      id: 'GEM_shared_b',
      name: 'Shared Gemini B',
      isActive: true,
      status: 'active',
      schedulable: true,
      accountType: 'shared',
      oauthProvider: 'gemini-cli',
      supportedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      priority: 20,
      lastUsedAt: '0',
    })
    geminiApiAccounts.set('GEM_api_shared', {
      id: 'GEM_api_shared',
      name: 'Shared Gemini API',
      isActive: true,
      status: 'active',
      schedulable: true,
      accountType: 'shared',
      supportedModels: ['gemini-2.5-flash'],
      priority: 5,
      lastUsedAt: '0',
    })

    const sharedHash = 'gem_common_hash'
    const vipKey = { id: 'K_gem_vip', name: 'VIP', geminiAccountId: 'group:G_gem_vip' }
    const freeKey = { id: 'K_gem_free', name: 'Free' }

    // 1. VIP exclusive group gets GEM_vip
    const vipPick = await unifiedGeminiScheduler.selectAccountForApiKey(vipKey, sharedHash, 'gemini-2.5-pro')
    expect(vipPick).toEqual({ accountId: 'GEM_vip', accountType: 'gemini' })

    // 2. Free shared key cannot hijack GEM_vip via same sessionHash
    const freePick1 = await unifiedGeminiScheduler.selectAccountForApiKey(freeKey, sharedHash, 'gemini-2.5-flash', {
      allowApiAccounts: false,
    })
    expect(freePick1).toEqual({ accountId: 'GEM_shared_a', accountType: 'gemini' })

    // 3. Switching to a model unsupported by sticky GEM_shared_a (gemini-2.5-pro) re-checks model support and selects GEM_shared_b
    const freePick2 = await unifiedGeminiScheduler.selectAccountForApiKey(freeKey, sharedHash, 'gemini-2.5-pro', {
      allowApiAccounts: false,
    })
    expect(freePick2).toEqual({ accountId: 'GEM_shared_b', accountType: 'gemini' })

    // 4. pinnedAccountId is respected even when sticky points to GEM_shared_b
    const pinnedPick = await unifiedGeminiScheduler.selectAccountForApiKey(freeKey, sharedHash, 'gemini-2.5-flash', {
      allowApiAccounts: false,
      pinnedAccountId: 'GEM_shared_a',
    })
    expect(pinnedPick).toEqual({ accountId: 'GEM_shared_a', accountType: 'gemini' })

    // 5. allowApiAccounts=false rejects a sticky entry pointing to a gemini-api account
    const freeScope = buildStickyScope({ kind: 'shared', apiKeyId: 'K_gem_free' })
    await unifiedGeminiScheduler._setSessionMapping(sharedHash, 'GEM_api_shared', 'gemini-api', null, freeScope)
    const nonApiPick = await unifiedGeminiScheduler.selectAccountForApiKey(freeKey, sharedHash, 'gemini-2.5-flash', {
      allowApiAccounts: false,
    })
    expect(nonApiPick.accountType).toBe('gemini')
  })
})
