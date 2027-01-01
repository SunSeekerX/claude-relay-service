import crypto from 'node:crypto'
import { config } from '../../config/config.js'
import { LRUCache } from './lru_cache.js'

// 统一账户凭证加密保险库（共享密钥派生缓存 + 单一定时清理器）
// 保持与历史 AES-256-CBC / scryptSync(key, salt, 32) / sha256(key) 密文格式 100% 字节级兼容

const ALGORITHM = 'aes-256-cbc'
const IV_LENGTH = 16
const DEFAULT_CACHE_CAPACITY = 4096
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000

const _derivedKeyCache = new Map()
const _sha256KeyCache = new Map()
const _encryptorCache = new Map()
const _registeredCaches = new Set()
const _cleanupTasks = new Set()

let _cleanupTimer = null

const ensureCleanupTimer = () => {
  if (_cleanupTimer) {
    return
  }
  _cleanupTimer = setInterval(() => {
    runVaultCleanupNow()
  }, CLEANUP_INTERVAL_MS)
  _cleanupTimer.unref?.()
}

export const runVaultCleanupNow = () => {
  for (const cache of _registeredCaches) {
    cache.cleanup()
  }
  for (const task of _cleanupTasks) {
    try {
      task()
    } catch {
      // 忽略单条清理回调异常，避免中断其他缓存清理
    }
  }
}

export const registerVaultCleanupTask = (task) => {
  if (typeof task !== 'function') {
    return () => {}
  }
  ensureCleanupTimer()
  _cleanupTasks.add(task)
  return () => {
    _cleanupTasks.delete(task)
  }
}

export const getVaultMetrics = () => ({
  registeredCaches: _registeredCaches.size,
  cleanupTasks: _cleanupTasks.size,
  derivedKeys: _derivedKeyCache.size + _sha256KeyCache.size,
  activeTimers: _cleanupTimer ? 1 : 0,
})

export const deriveScryptKey = (salt) => {
  const masterKey = config.security.encryptionKey
  const cacheKey = `${masterKey}\0${salt}`
  let derived = _derivedKeyCache.get(cacheKey)
  if (!derived) {
    derived = crypto.scryptSync(masterKey, salt, 32)
    _derivedKeyCache.set(cacheKey, derived)
  }
  return derived
}

export const deriveSha256Key = () => {
  const masterKey = config.security.encryptionKey
  let derived = _sha256KeyCache.get(masterKey)
  if (!derived) {
    derived = crypto.createHash('sha256').update(masterKey).digest()
    _sha256KeyCache.set(masterKey, derived)
  }
  return derived
}

// 创建字符串字段加密器（每个 salt + 策略组合复用派生密钥与共享清理定时器）
export const createEncryptor = (salt, options = {}) => {
  const { fallbackOnError = 'original', onDecryptError = null, legacyDecrypt = null } = options
  const cacheKey = `${salt}:${fallbackOnError === '' ? 'empty' : 'orig'}:${legacyDecrypt ? 'legacy' : 'std'}`
  if (!onDecryptError && !legacyDecrypt && _encryptorCache.has(cacheKey)) {
    return _encryptorCache.get(cacheKey)
  }

  const decryptCache = new LRUCache(DEFAULT_CACHE_CAPACITY)
  _registeredCaches.add(decryptCache)
  ensureCleanupTimer()

  const getKey = () => deriveScryptKey(salt)

  const encrypt = (text) => {
    if (!text) {
      return ''
    }
    const key = getKey()
    const iv = crypto.randomBytes(IV_LENGTH)
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
    let encrypted = cipher.update(text, 'utf8', 'hex')
    encrypted += cipher.final('hex')
    return `${iv.toString('hex')}:${encrypted}`
  }

  const decrypt = (text, useCache = true) => {
    if (!text) {
      return ''
    }
    if (useCache) {
      const cached = decryptCache.get(text)
      if (cached !== undefined) {
        return cached
      }
    }
    const colonIdx = text.indexOf(':')
    if (colonIdx === -1) {
      if (legacyDecrypt) {
        try {
          const decrypted = legacyDecrypt(text)
          if (useCache) {
            decryptCache.set(text, decrypted, DEFAULT_CACHE_TTL_MS)
          }
          return decrypted
        } catch (err) {
          onDecryptError?.(err)
          return fallbackOnError === '' ? '' : text
        }
      }
      return fallbackOnError === '' ? '' : text
    }
    try {
      const key = getKey()
      const ivHex = text.slice(0, colonIdx)
      const encrypted = text.slice(colonIdx + 1)
      if (ivHex.length !== IV_LENGTH * 2 || !encrypted) {
        throw new Error('Invalid encrypted text format')
      }
      const iv = Buffer.from(ivHex, 'hex')
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
      let decrypted = decipher.update(encrypted, 'hex', 'utf8')
      decrypted += decipher.final('utf8')
      if (useCache) {
        decryptCache.set(text, decrypted, DEFAULT_CACHE_TTL_MS)
      }
      return decrypted
    } catch (e) {
      onDecryptError?.(e)
      return fallbackOnError === '' ? '' : text
    }
  }

  const instance = {
    encrypt,
    decrypt,
    getKey,
    cleanupCache: () => decryptCache.cleanup(),
    clearCache: () => decryptCache.clear(),
    getStats: () => decryptCache.getStats?.() || { size: decryptCache.size },
  }

  if (!onDecryptError && !legacyDecrypt) {
    _encryptorCache.set(cacheKey, instance)
  }
  return instance
}

// 创建 JSON 对象凭证加密器（兼容 Bedrock sha256(key) + { encrypted, iv } 存储格式）
export const createJsonCredentialVault = () => {
  const decryptCache = new LRUCache(DEFAULT_CACHE_CAPACITY)
  _registeredCaches.add(decryptCache)
  ensureCleanupTimer()

  const getKey = () => deriveSha256Key()

  const encryptObject = (payload) => {
    const key = getKey()
    const iv = crypto.randomBytes(IV_LENGTH)
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
    const serialized = JSON.stringify(payload)
    let encrypted = cipher.update(serialized, 'utf8', 'hex')
    encrypted += cipher.final('hex')
    return {
      encrypted,
      iv: iv.toString('hex'),
    }
  }

  const decryptObject = (encryptedData, useCache = true) => {
    if (!encryptedData || typeof encryptedData !== 'object' || !encryptedData.encrypted || !encryptedData.iv) {
      throw new Error('Invalid encrypted data format')
    }
    const cacheKey = `${encryptedData.iv}:${encryptedData.encrypted}`
    if (useCache) {
      const cached = decryptCache.get(cacheKey)
      if (cached !== undefined) {
        return cached
      }
    }
    const key = getKey()
    const iv = Buffer.from(encryptedData.iv, 'hex')
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
    let decrypted = decipher.update(encryptedData.encrypted, 'hex', 'utf8')
    decrypted += decipher.final('utf8')
    const result = JSON.parse(decrypted)
    if (useCache) {
      decryptCache.set(cacheKey, result, DEFAULT_CACHE_TTL_MS)
    }
    return result
  }

  return {
    encryptObject,
    decryptObject,
    getKey,
    cache: decryptCache,
    cleanupCache: () => decryptCache.cleanup(),
    clearCache: () => decryptCache.clear(),
    getStats: () => decryptCache.getStats?.() || { size: decryptCache.size },
  }
}

// 默认加密器（向后兼容）
const defaultEncryptor = createEncryptor('claude-relay-salt')
export const { encrypt } = defaultEncryptor
export const { decrypt } = defaultEncryptor
