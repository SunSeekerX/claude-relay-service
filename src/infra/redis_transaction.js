import { redis } from './redis.js'
import { config } from '../../config/config.js'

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
