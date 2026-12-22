import { afterAll, describe, expect, jest, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { countContentCtok, ctokCacheModelKey, ctokVersion } from '../src/modules/tokenizer/tokenizer_ctok.js'
import { extractCountTexts } from '../src/modules/tokenizer/tokenizer_text.js'
import { loadBpeDefinition, tokenizerForOpenaiModel } from '../src/modules/tokenizer/tokenizer_bpe.js'

const poolConfig = {
  workers: 1,
  queue: 0,
  maxPendingBytes: 16 * 1024 * 1024,
  maxTextBytes: 2 * 1024 * 1024,
  queueTimeoutMs: 250,
  countTimeoutMs: 2000,
}
await jest.unstable_mockModule('../config/tokenizers.js', () => ({ tokenizerConfig: poolConfig }))
const { runLocalTokenizer, closeTokenizerWorkers, tokenizerPoolStatus } =
  await import('../src/modules/tokenizer/tokenizer_count_pool.js')
afterAll(closeTokenizerWorkers)

describe('ported ctok reference vectors', () => {
  test('retains the llysc 1.3.0 reference costs across vocabulary families', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/claude_ctok_1_3_0.json', import.meta.url), 'utf8'))
    expect(ctokVersion).toBe('1.4.0')
    for (const model of ['claude-opus-4-5', 'claude-opus-4-7']) {
      for (const row of fixture.marks) {
        if (row.content !== null) {
          expect(countContentCtok(row.text, model)).toBe(row.content)
        }
      }
    }
    for (const row of fixture.costs) {
      expect(countContentCtok(row.text, row.version === '3.0' ? 'claude-opus-4-5' : 'claude-opus-4-7')).toBe(
        row.content,
      )
    }
  })

  test('matches sanderland/ctok 1.4.0 stream regressions across v3, v4.7 and v4.8', () => {
    const modelFor = { '3.0': 'claude-opus-4-5', 4.7: 'claude-opus-4-7', 4.8: 'claude-opus-4-8' }
    const ns = 'ant' + 'ml:'
    const rows = [
      ['3.0', 'a  \u2153\ufe00 .', 10],
      ['3.0', 'a \u2153\ufe00 .', 9],
      ['3.0', 'a  \u2460\u0ed6 .', 8],
      ['3.0', 'a \u0967\ufe00 .', 6],
      ['4.7', 'a  \u2153\ufe00 .', 10],
      ['4.7', 'a \u2153\ufe00 .', 9],
      ['4.7', 'a  \u2460\u0ed6 .', 8],
      ['4.7', 'a  \u00b2\ufe0f .', 7],
      ['4.8', ' \u2153\ufe00 .', 9],
      ['4.8', '\u2153\ufe00 .', 7],
      ['4.8', ' \u2460\u0ed6 .', 7],
      ['4.8', 'a  \u2153\ufe00 .', 10],
      ['3.0', '\u0bf0\u0ed6 \u4e2d .', 10],
      ['3.0', '\u2153\uff16 \u92fc .', 12],
      ['4.7', '\u0bf0\u0ed6 \u4e2d .', 10],
      ['4.7', '\u2153\uff16 \u92fc .', 12],
      ['4.8', '\u0bf0\u0ed6 \u4e2d .', 9],
      ['3.0', '\u302c \u499c .', 9],
      ['3.0', 'a  \u302c .', 6],
      ['4.7', '\u302c \u499c .', 9],
      ['4.7', 'a  \u302c .', 6],
      ['4.8', '\u302c \u499c .', 8],
      ['4.8', ' \u302e .', 5],
      ['4.8', 'a  \u302c .', 6],
      ['3.0', 'A\u1e9e', 5],
      ['3.0', '\u1ef2\u1e9e', 7],
      ['3.0', '\u1e9ea', 4],
      ['3.0', 'A\u1e9eA', 4],
      ['4.7', 'A\u1e9e', 5],
      ['4.7', '\u1ef2\u1e9e', 7],
      ['4.7', '\u1e9ea', 4],
      ['4.7', 'A\u1e9eA', 4],
      ['4.8', 'A\u1e9e', 5],
      ['4.8', 'Y\u1e9ea', 5],
      ['3.0', `<${ns}invoke>`, 3],
      ['4.7', `<${ns}invoke>`, 5],
      ['4.8', `<${ns}invoke>`, 5],
      ['3.0', `</${ns}invoke>`, 3],
      ['4.7', `</${ns}invoke>`, 5],
      ['4.8', `</${ns}invoke>`, 5],
      ['3.0', `x <${ns} y`, 3],
      ['4.7', `x <${ns} y`, 3],
      ['4.8', `x <${ns} y`, 3],
      ['3.0', `x </${ns} y`, 4],
      ['4.7', `x </${ns} y`, 4],
      ['4.8', `x </${ns} y`, 4],
      ['3.0', `x <${ns}/`, 2],
      ['4.7', `x <${ns}/`, 2],
      ['4.8', `x <${ns}/`, 2],
      ['3.0', `x <//${ns}y`, 3],
      ['4.7', `x <//${ns}y`, 3],
      ['4.8', `x <//${ns}y`, 3],
      ['4.7', `x <${ns.toUpperCase()}y`, 3],
      ['4.8', `x <${ns.toUpperCase()}y`, 3],
      ['3.0', `x <${ns}>`, 6],
      ['4.7', `x <${ns}>`, 6],
      ['4.8', `x <${ns}>`, 6],
      ['4.7', `x <${ns}`, 5],
      ['4.8', `x <${ns}`, 5],
      ['3.0', `x <///${ns}y`, 7],
      ['4.7', `x <///${ns}y`, 7],
      ['4.8', `x <///${ns}y`, 7],
      ['3.0', 'x\n\nHuman: y', 5],
      ['4.7', 'x\n\nHuman: y', 5],
      ['4.8', 'x\n\nHuman: y', 6],
      ['3.0', 'x\n\nASSISTANT: y', 5],
      ['4.7', 'x\n\nASSISTANT: y', 5],
      ['4.8', 'x\n\nASSISTANT: y', 11],
      ['3.0', 'x\n\n\nassistant:y', 5],
      ['4.7', 'x\n\n\nassistant:y', 5],
      ['4.7', 'x\n\nHuman:: y', 6],
      ['4.7', 'x\nHuman: y', 6],
      ['4.7', 'x\n\nUser: y', 5],
      ['3.0', 'x \ua7cc .', 8],
      ['4.7', 'x \ua7cc .', 8],
      ['4.8', 'x \ua7cc .', 8],
      ['3.0', '1\ua7cc2', 9],
      ['4.7', '1\ua7cc2', 9],
      ['4.8', '1\ua7cc2', 8],
      ['4.7', 'ab\ua7da', 5],
      ['4.7', '\ua7dc\ua7db', 8],
      ['3.0', "x \ua7cd's", 7],
      ['4.7', "x \ua7cd's", 7],
      ['4.8', "x \u1c8a's", 7],
    ]
    for (const [version, text, content] of rows) {
      expect(countContentCtok(text, modelFor[version])).toBe(content)
    }
    for (const version of ['3.0', '4.7', '4.8']) {
      for (const [text, rewritten] of [
        ['<antml:antml:x', '<x'],
        ['<antml:/antml:/', '</'],
        ['</antml:/antml:/', '<//'],
        ['<antml:antml:>', '<antml:>'],
        ['<antml:antml:', '<antml:'],
        ['<antml:\x1f', '<'],
        ['<antml:\ue000', '<'],
      ]) {
        expect(countContentCtok(text, modelFor[version])).toBe(countContentCtok(rewritten, modelFor[version]))
      }
      expect(countContentCtok('\ufdd5', modelFor[version])).toBeGreaterThan(0)
      expect(countContentCtok('\ufdd6', modelFor[version])).toBeGreaterThan(0)
    }
  })

  test('Opus 5 tail behavior and cache identity remain separate from other versions', () => {
    const base = countContentCtok('hello', 'claude-opus-5')
    expect(countContentCtok(`hello${'\n'.repeat(29)}`, 'claude-opus-5')).toBe(base)
    expect(ctokCacheModelKey('claude-opus-5')).not.toBe(ctokCacheModelKey('claude-opus-5-5'))
  })
})

