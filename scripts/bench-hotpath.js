#!/usr/bin/env node
/**
 * 同版本微基准与准入算例。缓存命中与强制绕过缓存仅用于观察成本构成。
 * 分组算例和请求体分支均不连接 Redis，不代表版本差异或网络吞吐量。
 */
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { config } from '../config/config.js'
import { buildStickyScope, scopeStickySessionHash } from '../src/modules/relay/relay_sticky_scope.js'
import { createEncryptor, getVaultMetrics } from '../src/common/account_crypto_vault.js'

const bench = (label, iterations, fn) => {
  // Warmup
  for (let i = 0; i < Math.min(200, Math.floor(iterations / 10)); i++) {
    fn(i)
  }
  const memBefore = process.memoryUsage().heapUsed
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) {
    fn(i)
  }
  const elapsedMs = performance.now() - t0
  const memDelta = Math.max(0, process.memoryUsage().heapUsed - memBefore)
  const nsPerOp = (elapsedMs * 1e6) / iterations
  const bytesPerOp = memDelta / iterations
  return { label, iterations, elapsedMs, nsPerOp, bytesPerOp }
}

const benchAsync = async (label, iterations, fn) => {
  for (let i = 0; i < Math.min(50, Math.floor(iterations / 10)); i++) {
    await fn(i)
  }
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) {
    await fn(i)
  }
  const elapsedMs = performance.now() - t0
  const nsPerOp = (elapsedMs * 1e6) / iterations
  return { label, iterations, elapsedMs, nsPerOp }
}

const fmt = (r) =>
  `${r.label}: ${r.nsPerOp.toFixed(1)} ns/op (${r.elapsedMs.toFixed(2)} ms for ${r.iterations} ops${
    r.bytesPerOp !== undefined ? `, net heap delta ~${r.bytesPerOp.toFixed(1)} B/op` : ''
  })`

// 1. Sticky session namespace scoping: uncached SHA-256 vs cached scopeStickySessionHash
const scopeStr = buildStickyScope({ kind: 'group', groupId: 'grp-vip-001', apiKeyId: 'key-tenant-001' })
const sessionHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

const stickyBefore = bench('sticky_scope_uncached_sha256', 100_000, () => {
  const tag = crypto.createHash('sha256').update(scopeStr).digest('hex').slice(0, 16)
  return `s_${tag}:${sessionHash}`
})
const stickyAfter = bench('sticky_scope_cached_vault', 100_000, () => scopeStickySessionHash(sessionHash, scopeStr))

// 2. Crypto vault: uncached scryptSync per encryptor vs shared key-cache + LRU decrypt
const testSalt = 'claude-console-salt'
const sharedEnc = createEncryptor(testSalt)
const sampleCipher = sharedEnc.encrypt('sk-ant-api03-benchmark-secret-token-value-1234567890')

const cryptoBeforeKeyDerive = bench('crypto_uncached_scrypt_init', 10, () =>
  crypto.scryptSync(config.security.encryptionKey, testSalt, 32),
)
const cryptoAfterKeyDerive = bench('crypto_vault_shared_getKey', 100_000, () => sharedEnc.getKey())

const cryptoBeforeDecrypt = bench('crypto_raw_aes_decrypt_no_lru', 20_000, () => sharedEnc.decrypt(sampleCipher, false))
const cryptoAfterDecrypt = bench('crypto_vault_lru_decrypt', 100_000, () => sharedEnc.decrypt(sampleCipher, true))

// 3. Group USD policy concurrency admission simulation (50 concurrent requests on $100 budget)
const runGroupAdmissionSim = (mode, concurrency = 50, budget = 100, estHold = 0.05) => {
  let admitted = 0
  let rejectedBusy = 0
  const t0 = performance.now()
  if (mode === 'before_single_inflight') {
    let holdExists = false
    for (let i = 0; i < concurrency; i++) {
      if (holdExists) {
        rejectedBusy++
      } else {
        holdExists = true
        admitted++
      }
    }
  } else {
    let activeHoldSum = 0
    const holds = new Map()
    for (let i = 0; i < concurrency; i++) {
      if (activeHoldSum + estHold > budget + 1e-12) {
        rejectedBusy++
      } else {
        const res = estHold
        holds.set(`h_${i}`, res)
        activeHoldSum += res
        admitted++
      }
    }
  }
  return { mode, concurrency, admitted, rejectedBusy, elapsedMs: performance.now() - t0 }
}

const groupBefore = runGroupAdmissionSim('before_single_inflight', 50, 100, 0.05)
const groupAfter = runGroupAdmissionSim('after_bounded_hash_holds', 50, 100, 0.05)

// 4. Local operations only. No middleware invocation or Redis I/O.
const preBodyBefore = await benchAsync('simulation_hash_and_two_microtasks', 500, async () => {
  crypto.createHash('sha256').update(`cr_sample_key_1234567890${config.security.encryptionKey}`).digest('hex')
  await Promise.resolve()
  await Promise.resolve()
})
const preBodyAfter = await benchAsync('simulation_length_check', 100_000, async () => {
  const cl = 4096
  const apiKey = 'cr_sample_key_1234567890'
  if (apiKey.length >= 10 && apiKey.length <= 512 && cl <= 256 * 1024) {
    return true
  }
  return false
})

console.log('同版本微基准，仅比较下列操作成本')
console.log(fmt(stickyBefore))
console.log(fmt(stickyAfter))
console.log(fmt(cryptoBeforeKeyDerive))
console.log(fmt(cryptoAfterKeyDerive))
console.log(fmt(cryptoBeforeDecrypt))
console.log(fmt(cryptoAfterDecrypt))
console.log(`当前实例活动清理定时器数量 ${getVaultMetrics().activeTimers}`)
console.log(
  `串行准入算例（每笔预估 $0.05，预算 $100，未执行 Redis 脚本） 独占 ${groupBefore.admitted}/50，按估算预占 ${groupAfter.admitted}/50`,
)
console.log('本地分支算例，未调用鉴权中间件或 Redis')
console.log(fmt(preBodyBefore))
console.log(fmt(preBodyAfter))
