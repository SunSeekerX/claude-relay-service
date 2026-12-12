import crypto from 'node:crypto'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { RedisLua } from '../../infra/redis_lua.js'

export const USAGE_INDEX_BATCH_SIZE = 10
export const USAGE_HGETALL_CHUNK_SIZE = 500
export const USAGE_HGETALL_MAX_CONCURRENCY = 4

const SCOPE_CACHE_TTL_MS = 10000
const SCOPE_CACHE_MAX_SCOPES = 32
const INDEX_REBUILD_CHUNK_SIZE = 500

const pendingReads = new Map()
const pendingScans = new Map()
const scopedSnapshots = new Map()

const sharePending = (pending, key, run) => {
  if (pending.has(key)) {
    return pending.get(key)
  }
  const promise = Promise.resolve()
    .then(run)
    .finally(() => pending.delete(key))
  pending.set(key, promise)
  return promise
}

const normalizeScopeKey = (scopeKey) => {
  if (typeof scopeKey !== 'string') {
    return ''
  }
  return scopeKey.trim().slice(0, 64)
}

const pruneExpiredScopes = (nowMs) => {
  for (const [key, scope] of scopedSnapshots) {
    if (nowMs - scope.updatedAt > SCOPE_CACHE_TTL_MS) {
      scopedSnapshots.delete(key)
    }
  }
  while (scopedSnapshots.size > SCOPE_CACHE_MAX_SCOPES) {
    const oldestKey = scopedSnapshots.keys().next().value
    if (oldestKey === undefined) {
      break
    }
    scopedSnapshots.delete(oldestKey)
  }
}

const readScopedEntry = (scopeKey, indexKey) => {
  if (!scopeKey) {
    return null
  }
  const nowMs = Date.now()
  const scope = scopedSnapshots.get(scopeKey)
  if (!scope) {
    return null
  }
  if (nowMs - scope.updatedAt > SCOPE_CACHE_TTL_MS) {
    scopedSnapshots.delete(scopeKey)
    return null
  }
  return scope.entries.has(indexKey) ? scope.entries.get(indexKey) : null
}

const writeScopedEntry = (scopeKey, indexKey, value) => {
  if (!scopeKey) {
    return
  }
  const nowMs = Date.now()
  pruneExpiredScopes(nowMs)
  let scope = scopedSnapshots.get(scopeKey)
  if (!scope) {
    scope = { updatedAt: nowMs, entries: new Map() }
    scopedSnapshots.set(scopeKey, scope)
  } else {
    scope.updatedAt = nowMs
  }
  scope.entries.set(indexKey, value)
}

export const clearUsageIndexScopeCache = () => {
  scopedSnapshots.clear()
}

const createDeferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  // 防止无外部并发订阅者时触发 Node UnhandledPromiseRejection，不改变原 promise 拒绝语义
  promise.catch(() => {})
  return { promise, resolve, reject }
}

const runWithConcurrency = async (items, limit, worker) => {
  if (items.length === 0) {
    return []
  }
  const safeLimit = Math.max(1, Math.min(Number(limit) || 1, items.length))
  const results = new Array(items.length)
  let nextIndex = 0

  const consume = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current], current)
    }
  }

  await Promise.all(Array.from({ length: safeLimit }, () => consume()))
  return results
}

const buildKeyPatternRegex = (keyPattern) =>
  new RegExp(
    `^${keyPattern
      .split(/(\{(?:id|keyId|accountId|model)\})/)
      .map((part) =>
        part === '{model}' || part === '{id}'
          ? '(.+)'
          : /^\{/.test(part)
            ? '([^:]+)'
            : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('')}$`,
  )

const expandMemberKey = (keyPattern, id) => {
  if (keyPattern.includes('{model}')) {
    const [owner, ...model] = id.split(':')
    return keyPattern.replace('{keyId}', owner).replace('{accountId}', owner).replace('{model}', model.join(':'))
  }
  return keyPattern.replace('{id}', id)
}

const getReservedIds = (indexKey, keyPattern) => {
  const expression = buildKeyPatternRegex(keyPattern)
  const emptyKey = RedisKeys.emptyMarker(indexKey)
  return new Set([indexKey, emptyKey].map((key) => expression.exec(key)?.slice(1).join(':')).filter(Boolean))
}

