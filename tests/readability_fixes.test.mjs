import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildAccessLogPayload, summarizeForLog } from '../src/common/http_access_log.js'
import { formatStartupSummary } from '../src/common/startup_banner.js'
import { parseTransferArgs } from '../scripts/data-transfer-enhanced.js'
import { parseRetentionArgs } from '../scripts/reset-request-detail-retention-hours.js'

test('summarizeForLog does not misclassify ordinary object arrays as AI messages or models', () => {
  const accounts = [
    { name: 'acc-1', status: 'active' },
    { name: 'acc-2', status: 'active' },
  ]
  const summary = summarizeForLog(accounts, 'console')
  assert.ok(Array.isArray(summary))
  assert.equal(summary.length, 2)
  assert.equal(summary[0].name, 'acc-1')

  const realMessages = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
  ]
  const msgSummary = summarizeForLog(realMessages, 'console')
  assert.equal(msgSummary._summary, 'messages')
  assert.equal(msgSummary.count, 2)
})

test('buildAccessLogPayload summarizes quiet GET management envelopes without undefined success', () => {
  const payload = buildAccessLogPayload({
    method: 'GET',
    url: '/admin/api-keys',
    statusCode: 200,
    durationMs: 12,
    contentLength: 256,
    requestId: 'req-1',
    responseBody: {
      code: 200,
      msg: 'ok',
      data: [{ id: '1' }, { id: '2' }],
    },
  })
  assert.deepEqual(payload.consoleMeta.res, { code: 200, msg: 'ok', count: 2 })
  assert.equal(Object.hasOwn(payload.consoleMeta.res, 'success'), false)
})

test('formatStartupSummary omits warning/error detail hint when both counts are zero', () => {
  const cleanBanner = formatStartupSummary({
    bindHost: '127.0.0.1',
    port: 3000,
    version: '1.0.0',
    pid: 100,
    environment: 'development',
    durationMs: 500,
    warnings: 0,
    errors: 0,
    logDirectory: 'logs',
  })
  assert.doesNotMatch(cleanBanner, /详情见上方或文件日志/)

  const warnBanner = formatStartupSummary({
    bindHost: '127.0.0.1',
    port: 3000,
    version: '1.0.0',
    pid: 100,
    environment: 'development',
    durationMs: 500,
    warnings: 2,
    errors: 0,
    logDirectory: 'logs',
  })
  assert.match(warnBanner, /详情见上方或文件日志/)
})

test('logger keeps local timestamp on security/audit logs and masks prod authDetail tokens', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crs-logger-fixes-'))
  const configUrl = pathToFileURL(path.resolve('config/config.js')).href
  const loggerUrl = pathToFileURL(path.resolve('src/common/logger.js')).href
  const source = `
    import { config } from ${JSON.stringify(configUrl)};
    config.logging.dirname = ${JSON.stringify(directory)};
    process.chdir(${JSON.stringify(directory)});
    const { logger } = await import(${JSON.stringify(loggerUrl)});
    logger.security('test-security-event', { actor: 'admin' });
    logger.authDetail('test-auth-detail', {
      accessToken: 'sk-ant-secret-token-1234567890abcdef',
      nested: { refreshToken: 'rt-secret-refresh-0987654321fedcba' },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await new Promise((resolve) => { logger.on('finish', resolve); logger.end(); });
  `
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'info', AUTH_DETAIL_LOG: 'true' },
    })
    assert.equal(result.status, 0, result.stderr)
    const files = await readdir(directory)
    const securityFile = files.find((name) => name.startsWith('claude-relay-security-'))
    assert.ok(securityFile, 'security log file should be created')
    const securityContent = await readFile(path.join(directory, securityFile), 'utf8')
    const securityRecord = JSON.parse(securityContent.trim().split(/\r?\n/)[0])
    assert.match(securityRecord.ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    assert.match(securityRecord.eventTime, /Z$/)

    const authFile = files.find((name) => name.startsWith('claude-relay-auth-detail-'))
    assert.ok(authFile, 'auth detail log file should be created')
    const authContent = await readFile(path.join(directory, authFile), 'utf8')
    assert.doesNotMatch(authContent, /sk-ant-secret-token-1234567890abcdef/)
    assert.doesNotMatch(authContent, /rt-secret-refresh-0987654321fedcba/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('data-transfer-enhanced parses --decrypt=false as boolean false', () => {
  const encrypted = parseTransferArgs(['export', '--decrypt=false', '--output=enc.json'])
  assert.equal(encrypted.command, 'export')
  assert.equal(encrypted.shouldDecrypt, false)
  assert.equal(encrypted.params.output, 'enc.json')

  const defaultArgs = parseTransferArgs(['export'])
  assert.equal(defaultArgs.shouldDecrypt, true)
  assert.equal(defaultArgs.shouldSanitize, false)
})

test('reset-request-detail-retention-hours rejects invalid --hours with exit code 2 without Redis', () => {
  assert.throws(() => parseRetentionArgs(['--hours=abc']), /--hours 参数无效/)
  assert.throws(() => parseRetentionArgs(['--hours=0']), /1 到 720/)
  assert.deepEqual(parseRetentionArgs(['--hours', '24', '--dry-run']), {
    help: false,
    isDryRun: true,
    yes: false,
    targetHours: 24,
  })

  const run = spawnSync(process.execPath, ['scripts/reset-request-detail-retention-hours.js', '--hours=abc'], {
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(run.status, 2)
  assert.match(run.stderr, /--hours 参数无效/)
})

test('scripts/logs.js and scripts/run_docker.js print readable help and summaries', () => {
  const logsHelp = spawnSync(process.execPath, ['scripts/logs.js', '--help'], { encoding: 'utf8' })
  assert.equal(logsHelp.status, 0)
  assert.match(logsHelp.stdout, /--prod 与 --docker 默认 30m/)

  const dockerHelp = spawnSync(process.execPath, ['scripts/run_docker.js', '--help'], { encoding: 'utf8' })
  assert.equal(dockerHelp.status, 0)
  assert.match(dockerHelp.stdout, /Docker 命令托管入口/)

  const stdinRun = spawnSync(process.execPath, ['scripts/logs.js', '--stdin', '--level', 'error', '--json'], {
    encoding: 'utf8',
    input: `${JSON.stringify({ time: '2026-10-25T10:00:00Z', lvl: 'info', msg: 'ok' })}\n`,
  })
  assert.equal(stdinRun.status, 0)
  assert.equal(stdinRun.stdout, '')
  assert.match(stdinRun.stderr, /耗时 \d+ms/)
})
