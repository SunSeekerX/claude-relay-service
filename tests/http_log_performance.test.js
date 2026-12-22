import { expect, jest, test } from '@jest/globals'
import { formatConsoleEntry } from '../src/common/console_output.js'

test('compact success logs never build the metadata tree; detailed and warning logs do', () => {
  const lines = jest.fn(() => ['retained-detail'])
  const entry = {
    level: 'info',
    message: '200 POST /responses',
    timestamp: 'fixture',
    _accessMetaLines: lines,
    model: 'actual',
    accountId: 'a',
    protocolTerminal: 'response.completed',
    usage: { totalTokens: 42, cost: 0.01 },
  }
  expect(formatConsoleEntry(entry)).toContain('tokens=42')
  expect(lines).not.toHaveBeenCalled()
  expect(formatConsoleEntry(entry, { detailed: true })).toContain('retained-detail')
  expect(formatConsoleEntry({ ...entry, level: 'warn' })).toContain('retained-detail')
  expect(lines).toHaveBeenCalledTimes(2)
})