const resolveIndexTtl = (indexKey, explicitTtl) => {
  if (typeof explicitTtl === 'number' && explicitTtl > 0) {
    return explicitTtl
  }
  if (indexKey.includes(':hourly:')) {
    return TTL.usageHourly
  }
  if (indexKey.includes(':monthly:')) {
    return TTL.usageMonthly
  }
  return TTL.usageDaily
}

const scanUsageKeys = async (pattern) => {
  const prefix = `${pattern.split(':')[0]}:*`
  const keys = await sharePending(pendingScans, prefix, () => redis.scanKeys(prefix))
  const expression = new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  )
  return keys.filter((key) => expression.test(key))
}

const readIndexMembersBatch = async (client, entries) => {
  if (entries.length === 0) {
    return []
  }
  if (typeof client.pipeline === 'function') {
    const pipeline = client.pipeline()
    for (const entry of entries) {
      pipeline.smembers(entry.indexKey)
    }
    const execResults = await pipeline.exec()
    return entries.map((_entry, idx) => {
      const row = execResults?.[idx]
      if (!row || row[0]) {
        throw row?.[0] || new Error('Redis pipeline smembers failed')
      }
      return Array.isArray(row[1]) ? row[1] : []
    })
  }
  return Promise.all(entries.map((entry) => client.smembers(entry.indexKey)))
}

const readEmptyMarkersBatch = async (client, entries) => {
  if (entries.length === 0) {
    return []
  }
  if (typeof client.pipeline === 'function') {
    const pipeline = client.pipeline()
    for (const entry of entries) {
      pipeline.get(RedisKeys.emptyMarker(entry.indexKey))
    }
    const execResults = await pipeline.exec()
    return entries.map((_entry, idx) => {
      const row = execResults?.[idx]
      if (!row || row[0]) {
        throw row?.[0] || new Error('Redis pipeline get emptyMarker failed')
      }
      return row[1]
    })
  }
  return Promise.all(entries.map((entry) => client.get(RedisKeys.emptyMarker(entry.indexKey))))
}

const rebuildIndexMembers = async (client, indexKey, ids, ttl) => {
  if (ids.length === 0) {
    return
  }
  const uniqueIds = [...new Set(ids)]
  if (uniqueIds.length <= INDEX_REBUILD_CHUNK_SIZE) {
    await client
      .multi()
      .sadd(indexKey, ...uniqueIds)
      .expire(indexKey, ttl)
      .exec()
    return
  }
  if (typeof client.eval === 'function') {
    const tmpKey = RedisKeys.indexRebuildTemp(indexKey, crypto.randomUUID())
    try {
      for (let i = 0; i < uniqueIds.length; i += INDEX_REBUILD_CHUNK_SIZE) {
        await client
          .multi()
          .sadd(tmpKey, ...uniqueIds.slice(i, i + INDEX_REBUILD_CHUNK_SIZE))
          .expire(tmpKey, TTL.indexRebuildTemp)
          .exec()
      }
      await client.eval(RedisLua.index.publishRebuild, 2, indexKey, tmpKey, uniqueIds.length, String(ttl))
    } catch (error) {
      await client.del?.(tmpKey)?.catch?.(() => {})
      throw error
    }
    return
  }
  for (let i = 0; i < uniqueIds.length; i += INDEX_REBUILD_CHUNK_SIZE) {
    await client
      .multi()
      .sadd(indexKey, ...uniqueIds.slice(i, i + INDEX_REBUILD_CHUNK_SIZE))
      .expire(indexKey, ttl)
      .exec()
  }
}

const resolveMissingIndexEntry = async (client, entry) => {
  const emptyKey = RedisKeys.emptyMarker(entry.indexKey)
  const scanned = await scanUsageKeys(entry.scanPattern)
  const keys = scanned.filter((key) => key !== entry.indexKey && key !== emptyKey)
  if (keys.length === 0) {
    await client.setex(emptyKey, TTL.emptyMarker, '1')
    return []
  }
  const expression = buildKeyPatternRegex(entry.keyPattern)
  const reservedIds = getReservedIds(entry.indexKey, entry.keyPattern)
  const ids = keys
    .map((key) => expression.exec(key)?.slice(1).join(':'))
    .filter((id) => Boolean(id) && !reservedIds.has(id))
  if (ids.length > 0) {
    const ttl = resolveIndexTtl(entry.indexKey, entry.ttl)
    await rebuildIndexMembers(client, entry.indexKey, ids, ttl)
  }
  return keys
}

