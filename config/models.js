/**
 * 模型列表配置
 * 用于前端展示和测试功能
 */

export const CLAUDE_MODELS = [
  { value: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { value: 'claude-mythos-5-2', label: 'Claude Mythos 5.2' },
  { value: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { value: 'claude-opus-5', label: 'Claude Opus 5' },
  { value: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
  { value: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
  { value: 'claude-opus-4-7', label: 'Claude Opus 4.7' },
  { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
  { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  { value: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5' },
  { value: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5' },
  { value: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' },
  { value: 'claude-opus-4-1-20250805', label: 'Claude Opus 4.1' },
  { value: 'claude-opus-4-20250514', label: 'Claude Opus 4' },
  { value: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
  { value: 'claude-fable-5', label: 'Claude Fable 5' },
  { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
  { value: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku' },
]

// 对齐 gemini-cli 0.62 config/models.ts VALID_GEMINI_MODELS
export const GEMINI_MODELS = [
  { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { value: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite' },
  { value: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { value: 'gemini-3-flash', label: 'Gemini 3 Flash' },
  { value: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite' },
  { value: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' },
  { value: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' },
  { value: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview' },
  { value: 'gemini-3.1-pro-preview-customtools', label: 'Gemini 3.1 Pro Preview Custom Tools' },
  { value: 'gemma-4-31b-it', label: 'Gemma 4 31B IT' },
  { value: 'gemma-4-26b-a4b-it', label: 'Gemma 4 26B A4B IT' },
]

export const OPENAI_MODELS = [
  { value: 'gpt-5', label: 'GPT-5' },
  { value: 'gpt-5-mini', label: 'GPT-5 Mini' },
  { value: 'gpt-5-nano', label: 'GPT-5 Nano' },
  { value: 'gpt-5.1', label: 'GPT-5.1' },
  { value: 'gpt-5.1-codex', label: 'GPT-5.1 Codex' },
  { value: 'gpt-5.1-codex-max', label: 'GPT-5.1 Codex Max' },
  { value: 'gpt-5.1-codex-mini', label: 'GPT-5.1 Codex Mini' },
  { value: 'gpt-5.2', label: 'GPT-5.2' },
  { value: 'gpt-5.2-codex', label: 'GPT-5.2 Codex' },
  { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
  { value: 'gpt-5.3-codex-spark', label: 'GPT-5.3 Codex Spark' },
  { value: 'gpt-5.5', label: 'GPT-5.5' },
  { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
  { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
  { value: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
  { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
  { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { value: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { value: 'gpt-6-sol', label: 'GPT-6 Sol' },
  { value: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { value: 'gpt-6-astra', label: 'GPT-6 Astra' },
  { value: 'gpt-6', label: 'GPT-6 (Astra)' },
  { value: 'codex-mini', label: 'Codex Mini' },
]

// DEC_20261001_114137 Bedrock ID 对齐 Claude Code 2.1.280 provider_ids.bedrock
export const BEDROCK_MODELS = [
  { value: 'anthropic.claude-fable-5-2', label: 'Claude Fable 5.2 (Mantle)' },
  { value: 'anthropic.claude-mythos-5-2', label: 'Claude Mythos 5.2 (Mantle)' },
  { value: 'anthropic.claude-opus-5-5', label: 'Claude Opus 5.5 (Mantle)' },
  { value: 'anthropic.claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (Mantle)' },
  { value: 'anthropic.claude-haiku-5-5', label: 'Claude Haiku 5.5 (Mantle)' },
  { value: 'global.anthropic.claude-opus-5-6', label: 'Claude Opus 5.6' },
  { value: 'global.anthropic.claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { value: 'us.anthropic.claude-opus-5-5', label: 'Claude Opus 5.5' },
  { value: 'global.anthropic.claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { value: 'us.anthropic.claude-opus-5', label: 'Claude Opus 5' },
  { value: 'us.anthropic.claude-sonnet-5', label: 'Claude Sonnet 5' },
  { value: 'us.anthropic.claude-fable-5-1', label: 'Claude Fable 5.1' },
  { value: 'us.anthropic.claude-fable-5', label: 'Claude Fable 5' },
  { value: 'us.anthropic.claude-opus-4-8', label: 'Claude Opus 4.8' },
  { value: 'us.anthropic.claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  { value: 'us.anthropic.claude-opus-4-6-v1', label: 'Claude Opus 4.6' },
  { value: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Claude Sonnet 4.5' },
  { value: 'us.anthropic.claude-sonnet-4-20250514-v1:0', label: 'Claude Sonnet 4' },
  { value: 'us.anthropic.claude-3-5-haiku-20241022-v1:0', label: 'Claude 3.5 Haiku' },
]

export const GROK_MODELS = [
  { value: 'grok-stt', label: 'Grok Speech to Text (REST)' },
  { value: 'grok-stt-streaming', label: 'Grok Speech to Text (WebSocket)' },
  { value: 'grok-4.7', label: 'Grok 4.7' },
  { value: 'grok-4.6', label: 'Grok 4.6' },
  { value: 'grok-4.5', label: 'Grok 4.5' },
  { value: 'grok-4.3', label: 'Grok 4.3' },
  { value: 'grok-build-0.1', label: 'Grok Build 0.1' },
  { value: 'grok-composer-2.5-fast', label: 'Grok Composer 2.5 Fast' },
  { value: 'grok-4.20-0309-reasoning', label: 'Grok 4.20 Reasoning' },
  { value: 'grok-4.20-0309-non-reasoning', label: 'Grok 4.20 Non Reasoning' },
  { value: 'grok-4.20-multi-agent-0309', label: 'Grok 4.20 Multi Agent' },
  { value: 'grok-imagine', label: 'Grok Imagine' },
  { value: 'grok-imagine-image', label: 'Grok Imagine Image' },
  { value: 'grok-imagine-image-quality', label: 'Grok Imagine Image Quality' },
  { value: 'grok-imagine-edit', label: 'Grok Imagine Edit' },
  { value: 'grok-imagine-video', label: 'Grok Imagine Video' },
  { value: 'grok-imagine-video-1.5', label: 'Grok Imagine Video 1.5' },
]

// 其他模型（用于账户编辑的模型映射）
export const OTHER_MODELS = [
  { value: 'deepseek-chat', label: 'DeepSeek Chat' },
  { value: 'Qwen', label: 'Qwen' },
  { value: 'Kimi', label: 'Kimi' },
  { value: 'GLM', label: 'GLM' },
]

// 各平台测试可用模型
export const PLATFORM_TEST_MODELS = {
  claude: CLAUDE_MODELS,
  'claude-console': CLAUDE_MODELS,
  bedrock: BEDROCK_MODELS,
  gemini: GEMINI_MODELS,
  'gemini-api': GEMINI_MODELS,
  'openai-responses': OPENAI_MODELS,
  'azure-openai': [],
  droid: CLAUDE_MODELS,
  ccr: CLAUDE_MODELS,
  grok: GROK_MODELS,
}

export const modelsConfig = {
  CLAUDE_MODELS,
  GEMINI_MODELS,
  OPENAI_MODELS,
  BEDROCK_MODELS,
  GROK_MODELS,
  OTHER_MODELS,
  PLATFORM_TEST_MODELS,
  // 按服务分组
  getModelsByService: (service) => {
    switch (service) {
      case 'claude':
        return CLAUDE_MODELS
      case 'gemini':
        return GEMINI_MODELS
      case 'openai':
        return OPENAI_MODELS
      case 'grok':
      case 'xai':
        return GROK_MODELS
      default:
        return []
    }
  },
  // 获取所有模型（用于账户编辑）
  getAllModels: () => [...CLAUDE_MODELS, ...GEMINI_MODELS, ...OPENAI_MODELS, ...GROK_MODELS, ...OTHER_MODELS],
}
