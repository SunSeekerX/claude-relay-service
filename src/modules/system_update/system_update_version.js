export const RUNTIME_ABI = 1
export const RESTART_EXIT_CODE = 75
export const SUPPORTED_BUNDLE_PLATFORM = 'linux'
export const SUPPORTED_BUNDLE_ARCH = 'amd64'

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/

export const normalizeVersion = (value) => {
  if (typeof value !== 'string') {
    return null
  }
  const match = SEMVER_PATTERN.exec(value.trim())
  if (!match) {
    return null
  }
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`
}

export const parseVersionParts = (value) => {
  const normalized = normalizeVersion(value)
  if (!normalized) {
    return null
  }
  const [major, minor, patch] = normalized.split('.').map(Number)
  return { major, minor, patch }
}

export const compareVersions = (left, right) => {
  const a = parseVersionParts(left) ?? { major: 0, minor: 0, patch: 0 }
  const b = parseVersionParts(right) ?? { major: 0, minor: 0, patch: 0 }
  if (a.major !== b.major) {
    return a.major - b.major
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor
  }
  return a.patch - b.patch
}

export const mapRuntimeArch = (nodeArch = process.arch) => {
  if (nodeArch === 'x64') {
    return 'amd64'
  }
  if (nodeArch === 'arm64') {
    return 'arm64'
  }
  return nodeArch
}

export const bundleAssetName = (version, platform = 'linux', arch = 'amd64') => {
  const normalized = normalizeVersion(version)
  if (!normalized) {
    throw new Error(`无效版本号: ${version}`)
  }
  return `claude-relay-service-v${normalized}-${platform}-${arch}.tar.gz`
}

export const parseSha256Sums = (content) => {
  const entries = new Map()
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (!match) {
      continue
    }
    entries.set(match[2].trim(), match[1].toLowerCase())
  }
  return entries
}

export const isValidSha256 = (value) => typeof value === 'string' && SHA256_PATTERN.test(value.toLowerCase())

export const evaluateCompatibility = ({ manifest, platform, arch, nodeMajor, runtimeAbi }) => {
  if (!manifest || typeof manifest !== 'object') {
    return { compatible: false, reason: '运行包缺少 runtime-manifest.json 元数据' }
  }
  if (manifest.schemaVersion !== 1) {
    return { compatible: false, reason: `不支持的运行包清单版本: ${manifest.schemaVersion}` }
  }
  if (manifest.platform !== platform || manifest.arch !== arch) {
    return {
      compatible: false,
      reason: `运行包平台为 ${manifest.platform}/${manifest.arch}，与当前 ${platform}/${arch} 不匹配，请改用 docker compose pull 更新`,
    }
  }
  if (Number(manifest.runtimeAbi) !== Number(runtimeAbi)) {
    return {
      compatible: false,
      reason: `运行底座 ABI 已升级（需要 v${manifest.runtimeAbi}，当前 v${runtimeAbi}），请执行 docker compose pull && docker compose up -d 更新镜像`,
    }
  }
  if (Number(manifest.nodeMajor) !== Number(nodeMajor)) {
    return {
      compatible: false,
      reason: `新版本要求 Node.js ${manifest.nodeMajor}.x（当前 ${nodeMajor}.x），请执行 docker compose pull && docker compose up -d 更新镜像`,
    }
  }
  return { compatible: true, reason: '' }
}

export const detectBreakingHints = (releaseBody = '') => {
  const text = String(releaseBody ?? '')
  const hints = []
  if (/breaking\s+change|破坏性变更|不兼容变更/i.test(text)) {
    hints.push('更新日志包含破坏性变更说明，请先阅读后再确认升级')
  }
  if (/docker-compose\.yml|新增环境变量|环境变量.*透传|\b[A-Z]{2,}_[A-Z0-9_]{2,}\b/.test(text)) {
    hints.push('更新日志提及环境变量配置，升级后请核对 docker-compose.yml 是否需要补充透传')
  }
  return hints
}

export const validateTarEntries = (entries) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('运行包内容为空')
  }
  for (const raw of entries) {
    const entry = String(raw ?? '').trim()
    if (!entry) {
      continue
    }
    if (entry.includes('\0')) {
      throw new Error('运行包包含非法空字节路径')
    }
    const normalized = entry.replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      throw new Error(`运行包包含绝对路径条目: ${entry}`)
    }
    const parts = normalized.split('/')
    if (parts.some((part) => part === '..')) {
      throw new Error(`运行包包含路径穿越条目: ${entry}`)
    }
  }
  return true
}