// 按有限批次读取索引并有界并发分块取哈希值，支持在途合并与同次刷新范围复用
export const getUsageDataByIndexes = async (entries, options = {}) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    return new Map()
  }
  const {
    batchSize = USAGE_INDEX_BATCH_SIZE,
    chunkSize = USAGE_HGETALL_CHUNK_SIZE,
    maxConcurrency = USAGE_HGETALL_MAX_CONCURRENCY,
  } = options
  const safeBatchSize = Math.max(1, Number(batchSize) || USAGE_INDEX_BATCH_SIZE)
  const safeChunkSize = Math.max(1, Number(chunkSize) || USAGE_HGETALL_CHUNK_SIZE)
  const safeMaxConcurrency = Math.max(1, Number(maxConcurrency) || USAGE_HGETALL_MAX_CONCURRENCY)
  const scopeKey = normalizeScopeKey(options.scopeKey)

  const uniqueEntries = []
  const seen = new Set()
  for (const entry of entries) {
    if (!entry?.indexKey || seen.has(entry.indexKey)) {
      continue
    }
    seen.add(entry.indexKey)
    uniqueEntries.push(entry)
  }

  const resultMap = new Map()
  const inflightWaits = []
  const toFetch = []

  for (const entry of uniqueEntries) {
    const cached = readScopedEntry(scopeKey, entry.indexKey)
    if (cached !== null) {
      resultMap.set(entry.indexKey, cached)
      continue
    }
    if (pendingReads.has(entry.indexKey)) {
      const existingPromise = pendingReads.get(entry.indexKey)
      inflightWaits.push({ entry, promise: existingPromise })
      continue
    }
    const deferred = createDeferred()
    // 立即注册在途 promise，避免后续批次在途期间并发请求重复读取
    pendingReads.set(entry.indexKey, deferred.promise)
    toFetch.push({ entry, deferred, settled: false })
  }

  if (toFetch.length > 0) {
    try {
      const client = redis.getClientSafe()
      for (let start = 0; start < toFetch.length; start += safeBatchSize) {
        const batchItems = toFetch.slice(start, start + safeBatchSize)
        const batchEntries = batchItems.map((item) => item.entry)
        const membersList = await readIndexMembersBatch(client, batchEntries)

        const keysPerItem = new Array(batchItems.length)
        const emptyIndexPositions = []

        for (let i = 0; i < batchItems.length; i++) {
          const { entry } = batchItems[i]
          const reservedIds = getReservedIds(entry.indexKey, entry.keyPattern)
          const members = (membersList[i] || []).filter((id) => Boolean(id) && !reservedIds.has(id))
          if (members.length > 0) {
            keysPerItem[i] = members.map((id) => expandMemberKey(entry.keyPattern, id))
          } else {
            keysPerItem[i] = null
            emptyIndexPositions.push(i)
          }
        }

        if (emptyIndexPositions.length > 0) {
          const emptyEntries = emptyIndexPositions.map((pos) => batchItems[pos].entry)
          const markers = await readEmptyMarkersBatch(client, emptyEntries)
          const missingPositions = []
          for (let j = 0; j < emptyIndexPositions.length; j++) {
            const pos = emptyIndexPositions[j]
            if (markers[j] === '1') {
              keysPerItem[pos] = []
            } else {
              missingPositions.push(pos)
            }
          }

          if (missingPositions.length > 0) {
            const resolvedMissing = await runWithConcurrency(missingPositions, safeMaxConcurrency, (pos) =>
              resolveMissingIndexEntry(client, batchItems[pos].entry),
            )
            for (let j = 0; j < missingPositions.length; j++) {
              keysPerItem[missingPositions[j]] = resolvedMissing[j]
            }
          }
        }

        // 将本批次多个日期/小时的全部哈希键扁平合并后按 chunkSize 分块，有界并发拉取
        const flatKeys = []
        const keyOwners = []
        for (let i = 0; i < batchItems.length; i++) {
          const entryKeys = keysPerItem[i] || []
          for (const key of entryKeys) {
            flatKeys.push(key)
            keyOwners.push(i)
          }
        }

        const rowsPerItem = batchItems.map(() => [])
        if (flatKeys.length > 0) {
          const chunks = []
          for (let offset = 0; offset < flatKeys.length; offset += safeChunkSize) {
            chunks.push({
              offset,
              keys: flatKeys.slice(offset, offset + safeChunkSize),
            })
          }
          const chunkResults = await runWithConcurrency(chunks, safeMaxConcurrency, (chunk) =>
            redis.batchHgetallChunked(chunk.keys, safeChunkSize),
          )
          for (let c = 0; c < chunks.length; c++) {
            const { offset, keys } = chunks[c]
            const values = chunkResults[c] || []
            for (let k = 0; k < keys.length; k++) {
              const data = values[k]
              if (data && Object.keys(data).length > 0) {
                const ownerIdx = keyOwners[offset + k]
                rowsPerItem[ownerIdx].push({ key: keys[k], data })
              }
            }
          }
        }

        for (let i = 0; i < batchItems.length; i++) {
          const item = batchItems[i]
          const rows = rowsPerItem[i]
          pendingReads.delete(item.entry.indexKey)
          item.settled = true
          writeScopedEntry(scopeKey, item.entry.indexKey, rows)
          resultMap.set(item.entry.indexKey, rows)
          item.deferred.resolve(rows)
        }
      }
    } catch (error) {
      for (const item of toFetch) {
        if (!item.settled) {
          pendingReads.delete(item.entry.indexKey)
          item.settled = true
          item.deferred.reject(error)
        }
      }
      throw error
    }
  }

  if (inflightWaits.length > 0) {
    await Promise.all(
      inflightWaits.map(async ({ entry, promise }) => {
        const rows = await promise
        writeScopedEntry(scopeKey, entry.indexKey, rows)
        resultMap.set(entry.indexKey, rows)
      }),
    )
  }

  return resultMap
}

