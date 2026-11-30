import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, open, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { findLogTail } from '../scripts/manage.js'

const root = process.cwd()

test('pnpm forwarding separators work with each affected CLI help entry without performing operations', () => {
  for (const script of [
    'reset-request-detail-retention-hours.js',
    'migrate-apikey-expiry.js',
    'debug-redis-keys.js',
    'export-payment.js',
    'manage.js'
  ]) {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', script), '--', '--help'], {
      encoding: 'utf8',
      timeout: 15000
    })
    assert.equal(result.status, 0, `${script}: ${result.stderr}`)
    assert.match(result.stdout, /用法:/)
    assert.doesNotMatch(result.stdout, /已连接 Redis|已写入|服务已.*启动/)
  }
})

test('a failed pricing backup aborts before download and preserves the existing price and hash', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crs-price-backup-'))
  try {
    await mkdir(path.join(directory, 'data', 'model_pricing.backup.json'), { recursive: true })
    const prices = path.join(directory, 'data', 'model_pricing.json')
    const hash = path.join(directory, 'data', 'model_pricing.sha256')
    await writeFile(prices, '{"current-model":{"input_cost_per_token":0.123}}')
    await writeFile(hash, 'existing-hash')
    for (const extra of [[], ['--allow-fallback']]) {
      const result = spawnSync(process.execPath, [path.join(root, 'scripts/update-model-pricing.js'), ...extra], {
        cwd: directory,
        encoding: 'utf8',
        timeout: 10000
      })
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stderr, /备份当前定价文件失败.*已中止更新/)
      assert.doesNotMatch(result.stdout, /正在从价格镜像源/)
      assert.equal(await readFile(prices, 'utf8'), '{"current-model":{"input_cost_per_token":0.123}}')
      assert.equal(await readFile(hash, 'utf8'), 'existing-hash')
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('log tail handles empty files, trailing newlines, CRLF and UTF-8 chunk boundaries', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crs-log-tail-'))
  try {
    const filename = path.join(directory, 'service.log')
    for (const [content, lines, expected, count] of [
      ['', 50, '', 0],
      ['a\nb\n', 1, 'b\n', 1],
      ['a\nb', 1, 'b', 1],
      ['a\r\nb\r\n', 3, 'a\r\nb\r\n', 2],
      ['\n', 1, '\n', 1],
      ['a\n\n', 1, '\n', 1],
      [`old\n${'中文'.repeat(40000)}\nlast`, 2, `${'中文'.repeat(40000)}\nlast`, 2]
    ]) {
      await writeFile(filename, content)
      const file = await open(filename, 'r')
      try {
        const range = await findLogTail(file, lines)
        assert.equal(range.count, count)
        assert.equal(Buffer.from(content).subarray(range.start, range.size).toString('utf8'), expected)
      } finally {
        await file.close()
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reading the last 50 lines does not read the large preceding log', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crs-log-bounded-'))
  try {
    const filename = path.join(directory, 'service.log')
    const ending = Array.from({ length: 60 }, (_, index) => `日志 ${index}\n`).join('')
    await writeFile(filename, `${'x'.repeat(8 * 1024 * 1024)}\n${ending}`)
    const file = await open(filename, 'r')
    try {
      const read = file.read.bind(file)
      let bytesRead = 0
      file.read = async (...args) => {
        const result = await read(...args)
        bytesRead += result.bytesRead
        return result
      }
      const range = await findLogTail(file, 50)
      assert.equal(range.count, 50)
      assert.ok(bytesRead <= 64 * 1024, `read ${bytesRead} bytes`)
      const buffer = Buffer.alloc(range.size - range.start)
      await read(buffer, 0, buffer.length, range.start)
      assert.equal(buffer.toString(), Array.from({ length: 50 }, (_, index) => `日志 ${index + 10}\n`).join(''))
    } finally {
      await file.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('log follow streams appended, truncated and replaced files once and releases its watcher', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crs-log-follow-'))
  try {
    const filename = path.join(directory, 'service.log')
    await writeFile(filename, 'existing content is skipped\n')
    const source = `
      import { appendFile, writeFile, rename, stat } from 'node:fs/promises';
      import { setTimeout as delay } from 'node:timers/promises';
      import { followLog } from ${JSON.stringify(pathToFileURL(path.join(root, 'scripts/manage.js')).href)};
      const filename = ${JSON.stringify(filename)};
      let output = '';
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...args) => { output += String(chunk); return originalWrite(chunk, ...args); };
      const wait = async (value) => {
        const end = Date.now() + 5000;
        while (!output.includes(value)) {
          if (Date.now() > end) throw new Error('missing log: ' + value);
          await delay(20);
        }
      };
      const initial = await stat(filename);
      const stop = followLog(filename, initial.size, initial.dev + ':' + initial.ino);
      try {
        await appendFile(filename, '新增日志\\n');
        await wait('新增日志');
        await writeFile(filename, '短\\n');
        await wait('短');
        await rename(filename, filename + '.previous');
        await writeFile(filename, '替换文件\\n');
        await wait('替换文件');
      } finally { stop(); }
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
      encoding: 'utf8', timeout: 18000
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '新增日志\n短\n替换文件\n')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
