import { CLAUDE_MODELS, OPENAI_MODELS } from '../config/models.js'

describe('models config', () => {
  it('每个 Claude 模型项都是非空的 {value, label} 结构', () => {
    expect(Array.isArray(CLAUDE_MODELS)).toBe(true)
    expect(CLAUDE_MODELS.length).toBeGreaterThan(0)
    for (const model of CLAUDE_MODELS) {
      expect(typeof model.value).toBe('string')
      expect(model.value).not.toBe('')
      expect(typeof model.label).toBe('string')
      expect(model.label).not.toBe('')
    }
  })

  it('Claude 列表保留当前首项和已有 Opus 选项', () => {
    expect(CLAUDE_MODELS[0]).toEqual({ value: 'claude-fable-5-2', label: 'Claude Fable 5.2' })
    expect(CLAUDE_MODELS).toContainEqual({ value: 'claude-opus-4-8', label: 'Claude Opus 4.8' })
  })

  it('OpenAI 预置选择包含新一批 Codex 型号', () => {
    expect(OPENAI_MODELS.map((model) => model.value)).toEqual(
      expect.arrayContaining(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']),
    )
  })
})
