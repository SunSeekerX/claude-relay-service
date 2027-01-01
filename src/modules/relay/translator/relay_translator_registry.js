// 跨协议转换注册表：from→to 注册 request/response/stream 转换器
// 路由层只查表，不感知具体字段映射

import { buildTranslatorKey, TranslatorQuality } from './relay_translator_formats.js'

const registry = new Map()

/**
 * @typedef {object} TranslatorEntry
 * @property {string} from
 * @property {string} to
 * @property {string} [quality]
 * @property {(request: object, options?: object) => object} [convertRequest]
 * @property {(response: object, options?: object) => object} [convertResponse]
 * @property {(chunk: any, state: object, options?: object) => any} [convertStreamChunk]
 * @property {() => object} [createStreamState]
 */

export const registerTranslator = (entry) => {
  if (!entry || !entry.from || !entry.to) {
    throw new Error('registerTranslator requires from and to')
  }
  const key = buildTranslatorKey(entry.from, entry.to)
  const normalized = {
    quality: TranslatorQuality.fair,
    ...entry,
    key,
  }
  registry.set(key, normalized)
  return normalized
}

export const listTranslators = () =>
  Array.from(registry.values()).map((entry) => ({
    key: entry.key,
    from: entry.from,
    to: entry.to,
    quality: entry.quality,
    hasRequest: typeof entry.convertRequest === 'function',
    hasResponse: typeof entry.convertResponse === 'function',
    hasStream: typeof entry.convertStreamChunk === 'function',
  }))
