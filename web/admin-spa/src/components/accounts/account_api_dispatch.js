import * as httpApis from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'

const CREATE_ACCOUNT_API_MAP = {
  claude: httpApis.createClaudeAccountApi,
  'claude-console': httpApis.createClaudeConsoleAccountApi,
  ccr: httpApis.createClaudeConsoleAccountApi,
  droid: httpApis.createDroidAccountApi,
  grok: httpApis.createGrokAccountApi,
  'openai-responses': httpApis.createOpenAIResponsesAccountApi,
  bedrock: httpApis.createBedrockAccountApi,
  openai: httpApis.createOpenAIAccountApi,
  azure_openai: httpApis.createAzureOpenAIAccountApi,
  gemini: httpApis.createGeminiAccountApi,
  'gemini-antigravity': httpApis.createGeminiAccountApi,
  'gemini-api': httpApis.createGeminiApiAccountApi
}

const UPDATE_ACCOUNT_API_MAP = {
  claude: httpApis.updateClaudeAccountApi,
  'claude-console': httpApis.updateClaudeConsoleAccountApi,
  'openai-responses': httpApis.updateOpenAIResponsesAccountApi,
  bedrock: httpApis.updateBedrockAccountApi,
  openai: httpApis.updateOpenAIAccountApi,
  azure_openai: httpApis.updateAzureOpenAIAccountApi,
  gemini: httpApis.updateGeminiAccountApi,
  'gemini-api': httpApis.updateGeminiApiAccountApi,
  droid: httpApis.updateDroidAccountApi,
  grok: httpApis.updateGrokAccountApi
}

export const createAccountByPlatform = (platform, data) => {
  const apiFn = CREATE_ACCOUNT_API_MAP[platform]
  if (!apiFn) throw new Error(`不支持的平台: ${platform}`)
  return apiFn(data)
}

export const updateAccountByPlatform = (platform, id, data) => {
  const apiFn = UPDATE_ACCOUNT_API_MAP[platform]
  if (!apiFn) throw new Error(`不支持的平台: ${platform}`)
  return apiFn(id, data)
}

export const unwrapAccountApiData = async (promise, fallbackMsg = '请求失败') => {
  const res = await promise
  if (!isOk(res)) throw new Error(msgOf(res, fallbackMsg))
  return res.data
}
