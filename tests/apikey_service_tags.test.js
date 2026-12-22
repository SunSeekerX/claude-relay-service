import { jest } from '@jest/globals'
import { redis } from '../src/infra/redis.js'
import { apiKeyService } from '../src/modules/apikey/apikey_service.js'

for (const method of ['scanAllApiKeyTags', 'getManualTags', 'getAllApiKeys', 'addManualTag']) {
  jest.spyOn(redis, method).mockResolvedValue([])
}
afterAll(() => jest.restoreAllMocks())

describe('标签读取 = key 派生标签 ∪ 手工标签（死标签隐藏、手工空标签可见）', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    redis.scanAllApiKeyTags.mockResolvedValue([])
    redis.getManualTags.mockResolvedValue([])
    redis.getAllApiKeys.mockResolvedValue([])
  })

  test('getAllTags 不把死标签带回下拉（死标签不在手工集合、不在 live key）', async () => {
    redis.scanAllApiKeyTags.mockResolvedValue(['live']) // 已 scard 过滤
    redis.getManualTags.mockResolvedValue([]) // dead 不是手工标签

    const tags = await apiKeyService.getAllTags()

    expect(tags).toEqual(['live'])
    expect(tags).not.toContain('dead')
  })

  test('getAllTags 包含手工创建但未挂 key 的空标签（Model 2，可预创建）', async () => {
    redis.scanAllApiKeyTags.mockResolvedValue(['live'])
    redis.getManualTags.mockResolvedValue(['manualEmpty'])

    const tags = await apiKeyService.getAllTags()

    expect(tags).toEqual(['live', 'manualEmpty'])
  })

  test('getTagsWithCount：live 标签带真实计数，手工空标签以 count=0 出现，死标签不出现', async () => {
    redis.getAllApiKeys.mockResolvedValue([{ isDeleted: 'false', tags: JSON.stringify(['live']) }])
    redis.getManualTags.mockResolvedValue(['manualEmpty'])

    const details = await apiKeyService.getTagsWithCount()

    expect(details).toContainEqual({ name: 'live', count: 1 })
    expect(details).toContainEqual({ name: 'manualEmpty', count: 0 })
    expect(details.some((d) => d.name === 'dead')).toBe(false)
  })

  test('createTag 登记到手工集合，且对已空的死标签不误判为"已存在"', async () => {
    redis.scanAllApiKeyTags.mockResolvedValue([]) // 无 live key 挂 dead
    redis.getManualTags.mockResolvedValue([]) // dead 也不在手工集合

    const result = await apiKeyService.createTag('dead')

    expect(result).toEqual({ success: true })
    expect(redis.addManualTag).toHaveBeenCalledWith('dead')
  })

  test('createTag 对已存在的手工标签返回"已存在"，不重复登记', async () => {
    redis.scanAllApiKeyTags.mockResolvedValue([])
    redis.getManualTags.mockResolvedValue(['exists'])

    const result = await apiKeyService.createTag('exists')

    expect(result.success).toBe(false)
    expect(redis.addManualTag).not.toHaveBeenCalled()
  })
})
