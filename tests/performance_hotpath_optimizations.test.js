import crypto from 'node:crypto'
import { describe, expect, jest, test } from '@jest/globals'
import stringSimilarity from 'string-similarity'
import {
  bestSimilarity,
  bestSimilarityByTemplates,
  getSimilarityCacheStats,
  promptMap,
  normalizePrompt,
} from '../src/modules/relay/relay_contents.js'
import {
  signClaudeMessagesBody,
  signClaudeMessagesBodyToBuffer,
} from '../src/modules/relay/relay_claude_cch_signing.js'
import { rewriteRouteModelFrame } from '../src/modules/relay/relay_route_model.js'
import { IncrementalSSEParser, parseSSEEvent } from '../src/modules/relay/relay_sse_parser.js'
import { stripEncryptedReasoningContent } from '../src/modules/relay/relay_grok_protocol.js'
import { mediaSourceToGeminiPart } from '../src/modules/relay/translator/relay_translator_gemini_parts.js'
import { applyRules } from '../src/modules/relay/relay_request_body_rule_service.js'
import { countContentCtok } from '../src/modules/tokenizer/tokenizer_ctok.js'
import { LRUCache } from '../src/common/lru_cache.js'
import { sortAccountsByPriority, createEncryptor } from '../src/common/common_helper.js'
import { sanitizeRequestBodySnapshot } from '../src/modules/relay/relay_request_detail_helper.js'
import { buildAccessLogPayload } from '../src/common/http_access_log.js'
import { attach as attachAccountModelStore } from '../src/infra/redis_account_model_store.js'
import { attach as attachUsageStatsStore } from '../src/infra/redis_usage_stats_store.js'
import { attach as attachConcurrencyStore } from '../src/infra/redis_concurrency_store.js'
import { attach as attachCostStatsStore } from '../src/infra/redis_cost_stats_store.js'
import { attach as attachScanBatchStore } from '../src/infra/redis_scan_batch_store.js'
import { redis } from '../src/infra/redis.js'
import {
  getAllAccounts as getAllGeminiAccounts,
  isTokenExpired as isGeminiTokenExpired,
  markAccountUsed as markGeminiAccountUsed,
} from '../src/modules/account/account_gemini_service.js'
import { geminiApiAccountService } from '../src/modules/account/account_gemini_api_service.js'
import {
  isTokenExpired as isOpenAITokenExpired,
  updateAccountUsage as updateOpenAIAccountUsage,
} from '../src/modules/account/account_openai_service.js'
import { unifiedGeminiScheduler } from '../src/modules/relay/relay_unified_gemini_scheduler.js'
import { ProxyHelper } from '../src/modules/proxy/proxy_helper.js'
import { proxyPoolService } from '../src/modules/proxy/proxy_pool_service.js'
import * as proxyPoolCore from '../src/modules/proxy/proxy_pool_core.js'

