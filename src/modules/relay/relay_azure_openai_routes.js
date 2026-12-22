import express from 'express'
import { relayAzureOpenAI } from './relay_azure_openai_relay_service.js'
import { logger } from '../../common/logger.js'
import { authenticateApiKey } from '../../infra/middleware_auth.js'
import { apiKeyService } from '../apikey/apikey_service.js'

export const router = express.Router()

const authorizeAzureOpenAI = (req, res, next) => {
  if (!apiKeyService.hasPermission(req.apiKey?.permissions, 'openai')) {
    return res.status(403).json({
      error: { type: 'permission_error', message: 'This API key does not have OpenAI permissions' },
    })
  }
  next()
}

// 支持的模型列表 - 基于真实的 Azure OpenAI 模型
const ALLOWED_MODELS = {
  CHAT_MODELS: [
    'gpt-4',
    'gpt-4-turbo',
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-5',
    'gpt-5-mini',
    'gpt-35-turbo',
    'gpt-35-turbo-16k',
    'codex-mini',
  ],
  EMBEDDING_MODELS: ['text-embedding-ada-002', 'text-embedding-3-small', 'text-embedding-3-large'],
}

const ALL_ALLOWED_MODELS = [...ALLOWED_MODELS.CHAT_MODELS, ...ALLOWED_MODELS.EMBEDDING_MODELS]

// 健康检查
router.get('/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    service: 'azure-openai-relay',
    timestamp: new Date().toISOString(),
  })
})

// 获取可用模型列表（兼容 OpenAI API）
router.get(['/models', '/v1/models'], authenticateApiKey, authorizeAzureOpenAI, async (req, res) => {
  try {
    const models = ALL_ALLOWED_MODELS.map((model) => ({
      id: `azure/${model}`,
      object: 'model',
      created: Date.now(),
      owned_by: 'azure-openai',
    }))

    res.json({
      object: 'list',
      data: models,
    })
  } catch (error) {
    logger.error('Error fetching Azure OpenAI models:', error)
    res.status(500).json({ error: { message: 'Failed to fetch models' } })
  }
})

for (const endpoint of ['chat/completions', 'responses', 'embeddings']) {
  router.post([`/${endpoint}`, `/v1/${endpoint}`], authenticateApiKey, authorizeAzureOpenAI, (req, res) =>
    relayAzureOpenAI(req, res, endpoint),
  )
}

// 获取使用统计
router.get(['/usage', '/v1/usage'], authenticateApiKey, authorizeAzureOpenAI, async (req, res) => {
  try {
    const { start_date, end_date } = req.query
    const usage = await apiKeyService.getUsageStats(req.apiKey.id, start_date, end_date)

    res.json({
      object: 'usage',
      data: usage,
    })
  } catch (error) {
    logger.error('Error fetching Azure OpenAI usage:', error)
    res.status(500).json({ error: { message: 'Failed to fetch usage data' } })
  }
})
