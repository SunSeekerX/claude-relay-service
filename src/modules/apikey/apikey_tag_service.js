import { redis } from '../../infra/redis.js'

const parseKeyTags = (rawTags) => {
  try {
    const parsed = rawTags ? JSON.parse(rawTags) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

// 获取所有标签 = 未删除 key 的标签（scanAllApiKeyTags 已 scard 过滤死标签）∪ 手工创建的标签（0 引用也保留）
export const getAllApiKeyTags = async () => {
  const [indexTags, manualTags] = await Promise.all([redis.scanAllApiKeyTags(), redis.getManualTags()])
  return [...new Set([...indexTags, ...manualTags].map((t) => (t ? t.trim() : '')).filter((t) => t))].sort()
}

// 创建新标签（登记至手工标签集合，0 引用也持久可见）
export const createApiKeyTag = async (tagName) => {
  const existingTags = await getAllApiKeyTags()
  if (existingTags.includes(tagName)) {
    return { success: false, error: '标签已存在' }
  }
  await redis.addManualTag(tagName)
  return { success: true }
}

// 获取标签详情（含使用数量）
export const getApiKeyTagsWithCount = async () => {
  const apiKeys = await redis.getAllApiKeys()
  const tagCounts = new Map()

  for (const key of apiKeys) {
    if (key.isDeleted === 'true') {
      continue
    }
    const tags = parseKeyTags(key.tags)
    for (const tag of tags) {
      if (typeof tag === 'string') {
        const trimmed = tag.trim()
        if (trimmed) {
          tagCounts.set(trimmed, (tagCounts.get(trimmed) || 0) + 1)
        }
      }
    }
  }

  const manualTags = await redis.getManualTags()
  for (const tag of manualTags) {
    const trimmed = tag ? tag.trim() : ''
    if (trimmed && !tagCounts.has(trimmed)) {
      tagCounts.set(trimmed, 0)
    }
  }

  return Array.from(tagCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
}

// 从所有 API Key 中移除指定标签
export const removeTagFromAllApiKeys = async (tagName, updateApiKey) => {
  const normalizedName = (tagName || '').trim()
  if (!normalizedName) {
    return { affectedCount: 0 }
  }

  const apiKeys = await redis.getAllApiKeys()
  let affectedCount = 0

  for (const key of apiKeys) {
    if (key.isDeleted === 'true') {
      continue
    }
    const strTags = parseKeyTags(key.tags).filter((t) => typeof t === 'string')
    if (strTags.some((t) => t.trim() === normalizedName)) {
      const newTags = strTags.filter((t) => t.trim() !== normalizedName)
      await updateApiKey(key.id, { tags: newTags })
      affectedCount++
    }
  }

  await redis.removeTag(normalizedName)
  await redis.removeTag(tagName)
  await redis.removeManualTag(normalizedName)
  await redis.removeManualTag(tagName)

  return { affectedCount }
}

// 重命名标签
export const renameApiKeyTag = async (oldName, newName, updateApiKey) => {
  if (!newName || !newName.trim()) {
    return { affectedCount: 0, error: '新标签名不能为空' }
  }

  const normalizedOld = (oldName || '').trim()
  const normalizedNew = newName.trim()

  if (!normalizedOld) {
    return { affectedCount: 0, error: '旧标签名不能为空' }
  }

  const apiKeys = await redis.getAllApiKeys()
  let affectedCount = 0
  let foundInKeys = false

  for (const key of apiKeys) {
    if (key.isDeleted === 'true') {
      continue
    }
    const strTags = parseKeyTags(key.tags).filter((t) => typeof t === 'string')
    if (strTags.some((t) => t.trim() === normalizedOld)) {
      foundInKeys = true
      const newTags = [...new Set(strTags.map((t) => (t.trim() === normalizedOld ? normalizedNew : t)))]
      await updateApiKey(key.id, { tags: newTags })
      affectedCount++
    }
  }

  const manualTags = await redis.getManualTags()
  const foundInManual = manualTags.some((t) => typeof t === 'string' && t.trim() === normalizedOld)

  if (!foundInKeys && !foundInManual) {
    return { affectedCount: 0, error: '标签不存在' }
  }

  await redis.removeTag(normalizedOld)
  await redis.removeTag(oldName)
  if (foundInManual) {
    await redis.removeManualTag(normalizedOld)
    await redis.removeManualTag(oldName)
    await redis.addManualTag(normalizedNew)
  }

  return { affectedCount }
}
