import { RedisKeys, TTL, LIMITS } from './redis_key.js'
import { RedisLua } from './redis_lua.js'

const keys = RedisKeys.relayOps
const limits = LIMITS.relayOps
const scripts = RedisLua.relayOps
const readJson = (raw) => (raw ? JSON.parse(raw) : null)
const runPipeline = async (pipeline) => {
  const rows = await pipeline.exec()
  return rows.map(([error, result]) => {
    if (error) {
      throw error
    }
    return result
  })
}

export const attach = (redisClient) => {
  const client = () => redisClient.getClientSafe()
  redisClient.writeRelayOps = async (buckets, feeds) => {
    const pipeline = client().pipeline()
    for (const [minute, counters] of buckets) {
      const hour = Math.floor(minute / 60)
      pipeline.eval(
        scripts.merge,
        2,
        keys.bucket('minute', minute),
        keys.bucket('hour', hour),
        JSON.stringify([...counters]),
        limits.minute,
        (minute + 1) * 60 + TTL.relayOpsMinute,
        limits.hour,
        (hour + 1) * 3600 + TTL.relayOpsHour,
      )
    }
    for (const [kind, events] of Object.entries(feeds)) {
      if (!events.length) {
        continue
      }
      pipeline.eval(
        scripts.append,
        1,
        keys.feed(kind),
        Date.now() - TTL.relayOpsFeed * 1000,
        limits[kind],
        TTL.relayOpsFeed,
        ...events.flatMap((event) => [event.at, JSON.stringify(event)]),
      )
    }
    await runPipeline(pipeline)
  }
  redisClient.getRelayOpsBuckets = async (grain, first, last) => {
    const buckets = []
    for (let start = first; start <= last; start += limits.readBatch) {
      const pipeline = client().pipeline()
      for (let slot = start; slot <= last && slot < start + limits.readBatch; slot++) {
        pipeline.hgetall(keys.bucket(grain, slot))
      }
      const batch = await runPipeline(pipeline)
      batch.forEach((entries, index) => {
        buckets.push({
          slot: start + index,
          rows: Object.entries(entries).map(([key, value]) => [key, readJson(value)]),
        })
      })
    }
    return buckets
  }
  redisClient.getRelayOpsFeed = async (kind, since, offset, count) => {
    const min = Math.max(since, Date.now() - TTL.relayOpsFeed * 1000)
    return (await client().zrevrangebyscore(keys.feed(kind), '+inf', min, 'LIMIT', offset, count)).map(readJson)
  }
  redisClient.getRelayOpsDetailIds = async (ids) => {
    if (!ids.length) {
      return new Set()
    }
    const pipeline = client().pipeline()
    for (const id of ids) {
      pipeline.exists(RedisKeys.requestDetail.item(id))
    }
    const exists = await runPipeline(pipeline)
    return new Set(ids.filter((id, index) => exists[index] === 1))
  }
  redisClient.getRelayChecks = async () =>
    Object.entries(await client().hgetall(keys.checks)).map(([key, raw]) => ({ key, ...readJson(raw) }))
  redisClient.setRelayCheck = async (field, config) =>
    client().eval(scripts.putCheck, 1, keys.checks, field, config ? JSON.stringify(config) : '', limits.checks)
  redisClient.finishRelayCheck = async (field, prior, config) =>
    client().eval(scripts.putCheck, 1, keys.checks, field, JSON.stringify(config), limits.checks, JSON.stringify(prior))
  redisClient.getRelayPending = async (key) => readJson(await client().get(keys.pending(key)))
  redisClient.setRelayPending = async (key, value) =>
    client().set(keys.pending(key), JSON.stringify(value), 'EX', TTL.relayOpsFeed)
  redisClient.clearRelayPending = async (key, id) => client().eval(scripts.decide, 1, keys.pending(key), id)
  redisClient.getRelayOpsSettings = async () => readJson(await client().get(keys.settings))
  redisClient.setRelayOpsSettings = async (value) => client().set(keys.settings, JSON.stringify(value))
  redisClient.replaceRelayPrices = async (value) =>
    readJson(await client().set(keys.priceBaseline, JSON.stringify(value), 'GET', 'EX', TTL.relayOpsFeed))
}