describe('Performance hot-path optimizations equivalence & regressions', () => {
  test('bestSimilarityByTemplates matches string-similarity Dice math across exact, placeholder, and non-CC inputs', () => {
    const templateValues = Object.values(promptMap)
    // Exact template match -> score === 1
    const exact1 = bestSimilarityByTemplates(templateValues[0])
    expect(exact1.bestScore).toBe(1)
    expect(exact1.templateId).toBeDefined()

    // Billing header template with dynamic values
    const billing = bestSimilarityByTemplates(
      'x-anthropic-billing-header: cc_version=2.1.100.abc; cc_entrypoint=cli; cch=00000;',
    )
    expect(billing.bestScore).toBeGreaterThanOrEqual(0.8)

    // Non-CC arbitrary prompt -> exact match with best plain string-similarity score across all non-placeholder templates
    const nonCc = `You are a helpful coding assistant specializing in distributed databases and query optimization. ${'Please analyze the following SQL execution plan and recommend indexes.'.repeat(
      8,
    )}`
    const nonCcCold = bestSimilarityByTemplates(nonCc)
    const nonCcWarm = bestSimilarityByTemplates(nonCc)
    expect(nonCcWarm).toEqual(nonCcCold)
    expect(bestSimilarity(nonCc).bestScore).toBe(nonCcCold.bestScore)
    expect(nonCcCold.bestScore).toBeGreaterThan(0)
    expect(nonCcCold.bestScore).toBeLessThan(0.5)

    // Compare against stringSimilarity on a concrete template without placeholders
    const normalizedNonCc = normalizePrompt(nonCc)
    const plainScores = templateValues
      .filter((t) => !t.includes('{{'))
      .map((t) => stringSimilarity.compareTwoStrings(normalizedNonCc, normalizePrompt(t)))
    expect(nonCcCold.bestScore).toBeGreaterThanOrEqual(Math.max(...plainScores) - 1e-12)

    // Empty / whitespace input -> score 0
    expect(bestSimilarityByTemplates('').bestScore).toBe(0)
    expect(bestSimilarityByTemplates('   ').bestScore).toBe(0)
  })

  test('signClaudeMessagesBody and signClaudeMessagesBodyToBuffer produce identical deterministic signatures', async () => {
    const body = {
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      fallbacks: ['claude-haiku-4-5'],
      fallback_credit_token: 'tok-xyz',
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.100.aaa; cc_entrypoint=cli; cch=00000;' },
        { type: 'text', text: 'Nested "quoted \\"model\\": \\"fake\\"" and 中文内容 🚀' },
      ],
      messages: [
        {
          role: 'user',
          content: 'Check {"model": "ignored", "max_tokens": 999} inside string literal.',
        },
      ],
    }
    const raw = JSON.stringify(body)
    const signedStr = await signClaudeMessagesBody(raw, body)
    const signedBuf = await signClaudeMessagesBodyToBuffer(raw, body)

    expect(signedBuf.toString('utf8')).toBe(signedStr)
    expect(signedStr).not.toContain('cch=00000')
    expect(signedStr).toMatch(/cch=[0-9a-f]{5};/)
    // Deterministic across repeated runs
    expect(await signClaudeMessagesBody(raw, body)).toBe(signedStr)
  })

  test('rewriteRouteModelFrame fast-skips frames without model and rewrites frames with model accurately', () => {
    const deltaFrame =
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n'
    expect(rewriteRouteModelFrame(deltaFrame, 'my-alias')).toBe(deltaFrame)

    const startFrame =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-6"}}\n\n'
    const rewritten = rewriteRouteModelFrame(startFrame, 'my-alias')
    expect(rewritten).toContain('"model":"my-alias"')
    expect(rewritten).not.toContain('"model":"claude-sonnet-4-6"')
  })

  test('IncrementalSSEParser handles string pass-through, Buffer chunks, CRLF, multi-line data, and [DONE]', () => {
    const parser = new IncrementalSSEParser()
    const frames1 = parser.feedFrames('event: ping\r\ndata: {"type":"ping"}\r\n\r\ndata: [DO')
    const frames2 = parser.feedFrames(Buffer.from('NE]\n\ndata: line1\ndata: line2\n\n'))
    const tail = parser.finishFrames()

    expect(frames1).toHaveLength(1)
    expect(parseSSEEvent(frames1[0])).toEqual({ type: 'data', name: 'ping', data: { type: 'ping' } })
    expect(frames2).toHaveLength(2)
    expect(parseSSEEvent(frames2[0])).toEqual({ type: 'done', name: '' })
    expect(parseSSEEvent(frames2[1])).toMatchObject({ type: 'invalid', name: '', raw: 'line1\nline2' })
    expect(tail).toHaveLength(0)
  })

  test('stripEncryptedReasoningContent avoids cloning clean bodies and strips encrypted_content immutably', () => {
    const clean = { model: 'grok-4', input: [{ type: 'message', content: 'hi' }] }
    const cleanRes = stripEncryptedReasoningContent(clean)
    expect(cleanRes.changed).toBe(false)
    expect(cleanRes.body).toBe(clean)

    const dirty = {
      model: 'grok-4',
      input: [
        { type: 'reasoning', encrypted_content: 'enc-123', summary: [{ text: 'ok' }] },
        { type: 'message', content: 'hi' },
      ],
    }
    const stripped = stripEncryptedReasoningContent(dirty)
    expect(stripped.changed).toBe(true)
    expect(stripped.body).not.toBe(dirty)
    expect(stripped.body.input[0]).not.toHaveProperty('encrypted_content')
    expect(dirty.input[0].encrypted_content).toBe('enc-123')
  })

  test('mediaSourceToGeminiPart parses large data URLs without catastrophic regex backtracking', () => {
    const b64 = Buffer.alloc(64 * 1024, 0x41).toString('base64')
    const dataUrl = `data:image/png;base64,${b64}`
    const part = mediaSourceToGeminiPart(dataUrl)
    expect(part).toEqual({ inlineData: { mimeType: 'image/png', data: b64 } })

    const spacedUrl = `data:image/jpeg;base64, ${b64.slice(0, 100)}\n${b64.slice(100, 200)} `
    const spacedPart = mediaSourceToGeminiPart(spacedUrl)
    expect(spacedPart).toEqual({ inlineData: { mimeType: 'image/jpeg', data: b64.slice(0, 200) } })
  })

  test('applyRules updates nested paths immutably without mutating original body', () => {
    const body = { model: 'gpt-5', reasoning: { effort: 'low' }, input: [{ role: 'user', content: 'hi' }] }
    const rules = [{ path: 'reasoning.effort', valueType: 'string', value: 'high' }]
    const out = applyRules(body, rules)
    expect(out).not.toBe(body)
    expect(out.reasoning.effort).toBe('high')
    expect(body.reasoning.effort).toBe('low')
    expect(out.input).toBe(body.input) // untouched branch shared via structural sharing
  })

  test('countContentCtok returns positive deterministic counts for mixed ASCII, code, and Unicode text', () => {
    const sample = 'function add(a, b) { return a + b } // 你好世界 Hello WORLD 12345'
    const c1 = countContentCtok(sample, 'claude-sonnet-4-5')
    const c2 = countContentCtok(sample, 'claude-sonnet-4-5')
    expect(c1).toBeGreaterThan(0)
    expect(c1).toBe(c2)
    expect(countContentCtok('', 'claude-sonnet-4-5')).toBe(1)
  })

  test('LRUCache, sortAccountsByPriority, and createEncryptor preserve exact semantics', () => {
    const cache = new LRUCache(3)
    cache.set('a', 1, 60000)
    cache.set('b', 2, 60000)
    cache.set('c', 3, 60000)
    expect(cache.get('a')).toBe(1) // refreshes 'a'
    cache.set('d', 4, 60000) // evicts 'b'
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(1)

    const sorted = sortAccountsByPriority([
      { id: '1', priority: 50, lastUsedAt: '2026-01-02T00:00:00Z' },
      { id: '2', priority: 10, lastUsedAt: '2026-01-03T00:00:00Z' },
      { id: '3', priority: 50, lastUsedAt: '2026-01-01T00:00:00Z' },
    ])
    expect(sorted.map((a) => a.id)).toEqual(['2', '3', '1'])

    const enc = createEncryptor('unit-test-salt')
    const ct = enc.encrypt('super-secret-value')
    expect(enc.decrypt(ct)).toBe('super-secret-value')
    expect(enc.decrypt(ct)).toBe('super-secret-value')
    expect(enc.getStats().hits).toBeGreaterThanOrEqual(1)
  })

  test('sanitizeRequestBodySnapshot & buildAccessLogPayload compact mode skip wasted work', () => {
    const payload = { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hello' }] }
    const snap = sanitizeRequestBodySnapshot(payload, { maxTotalChars: Number.MAX_SAFE_INTEGER })
    expect(snap.model).toBe('claude-sonnet-4-6')

    const compact = buildAccessLogPayload({
      statusCode: 200,
      method: 'POST',
      url: '/api/v1/messages',
      durationMs: 12,
      requestBody: payload,
      includeConsoleDetails: false,
    })
    expect(compact.consoleMeta.req).toBeUndefined()
    expect(compact.fileMeta.req).toBeDefined()
  })

  test('isTokenExpired uses tokenExpiresAt when present from getAllAccounts()', () => {
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString()
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()

    // From getAllAccounts(): expiresAt holds subscriptionExpiresAt (null), tokenExpiresAt holds OAuth expiry
    expect(isGeminiTokenExpired({ tokenExpiresAt: futureIso, expiresAt: null })).toBe(false)
    expect(isGeminiTokenExpired({ tokenExpiresAt: pastIso, expiresAt: futureIso })).toBe(true)
    expect(isGeminiTokenExpired({ expiresAt: futureIso })).toBe(false)

    expect(isOpenAITokenExpired({ tokenExpiresAt: futureIso, expiresAt: pastIso })).toBe(false)
    expect(isOpenAITokenExpired({ tokenExpiresAt: pastIso, expiresAt: null })).toBe(true)
  })

  test('redis_account_model_store uses indexed lookup + batch read with zero SCAN', async () => {
    const mockRedis = {
      getAllIdsByIndex: jest.fn(async () => ['acc1', 'acc2']),
      batchHgetallChunked: jest.fn(async () => [
        { id: 'acc1', isActive: 'true' },
        { id: 'acc2', isActive: 'true' },
      ]),
      scanKeys: jest.fn(),
      getClientSafe: () => ({}),
    }
    attachAccountModelStore(mockRedis)
    const rows = await mockRedis.getAccountModelStates('openai-responses')
    expect(rows).toHaveLength(2)
    expect(mockRedis.getAllIdsByIndex).toHaveBeenCalledTimes(1)
    expect(mockRedis.batchHgetallChunked).toHaveBeenCalledTimes(1)
    expect(mockRedis.scanKeys).not.toHaveBeenCalled()
  })

  test('incrementAccountUsage executes in a single pipeline and skips zero optional fields', async () => {
    const ops = []
    const pipeline = {
      hincrby: jest.fn((k, f, v) => {
        ops.push(['hincrby', k, f, v])
        return pipeline
      }),
      hincrbyfloat: jest.fn((k, f, v) => {
        ops.push(['hincrbyfloat', k, f, v])
        return pipeline
      }),
      expire: jest.fn((k, ttl) => {
        ops.push(['expire', k, ttl])
        return pipeline
      }),
      sadd: jest.fn((k, v) => {
        ops.push(['sadd', k, v])
        return pipeline
      }),
      del: jest.fn((...keys) => {
        ops.push(['del', ...keys])
        return pipeline
      }),
      exec: jest.fn(async () => []),
    }
    const mockRedis = {
      client: { pipeline: jest.fn(() => pipeline) },
      getDateStringInTimezone: () => '2026-12-05',
      getHourInTimezone: () => 17,
      getDateInTimezone: () => new Date(Date.UTC(2026, 11, 5, 17, 0, 0)),
    }
    attachUsageStatsStore(mockRedis)
    await mockRedis.incrementAccountUsage('acc-1', 150, 100, 50, 0, 0, 0, 0, 'gpt-5', false, 0.01, true)
    expect(mockRedis.client.pipeline).toHaveBeenCalledTimes(1)
    expect(pipeline.exec).toHaveBeenCalledTimes(1)
    // Zero cache tokens should not generate wasted hincrby calls
    expect(ops.some(([, , field]) => field === 'ephemeral5mTokens')).toBe(false)
    expect(ops.some(([, , field]) => field === 'cacheCreateTokens')).toBe(false)
  })

  test('batchGetConcurrency pipelines all keys in 1 RTT and getCostStats uses 1 MGET', async () => {
    const concPipeline = {
      eval: jest.fn(() => concPipeline),
      exec: jest.fn(async () => [
        [null, 3],
        [null, 1],
      ]),
    }
    const mockConcRedis = {
      client: { pipeline: jest.fn(() => concPipeline) },
    }
    attachConcurrencyStore(mockConcRedis)
    const map = await mockConcRedis.batchGetConcurrency(['console_account:a1', 'console_account:a2'])
    expect(concPipeline.eval).toHaveBeenCalledTimes(2)
    expect(concPipeline.exec).toHaveBeenCalledTimes(1)
    expect(map.get('console_account:a1')).toBe(3)
    expect(map.get('console_account:a2')).toBe(1)

    const mget = jest.fn(async () => ['1.5', '10.2', '25.8', '1.2', '8.0', '20.0'])
    const mockCostRedis = {
      client: { mget },
      getDateStringInTimezone: () => '2026-12-05',
      getDateInTimezone: () => new Date(Date.UTC(2026, 11, 5, 17, 0, 0)),
    }
    attachCostStatsStore(mockCostRedis)
    const stats = await mockCostRedis.getCostStats('key-1')
    expect(mget).toHaveBeenCalledTimes(1)
    expect(stats).toEqual({
      daily: 1.5,
      monthly: 10.2,
      hourly: 25.8,
      total: 1.2,
      realTotal: 8.0,
      realDaily: 20.0,
    })
  })

  // === 独立审查 10 项缺陷回归用例 ===

  test('[P1 #1] Gemini getAllAccounts parses supportedModels JSON and scheduler checks models safely', async () => {
    const origGetClientSafe = redis.getClientSafe
    const origGetAllIdsByIndex = redis.getAllIdsByIndex
    const origBatchHgetallChunked = redis.batchHgetallChunked
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString()
    try {
      redis.getClientSafe = () => ({})
      redis.getAllIdsByIndex = async () => ['g-empty', 'g-scoped']
      redis.batchHgetallChunked = async () => [
        {
          id: 'g-empty',
          name: 'Gemini Empty Models',
          isActive: 'true',
          accountType: 'shared',
          schedulable: 'true',
          expiresAt: futureIso,
          supportedModels: '[]',
        },
        {
          id: 'g-scoped',
          name: 'Gemini Scoped Models',
          isActive: 'true',
          accountType: 'shared',
          schedulable: 'true',
          expiresAt: futureIso,
          supportedModels: '["gemini-2.5-pro"]',
        },
      ]

      const accounts = await getAllGeminiAccounts()
      expect(accounts).toHaveLength(2)
      expect(Array.isArray(accounts[0].supportedModels)).toBe(true)
      expect(accounts[0].supportedModels).toEqual([])
      expect(accounts[1].supportedModels).toEqual(['gemini-2.5-pro'])
      expect(isGeminiTokenExpired(accounts[0])).toBe(false)

      // 调度器对已解析数组和原始字符串均不抛 TypeError
      expect(unifiedGeminiScheduler._isGeminiModelSupported(accounts[0], 'gemini-2.5-flash')).toBe(true)
      expect(unifiedGeminiScheduler._isGeminiModelSupported(accounts[1], 'gemini-2.5-pro')).toBe(true)
      expect(unifiedGeminiScheduler._isGeminiModelSupported(accounts[1], 'gemini-2.5-flash')).toBe(false)
      expect(unifiedGeminiScheduler._isGeminiModelSupported({ supportedModels: '[]' }, 'gemini-2.5-flash')).toBe(true)
      expect(
        unifiedGeminiScheduler._isGeminiModelSupported({ supportedModels: '["gemini-2.5-pro"]' }, 'gemini-2.5-flash'),
      ).toBe(false)
    } finally {
      redis.getClientSafe = origGetClientSafe
      redis.getAllIdsByIndex = origGetAllIdsByIndex
      redis.batchHgetallChunked = origBatchHgetallChunked
    }
  })

  test('[P1 #2] ProxyPoolService syncStatsToRedis rebuilds routes via groupIds without proxyToGroup error', async () => {
    const origGetClient = redis.getClient
    const origSaveProxyStats = redis.saveProxyStats
    const origIterateProxyStats = redis.iterateProxyStats
    try {
      const service = new proxyPoolService.constructor()
      service.started = true
      service.groupConfigs.set('g1', { id: 'g1', name: 'G1', status: 1 })
      service.groupProxyIds.set('g1', new Set(['p1', 'p2']))
      service.proxyConfigs.set('p1', {
        id: 'p1',
        url: 'http://127.0.0.1:8081',
        status: proxyPoolCore.ProxyStatus.ENABLED,
        isHealthy: true,
        baseWeight: 100,
        groupIds: ['g1'],
      })
      service.proxyConfigs.set('p2', {
        id: 'p2',
        url: 'http://127.0.0.1:8082',
        status: proxyPoolCore.ProxyStatus.ENABLED,
        isHealthy: true,
        baseWeight: 100,
        groupIds: ['g1'],
      })

      const s1 = new proxyPoolCore.ProxyRuntimeState('p1', 'openai')
      s1.record(true, 120)
      const s2 = new proxyPoolCore.ProxyRuntimeState('p2', 'openai')
      s2.record(false, 500, 'timeout')

      redis.getClient = () => ({ hdel: async () => 0 })
      redis.saveProxyStats = async () => {}
      redis.iterateProxyStats = async function* () {
        yield { key: 'proxy:stats:p1:openai', value: { shardA: s1.serialize() } }
        yield { key: 'proxy:stats:p2:openai', value: { shardA: s2.serialize() } }
      }

      const rebuildCtxSpy = jest.spyOn(service, 'rebuildContextRouteEntry')
      await expect(service.syncStatsToRedis()).resolves.toBeUndefined()
      // p1 和 p2 同属 g1 与 __all__，sync 结束只应各自重建一次 g1:openai 和 __all__:openai
      expect(rebuildCtxSpy).toHaveBeenCalledTimes(2)
      expect(service.routeTable.has('g1:openai')).toBe(true)
      expect(service.routeTable.has('__all__:openai')).toBe(true)
    } finally {
      redis.getClient = origGetClient
      redis.saveProxyStats = origSaveProxyStats
      redis.iterateProxyStats = origIterateProxyStats
    }
  })

  test('[P1 #3] getAllIdsByIndex atomic temp-key rebuild never leaves partial index on mid-batch failure', async () => {
    const sets = new Map()
    const strings = new Map()
    let failSecondSadd = true
    let saddCalls = 0
    let scanCalls = 0
    const allKeys = Array.from({ length: 1001 }, (_, i) => `item:${i}`)

    const client = {
      scan: async () => {
        scanCalls += 1
        return ['0', allKeys]
      },
      smembers: async (key) => [...(sets.get(key) || [])],
      get: async (key) => strings.get(key) ?? null,
      setex: async (key, _ttl, val) => {
        strings.set(key, val)
      },
      sadd: async (key, ...members) => {
        saddCalls += 1
        if (failSecondSadd && saddCalls === 2) {
          throw new Error('Redis connection lost')
        }
        if (!sets.has(key)) {
          sets.set(key, new Set())
        }
        const target = sets.get(key)
        members.forEach((m) => target.add(m))
        return members.length
      },
      expire: async () => 1,
      del: async (...keys) => {
        keys.forEach((k) => {
          sets.delete(k)
          strings.delete(k)
        })
        return keys.length
      },
      sunionstore: async (dest, ...srcs) => {
        const union = new Set()
        for (const src of srcs) {
          for (const m of sets.get(src) || []) {
            union.add(m)
          }
        }
        sets.set(dest, union)
        return union.size
      },
    }
    client.multi = () => {
      const commands = []
      const transaction = {
        sadd: (...args) => {
          commands.push(['sadd', args])
          return transaction
        },
        expire: (...args) => {
          commands.push(['expire', args])
          return transaction
        },
        exec: async () => {
          const results = []
          for (const [command, args] of commands) {
            try {
              results.push([null, await client[command](...args)])
            } catch (error) {
              results.push([error, null])
            }
          }
          return results
        },
      }
      return transaction
    }
    client.eval = async (_script, _keyCount, indexKey, tmpKey, expectedSize, indexTtl) => {
      if ((sets.get(tmpKey)?.size ?? 0) !== Number(expectedSize)) {
        throw new Error('Index rebuild expired or incomplete')
      }
      const size = await client.sunionstore(indexKey, indexKey, tmpKey)
      if (indexTtl !== '') {
        await client.expire(indexKey, Number(indexTtl))
      }
      await client.del(tmpKey)
      return size
    }

    const store = {
      getClientSafe: () => client,
    }
    attachScanBatchStore(store)

    // 首次第二批 SADD 失败：必须抛错，且正式索引保持空集合（不残留 500 条残缺索引），临时键也被清理
    await expect(store.getAllIdsByIndex('item:index', 'item:*', /^item:(.+)$/)).rejects.toThrow('Redis connection lost')
    expect(sets.get('item:index')?.size || 0).toBe(0)
    expect([...sets.keys()].filter((k) => k.startsWith('__idx_rebuild:'))).toHaveLength(0)

    // 重试恢复：重新 SCAN 并完整建立 1001 条索引
    failSecondSadd = false
    const ids = await store.getAllIdsByIndex('item:index', 'item:*', /^item:(.+)$/)
    expect(ids).toHaveLength(1001)
    expect(scanCalls).toBe(2)
    expect(sets.get('item:index')?.size).toBe(1001)
  })

  test('[P1 #4 & #5] similarity cache isolates short/hash namespaces and refuses to retain huge unmatched prompts', () => {
    const longTemplate = Object.values(promptMap).find((t) => t.length > 256 && !t.includes('{{'))
    expect(longTemplate).toBeDefined()

    const warm = bestSimilarityByTemplates(longTemplate)
    expect(warm.bestScore).toBe(1)

    // 构造旧版裸 hash 键和新版带前缀 hash 键作为短输入提交，均不得命中长模板缓存
    const digest = crypto.createHash('sha256').update(longTemplate).digest('base64')
    const legacyKeyPayload = `${longTemplate.length}:${digest}`
    const prefixedKeyPayload = `h:${longTemplate.length}:${digest}`
    expect(legacyKeyPayload.length).toBeLessThanOrEqual(256)
    expect(prefixedKeyPayload.length).toBeLessThanOrEqual(256)

    const hitLegacy = bestSimilarityByTemplates(legacyKeyPayload)
    const hitPrefixed = bestSimilarityByTemplates(prefixedKeyPayload)
    expect(hitLegacy.bestScore).toBeLessThan(0.2)
    expect(hitPrefixed.bestScore).toBeLessThan(0.2)

    // 超大未匹配正文（110 万字符）不得进入相似度缓存，缓存总字符数严格受预算约束
    const beforeStats = getSimilarityCacheStats()
    const hugePrompt = `unmatched-random-body-${Date.now()}-${'x'.repeat(1_100_000)}`
    const hugeRes = bestSimilarityByTemplates(hugePrompt)
    expect(hugeRes.bestScore).toBeLessThan(0.2)
    const afterStats = getSimilarityCacheStats()
    expect(afterStats.size).toBe(beforeStats.size)
    expect(afterStats.totalChars).toBe(beforeStats.totalChars)
    expect(afterStats.totalChars).toBeLessThanOrEqual(512 * 1024)
  })

  test('[P2 #6] ctok compact Trie handles all 4 Claude profiles accurately with shared v4.7 vocabulary', () => {
    expect(countContentCtok('hello', 'claude-sonnet-4-5')).toBe(1)
    expect(countContentCtok('hello', 'claude-opus-4-7')).toBe(2)
    expect(countContentCtok('hello', 'claude-opus-4-8')).toBe(2)
    expect(countContentCtok('hello', 'claude-opus-5')).toBe(2)
  })

  test('[P2 #7] markAccountUsed / updateAccountUsage updates lastUsedAt every call so equal-priority accounts rotate ABABABAB', async () => {
    const origGetClientSafe = redis.getClientSafe
    let fakeNow = Date.UTC(2026, 11, 5, 10, 0, 0)
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      fakeNow += 10
      return fakeNow
    })
    const hashes = new Map([
      ['gemini_account:A', { id: 'A', priority: '50', lastUsedAt: '' }],
      ['gemini_account:B', { id: 'B', priority: '50', lastUsedAt: '' }],
      ['gemini_api_account:A', { id: 'A', priority: '50', lastUsedAt: '' }],
      ['gemini_api_account:B', { id: 'B', priority: '50', lastUsedAt: '' }],
      ['openai:account:A', { id: 'A', priority: '50', lastUsedAt: '' }],
      ['openai:account:B', { id: 'B', priority: '50', lastUsedAt: '' }],
    ])
    const mockClient = {
      exists: async (key) => (hashes.has(key) ? 1 : 0),
      hset: async (key, field, value) => {
        hashes.get(key)[field] = value
        return 1
      },
      hincrby: async () => 1,
    }
    try {
      redis.getClientSafe = () => mockClient
      const runRotation = async (prefix, markFn) => {
        const chosen = []
        for (let i = 0; i < 8; i++) {
          const candidates = ['A', 'B'].map((id) => ({
            id,
            priority: 50,
            lastUsedAt: hashes.get(`${prefix}${id}`).lastUsedAt || '0',
          }))
          const picked = sortAccountsByPriority(candidates)[0]
          chosen.push(picked.id)
          await markFn(picked.id)
        }
        return chosen
      }

      expect(await runRotation('gemini_account:', markGeminiAccountUsed)).toEqual([
        'A',
        'B',
        'A',
        'B',
        'A',
        'B',
        'A',
        'B',
      ])
      expect(await runRotation('gemini_api_account:', (id) => geminiApiAccountService.markAccountUsed(id))).toEqual([
        'A',
        'B',
        'A',
        'B',
        'A',
        'B',
        'A',
        'B',
      ])
      expect(await runRotation('openai:account:', (id) => updateOpenAIAccountUsage(id, 0))).toEqual([
        'A',
        'B',
        'A',
        'B',
        'A',
        'B',
        'A',
        'B',
      ])
    } finally {
      nowSpy.mockRestore()
      redis.getClientSafe = origGetClientSafe
    }
  })

  test('[P2 #8 & #9] ProxyHelper isolates pipe credentials and never destroys active sockets on LRU eviction', () => {
    const savedCache = new Map(ProxyHelper._agentCache)
    const savedMax = ProxyHelper._maxAgentCacheSize
    try {
      ProxyHelper._agentCache.clear()
      const a1 = ProxyHelper.createProxyAgent({
        type: 'http',
        host: '127.0.0.1',
        port: 8888,
        username: 'alice|tenant',
        password: 'secret',
      })
      const a2 = ProxyHelper.createProxyAgent({
        type: 'http',
        host: '127.0.0.1',
        port: 8888,
        username: 'alice',
        password: 'tenant|secret',
      })
      expect(a1).toBeTruthy()
      expect(a2).toBeTruthy()
      expect(a1).not.toBe(a2)

      // LRU 淘汰测试：带在途活动 socket 的最旧 Agent 禁止调用 destroy()，仅清理空闲 socket
      ProxyHelper._agentCache.clear()
      ProxyHelper._maxAgentCacheSize = 2
      const activeAgent = ProxyHelper.createProxyAgent({ type: 'http', host: '127.0.0.1', port: 9001 })
      const idleAgent = ProxyHelper.createProxyAgent({ type: 'http', host: '127.0.0.1', port: 9002 })

      const activeSocketDestroy = jest.fn()
      const freeSocketDestroy = jest.fn()
      const activeAgentDestroy = jest.spyOn(activeAgent, 'destroy')
      const idleAgentDestroy = jest.spyOn(idleAgent, 'destroy')
      activeAgent.sockets = { 'example.com:443:': [{ destroy: activeSocketDestroy }] }
      activeAgent.freeSockets = { 'example.com:443:': [{ destroy: freeSocketDestroy }] }

      // 第 3 个配置触发淘汰 activeAgent
      ProxyHelper.createProxyAgent({ type: 'http', host: '127.0.0.1', port: 9003 })
      expect(activeAgentDestroy).not.toHaveBeenCalled()
      expect(activeSocketDestroy).not.toHaveBeenCalled()
      expect(freeSocketDestroy).toHaveBeenCalledTimes(1)
      expect(activeAgent.keepAlive).toBe(false)

      // 第 4 个配置触发淘汰完全空闲的 idleAgent -> 正常 destroy()
      ProxyHelper.createProxyAgent({ type: 'http', host: '127.0.0.1', port: 9004 })
      expect(idleAgentDestroy).toHaveBeenCalledTimes(1)
    } finally {
      ProxyHelper._agentCache.clear()
      for (const [k, v] of savedCache) {
        ProxyHelper._agentCache.set(k, v)
      }
      ProxyHelper._maxAgentCacheSize = savedMax
    }
  })

  test('[P2 #10] incrementAccountUsage and OpenAI updateAccountUsage reject when pipeline.exec returns command error', async () => {
    const oomError = new Error('OOM command not allowed when used memory > maxmemory')
    const pipeline = {
      hincrby: jest.fn(() => pipeline),
      hincrbyfloat: jest.fn(() => pipeline),
      hset: jest.fn(() => pipeline),
      expire: jest.fn(() => pipeline),
      sadd: jest.fn(() => pipeline),
      del: jest.fn(() => pipeline),
      exec: jest.fn(async () => [
        [null, 1],
        [oomError, null],
      ]),
    }
    const mockRedis = {
      client: { pipeline: jest.fn(() => pipeline) },
      getDateStringInTimezone: () => '2026-12-05',
      getHourInTimezone: () => 17,
      getDateInTimezone: () => new Date(Date.UTC(2026, 11, 5, 17, 0, 0)),
    }
    attachUsageStatsStore(mockRedis)
    await expect(
      mockRedis.incrementAccountUsage('acc-oom', 150, 100, 50, 0, 0, 0, 0, 'gpt-5', false, 0.01, true),
    ).rejects.toThrow('OOM command not allowed')

    const origGetClientSafe = redis.getClientSafe
    try {
      redis.getClientSafe = () => ({
        exists: async () => 1,
        pipeline: () => pipeline,
      })
      await expect(updateOpenAIAccountUsage('acc-oom', 120)).rejects.toThrow('OOM command not allowed')
    } finally {
      redis.getClientSafe = origGetClientSafe
    }
  })
})
