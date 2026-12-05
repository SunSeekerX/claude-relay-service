import express from 'express'
import bcrypt from 'bcryptjs'
import { redis } from '../../infra/redis.js'
import { authenticateAdmin } from '../../infra/middleware_auth.js'
import { asyncRoute, SEND_RAW } from '../../common/route_handler.js'
import { badRequest, unauthorized } from '../../common/http_result.js'
import { parseObjectBody } from '../../common/parse_body.js'
import { logger } from '../../common/logger.js'
import { getBackupSummary, buildBackupArchive } from './admin_backup_service.js'

export const router = express.Router()

const formatBackupStamp = (date = new Date()) => {
  const pad = (num) => String(num).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

router.get(
  '/system/backup/summary',
  authenticateAdmin,
  asyncRoute('[backup] get summary error', async () => getBackupSummary()),
)

router.post(
  '/system/backup/export',
  authenticateAdmin,
  asyncRoute('[backup] export archive error', async (req, res) => {
    const body = parseObjectBody(req.body, '导出数据备份')
    const mode = String(body.mode || 'sanitized')
      .trim()
      .toLowerCase()

    if (mode !== 'sanitized' && mode !== 'full') {
      throw badRequest('mode 参数仅支持 sanitized 或 full')
    }

    if (mode === 'full') {
      const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : ''
      if (!currentPassword) {
        throw badRequest('导出完整备份必须输入当前管理员密码')
      }

      const adminData = await redis.getSession('admin_credentials')
      if (!adminData || !adminData.passwordHash) {
        throw new Error('Administrator credentials not found')
      }

      const isValidPassword = await bcrypt.compare(currentPassword, adminData.passwordHash)
      if (!isValidPassword) {
        logger.security(`Invalid current password attempt for full backup export by ${req.admin?.username || 'admin'}`)
        throw unauthorized('当前管理员密码不正确')
      }
    }

    const operator = req.admin?.username || 'admin'
    const ip = String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '')
    const archive = await buildBackupArchive({ mode, operator, ip })
    const stamp = formatBackupStamp()
    const filename = `crs-backup-${mode}-${stamp}.json`

    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.send(JSON.stringify(archive, null, 2))
    return SEND_RAW
  }),
)
