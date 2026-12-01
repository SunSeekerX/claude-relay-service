import express from 'express'
import { badRequest } from '../../common/http_result.js'
import { parseObjectBody } from '../../common/parse_body.js'
import { asyncRoute } from '../../common/route_handler.js'
import { authenticateAdmin } from '../../infra/middleware_auth.js'
import { systemUpdateService } from './system_update_service.js'

export const router = express.Router()

router.use('/system-update', authenticateAdmin)

router.get(
  '/system-update/status',
  asyncRoute('Failed to load system update status', async (req) =>
    systemUpdateService.getStatus({ force: req.query.force === '1' || req.query.force === 'true' }),
  ),
)

router.get(
  '/system-update/releases',
  asyncRoute('Failed to load system update releases', async (req) =>
    systemUpdateService.getReleasesPage({
      page: req.query.page,
      perPage: req.query.perPage,
      force: req.query.force === '1' || req.query.force === 'true',
    }),
  ),
)

router.get(
  '/system-update/release',
  asyncRoute('Failed to lookup system update release', async (req) => {
    const version = typeof req.query.version === 'string' ? req.query.version.trim() : ''
    if (!version) {
      throw badRequest('请指定要查询的版本号')
    }
    return systemUpdateService.lookupRelease(version)
  }),
)

router.get(
  '/system-update/task',
  asyncRoute('Failed to load system update task', async () => systemUpdateService.getRuntimeStatus()),
)

router.post(
  '/system-update/apply',
  asyncRoute('Failed to start system update', async (req) => {
    const body = parseObjectBody(req.body, '系统更新参数')
    if (typeof body.version !== 'string' || !body.version.trim()) {
      throw badRequest('请指定要安装的目标版本号')
    }
    return systemUpdateService.startInstallVersion({
      version: body.version.trim(),
      actor: req.admin?.username || 'admin',
    })
  }),
)

router.post(
  '/system-update/rollback',
  asyncRoute('Failed to start system rollback', async (req) => {
    const body = parseObjectBody(req.body, '系统回滚参数')
    const target = body.target === 'image' ? 'image' : 'runtime'
    const version = typeof body.version === 'string' ? body.version.trim() : ''
    return systemUpdateService.startRollback({
      target,
      version,
      actor: req.admin?.username || 'admin',
    })
  }),
)

router.post(
  '/system-update/dismiss-rollback',
  asyncRoute('Failed to dismiss rollback notice', async () => systemUpdateService.dismissRollbackNotice()),
)
