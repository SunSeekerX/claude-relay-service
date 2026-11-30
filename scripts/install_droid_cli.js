import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { droidRuntime } from '../config/droid_runtime.js'

// 注意：Dockerfile 会在安装 node_modules 之前执行本脚本，严禁引入第三方依赖。

const HELP_TEXT = `Droid CLI 安装与 SHA256 校验脚本

用法:
  pnpm run setup:droid
  node scripts/install_droid_cli.js [--help]

说明:
  - 自动按当前平台与架构下载官方 Droid CLI 并校验 SHA256
  - 已存在且校验通过时会跳过下载
`

const main = async () => {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const startedAt = Date.now()
  let stage = '环境检查'
  let temporary = null

  try {
    if (!['windows', 'linux', 'darwin'].includes(droidRuntime.platform) || !['x64', 'arm64'].includes(process.arch)) {
      throw new Error(
        `当前平台不受支持: ${process.platform}/${process.arch}（仅支持 windows/linux/darwin + x64/arm64）`,
      )
    }

    console.log(
      `[Droid] 目标版本: ${droidRuntime.version} | 平台: ${droidRuntime.platform}/${process.arch} | 安装路径: ${droidRuntime.execPath}`,
    )

    stage = '获取官方校验和'
    const checksumResponse = await fetch(`${droidRuntime.downloadUrl}.sha256`, { signal: AbortSignal.timeout(30000) })
    if (!checksumResponse.ok) {
      throw new Error(`下载 SHA256 校验文件失败: HTTP ${checksumResponse.status}`)
    }
    const checksum = (await checksumResponse.text()).trim().split(/\s+/)[0].toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(checksum)) {
      throw new Error('官方 SHA256 校验文件内容无效')
    }

    stage = '检查本地安装'
    let installed = null
    try {
      installed = await fs.readFile(droidRuntime.execPath)
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error
      }
    }

    if (installed && createHash('sha256').update(installed).digest('hex') === checksum) {
      console.log(`[Droid] 已安装且 SHA256 校验通过（版本 ${droidRuntime.version}，耗时 ${Date.now() - startedAt}ms）`)
      return
    }

    stage = '下载二进制文件'
    console.log(`[Droid] 正在下载 ${droidRuntime.downloadUrl} ...`)
    const response = await fetch(droidRuntime.downloadUrl, { signal: AbortSignal.timeout(180000) })
    if (!response.ok) {
      throw new Error(`下载二进制失败: HTTP ${response.status}`)
    }
    const content = Buffer.from(await response.arrayBuffer())

    stage = '校验 SHA256'
    if (createHash('sha256').update(content).digest('hex') !== checksum) {
      throw new Error('下载文件 SHA256 校验不匹配，已中止安装')
    }

    stage = '写入目标路径'
    await fs.mkdir(path.dirname(droidRuntime.execPath), { recursive: true })
    temporary = `${droidRuntime.execPath}.${process.pid}.tmp`
    await fs.writeFile(temporary, content, { mode: 0o755 })
    await fs.rename(temporary, droidRuntime.execPath)
    temporary = null

    const sizeMb = (content.length / (1024 * 1024)).toFixed(2)
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    console.log(
      `[Droid] 安装完成（版本 ${droidRuntime.version}，大小 ${sizeMb} MB，SHA256 校验通过，耗时 ${elapsedSec} 秒）`,
    )
  } catch (error) {
    if (temporary) {
      await fs.rm(temporary, { force: true }).catch(() => {})
    }
    console.error(`[Droid] 安装失败（阶段: ${stage}）: ${error?.message || error}`)
    console.error('[Droid] 处理建议: 请检查网络/代理连通性后重试 pnpm run setup:droid')
    process.exitCode = 1
  }
}

main()
