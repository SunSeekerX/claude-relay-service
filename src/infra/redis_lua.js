// ===
// Redis Lua 统一注册表 — 单一权威源
// ===
// 约定:
// - 脚本正文逐字保留(含 KEYS/ARGV 约定与注释语义)
// - 调用方只 import RedisLua.xxx 后 eval,禁止在业务文件再内联 Lua
// - 改脚本只动此处;改 KEYS/ARGV 顺序必须同步改所有 eval 调用点
// ===

const assertTypeLua = `
local function assertType(key, expected)
  local actual = redis.call('TYPE', key).ok
  if actual ~= 'none' and actual ~= expected then
    error('Unexpected Redis type for ' .. key .. ': ' .. actual)
  end
end
`
const changeHistoryLua = `${assertTypeLua}
local function assertHistoryTypes(listKey, indexKey, itemsKey)
  assertType(listKey, 'list')
  assertType(indexKey, 'zset')
  assertType(itemsKey, 'hash')
end
local function fillKeySnapshot(record, key)
  record.keyName = redis.call('HGET', key, 'name') or record.keyName or ''
  record.ownerId = redis.call('HGET', key, 'userId') or record.ownerId or ''
  record.ownerName = redis.call('HGET', key, 'userUsername') or redis.call('HGET', key, 'createdBy') or record.ownerName or ''
end
local function appendHistory(record, listKey, indexKey, itemsKey, nowMs, ttl, perLimit, allLimit, minTime, replacedId)
  if record.time < minTime then return end
  local payload = cjson.encode(record)
  local kept = {payload}
  for _, raw in ipairs(redis.call('LRANGE', listKey, 0, perLimit - 1)) do
    local valid, old = pcall(cjson.decode, raw)
    if valid and type(old) == 'table' and type(old.time) == 'string' and old.time >= minTime and old.id ~= record.id and old.id ~= replacedId and #kept < perLimit then
      table.insert(kept, raw)
    end
  end
  redis.call('DEL', listKey)
  redis.call('RPUSH', listKey, unpack(kept))
  redis.call('EXPIRE', listKey, ttl)
  redis.call('ZADD', indexKey, record.timeMs or nowMs, record.id)
  redis.call('HSET', itemsKey, record.id, payload)
  while true do
    local oldIds = redis.call('ZRANGEBYSCORE', indexKey, '-inf', '(' .. tostring(nowMs - ttl * 1000), 'LIMIT', 0, 100)
    if #oldIds == 0 then break end
    redis.call('ZREM', indexKey, unpack(oldIds))
    redis.call('HDEL', itemsKey, unpack(oldIds))
  end
  local excess = redis.call('ZCARD', indexKey) - allLimit
  while excess > 0 do
    local oldIds = redis.call('ZRANGE', indexKey, 0, math.min(100, excess) - 1)
    redis.call('ZREM', indexKey, unpack(oldIds))
    redis.call('HDEL', itemsKey, unpack(oldIds))
    excess = excess - #oldIds
  end
  redis.call('EXPIRE', indexKey, ttl)
  redis.call('EXPIRE', itemsKey, ttl)
end
local function round6(value)
  return math.floor(value * 1e6 + 0.5) / 1e6
end
`

const costLimitChangeLua = (deduct) => `${changeHistoryLua}
-- KEYS: key hash, consumed, revoke result, revoked hash, per-key history, history index, history items
-- ARGV: amount, rejectDeleted, rejectUnlimited, record JSON or '', nowMs, ttl, perLimit, allLimit, minTime, revokedEntryId
assertType(KEYS[1], 'hash')
assertType(KEYS[2], 'string')
local revokeId = ARGV[10]
if revokeId ~= '' then
  assertType(KEYS[3], 'string')
  assertType(KEYS[4], 'hash')
  local saved = redis.call('GET', KEYS[3])
  if saved then
    local valid, result = pcall(cjson.decode, saved)
    if not valid or type(result) ~= 'table' then return cjson.encode({status='LEGACY_REVOKED'}) end
    result.alreadyApplied = true
    return cjson.encode(result)
  end
  if redis.call('HEXISTS', KEYS[4], revokeId) == 1 then return cjson.encode({status='LEGACY_REVOKED'}) end
end
if redis.call('EXISTS', KEYS[1]) == 0 then return cjson.encode({status='NOT_FOUND'}) end
if ARGV[2] == '1' and redis.call('HGET', KEYS[1], 'isDeleted') == 'true' then return cjson.encode({status='DELETED'}) end
if revokeId ~= '' and redis.call('HGET', KEYS[1], 'billingMode') == 'prepaid' then return cjson.encode({status='NOT_POSTPAID'}) end
local amount = tonumber(ARGV[1])
if not amount or amount <= 0 or amount ~= amount or amount * 1e6 >= 9007199254740991 then return cjson.encode({status='INVALID_AMOUNT'}) end
amount = round6(amount)
if amount <= 0 then return cjson.encode({status='INVALID_AMOUNT'}) end
local current = tonumber(redis.call('HGET', KEYS[1], 'totalCostLimit') or '0')
local used = tonumber(redis.call('GET', KEYS[2]) or '0')
if not current or not used then return cjson.encode({status='INVALID_STORED_AMOUNT'}) end
if current <= 0 and (${deduct ? 'true' : 'false'} or ARGV[3] == '1') then return cjson.encode({status='UNLIMITED', previousLimit=current}) end
local actual = amount
local nextLimit
if ${deduct ? 'true' : 'false'} then
  actual = round6(math.min(amount, math.max(0, current - used)))
  if actual <= 0 then return cjson.encode({status='EXHAUSTED', previousLimit=current}) end
  nextLimit = round6(current - actual)
  if nextLimit <= 0 then return cjson.encode({status='WOULD_BECOME_UNLIMITED'}) end
else
  nextLimit = round6(current + amount)
  if nextLimit * 1e6 >= 9007199254740991 then return cjson.encode({status='INVALID_AMOUNT'}) end
end
local record = nil
if ARGV[4] ~= '' then
  assertHistoryTypes(KEYS[5], KEYS[6], KEYS[7])
  record = cjson.decode(ARGV[4])
  fillKeySnapshot(record, KEYS[1])
  record.before = {totalCostLimit=current}
  record.after = {totalCostLimit=nextLimit}
  record.delta = {amount=${deduct ? '-actual' : 'actual'}}
end
local result = {status='OK', previousLimit=current, newTotalCostLimit=nextLimit, actualDeducted=${deduct ? 'actual' : '0'}, alreadyApplied=false}
if revokeId ~= '' then
  result.revokeEntryId = record.id
  result.entryId = revokeId
  result.keyId = record.keyId
  result.requestedAmount = amount
end
local encoded = cjson.encode(result)
redis.call('HSET', KEYS[1], 'totalCostLimit', tostring(nextLimit))
if record then appendHistory(record, KEYS[5], KEYS[6], KEYS[7], tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8]), ARGV[9]) end
if revokeId ~= '' then
  redis.call('SET', KEYS[3], encoded, 'EX', ARGV[6])
  redis.call('HSET', KEYS[4], revokeId, record.id)
  redis.call('EXPIRE', KEYS[4], ARGV[6])
end
return encoded
`

