import crypto from 'node:crypto'
import { config } from '../../../config/config.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys } from '../../infra/redis_key.js'

const MIN_SECRET_LENGTH = 10
const MAX_SECRET_LENGTH = 512

export const computeSaltedApiKeyHash = (plainKey) =>
  crypto
    .createHash('sha256')
    .update(plainKey + config.security.encryptionKey)
    .digest('hex')

export const computeUnsaltedApiKeyHash = (plainKey) => crypto.createHash('sha256').update(plainKey).digest('hex')

export const computeApiKeyCandidateHashes = (plainKey) => {
  if (typeof plainKey !== 'string') {
    return []
  }
  const trimmed = plainKey.trim()
  if (trimmed.length < MIN_SECRET_LENGTH || trimmed.length > MAX_SECRET_LENGTH) {
    return []
  }
  const salted = computeSaltedApiKeyHash(trimmed)
  const unsalted = computeUnsaltedApiKeyHash(trimmed)
  return salted === unsalted ? [salted] : [salted, unsalted]
}

export const looksLikeApiKeySecret = (value) => {
  if (typeof value !== 'string') {
    return false
  }
  const trimmed = value.trim()
  if (trimmed.length < MIN_SECRET_LENGTH || trimmed.length > MAX_SECRET_LENGTH || /\s/.test(trimmed)) {
    return false
  }
  const prefix = config.security?.apiKeyPrefix || 'cr_'
  return trimmed.startsWith(prefix) && trimmed.length >= prefix.length + 16
}

export const resolveApiKeyBySecret = async (plainKey, { scanDeletedFallback = false } = {}) => {
  const hashes = computeApiKeyCandidateHashes(plainKey)
  if (hashes.length === 0) {
    return null
  }

  for (const hash of hashes) {
    const found = await redis.findApiKeyByHash(hash)
    if (found?.id) {
      return { keyId: found.id, matchedBy: 'current' }
    }
  }

  const client = redis.getClientSafe()
  for (const hash of hashes) {
    const historyKeyId = await client.get(RedisKeys.apiKeyHistory.byHash(hash))
    if (historyKeyId) {
      return { keyId: historyKeyId, matchedBy: 'history' }
    }
  }

  if (scanDeletedFallback) {
    const hashSet = new Set(hashes)
    const deletedIds = await client.smembers(RedisKeys.apiKey.set.deleted)
    if (Array.isArray(deletedIds) && deletedIds.length > 0) {
      const pipeline = client.pipeline()
      for (const id of deletedIds) {
        pipeline.hget(RedisKeys.apiKey.byId(id), 'apiKey')
      }
      const results = await pipeline.exec()
      if (Array.isArray(results)) {
        for (let i = 0; i < deletedIds.length; i++) {
          const [err, storedHash] = results[i] || []
          if (!err && storedHash && hashSet.has(storedHash)) {
            return { keyId: deletedIds[i], matchedBy: 'current' }
          }
        }
      }
    }
  }

  return null
}
