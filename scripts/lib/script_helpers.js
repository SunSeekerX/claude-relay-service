import readline from 'node:readline'

export const DEFAULT_SCAN_COUNT = 200

const serializeHashValue = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))

export const writeHashToPipeline = (pipeline, redisKey, obj) => {
  for (const [field, value] of Object.entries(obj)) {
    if (value === undefined || value === null) {
      continue
    }
    pipeline.hset(redisKey, field, serializeHashValue(value))
  }
}

export const scanClientKeys = async (client, pattern, count = DEFAULT_SCAN_COUNT) => {
  let cursor = '0'
  const keys = []
  do {
    const [nextCursor, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', count)
    cursor = nextCursor
    if (Array.isArray(batch) && batch.length > 0) {
      keys.push(...batch)
    }
  } while (cursor !== '0')
  return keys
}

export const formatFileSize = (bytes) => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(2)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

// 延迟创建复用型 readline 接口，避免 --help 或非交互场景挂住事件循环
let sharedRl = null
const getSharedReadline = () => {
  if (!sharedRl) {
    sharedRl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    })
  }
  return sharedRl
}

export const closeReadline = () => {
  if (sharedRl) {
    sharedRl.close()
    sharedRl = null
  }
}

export const askConfirmation = (question) =>
  new Promise((resolve) => {
    getSharedReadline().question(`${question} (yes/no): `, (answer) => {
      const normalized = answer.trim().toLowerCase()
      resolve(normalized === 'yes' || normalized === 'y')
    })
  })

export const askConfirmationOnce = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`${question} (yes/no): `, (answer) => {
      rl.close()
      const normalized = answer.trim().toLowerCase()
      resolve(normalized === 'yes' || normalized === 'y')
    })
  })
