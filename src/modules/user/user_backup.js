import { RedisKeys } from '../../infra/redis_key.js'
import { checkedRedisResults } from '../../infra/redis_transaction.js'

export const validateUserSnapshot = (user) => {
  if (
    !user ||
    typeof user.id !== 'string' ||
    !user.id ||
    user.id === 'index' ||
    typeof user.username !== 'string' ||
    !user.username ||
    typeof user.isActive !== 'boolean' ||
    !['user', 'admin'].includes(user.role)
  ) {
    throw new Error('备份用户档案缺少有效的 ID、用户名、角色或启停状态')
  }
}

export const collectUserBackupIds = async (client, referencedIds = []) => {
  const ids = new Set([...(await client.smembers(RedisKeys.user.index)), ...referencedIds])
  let cursor = '0'
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', RedisKeys.user.allPattern, 'COUNT', 200)
    cursor = next
    for (const key of keys) {
      if (key !== RedisKeys.user.index && !key.startsWith(`${RedisKeys.user.index}:`)) {
        ids.add(key.slice(RedisKeys.user.byId('').length))
      }
    }
  } while (cursor !== '0')
  return [...ids]
}

export const readUserBackup = async (client, referencedIds = []) => {
  const ids = await collectUserBackupIds(client, referencedIds)
  const users = []
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200)
    const pipe = client.pipeline()
    batch.forEach((id) => pipe.get(RedisKeys.user.byId(id)))
    const rows = checkedRedisResults(await pipe.exec(), '读取备份用户')
    batch.forEach((id, index) => {
      const user = JSON.parse(rows[index]?.[1] ?? 'null')
      validateUserSnapshot(user)
      if (user.id !== id) {
        throw new Error(`用户档案 ID 不匹配: ${id}`)
      }
      users.push(user)
    })
  }
  return users
}

export const readUserRestoreSessions = async (client, userIds) => {
  const wanted = new Set(userIds)
  const sessions = new Map()
  if (!wanted.size) {
    return sessions
  }
  let cursor = '0'
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', RedisKeys.user.sessionPattern, 'COUNT', 200)
    cursor = next
    for (let offset = 0; offset < keys.length; offset += 200) {
      const batch = keys.slice(offset, offset + 200)
      const values = await client.mget(...batch)
      values.forEach((raw, index) => {
        if (!raw) {
          return
        }
        const session = JSON.parse(raw)
        if (!wanted.has(session.userId)) {
          return
        }
        if (!sessions.has(session.userId)) {
          sessions.set(session.userId, [])
        }
        sessions.get(session.userId).push(batch[index])
      })
    }
  } while (cursor !== '0')
  return sessions
}

export const prepareUserRestore = async (client, user) => {
  validateUserSnapshot(user)
  const raw = await client.get(RedisKeys.user.byId(user.id))
  const previous = raw ? JSON.parse(raw) : null
  const usernameOwner = await client.get(RedisKeys.user.byName(user.username))
  if (usernameOwner && usernameOwner !== user.id) {
    throw new Error(`恢复预检失败：用户名 ${user.username} 已由另一用户 ID 占用`)
  }
  const oldNameOwned =
    previous?.username &&
    previous.username !== user.username &&
    (await client.get(RedisKeys.user.byName(previous.username))) === user.id
  return { previous, oldNameOwned }
}

// DEC_20261205_201025 完整恢复用户资料、归属、角色和启停状态，被恢复用户须重新登录，用户名被其他 ID 占用时预检报错。
export const queueUserRestore = (queue, user, { previous, oldNameOwned }, sessions = []) => {
  if (oldNameOwned) {
    queue.del(RedisKeys.user.byName(previous.username))
  }
  queue.set(RedisKeys.user.byId(user.id), JSON.stringify(user))
  queue.set(RedisKeys.user.byName(user.username), user.id)
  queue.sadd(RedisKeys.user.index, user.id)
  queue.del(RedisKeys.emptyMarker(RedisKeys.user.index))
  for (let offset = 0; offset < sessions.length; offset += 200) {
    queue.del(...sessions.slice(offset, offset + 200))
  }
}
