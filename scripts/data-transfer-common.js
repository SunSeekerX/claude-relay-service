import { redis } from '../src/infra/redis.js'
import { validateWebBackup } from '../src/modules/admin/admin_backup_schema.js'
import { logger } from '../src/common/logger.js'
import {
  DEFAULT_SCAN_COUNT,
  writeHashToPipeline,
  scanClientKeys,
  formatFileSize,
  closeReadline,
  askConfirmation,
} from './lib/script_helpers.js'

export { writeHashToPipeline, formatFileSize, closeReadline, askConfirmation }

export const validateBackupArchive = (importDataObj) => {
  if (!importDataObj || typeof importDataObj !== 'object') {
    return { valid: false, reason: '备份文件不是有效的 JSON 对象' }
  }
  if (!importDataObj.metadata || typeof importDataObj.metadata !== 'object') {
    return { valid: false, reason: '备份文件格式无效（缺少 metadata 字段）' }
  }
  if (!importDataObj.data || typeof importDataObj.data !== 'object') {
    return { valid: false, reason: '备份文件格式无效（缺少 data 字段）' }
  }
  if (importDataObj.metadata.format === 'admin-web-backup') {
    try {
      validateWebBackup(importDataObj)
    } catch (error) {
      return { valid: false, reason: error.message }
    }
  }
  return { valid: true }
}

export const shouldImportOnConflict = async ({ exists, forceOverwrite, skipConflicts, label, confirmFn, stats }) => {
  if (!exists || forceOverwrite) {
    return true
  }
  if (skipConflicts) {
    logger.warn(`跳过已存在的 ${label}`)
    stats.skipped++
    return false
  }
  const overwrite = await confirmFn(`${label} 已存在，是否覆盖？`)
  if (!overwrite) {
    stats.skipped++
    return false
  }
  return true
}

export const scanKeys = (pattern) => scanClientKeys(redis.client, pattern, DEFAULT_SCAN_COUNT)
