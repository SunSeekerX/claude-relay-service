import { logger } from '../../common/logger.js'
import { createClaudeTestPayload } from '../../common/test_payload_helper.js'
import { isStreamWritable } from '../../common/stream_helper.js'
import { testPromptConfigService } from './relay_test_prompt_config_service.js'
import { buildClaudeCliUserAgent } from './relay_claude_cli_version.js'
import { ensureAlignedBillingHeader } from './relay_claude_billing_header.js'

// 创建测试用的流转换器，将 Claude API SSE 格式转换为前端期望的格式
export const createClaudeTestStreamTransformer = () => {
  let testStartSent = false

  return (rawData) => {
    const lines = rawData.split('\n')
    const outputLines = []

    for (const line of lines) {
      if (!line.startsWith('data: ')) {
        // 保留空行用于 SSE 分隔
        if (line.trim() === '') {
          outputLines.push('')
        }
        continue
      }

      const jsonStr = line.substring(6).trim()
      if (!jsonStr || jsonStr === '[DONE]') {
        continue
      }

      try {
        const data = JSON.parse(jsonStr)

        // 发送 test_start 事件（只在第一次 message_start 时发送）
        if (data.type === 'message_start' && !testStartSent) {
          testStartSent = true
          outputLines.push(`data: ${JSON.stringify({ type: 'test_start' })}`)
          outputLines.push('')
        }

        // 转换 content_block_delta 为 content
        if (data.type === 'content_block_delta' && data.delta && data.delta.text) {
          outputLines.push(`data: ${JSON.stringify({ type: 'content', text: data.delta.text })}`)
          outputLines.push('')
        }

        // 转换 message_stop 为 test_complete
        if (data.type === 'message_stop') {
          outputLines.push(`data: ${JSON.stringify({ type: 'test_complete', success: true })}`)
          outputLines.push('')
        }

        // 处理错误事件
        if (data.type === 'error') {
          const errorMsg = data.error?.message || data.message || '未知错误'
          outputLines.push(`data: ${JSON.stringify({ type: 'error', error: errorMsg })}`)
          outputLines.push('')
        }
      } catch {
        // 忽略解析错误
      }
    }

    return outputLines.length > 0 ? outputLines.join('\n') : null
  }
}

// 流式测试 Claude 账户连通性（供 Admin API 使用）
export const testClaudeAccountConnection = async (
  service,
  accountId,
  responseStream,
  model = 'claude-sonnet-4-5-20250929',
  requestedPrompt,
) => {
  const prompt = await testPromptConfigService.resolvePrompt(requestedPrompt)
  const testRequestBody = createClaudeTestPayload(model, { stream: true, prompt })

  try {
    const { account, accessToken, proxyAgent } = await service._prepareAccountForTest(accountId)

    logger.info(`Testing Claude account connection: ${account.name} (${accountId})`)

    if (!responseStream.headersSent) {
      const existingConnection = responseStream.getHeader ? responseStream.getHeader('Connection') : null
      responseStream.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: existingConnection || 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    }

    const streamTransformer = service._createTestStreamTransformer()

    // 测试走正式身份：注入 billing 并对齐默认 CLI UA
    const testHeaders = {
      'user-agent': buildClaudeCliUserAgent(),
      'x-app': 'cli',
    }
    ensureAlignedBillingHeader(testRequestBody, {
      userAgent: testHeaders['user-agent'],
    })

    await service._makeClaudeStreamRequestWithUsageCapture(
      testRequestBody,
      accessToken,
      proxyAgent,
      testHeaders,
      responseStream,
      null,
      accountId,
      'claude-official',
      null,
      streamTransformer,
      { isRealClaudeCodeRequest: false },
      false,
    )

    logger.info(`Test request completed for account: ${account.name}`)
  } catch (error) {
    logger.error('Test account connection failed:', error)
    if (isStreamWritable(responseStream)) {
      try {
        const errorMsg = error.message || '测试失败'
        responseStream.write(`data: ${JSON.stringify({ type: 'error', error: errorMsg })}\n\n`)
      } catch {
        // 忽略写入错误
      }
    }
    throw error
  }
}

// 非流式测试 Claude 账户连通性（供定时任务使用）
export const testClaudeAccountConnectionSync = async (
  service,
  accountId,
  model = 'claude-sonnet-4-5-20250929',
  requestedPrompt,
) => {
  const prompt = await testPromptConfigService.resolvePrompt(requestedPrompt)
  const testRequestBody = createClaudeTestPayload(model, { stream: true, prompt })
  const startTime = Date.now()

  try {
    const { account, accessToken, proxyAgent } = await service._prepareAccountForTest(accountId)

    logger.info(`Testing Claude account connection (sync): ${account.name} (${accountId})`)

    let responseText = ''
    let capturedUsage = null
    let capturedModel = model
    let hasError = false
    let errorMessage = ''

    const mockResponseStream = {
      headersSent: true,
      write: (data) => {
        if (typeof data === 'string' && data.startsWith('data: ')) {
          try {
            const jsonStr = data.replace('data: ', '').trim()
            if (jsonStr && jsonStr !== '[DONE]') {
              const parsed = JSON.parse(jsonStr)
              if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
                responseText += parsed.delta.text
              }
              if (parsed.type === 'message_delta' && parsed.usage) {
                capturedUsage = parsed.usage
              }
              if (parsed.type === 'message_start' && parsed.message?.model) {
                capturedModel = parsed.message.model
              }
              if (parsed.type === 'error') {
                hasError = true
                errorMessage = parsed.error?.message || 'Unknown error'
              }
            }
          } catch {
            // 忽略解析错误
          }
        }
        return true
      },
      end: () => {},
      on: () => {},
      once: () => {},
      emit: () => {},
      writable: true,
    }

    const testHeaders = {
      'user-agent': buildClaudeCliUserAgent(),
      'x-app': 'cli',
    }
    ensureAlignedBillingHeader(testRequestBody, {
      userAgent: testHeaders['user-agent'],
    })

    await service._makeClaudeStreamRequestWithUsageCapture(
      testRequestBody,
      accessToken,
      proxyAgent,
      testHeaders,
      mockResponseStream,
      null,
      accountId,
      'claude-official',
      null,
      null,
      { isRealClaudeCodeRequest: false },
      false,
    )

    const latencyMs = Date.now() - startTime

    if (hasError) {
      logger.warn(`Test completed with error for account: ${account.name} - ${errorMessage}`)
      return {
        success: false,
        error: errorMessage,
        latencyMs,
        timestamp: new Date().toISOString(),
      }
    }

    logger.info(`Test completed for account: ${account.name} (${latencyMs}ms)`)

    return {
      success: true,
      message: responseText.substring(0, 200),
      latencyMs,
      model: capturedModel,
      usage: capturedUsage,
      timestamp: new Date().toISOString(),
    }
  } catch (error) {
    const latencyMs = Date.now() - startTime
    logger.error('Test account connection (sync) failed:', error.message)

    let errorMessage = error.message
    if (error.response) {
      errorMessage = error.response.data?.error?.message || error.response.statusText || error.message
    }

    return {
      success: false,
      error: errorMessage,
      statusCode: error.response?.status,
      latencyMs,
      timestamp: new Date().toISOString(),
    }
  }
}
