import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { isOk, dataOf, msgOf } from '../web/admin-spa/src/libs/http_envelope.js'
const source = fs.readFileSync(
  new URL('../web/admin-spa/src/components/accounts/batch_account_operations_modal.vue', import.meta.url),
  'utf8',
)
const start = source.indexOf('const executeSchedulableForAccount =')
const end = source.indexOf('\nconst executeProxyForAccount =', start)
const createAction = (api, target = 'disable') =>
  new Function(
    'schedulableAction',
    'TOGGLE_SCHEDULABLE_ENDPOINT_MAP',
    'httpApis',
    'isOk',
    'msgOf',
    'dataOf',
    'platformLabel',
    source.slice(start, end) + '\nreturn executeSchedulableForAccount',
  )(
    { value: target },
    { claude: (id) => `/admin/claude-accounts/${id}/toggle-schedulable` },
    api,
    isOk,
    msgOf,
    dataOf,
    (a) => a.platform,
  )

test('batch pause retries a lost response with the same absolute state', async () => {
  let schedulable = true
  let drop = true
  const calls = []
  const execute = createAction({
    toggleAccountStatusApi: async (url, body) => {
      calls.push({ url, body })
      schedulable = body.schedulable
      if (drop) {
        drop = false
        throw new Error('lost reply')
      }
      return { code: 200, data: { schedulable } }
    },
  })
  const account = { id: '1', platform: 'claude', schedulable: true }
  await assert.rejects(execute(account), /lost reply/)
  assert.equal((await execute(account)).status, 'success')
  assert.equal(schedulable, false)
  assert.deepEqual(
    calls.map((call) => call.body),
    [{ schedulable: false }, { schedulable: false }],
  )
})

test('batch pause does not trust a stale already-paused UI snapshot', async () => {
  let called = false
  const execute = createAction({
    toggleAccountStatusApi: async (_url, body) => {
      called = true
      return { code: 200, data: { schedulable: body.schedulable } }
    },
  })
  assert.equal((await execute({ id: '1', platform: 'claude', schedulable: false })).status, 'success')
  assert.equal(called, true)
})

test('batch target mismatch is reported as failure', async () => {
  const execute = createAction({ toggleAccountStatusApi: async () => ({ code: 200, data: { schedulable: true } }) })
  assert.equal((await execute({ id: '1', platform: 'claude', schedulable: true })).status, 'failed')
})