export const getUsageDataByIndex = async (indexKey, keyPattern, scanPattern, options = {}) => {
  const resultMap = await getUsageDataByIndexes([{ indexKey, keyPattern, scanPattern }], options)
  return resultMap.get(indexKey) || []
}

const buildGlobalModelEntry = (period, bucketKey) => {
  if (period === 'hourly') {
    return {
      bucketKey,
      indexKey: RedisKeys.usage.modelHourlyIndex(bucketKey),
      keyPattern: `usage:model:hourly:{id}:${bucketKey}`,
      scanPattern: `usage:model:hourly:*:${bucketKey}`,
      ttl: TTL.usageHourly,
    }
  }
  if (period === 'monthly') {
    return {
      bucketKey,
      indexKey: RedisKeys.usage.modelMonthlyIndex(bucketKey),
      keyPattern: `usage:model:monthly:{id}:${bucketKey}`,
      scanPattern: `usage:model:monthly:*:${bucketKey}`,
      ttl: TTL.usageMonthly,
    }
  }
  return {
    bucketKey,
    indexKey: RedisKeys.usage.modelDailyIndex(bucketKey),
    keyPattern: `usage:model:daily:{id}:${bucketKey}`,
    scanPattern: `usage:model:daily:*:${bucketKey}`,
    ttl: TTL.usageDaily,
  }
}

// 批量读取全局模型统计（日/小时/月），供模型分布与使用趋势共享原始桶数据
export const getGlobalModelUsageByBuckets = async (period, bucketKeys, options = {}) => {
  const byBucket = new Map()
  if (!Array.isArray(bucketKeys) || bucketKeys.length === 0) {
    return byBucket
  }

  // 兼容仅 stub getGlobalModelUsage 的轻量单测 mock
  if (typeof redis.getClientSafe !== 'function' && typeof redis.getGlobalModelUsage === 'function') {
    for (const bucketKey of bucketKeys) {
      const rows = await redis.getGlobalModelUsage(period, bucketKey)
      byBucket.set(bucketKey, Array.isArray(rows) ? rows : [])
    }
    return byBucket
  }

  const entries = bucketKeys.map((bucketKey) => buildGlobalModelEntry(period, bucketKey))
  const byIndex = await getUsageDataByIndexes(entries, options)
  for (const entry of entries) {
    byBucket.set(entry.bucketKey, byIndex.get(entry.indexKey) || [])
  }
  return byBucket
}

