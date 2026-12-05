import { redis } from './redis.js'
import { config } from '../../config/config.js'

export const checkedRedisResults = (results, operation = 'Redis transaction') => {
  if (!Array.isArray(results)) {
    throw new Error(`${operation} 未执行或被并发修改取消`)
  }
  for (const row of results) {
    if (!Array.isArray(row)) {
      throw new Error(`${operation} 返回了不完整结果`)
    }
    if (row[0]) {
      throw new Error(`${operation} 失败: ${row[0].message}`, { cause: row[0] })
    }
  }
  return results
}

export const withRedisReadSnapshot = async (indexKeys, read) => {
  const client = redis.getClientSafe().duplicate({ lazyConnect: true, retryStrategy: null, maxRetriesPerRequest: 0 })
  const watched = new Set()
  const watchKeys = async (keys) => {
    const fresh = keys.filter((key) => !watched.has(key))
    for (let offset = 0; offset < fresh.length; offset += 200) {
      const batch = fresh.slice(offset, offset + 200)
      await client.watch(...batch)
      batch.forEach((key) => watched.add(key))
    }
  }
  const reads = new Set([
    'get',
    'mget',
    'hget',
    'hgetall',
    'hmget',
    'hlen',
    'hexists',
    'smembers',
    'scard',
    'lrange',
    'llen',
    'zrange',
    'zrevrange',
    'zcard',
    'exists',
    'pttl',
    'type',
  ])
  const readKeys = (method, args) => (method === 'mget' || method === 'exists' ? args : [args[0]])
  const snapshot = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (method === 'scan') {
          return client.scan.bind(client)
        }
        if (method === 'pipeline') {
          return () => {
            const commands = []
            const pipe = new Proxy(
              {},
              {
                get: (_pipe, command) => {
                  if (command === 'exec') {
                    return async () => {
                      await watchKeys(commands.flatMap(([name, args]) => readKeys(name, args)))
                      const pending = client.pipeline()
                      for (const [name, args] of commands) {
                        pending[name](...args)
                      }
                      return pending.exec()
                    }
                  }
                  if (!reads.has(command)) {
                    throw new Error(`Snapshot only permits reads: ${String(command)}`)
                  }
                  return (...args) => {
                    commands.push([command, args])
                    return pipe
                  }
                },
              },
            )
            return pipe
          }
        }
        if (!reads.has(method)) {
          throw new Error(`Snapshot only permits reads: ${String(method)}`)
        }
        return async (...args) => {
          await watchKeys(readKeys(method, args))
          return client[method](...args)
        }
      },
    },
  )
  try {
    await client.connect()
    await watchKeys(indexKeys)
    const value = await read(snapshot)
    const result = await client.multi().ping().exec()
    if (result === null) {
      throw new Error('备份期间业务数据发生变化，未生成备份；请在低流量时重试或暂停业务写入后导出')
    }
    checkedRedisResults(result, '校验备份快照')
    return value
  } finally {
    client.disconnect()
  }
}

// WATCH 状态属于连接，使用独立连接避免并行请求相互覆盖事务观察集。
export const withRedisTransaction = async (keys, prepare) => {
  const client = redis.getClientSafe().duplicate({
    lazyConnect: true,
    connectTimeout: config.redis.connectTimeout,
    commandTimeout: config.redis.commandTimeout,
    retryStrategy: null,
    maxRetriesPerRequest: 0,
  })
  try {
    await client.connect()
    for (let attempt = 0; attempt < 3; attempt++) {
      await client.watch(...keys)
      const { transaction, value } = await prepare(client)
      if (!transaction) {
        return value
      }
      const results = await transaction.exec()
      if (results === null) {
        continue
      }
      for (const [error] of results) {
        if (error) {
          throw error
        }
      }
      return value
    }
    throw new Error('API Key 或卡片状态正在变更，请重试')
  } finally {
    client.disconnect()
  }
}
