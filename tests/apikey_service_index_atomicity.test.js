import { jest } from '@jest/globals'
import { redis } from '../src/infra/redis.js'
import { apiKeyService } from '../src/modules/apikey/apikey_service.js'
import { apiKeyIndexService } from '../src/modules/apikey/apikey_index_service.js'
import { costRankService } from '../src/modules/pricing/pricing_cost_rank_service.js'
import { RedisLua } from '../src/infra/redis_lua.js'
// Proxy 捕获 MULTI 上的全部链式调用为 [method, ...args]
const mockMultiCalls = []
let mockExecResult = [] // execMultiOrThrow 校验的逐条结果；默认全 OK，部分失败/空用例可覆盖
const mockMulti = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop !== 'string') {
        return undefined
      }
      if (prop === 'exec') {
        return () => Promise.resolve(mockExecResult)
      }
      return (...args) => {
        mockMultiCalls.push([prop, ...args])
        return mockMulti
      }
    }
  }
)
const mockIdxPipeline = {
  srem: jest.fn(() => mockIdxPipeline),
  exec: jest.fn(() => Promise.resolve([]))
}

jest.spyOn(redis, 'getApiKey')
jest.spyOn(redis, 'scanKeys').mockResolvedValue([])
jest.spyOn(redis, 'batchDelChunked').mockResolvedValue()
jest.spyOn(redis, 'getDateStringInTimezone').mockReturnValue('2026-06-02')
jest.spyOn(redis, 'setApiKeyHash').mockResolvedValue()
const watched = {
  connect: jest.fn(),
  watch: jest.fn(),
  disconnect: jest.fn(),
  hgetall: redis.getApiKey,
  multi: jest.fn(() => mockMulti),
}
const client = {
  duplicate: () => watched,
  multi: watched.multi,
  scard: jest.fn().mockResolvedValue(0),
  srem: jest.fn().mockResolvedValue(1),
  get: jest.fn(),
  eval: jest.fn(),
}
jest.spyOn(redis, 'getClientSafe').mockReturnValue(client)
const previousIndexRedis = apiKeyIndexService.redis
apiKeyIndexService.redis = redis
const previousClient = redis.client
redis.client = { pipeline: () => mockIdxPipeline }
jest.spyOn(apiKeyIndexService, 'removeFromIndex').mockResolvedValue()
jest.spyOn(apiKeyIndexService, 'updateIndex')
jest.spyOn(costRankService, 'removeKeyFromIndexes').mockResolvedValue()
jest.spyOn(costRankService, 'addKeyToIndexes').mockResolvedValue()
afterAll(() => {
  redis.client = previousClient
  apiKeyIndexService.redis = previousIndexRedis
  jest.restoreAllMocks()
})

