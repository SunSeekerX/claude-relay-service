import { afterEach, beforeEach, expect, jest, test } from '@jest/globals'
import { promises as fs } from 'node:fs'
import path from 'node:path'

let lock
let lockDir
const tasks = new Map()
const cancelFlags = new Map()
let startedResolve
let started
const tokenConfig = { dataRoot: '' }
const perform = jest.fn(async ({ signal }) => {
  startedResolve()
  await new Promise((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }),
  )
})
const client = {
  set: async (key, value, ...args) => {
    if (key === 'tokenizer:task_lock') {
      if (args.includes('NX') && lock) {
        return null
      }
      lock = value
    } else {
      cancelFlags.set(key, value)
    }
    return 'OK'
  },
  get: async (key) => (key === 'tokenizer:task_lock' ? lock : cancelFlags.get(key)),
  eval: async (_script, _count, _key, expected) => {
    if (lock !== expected) {
      return 0
    }
    lock = null
    return 1
  },
}
await jest.unstable_mockModule('../config/tokenizers.js', () => ({ tokenizerConfig: tokenConfig }))
await jest.unstable_mockModule('../src/infra/redis.js', () => ({
  redis: {
    getClientSafe: () => client,
    saveTokenizerTask: async (task) => tasks.set(task.id, JSON.parse(JSON.stringify(task))),
    getTokenizerTask: async (id) => tasks.get(id),
    getTokenizerTasks: async () => [...tasks.values()],
  },
}))
await jest.unstable_mockModule('../src/common/logger.js', () => ({ logger: { error: jest.fn() } }))
await jest.unstable_mockModule('../src/modules/tokenizer/tokenizer_assets.js', () => ({
  loadTokenizerAssets: async () => ({ plan: { bundles: [{ id: 'fixture' }] } }),
  performTokenizerAssetTask: perform,
  readTokenizerJson: async (_filename, fallback = undefined) => {
    if (fallback !== undefined) {
      return fallback
    }
    const err = new Error('ENOENT')
    err.code = 'ENOENT'
    throw err
  },
}))
const { startTokenizerTask, cancelTokenizerTask, stopTokenizerTasks, getTokenizerTasks } =
  await import('../src/modules/tokenizer/tokenizer_tasks.js')
beforeEach(async () => {
  const base = path.resolve('.agent_tmp/20261025_named_routes')
  await fs.mkdir(base, { recursive: true })
  lockDir = await fs.mkdtemp(path.join(base, 'tasks-'))
  tokenConfig.dataRoot = lockDir
  lock = null
  tasks.clear()
  cancelFlags.clear()
  perform.mockClear()
  started = new Promise((resolve) => {
    startedResolve = resolve
  })
})
afterEach(async () => {
  await stopTokenizerTasks()
  if (lockDir) {
    await fs.rm(lockDir, { recursive: true, force: true })
  }
})

test('only one task owns execution; cancelling stops the actual runner and releases its lease', async () => {
  const task = await startTokenizerTask({ operation: 'verify', ids: ['fixture'] })
  await started
  await expect(startTokenizerTask({ operation: 'verify', ids: ['fixture'] })).rejects.toMatchObject({ statusCode: 409 })
  await cancelTokenizerTask(task.id)
  await stopTokenizerTasks()
  expect(tasks.get(task.id).state).toBe('cancelled')
  expect(lock).toBeNull()
  expect(perform).toHaveBeenCalledTimes(1)
})

test('expired execution ownership is reported as unconfirmed interruption and is never automatically restarted', async () => {
  tasks.set('old', { id: 'old', state: 'running', operation: 'download', ids: ['fixture'] })
  const result = await getTokenizerTasks()
  expect(result[0]).toMatchObject({ state: 'interrupted' })
  expect(result[0].message).toContain('未确认完成')
  expect(perform).not.toHaveBeenCalled()
})

test('update-and-apply is accepted as a locked tokenizer task operation', async () => {
  perform.mockImplementationOnce(async ({ ids }) => {
    startedResolve()
    return { installed: ids, applied: ids, skippedApply: [] }
  })
  const task = await startTokenizerTask({ operation: 'update-and-apply', ids: ['fixture'] })
  await started
  await stopTokenizerTasks()
  expect(tasks.get(task.id)).toMatchObject({
    operation: 'update-and-apply',
    state: 'complete',
    result: { installed: ['fixture'], applied: ['fixture'], skippedApply: [] },
  })
  expect(lock).toBeNull()
})