export const RedisLua = {
  relayOps: {
    // 同一批请求在分钟和小时两个窗口中分别累加，超出基数后仅保留合计。
    merge: `
      local rows = cjson.decode(ARGV[1])
      for k,key in ipairs(KEYS) do
        local cap = tonumber(ARGV[2*k])
        local count = redis.call('HLEN', key)
        for _,r in ipairs(rows) do
          local field = r[1]
          local old = redis.call('HGET',key,field)
          if not old and count >= cap then
            field = 'other'
            old = redis.call('HGET',key,field)
          end
          local data = old and cjson.decode(old) or {}
          if not old then count = count + 1 end
          if r[2].afterBodyLimit and r[2].afterBodyLimit ~= data.afterBodyLimit then
            data.afterBodyLimit = r[2].afterBodyLimit
            data.afterBodyChecked = 0
            data.afterBodyOver = 0
          end
          for counter,value in pairs(r[2]) do
            if counter == 'firstMax' or counter == 'afterBodyMax' then
              data[counter] = math.max(data[counter] or 0, value)
            elseif counter ~= 'afterBodyLimit' then
              data[counter] = (data[counter] or 0) + value
            end
          end
          redis.call('HSET',key,field,cjson.encode(data))
        end
        redis.call('EXPIREAT',key,ARGV[2*k+1])
      end
      return #rows`,
    append: `
      local key=KEYS[1]
      for i=4,#ARGV,2 do redis.call('ZADD',key,ARGV[i],ARGV[i+1]) end
      redis.call('ZREMRANGEBYSCORE',key,'-inf',ARGV[1])
      redis.call('ZREMRANGEBYRANK',key,0,-tonumber(ARGV[2])-1)
      redis.call('EXPIRE',key,ARGV[3])
      return 1`,
    putCheck: `
      if ARGV[4] and redis.call('HGET',KEYS[1],ARGV[1]) ~= ARGV[4] then return -2 end
      if ARGV[2]=='' then return redis.call('HDEL',KEYS[1],ARGV[1]) end
      if redis.call('HEXISTS',KEYS[1],ARGV[1])==0 and redis.call('HLEN',KEYS[1])>=tonumber(ARGV[3]) then return -1 end
      return redis.call('HSET',KEYS[1],ARGV[1],ARGV[2])`,
    decide: `
      local raw = redis.call('GET', KEYS[1])
      if not raw or cjson.decode(raw).id ~= ARGV[1] then return 0 end
      redis.call('DEL', KEYS[1])
      return 1`,
  },
  index: {
    // KEYS[1]=正式索引, KEYS[2]=临时集合; ARGV[1]=完整成员数, ARGV[2]=正式索引 TTL(空字符串表示永久)
    publishRebuild: `
if redis.call('SCARD', KEYS[2]) ~= tonumber(ARGV[1]) then
  return redis.error_reply('Index rebuild expired or incomplete')
end
local count = redis.call('SUNIONSTORE', KEYS[1], KEYS[1], KEYS[2])
if ARGV[2] ~= '' then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
redis.call('DEL', KEYS[2])
return count
`,
  },
  systemUpdate: {
    compareTaskAndSet: `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`,
  },
  apiKeyHistorySnapshot: `
local event = cjson.decode(ARGV[1])
local current = redis.call('HGET', KEYS[1], 'apiKey')
if current then
  event.oldHash = current
  event.oldKeySuffix = redis.call('HGET', KEYS[1], 'keySuffix') or ''
  event.keyName = redis.call('HGET', KEYS[1], 'name') or ''
  event.ownerId = redis.call('HGET', KEYS[1], 'userId') or ''
  event.ownerName = redis.call('HGET', KEYS[1], 'userUsername') or ''
end
redis.call('SET', ARGV[3] .. event.oldHash, event.keyId)
redis.call('SET', KEYS[2], cjson.encode(event))
redis.call('ZADD', KEYS[3], ARGV[2], event.id)
redis.call('ZADD', KEYS[4], ARGV[2], event.id)
if event.action == 'delete' then
  redis.call('HDEL', KEYS[5], event.oldHash)
  redis.call('DEL', ARGV[4] .. event.oldHash)
end
return 1
`,
  apiKeyRotation: `
local expected = {'hash','hash','hash','hash','string','string','string','zset','zset','string'}
for i, kind in ipairs(expected) do
  local actual = redis.call('TYPE', KEYS[i]).ok
  if actual ~= 'none' and actual ~= kind then return redis.error_reply('invalid key rotation storage type') end
end
local replay = redis.call('GET', KEYS[10])
if replay then return replay end
if redis.call('HGET', KEYS[1], 'apiKey') ~= ARGV[1] then return 'changed' end
if redis.call('HGET', KEYS[1], 'isDeleted') == 'true' then return 'deleted' end
local event = cjson.decode(ARGV[4])
event.keyName = redis.call('HGET', KEYS[1], 'name') or ''
event.ownerId = redis.call('HGET', KEYS[1], 'userId') or ''
event.ownerName = redis.call('HGET', KEYS[1], 'userUsername') or ''
if event.actorKind ~= 'admin' then
  if redis.call('HGET', KEYS[1], 'isActive') ~= 'true' then return 'disabled' end
  local owner = redis.call('HGET', KEYS[1], 'userId') or ''
  if event.actorKind == 'key' and owner ~= '' then return 'owner' end
  if event.actorKind == 'user' and owner ~= event.actorId then return 'owner' end
end
if redis.call('HEXISTS', KEYS[2], ARGV[2]) == 1 then return 'collision' end
redis.call('DEL', KEYS[3])
redis.call('HDEL', KEYS[2], ARGV[1])
redis.call('HSET', KEYS[1], 'apiKey', ARGV[2], 'updatedAt', ARGV[3], 'keySuffix', event.newKeySuffix)
redis.call('HSET', KEYS[2], ARGV[2], event.keyId)
redis.call('HSET', KEYS[4], 'id', event.keyId, 'name', event.keyName, 'isActive', redis.call('HGET', KEYS[1], 'isActive'))
redis.call('SET', KEYS[5], event.keyId)
redis.call('SET', KEYS[6], event.keyId)
local snapshot = cjson.encode(event)
redis.call('SET', KEYS[7], snapshot)
redis.call('ZADD', KEYS[8], ARGV[5], event.id)
redis.call('ZADD', KEYS[9], ARGV[5], event.id)
redis.call('SET', KEYS[10], snapshot, 'EX', ARGV[6])
return snapshot
`,
  apiKeyRotationRate: `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count
`,
  // API Key 自助续期原子 CAS 写入（冷却判定以当前配置 + lastSelfRenewalAt CAS 为唯一权威，避免缩短冷却天数后受旧 TTL 阻塞）
  // KEYS[1]=apikey:<id>, KEYS[2]=apikey:self_renewal:cooldown:<id>
  // ARGV[1]=expectedApiKeyHash('' 表示跳过凭据匹配), ARGV[2]=actorKind('key'|'user'), ARGV[3]=actorId
  // ARGV[4]=expectedExpiresAt, ARGV[5]=nextExpiresAt, ARGV[6]=nowIso, ARGV[7]=keyTtlSeconds, ARGV[8]=cooldownSeconds, ARGV[9]=expectedLastSelfRenewalAt
  apiKeySelfRenewal: `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'not_found' end
if redis.call('HGET', KEYS[1], 'isDeleted') == 'true' then return 'not_found' end
if ARGV[1] ~= '' and redis.call('HGET', KEYS[1], 'apiKey') ~= ARGV[1] then return 'changed' end
if redis.call('HGET', KEYS[1], 'isActive') ~= 'true' then return 'disabled' end
local owner = redis.call('HGET', KEYS[1], 'userId') or ''
if ARGV[2] == 'key' and owner ~= '' then return 'owner_required' end
if ARGV[2] == 'user' and owner ~= ARGV[3] then return 'forbidden' end
local currentExpiresAt = redis.call('HGET', KEYS[1], 'expiresAt') or ''
if currentExpiresAt ~= ARGV[4] then return 'conflict' end
local currentLastRenewal = redis.call('HGET', KEYS[1], 'lastSelfRenewalAt') or ''
if currentLastRenewal ~= ARGV[9] then return 'conflict' end
redis.call('HSET', KEYS[1], 'expiresAt', ARGV[5], 'lastSelfRenewalAt', ARGV[6], 'updatedAt', ARGV[6])
local keyTtl = tonumber(ARGV[7]) or 0
if keyTtl > 0 then redis.call('EXPIRE', KEYS[1], keyTtl) end
local cooldownSeconds = tonumber(ARGV[8]) or 0
if cooldownSeconds > 0 then
  redis.call('SET', KEYS[2], ARGV[6], 'EX', cooldownSeconds)
else
  redis.call('DEL', KEYS[2])
end
return 'ok'
`,
  grokAccount: {
    recordQuota: `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local next = cjson.decode(ARGV[1])
local previous = {}
local raw = redis.call('HGET', KEYS[1], 'grokQuotaSnapshot')
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then previous = decoded end
end
if previous.updatedAt and previous.updatedAt > next.updatedAt then return 0 end
for _, field in ipairs({'requests', 'tokens'}) do
  if type(next[field]) == 'table' then
    local window = type(previous[field]) == 'table' and previous[field] or {}
    for key, value in pairs(next[field]) do
      if value ~= cjson.null then window[key] = value end
    end
    previous[field] = window
  end
end
for _, field in ipairs({'subscriptionTier', 'entitlementStatus', 'planFrom45Responses', 'planFrom45ResponsesAt'}) do
  if next[field] and next[field] ~= '' and next[field] ~= cjson.null then previous[field] = next[field] end
end
for _, field in ipairs({'updatedAt', 'lastHeadersSeenAt', 'headersObserved', 'statusCode', 'model'}) do
  previous[field] = next[field]
end
redis.call('HSET', KEYS[1], 'grokQuotaSnapshot', cjson.encode(previous))
return 1
`,
  },
  apiKey: {
    // KEYS: Key hash, per-Key history, global index/items, followed by derived index keys.
    // ARGV: queued writes JSON, history records JSON, nowMs, history TTL, per-Key cap, global cap, minTime.
    updateWithHistory: `${changeHistoryLua}
local commands = cjson.decode(ARGV[1])
local records = cjson.decode(ARGV[2])
local types = {hset='hash', hdel='hash', zadd='zset', zrem='zset', sadd='set', srem='set', incr='string'}
for _, command in ipairs(commands) do
  local name = command[1]
  local key = KEYS[command[2]]
  if types[name] then
    assertType(key, types[name])
  elseif name ~= 'expire' then
    error('Unsupported API Key update command: ' .. name)
  end
  if name == 'zadd' and not tonumber(command[3]) then error('Invalid index score') end
  if name == 'incr' then
    local value = redis.call('GET', key)
    if value and not string.match(value, '^%-?%d+$') then error('Invalid index revision') end
  end
end
if #records > 0 then assertHistoryTypes(KEYS[2], KEYS[3], KEYS[4]) end
for _, command in ipairs(commands) do
  redis.call(command[1], KEYS[command[2]], unpack(command, 3))
end
for _, record in ipairs(records) do
  appendHistory(record, KEYS[2], KEYS[3], KEYS[4], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6]), ARGV[7])
end
return 1
`,

    touchLastUsed: `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('HGET', KEYS[1], 'isDeleted') == 'true' then return 0 end
local indexType = redis.call('TYPE', KEYS[2]).ok
if indexType ~= 'none' and indexType ~= 'zset' then return redis.error_reply('Invalid API key last-used index type') end
redis.call('HSET', KEYS[1], 'lastUsedAt', ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3])
local minTtl = tonumber(ARGV[4]) or 0
if minTtl > 0 and redis.call('TTL', KEYS[1]) < minTtl then
  redis.call('EXPIRE', KEYS[1], minTtl)
end
return 1
`,
    addTotalCostLimit: costLimitChangeLua(false),
    deductTotalCostLimit: costLimitChangeLua(true),
    appendChangeHistory: `${changeHistoryLua}
assertHistoryTypes(KEYS[1], KEYS[2], KEYS[3])
local record = cjson.decode(ARGV[1])
appendHistory(record, KEYS[1], KEYS[2], KEYS[3], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), ARGV[6])
return 1
`,
    // 全局 API Key 变更流水原子写入 + 按年龄/容量分批有界裁剪 + TTL 续期
    // KEYS[1]=index(ZSet), KEYS[2]=items(Hash)
    // ARGV[1]=id, ARGV[2]=scoreMs, ARGV[3]=payload, ARGV[4]=maxEntries, ARGV[5]=ttlSeconds, ARGV[6]=onlyIfAbsent('1'|'0'), ARGV[7]=minScoreMs(可选)
    appendChangeHistoryGlobal: `
local id = ARGV[1]
local score = tonumber(ARGV[2])
local payload = ARGV[3]
local maxEntries = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local onlyIfAbsent = ARGV[6] == '1'
local minScoreMs = tonumber(ARGV[7])
if minScoreMs and minScoreMs > 0 then
  local maxExpired = '(' .. ARGV[7]
  while true do
    local expiredIds = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', maxExpired, 'LIMIT', 0, 100)
    if #expiredIds == 0 then break end
    redis.call('ZREM', KEYS[1], unpack(expiredIds))
    redis.call('HDEL', KEYS[2], unpack(expiredIds))
  end
end
if minScoreMs and minScoreMs > 0 and score and score < minScoreMs then
  return 0
end
if onlyIfAbsent and redis.call('HEXISTS', KEYS[2], id) == 1 then
  return 0
end
redis.call('ZADD', KEYS[1], score, id)
redis.call('HSET', KEYS[2], id, payload)
if maxEntries and maxEntries > 0 then
  local count = redis.call('ZCARD', KEYS[1])
  if count > maxEntries then
    local excess = count - maxEntries
    local removed = 0
    while removed < excess do
      local batch = math.min(100, excess - removed)
      local oldIds = redis.call('ZRANGE', KEYS[1], 0, batch - 1)
      if #oldIds == 0 then break end
      redis.call('ZREM', KEYS[1], unpack(oldIds))
      redis.call('HDEL', KEYS[2], unpack(oldIds))
      removed = removed + #oldIds
    end
  end
end
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[2], ttl)
end
return 1
`,
  },
  upstream: {
    // 单账户错误历史原子写入 + 容量裁剪 + 尾部过期清理 + TTL 续期
    // KEYS[1]=listKey
    // ARGV[1]=entryJson, ARGV[2]=maxEntries, ARGV[3]=ttlSeconds, ARGV[4]=cutoffIso
    appendErrorHistoryAccount: `
redis.call('LPUSH', KEYS[1], ARGV[1])
local maxEntries = tonumber(ARGV[2])
if maxEntries and maxEntries > 0 then
  redis.call('LTRIM', KEYS[1], 0, maxEntries - 1)
end
local cutoffIso = ARGV[4]
if cutoffIso and cutoffIso ~= '' then
  for _ = 1, redis.call('LLEN', KEYS[1]) do
    local tail = redis.call('LINDEX', KEYS[1], -1)
    local t = string.match(tail, '"time":"([^"]+)"')
    if not t or t >= cutoffIso then break end
    redis.call('RPOP', KEYS[1])
  end
end
local ttl = tonumber(ARGV[3])
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
end
return 1
`,
    // 跨账户全局错误历史原子写入 + 按年龄/容量有界裁剪 + TTL 续期
    // KEYS[1]=index(ZSet), KEYS[2]=items(Hash)
    // ARGV[1]=id, ARGV[2]=scoreMs, ARGV[3]=payload, ARGV[4]=maxEntries, ARGV[5]=ttlSeconds, ARGV[6]=onlyIfAbsent('1'|'0'), ARGV[7]=minScoreMs(可选)
    appendErrorHistoryGlobal: `
local id = ARGV[1]
local score = tonumber(ARGV[2])
local payload = ARGV[3]
local maxEntries = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local onlyIfAbsent = ARGV[6] == '1'
local minScoreMs = tonumber(ARGV[7])
if onlyIfAbsent and redis.call('HEXISTS', KEYS[2], id) == 1 then
  return 0
end
if minScoreMs and minScoreMs > 0 then
  local maxExpired = '(' .. ARGV[7]
  while true do
    local expiredIds = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', maxExpired, 'LIMIT', 0, 100)
    if #expiredIds == 0 then break end
    redis.call('ZREM', KEYS[1], unpack(expiredIds))
    redis.call('HDEL', KEYS[2], unpack(expiredIds))
  end
end
redis.call('ZADD', KEYS[1], score, id)
redis.call('HSET', KEYS[2], id, payload)
if maxEntries and maxEntries > 0 then
  local count = redis.call('ZCARD', KEYS[1])
  if count > maxEntries then
    local excess = count - maxEntries
    local removed = 0
    while removed < excess do
      local batch = math.min(100, excess - removed)
      local oldIds = redis.call('ZRANGE', KEYS[1], 0, batch - 1)
      if #oldIds == 0 then break end
      redis.call('ZREM', KEYS[1], unpack(oldIds))
      redis.call('HDEL', KEYS[2], unpack(oldIds))
      removed = removed + #oldIds
    end
  end
end
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[2], ttl)
end
return 1
`,
  },
  adminAudit: {
    // 全站管理操作审计原子写入 + 按年龄/容量分批有界裁剪 + TTL 续期
    // KEYS[1]=index(ZSet), KEYS[2]=items(Hash)
    // ARGV[1]=id, ARGV[2]=scoreMs, ARGV[3]=payload, ARGV[4]=maxEntries, ARGV[5]=ttlSeconds, ARGV[6]=minScoreMs(可选)
    append: `
local id = ARGV[1]
local score = tonumber(ARGV[2])
local payload = ARGV[3]
local maxEntries = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local minScoreMs = tonumber(ARGV[6])
if minScoreMs and minScoreMs > 0 then
  local maxExpired = '(' .. ARGV[6]
  while true do
    local expiredIds = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', maxExpired, 'LIMIT', 0, 100)
    if #expiredIds == 0 then break end
    redis.call('ZREM', KEYS[1], unpack(expiredIds))
    redis.call('HDEL', KEYS[2], unpack(expiredIds))
  end
end
redis.call('ZADD', KEYS[1], score, id)
redis.call('HSET', KEYS[2], id, payload)
if maxEntries and maxEntries > 0 then
  local count = redis.call('ZCARD', KEYS[1])
  if count > maxEntries then
    local excess = count - maxEntries
    local removed = 0
    while removed < excess do
      local batch = math.min(100, excess - removed)
      local oldIds = redis.call('ZRANGE', KEYS[1], 0, batch - 1)
      if #oldIds == 0 then break end
      redis.call('ZREM', KEYS[1], unpack(oldIds))
      redis.call('HDEL', KEYS[2], unpack(oldIds))
      removed = removed + #oldIds
    end
  end
end
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[2], ttl)
end
return 1
`,
  },
  geminiInteraction: {
    recoverLegacy: `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
if record.billed ~= false or record.usageFinal ~= nil or
  type(record.usage) ~= 'table' or record.settlementReviewRequired then return 0 end
return redis.call('ZADD', KEYS[2], 'NX', ARGV[1], KEYS[1])
`,
    recordRateLimit: `
local raw = redis.call('GET', KEYS[1])
if not raw then return redis.error_reply('Interaction settlement record is missing') end
local record = cjson.decode(raw)
if record.rateLimitRecorded then return 0 end
local windowStart = redis.call('GET', KEYS[2])
local active = windowStart and redis.call('PTTL', KEYS[2]) > 0 and
  redis.call('PTTL', KEYS[3]) > 0 and redis.call('PTTL', KEYS[4]) > 0
if active then
  if tonumber(ARGV[1]) > 0 then redis.call('INCRBY', KEYS[3], ARGV[1]) end
  if tonumber(ARGV[2]) > 0 then redis.call('INCRBYFLOAT', KEYS[4], ARGV[2]) end
end
record.rateLimitRecorded = true
record.rateLimitWindowStart = active and tonumber(windowStart) or cjson.null
redis.call('SET', KEYS[1], cjson.encode(record), 'KEEPTTL', 'XX')
return active and 1 or 0
`,
    unlock: `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`,
  },
  upstreamAuthAlert: `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[3])
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -(tonumber(ARGV[4]) + 1))
redis.call('EXPIRE', KEYS[1], ARGV[5])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[4]) then
  if redis.call('SET', KEYS[2], '1', 'EX', ARGV[6], 'NX') then return 1 end
end
return 0
`,
  responsesContext: {
    save: `
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[3], KEYS[1])
redis.call('EXPIRE', KEYS[2], ARGV[2])
local all = redis.call('ZRANGE', KEYS[2], 0, -1)
local bytes = 0
for _, key in ipairs(all) do bytes = bytes + redis.call('STRLEN', key) end
local count = #all
for _, key in ipairs(all) do
  if count <= tonumber(ARGV[4]) and bytes <= tonumber(ARGV[5]) then break end
  bytes = bytes - redis.call('STRLEN', key)
  redis.call('DEL', key)
  redis.call('ZREM', KEYS[2], key)
  count = count - 1
end
return 1
`,
  },
  accountModels: {
    record: `
if redis.call('EXISTS', KEYS[1]) == 0 then return false end
local incoming = cjson.decode(ARGV[1])
local raw = redis.call('HGET', KEYS[1], 'modelCatalog')
local current = raw and cjson.decode(raw) or {}
local function encodeCurrent()
  local encoded = cjson.encode(current)
  if current.models and next(current.models) == nil then
    encoded = string.gsub(encoded, '"models":{}', '"models":[]', 1)
  end
  return encoded
end
if current.attemptedAt and current.attemptedAt > incoming.attemptedAt then
  return encodeCurrent()
end
if incoming.models then
  current.models = incoming.models
  current.succeededAt = incoming.attemptedAt
  current.signature = incoming.signature
  current.complete = incoming.complete
end
current.attemptedAt = incoming.attemptedAt
current.error = incoming.error
local encoded = encodeCurrent()
redis.call('HSET', KEYS[1], 'modelCatalog', encoded)
return encoded
`,
  },
  relayRoutes: {
    write: `
local exists = redis.call('HEXISTS', KEYS[1], ARGV[1])
if ARGV[3] == 'create' then
  if exists == 1 then return 'exists' end
  if redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[4]) then return 'full' end
elseif exists == 0 then
  return 'missing'
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 'ok'
`,
  },
  tokenizer: {
    renewLock: `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('EXPIRE', KEYS[1], ARGV[2])
`,
  },
  accountTest: {
    refreshIndex: `
local enabled = redis.call('HGET', KEYS[1], 'enabled')
local ttl = redis.call('PTTL', KEYS[1])
if enabled == 'true' and (ttl > 0 or ttl == -1) then
  local expires = ttl == -1 and '+inf' or tostring(tonumber(ARGV[2]) + ttl)
  redis.call('ZADD', KEYS[2], expires, ARGV[1])
else
  redis.call('ZREM', KEYS[2], ARGV[1])
end
return 1
`,
  },
  openaiResponsesAccount: {
    recordUsage: `
if redis.call('HEXISTS', KEYS[1], 'id') == 0 then return 0 end
if redis.call('EXISTS', KEYS[2]) == 1 then return 1 end
local tokens = tonumber(ARGV[2])
local current = redis.call('HGET', KEYS[1], 'totalUsedTokens') or '0'
if tokens > 0 and (tokens ~= math.floor(tokens) or not (current == '0' or string.match(current, '^[1-9]%d*$'))) then
  return redis.error_reply('Invalid account token counter or increment')
end
if tonumber(ARGV[2]) > 0 then
  redis.call('HINCRBY', KEYS[1], 'totalUsedTokens', ARGV[2])
end
redis.call('HSET', KEYS[1], 'lastUsedAt', ARGV[1])
redis.call('SET', KEYS[2], '1', 'EX', ARGV[3])
return 1
`,
    recordQuota: `
if redis.call('HEXISTS', KEYS[1], 'id') == 0 then return {} end
local cached = redis.call('GET', KEYS[2])
if cached then return cjson.decode(cached) end
local reset = redis.call('HGET', KEYS[1], 'lastResetDate') ~= ARGV[1]
local quota = tonumber(redis.call('HGET', KEYS[1], 'dailyQuota') or '0')
local previous = reset and 0 or tonumber(redis.call('HGET', KEYS[1], 'dailyUsage') or '0')
local amount = tonumber(ARGV[2])
if not quota or not previous or not amount or math.abs(quota) == math.huge or
  math.abs(previous) == math.huge or math.abs(amount) == math.huge or
  math.abs(previous + amount) == math.huge then
  return redis.error_reply('Invalid account quota counter or increment')
end
if reset then
  redis.call('HSET', KEYS[1], 'dailyUsage', '0', 'lastResetDate', ARGV[1], 'quotaStoppedAt', '')
end
local usage = redis.call('HINCRBYFLOAT', KEYS[1], 'dailyUsage', ARGV[2])
local exceeded = quota > 0 and tonumber(usage) >= quota
local crossed = exceeded and (reset or previous < quota)
if exceeded then
  redis.call('HSET', KEYS[1], 'status', 'quotaExceeded',
    'errorMessage', string.format('Daily quota exceeded: $%.2f / $%.2f', tonumber(usage), quota))
  if crossed then redis.call('HSET', KEYS[1], 'quotaStoppedAt', ARGV[3]) end
end
local result = {usage, tostring(quota), crossed and '1' or '0', redis.call('HGET', KEYS[1], 'name') or ''}
redis.call('SET', KEYS[2], cjson.encode(result), 'EX', ARGV[4])
return result
`,
  },
  grokVideo: {
    claimSettlement: `
if not redis.call('HGET', KEYS[1], 'requestId') then return 0 end
if redis.call('HGET', KEYS[1], 'settled') == 'true' then return 0 end
local started = tonumber(redis.call('HGET', KEYS[1], 'settlementStartedAt') or '0')
if redis.call('HEXISTS', KEYS[1], 'settlementInProgress') == 1 and started + tonumber(ARGV[3]) > tonumber(ARGV[1]) then return 0 end
redis.call('HSET', KEYS[1], 'settlementInProgress', ARGV[2], 'settlementStartedAt', ARGV[1])
return 1
`,
    releaseSettlement: `
if redis.call('HGET', KEYS[1], 'settlementInProgress') ~= ARGV[1] then return 0 end
redis.call('HDEL', KEYS[1], 'settlementInProgress', 'settlementStartedAt')
return 1
`,
    finishSettlement: `
if redis.call('HGET', KEYS[1], 'settlementInProgress') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'settled', 'true', 'status', ARGV[2], 'actualDuration', ARGV[3], 'actualCost', ARGV[4], 'settledAt', ARGV[5])
redis.call('HDEL', KEYS[1], 'settlementInProgress', 'settlementStartedAt')
return 1
`,
  },
  adminLogin: {
    consumeAttempt: `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('TTL', KEYS[1])
if count >= tonumber(ARGV[1]) and ttl > 0 then return ttl end
count = redis.call('INCR', KEYS[1])
if count == 1 or ttl < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return 0
`,
  },
  // === 支付 ===
  payment: {
    // 原子状态转移 + 状态二级索引 + pending 索引
    // KEYS[1]=order hash KEYS[2]=statusIdx(expected) KEYS[3]=statusIdx(next) KEYS[4]=pendingIdx
    // KEYS[5]=orderSummaryVersion KEYS[6]=dailyRecharge (paid only)
    // ARGV[1..5]=expected,next,updatedAt,createdScore,orderId ARGV[6..7]=apiKeyId,ttl ARGV[8...]=extra pairs
    casStatus: `${assertTypeLua}
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if redis.call('HGET', KEYS[1], 'status') ~= ARGV[1] then return 0 end
local score = tonumber(ARGV[4])
if not score or score ~= score or math.abs(score) == math.huge then error('Invalid order score') end
assertType(KEYS[2], 'zset')
assertType(KEYS[3], 'zset')
if ARGV[1] == 'pending' then assertType(KEYS[4], 'zset') end
local charge
if ARGV[2] == 'paid' then
  if not KEYS[6] or ARGV[6] == '' or redis.call('HGET', KEYS[1], 'apiKeyId') ~= ARGV[6] then
    error('Invalid payment order owner')
  end
  charge = redis.call('HGET', KEYS[1], 'payAmount')
  if not tonumber(charge) or tonumber(charge) < 0 then error('Invalid payment amount') end
  assertType(KEYS[6], 'string')
end
redis.call('INCR', KEYS[5])
if charge then
  redis.call('INCRBYFLOAT', KEYS[6], charge)
  redis.call('EXPIRE', KEYS[6], ARGV[7])
end
redis.call('HSET', KEYS[1], 'status', ARGV[2], 'updatedAt', ARGV[3])
for i = 8, #ARGV, 2 do
  redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('ZREM', KEYS[2], ARGV[5])
redis.call('ZADD', KEYS[3], score, ARGV[5])
if ARGV[1] == 'pending' then
  redis.call('ZREM', KEYS[4], ARGV[5])
end
return 1
`,

    // 额度、首次计费切换、幂等回执与额度历史在同一脚本内落库。
    // KEYS: credit, refunded, baseline, consumed, applied, tx, reversed, apiKey, operations, history, historyIndex, historyItems
    // ARGV: signed amount, refId, fingerprint, history JSON, nowMs, ttl, perLimit, allLimit, minTime, txMax, allowPrepaidSwitch, tx metadata JSON
    applyBalanceChange: `${changeHistoryLua}
local types = {'string','string','string','string','set','list','hash','hash','hash','list','zset','hash'}
for i, kind in ipairs(types) do assertType(KEYS[i], kind) end
local refId = ARGV[2]
local fingerprint = ARGV[3]
local saved = redis.call('HGET', KEYS[9], refId)
if saved then
  local receipt = cjson.decode(saved)
  if receipt.fingerprint ~= fingerprint then return cjson.encode({status='IDEMPOTENCY_CONFLICT'}) end
  receipt.alreadyApplied = true
  return cjson.encode(receipt)
end
if redis.call('EXISTS', KEYS[8]) == 0 then return cjson.encode({status='NOT_FOUND'}) end
local switchMode = ARGV[11] == '1'
if not switchMode and redis.call('HGET', KEYS[8], 'isDeleted') == 'true' then return cjson.encode({status='DELETED'}) end
local mode = redis.call('HGET', KEYS[8], 'billingMode') or 'postpaid'
if not switchMode and mode ~= 'prepaid' then return cjson.encode({status='NOT_PREPAID'}) end
local amount = tonumber(ARGV[1])
if not amount or amount == 0 or amount ~= amount or math.abs(amount) * 1e6 >= 9007199254740991 then return cjson.encode({status='INVALID_AMOUNT'}) end
amount = round6(amount)
if amount == 0 or (switchMode and amount < 0) then return cjson.encode({status='INVALID_AMOUNT'}) end
local credit = tonumber(redis.call('GET', KEYS[1]) or '0')
local refunded = tonumber(redis.call('GET', KEYS[2]) or '0')
local consumed = tonumber(redis.call('GET', KEYS[4]) or '0')
local baseline = tonumber(redis.call('GET', KEYS[3]) or '0')
if not credit or not refunded or not consumed or not baseline then return cjson.encode({status='INVALID_STORED_AMOUNT'}) end
if switchMode and mode ~= 'prepaid' then baseline = consumed end
local before = round6(credit - refunded - math.max(0, consumed - baseline))
local actual = amount
local alreadyApplied = redis.call('SISMEMBER', KEYS[5], refId) == 1
local legacy = false
local previousHistory = nil
local replacedId = nil
local removeGlobalId = nil
local record = cjson.decode(ARGV[4])
local tx = cjson.decode(ARGV[12])
if alreadyApplied then
  local original = nil
  for _, raw in ipairs(redis.call('LRANGE', KEYS[6], 0, -1)) do
    local valid, item = pcall(cjson.decode, raw)
    if valid and item.refId == refId and (item.type == 'credit' or item.type == 'reverse') then original = item; break end
  end
  if not original and not switchMode then return cjson.encode({status='LEGACY_RESULT_UNAVAILABLE'}) end
  if original then
    local originalAmount = tonumber(original.amount)
    if original.type == 'reverse' then originalAmount = -originalAmount end
    if originalAmount ~= amount or (not switchMode and original.reason ~= tx.reason) then return cjson.encode({status='IDEMPOTENCY_CONFLICT'}) end
    record.meta = type(record.meta) == 'table' and record.meta or {}
    record.meta.legacyTransactionTime = original.at
  end
  if amount < 0 then actual = -tonumber(redis.call('HGET', KEYS[7], refId) or '0') end
  legacy = true
  record.meta = type(record.meta) == 'table' and record.meta or {}
  record.meta.recoveredLegacyResult = true
  local oldId = switchMode and record.id or refId .. (amount > 0 and ':credit' or ':debit')
  local oldRaw = redis.call('HGET', KEYS[12], oldId)
  if oldRaw then
    local valid, old = pcall(cjson.decode, oldRaw)
    if valid and type(old) == 'table' and old.keyId == record.keyId then
      previousHistory = old
      previousHistory.timeMs = previousHistory.timeMs or tonumber(redis.call('ZSCORE', KEYS[11], oldId))
      if oldId ~= record.id then removeGlobalId = oldId end
    end
  end
  if not previousHistory then
    for _, raw in ipairs(redis.call('LRANGE', KEYS[10], 0, tonumber(ARGV[7]) - 1)) do
      local valid, old = pcall(cjson.decode, raw)
      if valid and type(old) == 'table' and old.id == oldId and old.keyId == record.keyId then previousHistory = old; break end
    end
  end
  if previousHistory then replacedId = oldId end
elseif amount < 0 then
  actual = -round6(math.min(-amount, math.max(0, before)))
  if actual == 0 then return cjson.encode({status='INSUFFICIENT_BALANCE'}) end
end
local after = alreadyApplied and before or round6(before + actual)
fillKeySnapshot(record, KEYS[8])
record.before = legacy and cjson.null or {balance=before}
record.after = legacy and cjson.null or {balance=after}
record.delta = {amount=actual}
if previousHistory then
  previousHistory.id = record.id
  record = previousHistory
end
local beforeReceipt = legacy and cjson.null or before
local balanceReceipt = after
if previousHistory then
  if type(record.before) == 'table' and type(record.before.balance) == 'number' then beforeReceipt = record.before.balance end
  if type(record.after) == 'table' and type(record.after.balance) == 'number' then balanceReceipt = record.after.balance end
end
tx.type = amount > 0 and 'credit' or 'reverse'
tx.amount = math.abs(actual)
tx.requestedAmount = math.abs(amount)
tx.refId = refId
tx.at = record.time
local receipt = {status='OK', fingerprint=fingerprint, beforeBalance=beforeReceipt, balance=balanceReceipt, actualAmount=actual, requestedAmount=amount, alreadyApplied=alreadyApplied, history=record}
local encoded = cjson.encode(receipt)
if not alreadyApplied then
  if actual > 0 then redis.call('SET', KEYS[1], tostring(round6(credit + actual)))
  else
    redis.call('SET', KEYS[2], tostring(round6(refunded - actual)))
    redis.call('HSET', KEYS[7], refId, tostring(-actual))
  end
  redis.call('SADD', KEYS[5], refId)
  redis.call('RPUSH', KEYS[6], cjson.encode(tx))
  redis.call('LTRIM', KEYS[6], -tonumber(ARGV[10]), -1)
end
if switchMode and mode ~= 'prepaid' then
  redis.call('SET', KEYS[3], tostring(baseline))
  redis.call('HSET', KEYS[8], 'billingMode', 'prepaid')
end
redis.call('HSET', KEYS[9], refId, encoded)
if removeGlobalId then
  redis.call('ZREM', KEYS[11], removeGlobalId)
  redis.call('HDEL', KEYS[12], removeGlobalId)
end
appendHistory(record, KEYS[10], KEYS[11], KEYS[12], tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8]), ARGV[9], replacedId)
return encoded
`,

    // 退款回收(执行时裁剪)
    // KEYS: credit, refunded, baseline, usageCostTotal, applied, tx, reversedAmounts
    reverse: `
if redis.call('SISMEMBER', KEYS[5], ARGV[2]) == 1 then
  return '-1'
end
local credit = tonumber(redis.call('GET', KEYS[1]) or '0')
local refunded = tonumber(redis.call('GET', KEYS[2]) or '0')
local baseline = tonumber(redis.call('GET', KEYS[3]) or '0')
local consumed = tonumber(redis.call('GET', KEYS[4]) or '0')
local used = consumed - baseline
if used < 0 then used = 0 end
local bal = credit - refunded - used
local actual = tonumber(ARGV[1])
if bal < actual then actual = bal end
if actual <= 0 then
  return '0'
end
redis.call('SADD', KEYS[5], ARGV[2])
redis.call('HSET', KEYS[7], ARGV[2], tostring(actual))
redis.call('INCRBYFLOAT', KEYS[2], actual)
redis.call('RPUSH', KEYS[6], ARGV[3])
redis.call('LTRIM', KEYS[6], -tonumber(ARGV[4]), -1)
return tostring(actual)
`,

    // 回滚一次 reverse
    // KEYS: refunded, applied, tx, reversedAmounts; ARGV: refId, tx, txMax
    unreverse: `
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then
  return '0'
end
local amt = tonumber(redis.call('HGET', KEYS[4], ARGV[1]))
if not amt then
  return '-1'
end
redis.call('SREM', KEYS[2], ARGV[1])
redis.call('HDEL', KEYS[4], ARGV[1])
redis.call('INCRBYFLOAT', KEYS[1], -amt)
redis.call('RPUSH', KEYS[3], ARGV[2])
redis.call('LTRIM', KEYS[3], -tonumber(ARGV[3]), -1)
return tostring(amt)
`,

    // 候选实例当日额度检查 + 按策略选一 + 以 orderId 记一笔预留
    // KEYS[1..n]=各候选当日额度 hash,KEYS[n+1]=round_robin 计数键
    // ARGV[1]=amount ARGV[2]=strategy ARGV[3]=n ARGV[4]=orderId ARGV[5]=reservedAtMs,其后每候选 3 项
    selectReserve: `
local amount = tonumber(ARGV[1])
local strategy = ARGV[2]
local n = tonumber(ARGV[3])
local orderId = ARGV[4]
local reservedVal = ARGV[1] .. ':' .. ARGV[5]
local eligible = {}
for i = 1, n do
  local base = 5 + (i - 1) * 3
  local dailyLimit = tonumber(ARGV[base + 2])
  local used = 0
  local vals = redis.call('HVALS', KEYS[i])
  for _, v in ipairs(vals) do
    used = used + (tonumber(string.match(v, '^[^:]+')) or 0)
  end
  if dailyLimit <= 0 or used + amount <= dailyLimit then
    eligible[#eligible + 1] = { idx = i, used = used, sort = tonumber(ARGV[base + 3]) }
  end
end
if #eligible == 0 then return '' end
local chosen = eligible[1]
if strategy == 'round_robin' then
  local rr = redis.call('INCR', KEYS[n + 1])
  chosen = eligible[(rr % #eligible) + 1]
else
  for j = 2, #eligible do
    local e = eligible[j]
    if e.used < chosen.used or (e.used == chosen.used and e.sort < chosen.sort) then
      chosen = e
    end
  end
end
redis.call('HSET', KEYS[chosen.idx], orderId, reservedVal)
redis.call('EXPIRE', KEYS[chosen.idx], 259200)
return ARGV[5 + (chosen.idx - 1) * 3 + 1]
`,
  },

  // === 代理绑定 CAS ===
  proxy: {
    // 单账户比较并删除:仅当字段值仍等于目标 id 时才 HDEL
    hashCasDelete:
      "if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then return redis.call('HDEL', KEYS[1], ARGV[1]) else return 0 end",

    // bedrock JSON string:Lua+cjson 原子 compare-and-clear
    stringJsonCasClear: `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, obj = pcall(cjson.decode, raw)
if not ok then return 0 end
if obj[ARGV[1]] == ARGV[2] then
  obj[ARGV[1]] = nil
  redis.call('SET', KEYS[1], cjson.encode(obj))
  return 1
end
return 0
`,
  },

  // === 计费关键写 ===
  cost: {
    // KEYS: dedupKey, costTotal, costRealTotal, rankRevision
    // ARGV: ratedAmount, realAmount, dedupTtl, owner
    incrementTotal: `
if redis.call('EXISTS', KEYS[1]) == 1 then
  if ARGV[4] and redis.call('GET', KEYS[1]) == ARGV[4] then return 2 end
  return 0
end
local rated = tonumber(ARGV[1])
local real = tonumber(ARGV[2])
local ratedTotal = tonumber(redis.call('GET', KEYS[2]) or '0')
local realTotal = tonumber(redis.call('GET', KEYS[3]) or '0')
if not rated or not real or not ratedTotal or not realTotal then
  return redis.error_reply('Invalid billing amount or counter')
end
if rated + ratedTotal ~= rated + ratedTotal or real + realTotal ~= real + realTotal or math.abs(rated + ratedTotal) == math.huge or math.abs(real + realTotal) == math.huge then
  return redis.error_reply('Non-finite billing total')
end
redis.call('SET', KEYS[1], ARGV[4] or '1', 'EX', tonumber(ARGV[3]))
redis.call('INCRBYFLOAT', KEYS[2], ARGV[1])
redis.call('INCRBYFLOAT', KEYS[3], ARGV[2])
if rated ~= 0 then redis.pcall('INCR', KEYS[4]) end
return 1
`,
    incrementStatistics: `
if redis.call('EXISTS', KEYS[6]) == 1 then return 0 end
if tonumber(ARGV[1]) ~= 0 then redis.pcall('INCR', KEYS[5]) end
redis.call('INCRBYFLOAT', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('INCRBYFLOAT', KEYS[2], ARGV[1])
redis.call('EXPIRE', KEYS[2], ARGV[4])
redis.call('INCRBYFLOAT', KEYS[3], ARGV[1])
redis.call('EXPIRE', KEYS[3], ARGV[5])
redis.call('INCRBYFLOAT', KEYS[4], ARGV[2])
redis.call('EXPIRE', KEYS[4], ARGV[3])
redis.call('SET', KEYS[6], '1', 'EX', ARGV[6])
return 1
`,
    reserve: `
local now = tonumber(ARGV[8])
for _, reservationKey in ipairs(redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now)) do
  redis.call('ZREM', KEYS[1], reservationKey)
  redis.call('DEL', reservationKey)
end
if redis.call('EXISTS', ARGV[1]) == 1 then return 0 end
local reserved = 0
for _, reservationKey in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  reserved = reserved + (tonumber(redis.call('GET', reservationKey) or '0') or 0)
end
local amount = tonumber(ARGV[3])
local daily = tonumber(redis.call('GET', KEYS[3]) or '0')
local total = tonumber(redis.call('GET', KEYS[2]) or '0')
if tonumber(ARGV[5]) > 0 and daily + reserved + amount > tonumber(ARGV[5]) then return -2 end
if tonumber(ARGV[6]) > 0 and total + reserved + amount > tonumber(ARGV[6]) then return -3 end
if ARGV[7] == '1' then
  local credit = tonumber(redis.call('GET', KEYS[4]) or '0')
  local refunded = tonumber(redis.call('GET', KEYS[5]) or '0')
  local baseline = tonumber(redis.call('GET', KEYS[6]) or '0')
  local consumed = tonumber(redis.call('GET', KEYS[2]) or '0')
  local used = consumed - baseline
  if used < 0 then used = 0 end
  if credit - refunded - used - reserved - amount < 0 then return -4 end
end
redis.call('SET', ARGV[1], ARGV[3], 'EX', ARGV[4])
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[4]) * 1000, ARGV[1])
return 1
`,
    release: `
redis.call('DEL', KEYS[2])
redis.call('ZREM', KEYS[1], KEYS[2])
return 1
`,
  },

  // === 锁 / 用户消息队列 ===
  lock: {
    // 仅当值匹配时删除(token 刷新锁 / 账户锁共用)
    compareAndDel: `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`,

    acquireUserMessage: `
    local lockKey = KEYS[1]
    local lastTimeKey = KEYS[2]
    local requestId = ARGV[1]
    local lockTtl = tonumber(ARGV[2])
    local delayMs = tonumber(ARGV[3])

    -- 检查锁是否空闲
    local currentLock = redis.call('GET', lockKey)
    if currentLock == false then
      -- 检查是否需要延迟
      local lastTime = redis.call('GET', lastTimeKey)
      local now = redis.call('TIME')
      local nowMs = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)

      if lastTime then
        local elapsed = nowMs - tonumber(lastTime)
        if elapsed < delayMs then
          -- 需要等待的毫秒数
          return {0, delayMs - elapsed}
        end
      end

      -- 获取锁
      redis.call('SET', lockKey, requestId, 'PX', lockTtl)
      return {1, 0}
    end

    -- 锁被占用,返回等待
    return {0, -1}
  `,

    releaseUserMessage: `
    local lockKey = KEYS[1]
    local lastTimeKey = KEYS[2]
    local requestId = ARGV[1]

    -- 验证锁持有者
    local currentLock = redis.call('GET', lockKey)
    if currentLock == requestId then
      -- 记录完成时间
      local now = redis.call('TIME')
      local nowMs = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
      redis.call('SET', lastTimeKey, nowMs, 'EX', 60) -- 60秒后过期

      -- 删除锁
      redis.call('DEL', lockKey)
      return 1
    end
    return 0
  `,
  },

  // === 并发租约 ZSet ===
  concurrency: {
    incr: `
        local key = KEYS[1]
        local member = ARGV[1]
        local expireAt = tonumber(ARGV[2])
        local now = tonumber(ARGV[3])
        local ttl = tonumber(ARGV[4])

        redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
        redis.call('ZADD', key, expireAt, member)

        if ttl > 0 then
          redis.call('PEXPIRE', key, ttl)
        end

        local count = redis.call('ZCARD', key)
        return count
      `,

    refreshLease: `
        local key = KEYS[1]
        local member = ARGV[1]
        local expireAt = tonumber(ARGV[2])
        local now = tonumber(ARGV[3])
        local ttl = tonumber(ARGV[4])

        redis.call('ZREMRANGEBYSCORE', key, '-inf', now)

        local exists = redis.call('ZSCORE', key, member)

        if exists then
          redis.call('ZADD', key, expireAt, member)
          if ttl > 0 then
            redis.call('PEXPIRE', key, ttl)
          end
          return 1
        end

        return 0
      `,

    decr: `
        local key = KEYS[1]
        local member = ARGV[1]
        local now = tonumber(ARGV[2])

        if member then
          redis.call('ZREM', key, member)
        end

        redis.call('ZREMRANGEBYSCORE', key, '-inf', now)

        local count = redis.call('ZCARD', key)
        if count <= 0 then
          redis.call('DEL', key)
          return 0
        end

        return count
      `,

    get: `
        local key = KEYS[1]
        local now = tonumber(ARGV[1])

        redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
        return redis.call('ZCARD', key)
      `,

    // 返回值:0=正常清理无删除,1=清理后删除空键,-1=遗留键已删除
    cleanupExpiredZset: `
              local key = KEYS[1]
              local now = tonumber(ARGV[1])

              -- 先检查键类型,只对 Sorted Set 执行清理
              local keyType = redis.call('TYPE', key)
              if keyType.ok ~= 'zset' then
                -- 非 ZSET 类型的遗留键,直接删除
                redis.call('DEL', key)
                return -1
              end

              -- 清理过期项
              redis.call('ZREMRANGEBYSCORE', key, '-inf', now)

              -- 获取剩余计数
              local count = redis.call('ZCARD', key)

              -- 如果计数为0,删除键
              if count <= 0 then
                redis.call('DEL', key)
                return 1
              end

              return 0
            `,
  },

  // === 并发排队 ===
  queue: {
    incr: `
      local count = redis.call('INCR', KEYS[1])
      redis.call('EXPIRE', KEYS[1], ARGV[1])
      return count
    `,

    decr: `
      local count = redis.call('DECR', KEYS[1])
      if count <= 0 then
        redis.call('DEL', KEYS[1])
        return 0
      end
      return count
    `,

    incrStats: `
      local count = redis.call('HINCRBY', KEYS[1], ARGV[1], 1)
      redis.call('EXPIRE', KEYS[1], ARGV[2])
      return count
    `,

    recordWaitTime: `
      redis.call('LPUSH', KEYS[1], ARGV[1])
      redis.call('LTRIM', KEYS[1], 0, ARGV[2])
      redis.call('EXPIRE', KEYS[1], ARGV[3])
      return 1
    `,
  },

  // === 账户分组 USD 额度 ===
  groupPolicy: {
    // KEYS[1]=hold KEYS[2]=dailyCost KEYS[3]=weeklyCost KEYS[4]=monthlyCost
    // ARGV: dLimit wLimit mLimit epsilon holdTtl day week month dTtl wTtl mTtl holdId
    acquire: `
local holdKey = KEYS[1]
local dCost = KEYS[2]
local wCost = KEYS[3]
local mCost = KEYS[4]
local dLimit = tonumber(ARGV[1]) or 0
local wLimit = tonumber(ARGV[2]) or 0
local mLimit = tonumber(ARGV[3]) or 0
local epsilon = tonumber(ARGV[4]) or 0
local holdTtl = tonumber(ARGV[5]) or 7200
local day = ARGV[6]
local week = ARGV[7]
local month = ARGV[8]
local dTtl = tonumber(ARGV[9]) or 2851200
local wTtl = tonumber(ARGV[10]) or 3456000
local mTtl = tonumber(ARGV[11]) or 6048000
local holdId = ARGV[12] or ''

if redis.call('EXISTS', holdKey) == 1 then
  return {0, 'busy'}
end

local function reserved_of(costKey, limit)
  if limit <= 0 then
    return 0
  end
  local used = tonumber(redis.call('GET', costKey) or '0') or 0
  if used + epsilon >= limit then
    return -1
  end
  local remaining = limit - used
  if remaining <= epsilon then
    return -1
  end
  return remaining
end

local dRes = reserved_of(dCost, dLimit)
if dRes < 0 then
  return {0, 'daily'}
end
local wRes = reserved_of(wCost, wLimit)
if wRes < 0 then
  return {0, 'weekly'}
end
local mRes = reserved_of(mCost, mLimit)
if mRes < 0 then
  return {0, 'monthly'}
end

if dRes == 0 and wRes == 0 and mRes == 0 then
  return {1, ''}
end

if dRes > 0 then
  redis.call('INCRBYFLOAT', dCost, dRes)
  redis.call('EXPIRE', dCost, dTtl)
end
if wRes > 0 then
  redis.call('INCRBYFLOAT', wCost, wRes)
  redis.call('EXPIRE', wCost, wTtl)
end
if mRes > 0 then
  redis.call('INCRBYFLOAT', mCost, mRes)
  redis.call('EXPIRE', mCost, mTtl)
end

local payload = string.format('%.8f|%.8f|%.8f|%s|%s|%s|%s', dRes, wRes, mRes, day, week, month, holdId)
redis.call('SET', holdKey, payload, 'EX', holdTtl)
return {1, payload}
`,

    // KEYS[1]=hold
    // ARGV: groupId actual epsilon dTtl wTtl mTtl fallbackDay fallbackWeek fallbackMonth costPrefix expectedHoldId
    settle: `
local holdKey = KEYS[1]
local groupId = ARGV[1]
local actual = tonumber(ARGV[2]) or 0
local epsilon = tonumber(ARGV[3]) or 0
local dTtl = tonumber(ARGV[4]) or 2851200
local wTtl = tonumber(ARGV[5]) or 3456000
local mTtl = tonumber(ARGV[6]) or 6048000
local day = ARGV[7]
local week = ARGV[8]
local month = ARGV[9]
local expectedHoldId = ARGV[11] or ''

local dRes, wRes, mRes = 0, 0, 0
local payload = redis.call('GET', holdKey)
if payload then
  local parts = {}
  for part in string.gmatch(payload, '[^|]+') do
    parts[#parts + 1] = part
  end
  local storedHoldId = parts[7] or ''
  if storedHoldId == '' or (expectedHoldId ~= '' and storedHoldId == expectedHoldId) then
    redis.call('DEL', holdKey)
    dRes = tonumber(parts[1]) or 0
    wRes = tonumber(parts[2]) or 0
    mRes = tonumber(parts[3]) or 0
    if parts[4] then day = parts[4] end
    if parts[5] then week = parts[5] end
    if parts[6] then month = parts[6] end
  end
end

local function apply_axis(axis, reserved, period, ttl)
  local costKey = ARGV[10] .. axis .. ':' .. groupId .. ':' .. period
  local delta
  if reserved > epsilon then
    delta = actual - reserved
  else
    delta = actual
  end
  if delta > epsilon or delta < -epsilon then
    redis.call('INCRBYFLOAT', costKey, delta)
    redis.call('EXPIRE', costKey, ttl)
  end
end

apply_axis('daily', dRes, day, dTtl)
apply_axis('weekly', wRes, week, wTtl)
apply_axis('monthly', mRes, month, mTtl)
return 1
`,

    // KEYS[1]=hold  ARGV: groupId epsilon dTtl wTtl mTtl costPrefix expectedHoldId
    release: `
local holdKey = KEYS[1]
local groupId = ARGV[1]
local epsilon = tonumber(ARGV[2]) or 0
local dTtl = tonumber(ARGV[3]) or 2851200
local wTtl = tonumber(ARGV[4]) or 3456000
local mTtl = tonumber(ARGV[5]) or 6048000
local expectedHoldId = ARGV[7] or ''

local payload = redis.call('GET', holdKey)
if not payload then
  return 0
end

local parts = {}
for part in string.gmatch(payload, '[^|]+') do
  parts[#parts + 1] = part
end
local storedHoldId = parts[7] or ''
if storedHoldId ~= '' and storedHoldId ~= expectedHoldId then
  return 0
end
redis.call('DEL', holdKey)

local dRes = tonumber(parts[1]) or 0
local wRes = tonumber(parts[2]) or 0
local mRes = tonumber(parts[3]) or 0
local day = parts[4]
local week = parts[5]
local month = parts[6]
if not day or not week or not month then
  return 0
end

local function refund(axis, reserved, period, ttl)
  if reserved > epsilon then
    local costKey = ARGV[6] .. axis .. ':' .. groupId .. ':' .. period
    redis.call('INCRBYFLOAT', costKey, -reserved)
    redis.call('EXPIRE', costKey, ttl)
  end
end

refund('daily', dRes, day, dTtl)
refund('weekly', wRes, week, wTtl)
refund('monthly', mRes, month, mTtl)
return 1
`,
  },

  // === 账户限流 ===
  account: {
    // KEYS[1]=account hash
    // ARGV[1]=nowIso ARGV[2]=nowMs
    // 仅当 rateLimitStatus=limited 且已过期时清空限流字段;否则不写
    clearExpiredRateLimit: `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HGET', KEYS[1], 'rateLimitStatus') ~= 'limited' then return 0 end
local expired = 0
local resetAt = redis.call('HGET', KEYS[1], 'rateLimitResetAt')
if resetAt and resetAt ~= '' then
  if ARGV[1] >= resetAt then expired = 1 end
else
  local limitedAt = redis.call('HGET', KEYS[1], 'rateLimitedAt')
  if limitedAt and limitedAt ~= '' then
    local y, mo, d, h, mi, sec = string.match(limitedAt, '^(%d+)%-(%d+)%-(%d+)T(%d+):(%d+):(%d+)')
    if y then
      y = tonumber(y)
      mo = tonumber(mo)
      d = tonumber(d)
      h = tonumber(h)
      mi = tonumber(mi)
      sec = tonumber(sec)
      if mo <= 2 then
        y = y - 1
        mo = mo + 9
      else
        mo = mo - 3
      end
      local era = math.floor(y / 400)
      local yoe = y - era * 400
      local doy = math.floor((153 * mo + 2) / 5) + d - 1
      local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
      local limitedMs = (era * 146097 + doe - 719468) * 86400
      limitedMs = (limitedMs + h * 3600 + mi * 60 + sec) * 1000
      local duration = tonumber(redis.call('HGET', KEYS[1], 'rateLimitDuration') or '60') or 60
      if tonumber(ARGV[2]) - limitedMs > duration * 60000 then expired = 1 end
    end
  end
end
if expired ~= 1 then return 0 end
redis.call('HSET', KEYS[1],
  'rateLimitedAt', '',
  'rateLimitStatus', '',
  'rateLimitResetAt', '',
  'status', 'active',
  'schedulable', 'true',
  'errorMessage', '')
return 1
`,
  },

  // === 时间窗口限流（单 RTT 原子检查并计数） ===
  rateLimit: {
    // KEYS[1]=windowStart, KEYS[2]=requests, KEYS[3]=tokens, KEYS[4]=cost
    // ARGV[1]=nowMs, ARGV[2]=windowDurationMs, ARGV[3]=rateLimitRequests, ARGV[4]=tokenLimit, ARGV[5]=rateLimitCost
    // 返回 { status, windowStart, currentRequests, currentTokens, currentCost }
    // status: 0=允许并已 INCR, 1=超出请求次数, 2=超出 token, 3=超出费用
    checkAndIncr: `
local now = tonumber(ARGV[1])
local windowDuration = tonumber(ARGV[2])
local reqLimit = tonumber(ARGV[3]) or 0
local tokenLimit = tonumber(ARGV[4]) or 0
local costLimit = tonumber(ARGV[5]) or 0

local windowStartRaw = redis.call('GET', KEYS[1])
local windowStart = windowStartRaw and tonumber(windowStartRaw) or nil
local reset = false

if not windowStart or (now - windowStart >= windowDuration) then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', windowDuration)
  redis.call('SET', KEYS[2], '0', 'PX', windowDuration)
  redis.call('SET', KEYS[3], '0', 'PX', windowDuration)
  redis.call('SET', KEYS[4], '0', 'PX', windowDuration)
  windowStart = now
  reset = true
end

local currentRequests = 0
local currentTokens = 0
local currentCost = 0
if not reset then
  currentRequests = tonumber(redis.call('GET', KEYS[2]) or '0') or 0
  currentTokens = tonumber(redis.call('GET', KEYS[3]) or '0') or 0
  currentCost = tonumber(redis.call('GET', KEYS[4]) or '0') or 0
end

if reqLimit > 0 and currentRequests >= reqLimit then
  return {1, tostring(windowStart), tostring(currentRequests), tostring(currentTokens), tostring(currentCost)}
end
if tokenLimit > 0 then
  if currentTokens >= tokenLimit then
    return {2, tostring(windowStart), tostring(currentRequests), tostring(currentTokens), tostring(currentCost)}
  end
elseif costLimit > 0 then
  if currentCost >= costLimit then
    return {3, tostring(windowStart), tostring(currentRequests), tostring(currentTokens), tostring(currentCost)}
  end
end

local newRequests = redis.call('INCR', KEYS[2])
return {0, tostring(windowStart), tostring(newRequests - 1), tostring(currentTokens), tostring(currentCost)}
`,
    // KEYS[1]=windowStart, KEYS[2]=tokens, KEYS[3]=cost
    // ARGV[1]=expectedWindowStart, ARGV[2]=deltaTokens, ARGV[3]=deltaCost
    // 仅在窗口仍未过期且属于同一 windowStart 时累加，避免慢请求跨窗重建无 TTL 孤儿键
    incrementCounters: `
local currentStart = redis.call('GET', KEYS[1])
if not currentStart or currentStart ~= ARGV[1] then
  return 0
end
local deltaTokens = tonumber(ARGV[2]) or 0
local deltaCost = tonumber(ARGV[3]) or 0
if deltaTokens > 0 and KEYS[2] ~= '' then
  redis.call('INCRBY', KEYS[2], math.floor(deltaTokens + 0.5))
end
if deltaCost > 0 and KEYS[3] ~= '' then
  redis.call('INCRBYFLOAT', KEYS[3], deltaCost)
end
return 1
`,
  },
}
