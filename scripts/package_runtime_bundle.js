#!/usr/bin/env node
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  RUNTIME_ABI,
  SUPPORTED_BUNDLE_ARCH,
  SUPPORTED_BUNDLE_PLATFORM,
  bundleAssetName,
  normalizeVersion,
} from '../src/modules/system_update/system_update_version.js'

const execFileAsync = promisify(execFile)

const REQUIRED_PATHS = [
  'VERSION',
  'package.json',
  'pnpm-lock.yaml',
  'src/app.js',
  'config/config.example.js',
  'web/admin-spa/dist/index.html',
  'node_modules',
]

const BUNDLE_ENTRIES = [
  'VERSION',
  'package.json',
  'pnpm-lock.yaml',
  'runtime-manifest.json',
  'src',
  'config',
  'resources',
  'scripts',
  'web/admin-spa/dist',
  'node_modules',
]

const hashFileSha256 = async (filename) => {
  const hash = crypto.createHash('sha256')
  let sizeBytes = 0
  for await (const chunk of fs.createReadStream(filename)) {
    hash.update(chunk)
    sizeBytes += chunk.length
  }
  return { sha256: hash.digest('hex'), sizeBytes }
}

const parseCliArgs = (argv) => {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) {
      args[key] = true
    } else {
      args[key] = next
      i += 1
    }
  }
  return args
}

export const packageRuntimeBundle = async ({
  sourceDir,
  outputDir,
  version,
  platform = SUPPORTED_BUNDLE_PLATFORM,
  arch = SUPPORTED_BUNDLE_ARCH,
  commit = '',
  nodeMajor = Number(process.versions.node.split('.')[0]),
  runtimeAbi = RUNTIME_ABI,
}) => {
  const startedAt = Date.now()
  const normalizedVersion = normalizeVersion(version)
  if (!normalizedVersion) {
    throw new Error(`无效版本号: ${version}`)
  }
  const absSource = path.resolve(sourceDir)
  const absOutput = path.resolve(outputDir)

  for (const rel of REQUIRED_PATHS) {
    try {
      await fsp.access(path.join(absSource, rel))
    } catch {
      throw new Error(`打包目录缺少必要文件或目录: ${rel}`)
    }
  }

  const includedEntries = []
  for (const entry of BUNDLE_ENTRIES) {
    if (entry === 'runtime-manifest.json') {
      includedEntries.push(entry)
      continue
    }
    try {
      await fsp.access(path.join(absSource, entry))
      includedEntries.push(entry)
    } catch {
      // 可选目录不存在时跳过
    }
  }

  const assetName = bundleAssetName(normalizedVersion, platform, arch)
  const builtAt = new Date().toISOString()
  const embeddedManifest = {
    schemaVersion: 1,
    version: normalizedVersion,
    tag: `v${normalizedVersion}`,
    commit,
    builtAt,
    platform,
    arch,
    nodeMajor: Number(nodeMajor),
    runtimeAbi: Number(runtimeAbi),
    assetName,
  }

  await fsp.mkdir(absOutput, { recursive: true })
  const embeddedManifestPath = path.join(absSource, 'runtime-manifest.json')
  await fsp.writeFile(embeddedManifestPath, `${JSON.stringify(embeddedManifest, null, 2)}\n`, 'utf8')

  const archivePath = path.join(absOutput, assetName)
  await fsp.rm(archivePath, { force: true })

  const tarArgs = [
    '--exclude=config/config.js',
    '--exclude=.env',
    '--exclude=.env.*',
    '--exclude=data',
    '--exclude=logs',
    '--exclude=temp',
    '--exclude=.git',
    '--exclude=.agent_tmp',
    '-czf',
    archivePath,
    '-C',
    absSource,
    ...includedEntries,
  ]
  await execFileAsync('tar', tarArgs, { maxBuffer: 16 * 1024 * 1024 })

  const { sha256, sizeBytes } = await hashFileSha256(archivePath)
  const releaseManifest = { ...embeddedManifest, sha256, sizeBytes }
  const releaseManifestPath = path.join(absOutput, 'runtime-manifest.json')
  const checksumPath = path.join(absOutput, 'SHA256SUMS')

  await fsp.writeFile(releaseManifestPath, `${JSON.stringify(releaseManifest, null, 2)}\n`, 'utf8')
  await fsp.writeFile(checksumPath, `${sha256}  ${assetName}\n`, 'utf8')

  return {
    version: normalizedVersion,
    platform,
    arch,
    assetName,
    archivePath,
    releaseManifestPath,
    checksumPath,
    sha256,
    sizeBytes,
    elapsedMs: Date.now() - startedAt,
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) {
    return false
  }
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
})()

if (isDirectRun) {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      '用法: node scripts/package_runtime_bundle.js --version <x.y.z> --source-dir <dir> --output-dir <dir> [--platform linux] [--arch amd64] [--commit <sha>] [--node-major 24]',
    )
    process.exit(0)
  }
  packageRuntimeBundle({
    sourceDir: args['source-dir'] ?? process.cwd(),
    outputDir: args['output-dir'] ?? path.join(process.cwd(), 'dist-bundle'),
    version: args.version ?? fs.readFileSync(path.join(process.cwd(), 'VERSION'), 'utf8').trim(),
    platform: args.platform ?? SUPPORTED_BUNDLE_PLATFORM,
    arch: args.arch ?? SUPPORTED_BUNDLE_ARCH,
    commit: args.commit ?? '',
    nodeMajor: args['node-major'] ? Number(args['node-major']) : Number(process.versions.node.split('.')[0]),
  })
    .then((result) => {
      const sizeMb = (result.sizeBytes / (1024 * 1024)).toFixed(2)
      console.log(
        `[RuntimeBundle] 打包完成 v${result.version} (${result.platform}/${result.arch}) | 大小 ${sizeMb} MiB | 耗时 ${result.elapsedMs}ms`,
      )
      console.log(`[RuntimeBundle] 产物: ${result.archivePath}`)
      console.log(`[RuntimeBundle] SHA256: ${result.sha256}`)
    })
    .catch((error) => {
      console.error(`[RuntimeBundle] 打包失败: ${error?.message || error}`)
      process.exit(1)
    })
}