describe('bounded Node tokenizer worker pool', () => {
  test('native Chat joins fragments before the real local BPE count and excludes media payloads', async () => {
    jest.unstable_mockModule('../src/infra/redis.js', () => ({
      redis: { getTokenizerSettings: async () => ({ enabled: true, rules: [] }) },
    }))
    jest.unstable_mockModule('../src/modules/tokenizer/tokenizer_assets.js', () => ({
      getAppliedTokenizerAssets: async () => ({ bundles: [] }),
      getTokenizerResourceCatalog: jest.fn(),
      hashTokenizerFile: jest.fn(),
      loadTokenizerAssets: jest.fn(),
    }))
    const { ChatOutput } = await import('../src/modules/relay/relay_chat_usage.js')
    const output = new ChatOutput()
    for (const content of ['he', 'llo', ' ', 'world']) {
      output.observe({ choices: [{ delta: { content } }] })
    }
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image_url', image_url: { url: 'private' } },
        ],
      },
    ]
    await expect(output.estimate({ body: { messages } }, 'gpt-4o')).resolves.toMatchObject({
      inputTokens: 1,
      outputTokens: 2,
      tokenCountEstimate: true,
      tokenCountEstimateMethod: 'openai_o200k_base',
    })
    expect(tokenizerPoolStatus()).toMatchObject({ active: 0, queued: 0, pendingBytes: 0 })
    await expect(
      runLocalTokenizer({
        texts: ['x'],
        outputText: 'a'.repeat(poolConfig.maxTextBytes),
        model: 'gpt-4o',
        tokenizer: 'openai_o200k_base',
      }),
    ).rejects.toThrow('文本超过资源预算')
  })

  test('portable BPE fingerprints match the pinned official downloaded rank files', () => {
    expect(loadBpeDefinition('o200k_base').sha256).toBe(
      '446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d',
    )
    expect(loadBpeDefinition('cl100k_base').sha256).toBe(
      '223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7',
    )
    expect(tokenizerForOpenaiModel('gpt-4.5-preview')).toBe('openai_o200k_base')
    expect(tokenizerForOpenaiModel('gpt-6')).toBeNull()
  })
  test('real BPE worker counts text and reports actual vocabulary identity', async () => {
    const first = runLocalTokenizer({ texts: ['hello world'], model: 'gpt-4o', tokenizer: 'openai_o200k_base' })
    const second = runLocalTokenizer({ texts: ['hello'], model: 'gpt-4o', tokenizer: 'openai_o200k_base' })
    await expect(second).rejects.toThrow('队列已满')
    const result = await first
    expect(result).toMatchObject({
      contentTokens: 2,
      engine: 'node',
      tokenizer: 'openai_o200k_base',
      scope: 'visible-text',
    })
    expect(result.vocabSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(result.revision).toBe('js-tiktoken-1.0.21')
    expect(tokenizerPoolStatus()).toMatchObject({ active: 0, queued: 0, pendingBytes: 0 })
  })

  test('real ctok worker matches reference implementation and unknown vocabularies reject', async () => {
    const result = await runLocalTokenizer({
      texts: ['hello world'],
      model: 'claude-opus-4-7',
      tokenizer: 'claude_ctok',
    })
    expect(result.contentTokens).toBe(countContentCtok('hello world', 'claude-opus-4-7'))
    await expect(runLocalTokenizer({ texts: ['hello'], model: 'grok-4', tokenizer: 'grok2' })).rejects.toThrow(
      '尚未下载并应用',
    )
    expect(tokenizerPoolStatus().pendingBytes).toBe(0)
  })

  test('rejects oversized text before allocating another counting job', async () => {
    await expect(
      runLocalTokenizer({
        texts: ['x'.repeat(poolConfig.maxTextBytes + 1)],
        model: 'gpt-4o',
        tokenizer: 'openai_o200k_base',
      }),
    ).rejects.toThrow('资源预算')
    expect(tokenizerPoolStatus().pendingBytes).toBe(0)
  })
})

test('request extraction omits image payloads and reports missing modalities', () => {
  const result = extractCountTexts({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', source: { type: 'base64', data: 'NOT_TEXT'.repeat(1000) } },
        ],
      },
    ],
  })
  expect(result.texts).toContain('hello')
  expect(result.texts.join('')).not.toContain('NOT_TEXT')
  expect(result.missing).toContain('image')
})