// 批量读取 API Key 维度用量统计（日/小时）
export const getKeyUsageByBuckets = async (period, bucketKeys, options = {}) => {
  const byBucket = new Map()
  if (!Array.isArray(bucketKeys) || bucketKeys.length === 0) {
    return byBucket
  }
  const entries = bucketKeys.map((bucketKey) =>
    period === 'hourly'
      ? {
          bucketKey,
          indexKey: RedisKeys.usage.hourlyIndex(bucketKey),
          keyPattern: `usage:hourly:{id}:${bucketKey}`,
          scanPattern: `usage:hourly:*:${bucketKey}`,
          ttl: TTL.usageHourly,
        }
      : {
          bucketKey,
          indexKey: RedisKeys.usage.dailyIndex(bucketKey),
          keyPattern: `usage:daily:{id}:${bucketKey}`,
          scanPattern: `usage:daily:*:${bucketKey}`,
          ttl: TTL.usageDaily,
        },
  )
  const byIndex = await getUsageDataByIndexes(entries, options)
  for (const entry of entries) {
    byBucket.set(entry.bucketKey, byIndex.get(entry.indexKey) || [])
  }
  return byBucket
}

// 批量读取 API Key 模型维度用量统计（日/小时）
export const getKeyModelUsageByBuckets = async (period, bucketKeys, options = {}) => {
  const byBucket = new Map()
  if (!Array.isArray(bucketKeys) || bucketKeys.length === 0) {
    return byBucket
  }
  const entries = bucketKeys.map((bucketKey) =>
    period === 'hourly'
      ? {
          bucketKey,
          indexKey: RedisKeys.usage.keymodelHourlyIndex(bucketKey),
          keyPattern: `usage:{keyId}:model:hourly:{model}:${bucketKey}`,
          scanPattern: `usage:*:model:hourly:*:${bucketKey}`,
          ttl: TTL.usageHourly,
        }
      : {
          bucketKey,
          indexKey: RedisKeys.usage.keymodelDailyIndex(bucketKey),
          keyPattern: `usage:{keyId}:model:daily:{model}:${bucketKey}`,
          scanPattern: `usage:*:model:daily:*:${bucketKey}`,
          ttl: TTL.usageDaily,
        },
  )
  const byIndex = await getUsageDataByIndexes(entries, options)
  for (const entry of entries) {
    byBucket.set(entry.bucketKey, byIndex.get(entry.indexKey) || [])
  }
  return byBucket
}

// 批量读取账户维度用量与账户模型用量统计（日/小时）
export const getAccountUsageByBuckets = async (period, bucketKeys, options = {}) => {
  const usageByBucket = new Map()
  const modelByBucket = new Map()
  if (!Array.isArray(bucketKeys) || bucketKeys.length === 0) {
    return { usageByBucket, modelByBucket }
  }
  const usageEntries = bucketKeys.map((bucketKey) =>
    period === 'hourly'
      ? {
          bucketKey,
          indexKey: RedisKeys.accountUsage.hourlyIndex(bucketKey),
          keyPattern: `account_usage:hourly:{id}:${bucketKey}`,
          scanPattern: `account_usage:hourly:*:${bucketKey}`,
          ttl: TTL.usageHourly,
        }
      : {
          bucketKey,
          indexKey: RedisKeys.accountUsage.dailyIndex(bucketKey),
          keyPattern: `account_usage:daily:{id}:${bucketKey}`,
          scanPattern: `account_usage:daily:*:${bucketKey}`,
          ttl: TTL.usageDaily,
        },
  )
  const modelEntries = bucketKeys.map((bucketKey) =>
    period === 'hourly'
      ? {
          bucketKey,
          indexKey: RedisKeys.accountUsage.modelHourlyIndex(bucketKey),
          keyPattern: `account_usage:model:hourly:{accountId}:{model}:${bucketKey}`,
          scanPattern: `account_usage:model:hourly:*:${bucketKey}`,
          ttl: TTL.usageHourly,
        }
      : {
          bucketKey,
          indexKey: RedisKeys.accountUsage.modelDailyIndex(bucketKey),
          keyPattern: `account_usage:model:daily:{accountId}:{model}:${bucketKey}`,
          scanPattern: `account_usage:model:daily:*:${bucketKey}`,
          ttl: TTL.usageDaily,
        },
  )
  const [usageByIndex, modelByIndex] = await Promise.all([
    getUsageDataByIndexes(usageEntries, options),
    getUsageDataByIndexes(modelEntries, options),
  ])
  for (const entry of usageEntries) {
    usageByBucket.set(entry.bucketKey, usageByIndex.get(entry.indexKey) || [])
  }
  for (const entry of modelEntries) {
    modelByBucket.set(entry.bucketKey, modelByIndex.get(entry.indexKey) || [])
  }
  return { usageByBucket, modelByBucket }
}