describe('apiKeyService 索引随 hash 原子维护', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMultiCalls.length = 0
    mockExecResult = []
  })

  test('deleteApiKey 在原子 MULTI 中移出 ACTIVE、移入 DELETED', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isActive: 'true', tags: '[]' })

    await apiKeyService.deleteApiKey('k1', 'admin', 'admin')

    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:set:active', 'k1'])
    expect(mockMultiCalls).toContainEqual(['sadd', 'apikey:set:deleted', 'k1'])
    // 状态集合不再走尽力维护的 updateIndex
    expect(apiKeyIndexService.updateIndex).not.toHaveBeenCalled()
  })

  test('deleteApiKey 即使 tags 是坏 JSON 也照常维护状态集合（修复 JSON.parse 吞错致漂移）', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isActive: 'true', tags: '{坏的json' })

    await expect(apiKeyService.deleteApiKey('k1', 'admin', 'admin')).resolves.toEqual({
      success: true
    })

    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:set:active', 'k1'])
    expect(mockMultiCalls).toContainEqual(['sadd', 'apikey:set:deleted', 'k1'])
  })

  test('restoreApiKey 在原子 MULTI 中移入 ACTIVE、移出 DELETED、移出 deletedAt 索引', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isDeleted: 'true', tags: '[]' })

    await apiKeyService.restoreApiKey('k1', 'admin', 'admin')

    expect(mockMultiCalls).toContainEqual(['sadd', 'apikey:set:active', 'k1'])
    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:set:deleted', 'k1'])
    expect(mockMultiCalls).toContainEqual(['zrem', 'apikey:idx:deletedAt', 'k1'])
    expect(apiKeyIndexService.updateIndex).not.toHaveBeenCalled()
  })

  test('restoreApiKey 在同一 MULTI 中重建认证结构（apikey_hash + hash_map），不走事务外 setApiKeyHash（避免半成功）', async () => {
    redis.getApiKey.mockResolvedValue({
      id: 'k1',
      name: 'K',
      isDeleted: 'true',
      tags: '[]',
      apiKey: 'hashedval'
    })

    await apiKeyService.restoreApiKey('k1', 'admin', 'admin')

    // 旧结构 apikey_hash:* 与新结构 hash_map 都在同一事务里重建
    expect(mockMultiCalls).toContainEqual([
      'hset',
      'apikey_hash:hashedval',
      { id: 'k1', name: 'K', isActive: 'true' }
    ])
    expect(mockMultiCalls).toContainEqual(['hset', 'apikey:hash_map', 'hashedval', 'k1'])
    // 不再事务外单独写认证结构（否则恢复已提交、setApiKeyHash 失败会半成功）
    expect(redis.setApiKeyHash).not.toHaveBeenCalled()
  })

  test('permanentDeleteApiKey 在原子 MULTI 中移除主列表依赖的核心索引（ALL/状态集合/排序/名称）', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'MyKey', isDeleted: 'true', tags: '[]' })

    await apiKeyService.permanentDeleteApiKey('k1')

    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:idx:all', 'k1'])
    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:set:active', 'k1'])
    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:set:deleted', 'k1'])
    expect(mockMultiCalls).toContainEqual(['zrem', 'apikey:idx:createdAt', 'k1'])
    expect(mockMultiCalls).toContainEqual(['zrem', 'apikey:idx:lastUsedAt', 'k1'])
    // 名称索引成员格式 name\x00keyId（小写）
    expect(mockMultiCalls).toContainEqual(['zrem', 'apikey:idx:name', 'mykey\x00k1'])
  })

  test('updateApiKey 把 hash 写入与索引更新放进同一 MULTI（索引随事务原子提交，不再事务外 best-effort）', async () => {
    redis.getApiKey.mockResolvedValue({
      id: 'k1',
      name: 'Old',
      isActive: 'true',
      isDeleted: 'false',
      tags: '[]',
      apiKey: 'hashedval'
    })

    await apiKeyService.updateApiKey('k1', { name: 'NewName' })

    const [[command, script, size, ...args]] = mockMultiCalls
    expect([command, script]).toEqual(['eval', RedisLua.apiKey.updateWithHistory])
    const writes = JSON.parse(args[size]).map(([method, index, ...values]) => [method, args[index - 1], ...values])
    const hashWrite = writes.find(([name, key]) => name === 'hset' && key === 'apikey:k1')
    expect(hashWrite).toBeDefined()
    expect(hashWrite).not.toContain('apiKey')
    expect(writes.some(([, key]) => key === 'apikey:hash_map')).toBe(false)
    expect(writes).toContainEqual(['zadd', 'apikey:idx:name', 0, 'newname\x00k1'])
  })

  test('hardDeleteApiKey 委托 permanentDeleteApiKey 做完整原子清理（不再只删 hash）', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isDeleted: 'true', tags: '[]' })

    await apiKeyService.hardDeleteApiKey('k1')

    // 走到了 permanentDeleteApiKey 的原子清理：核心索引移除 + 删 hash
    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:idx:all', 'k1'])
    expect(mockMultiCalls).toContainEqual(['del', 'apikey:k1'])
  })

  test('regenerateApiKey 在一次原子轮换中更换两套认证映射并记录历史', async () => {
    const existing = { id: 'k1', name: 'K', apiKey: 'oldhash', isActive: 'true' }
    redis.getApiKey.mockResolvedValue(existing)
    client.eval.mockImplementationOnce(async (_script, size, ...args) => {
      const event = JSON.parse(args[size + 3])
      redis.getApiKey.mockResolvedValue({ ...existing, apiKey: event.newHash })
      return JSON.stringify(event)
    })
    const requestId = '0d7492ad-a57b-4621-a442-74306e9f619f'
    const result = await apiKeyService.regenerateApiKey('k1', requestId, { kind: 'admin' })
    expect(result.id).toBe('k1')
    expect(client.eval).toHaveBeenCalledTimes(1)
    const [script, size, ...args] = client.eval.mock.calls[0]
    expect(script).toBe(RedisLua.apiKeyRotation)
    const [oldHash, newHash] = args.slice(size)
    expect(oldHash).toBe(existing.apiKey)
    expect(newHash).not.toBe(oldHash)
    expect(args.slice(0, 4)).toEqual(['apikey:k1', 'apikey:hash_map', 'apikey_hash:oldhash', `apikey_hash:${newHash}`])
    expect(JSON.parse(args[size + 3])).toMatchObject({ keyId: 'k1', action: 'rotate', oldHash, newHash })
  })

  test('MULTI 部分失败（逐条结果含错误）时抛错，不把部分成功当成功', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isActive: 'true', tags: '[]' })
    // MULTI/EXEC 非回滚：某条命令运行时报错（如 WRONGTYPE），其它已提交，但结果数组里该条 err 非空
    mockExecResult = [
      [null, 'OK'],
      [new Error('WRONGTYPE Operation against a key holding the wrong kind of value'), null]
    ]

    await expect(apiKeyService.deleteApiKey('k1', 'admin', 'admin')).rejects.toThrow('WRONGTYPE')
  })

  test('MULTI EXEC 返回空（事务未执行）时抛错', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isActive: 'true', tags: '[]' })
    mockExecResult = null

    await expect(apiKeyService.deleteApiKey('k1', 'admin', 'admin')).rejects.toThrow()
  })

  test('deleteApiKey 在 MULTI 中移除该 key 的标签成员（标签语义=未删除 key）', async () => {
    redis.getApiKey.mockResolvedValue({
      id: 'k1',
      name: 'K',
      isActive: 'true',
      tags: '["foo","bar"]'
    })

    await apiKeyService.deleteApiKey('k1', 'admin', 'admin')

    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:tag:foo', 'k1'])
    expect(mockMultiCalls).toContainEqual(['srem', 'apikey:tag:bar', 'k1'])
  })

  test('restoreApiKey 在 MULTI 中把标签成员加回（含 tags:all）', async () => {
    redis.getApiKey.mockResolvedValue({ id: 'k1', name: 'K', isDeleted: 'true', tags: '["foo"]' })

    await apiKeyService.restoreApiKey('k1', 'admin', 'admin')

    expect(mockMultiCalls).toContainEqual(['sadd', 'apikey:tag:foo', 'k1'])
    expect(mockMultiCalls).toContainEqual(['sadd', 'apikey:tags:all', 'foo'])
  })

  test('generateApiKey 在 MULTI 中同时写 hash_map 与旧兼容结构 apikey_hash:*（hash_map 回退路径）', async () => {
    await apiKeyService.generateApiKey({ name: 'NewKey' })

    expect(mockMultiCalls.some((c) => c[0] === 'hset' && c[1] === 'apikey:hash_map')).toBe(true)
    expect(
      mockMultiCalls.some(
        (c) => c[0] === 'hset' && typeof c[1] === 'string' && c[1].startsWith('apikey_hash:')
      )
    ).toBe(true)
  })
})
