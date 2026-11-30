import { afterEach, expect, jest, test } from '@jest/globals'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { attach } from '../src/infra/redis_account_store.js'
import { RedisKeys } from '../src/infra/redis_key.js'

const originalArgv = process.argv
let directory
afterEach(async () => {
  process.argv = originalArgv
  if (directory) {
    await fs.rm(directory, { recursive: true, force: true })
  }
  jest.resetModules()
})

test.each(['data-transfer.js', 'data-transfer-enhanced.js'])(
  '%s imports through the account store, preserving model data and publishing the index',
  async (script) => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crs-import-index-'))
    const account = {
      id: 'imported',
      name: 'Imported Claude',
      claudeAiOauth: { accessToken: 'fixture-only' },
      modelCatalog: '["claude-fixture"]',
      supportedModels: '{"claude-fixture":"mapped"}',
      modelIdentityVersion: '1',
    }
    const input = path.join(directory, 'backup.json')
    await fs.writeFile(input, JSON.stringify({ metadata: { decrypted: false }, data: { claudeAccounts: [account] } }))
    const hashes = new Map([[RedisKeys.accounts.claude('existing'), { id: 'existing' }]])
    const ids = new Set(['existing'])
    const empty = new Set([RedisKeys.emptyMarker(RedisKeys.accounts.claudeIndex)])
    const client = {
      exists: async (key) => Number(hashes.has(key)),
      hset: async (key, value) => hashes.set(key, value),
      sadd: async (_key, id) => ids.add(id),
      del: async (key) => empty.delete(key),
      pipeline: () => {
        const keys = []
        const pipeline = {
          hgetall: (key) => {
            keys.push(key)
            return pipeline
          },
          exec: async () => keys.map((key) => [null, hashes.get(key)]),
        }
        return pipeline
      },
    }
    let done
    const finished = new Promise((resolve) => {
      done = resolve
    })
    const redis = {
      client,
      connect: async () => {},
      disconnect: async () => done(),
      getAllIdsByIndex: async () => [...ids],
    }
    attach(redis)
    const logger = Object.fromEntries(['info', 'warn', 'error', 'success'].map((key) => [key, jest.fn()]))
    await jest.unstable_mockModule('../src/infra/redis.js', () => ({ redis }))
    await jest.unstable_mockModule('../src/common/logger.js', () => ({ logger }))
    await jest.unstable_mockModule('node:readline', () => ({
      default: { createInterface: () => ({ question: (_text, callback) => callback('yes'), close: () => {} }) },
    }))
    process.argv = [process.execPath, path.resolve('scripts', script), 'import', `--input=${input}`]
    await import(pathToFileURL(process.argv[1]).href)
    await finished
    expect(logger.error).not.toHaveBeenCalled()
    expect(ids.has(account.id)).toBe(true)
    expect(empty.size).toBe(0)
    expect(hashes.get(RedisKeys.accounts.claude(account.id))).toEqual({
      ...account,
      claudeAiOauth: JSON.stringify(account.claudeAiOauth),
    })
    expect((await redis.getAllClaudeAccounts()).map((row) => row.id)).toEqual(['existing', 'imported'])
  },
)
