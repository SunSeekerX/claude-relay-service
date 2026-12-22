import { jest } from '@jest/globals'
import { redis } from '../src/infra/redis.js'
import { apiKeyService } from '../src/modules/apikey/apikey_service.js'

jest.spyOn(redis, 'getApiKey')
jest.spyOn(redis, 'findApiKeyByHash')
const multi = jest.fn()
const watched = { connect: jest.fn(), watch: jest.fn(), disconnect: jest.fn(), hgetall: redis.getApiKey, multi }
jest.spyOn(redis, 'getClientSafe').mockReturnValue({ duplicate: () => watched })
afterAll(() => jest.restoreAllMocks())

describe('已删除 API Key 的认证/更新安全边界', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('validateApiKey 拒绝已删除 Key，且按"不存在"而非"disabled"返回（isDeleted 先于 isActive，不泄漏状态）', async () => {
    // 已删除且未激活：必须返回 not found，而不是先撞到 isActive 的 disabled
    redis.findApiKeyByHash.mockResolvedValue({
      id: 'k1',
      name: 'K',
      isActive: 'false',
      isDeleted: 'true'
    })

    const result = await apiKeyService.validateApiKey('cr_whatever')

    expect(result.valid).toBe(false)
    expect(result.error).toBe('API key not found')
  })

  test('validateApiKeyForStats 拒绝已删除 Key（统计认证旁路也不放行，即便 isActive=true）', async () => {
    // 异常态：已删除但 isActive 仍为 true —— 必须由 isDeleted 兜底拦住，而非依赖 isActive
    redis.findApiKeyByHash.mockResolvedValue({
      id: 'k1',
      name: 'K',
      isActive: 'true',
      isDeleted: 'true'
    })

    const result = await apiKeyService.validateApiKeyForStats('cr_whatever')

    expect(result.valid).toBe(false)
  })

  test('updateApiKey 拒绝更新已删除 Key，且不把它写回 hash_map（不复活）', async () => {
    redis.getApiKey.mockResolvedValue({
      id: 'k1',
      name: 'K',
      isActive: 'false',
      isDeleted: 'true',
      tags: '[]',
      apiKey: 'hashedval'
    })

    await expect(apiKeyService.updateApiKey('k1', { isActive: true })).rejects.toThrow(
      'Cannot update a deleted API key'
    )

    expect(watched.hgetall).toHaveBeenCalledWith('apikey:k1')
    expect(multi).not.toHaveBeenCalled()
  })
})
