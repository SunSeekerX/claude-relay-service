import express from 'express'
import { authenticateAdmin } from '../../infra/middleware_auth.js'
import { asyncRoute } from '../../common/route_handler.js'
import { parseObjectBody } from '../../common/parse_body.js'
import {
  accountInventory,
  loadOpsFeed,
  loadOpsHealth,
  opsSettings,
  relayOpsService,
  reviewPrices,
  saveOpsSettings,
} from './relay_ops_service.js'
import { checkNow, configureCheck, decideChange, getPendingChange, listChecks } from './relay_ops_catalog.js'
import { simulateRelayRoute } from './relay_ops_simulation.js'

export const router = express.Router()
router.use(authenticateAdmin)
router.get(
  '/health',
  asyncRoute('读取服务健康统计失败', (req) => loadOpsHealth(req.query)),
)
router.get(
  '/records',
  asyncRoute('读取巡检记录失败', (req) => loadOpsFeed(req.query)),
)
router.get('/inventory', asyncRoute('读取账户容量失败', accountInventory))
router.get('/settings', asyncRoute('读取通知设置失败', opsSettings))
router.put(
  '/settings',
  asyncRoute('保存通知设置失败', (req) => saveOpsSettings(parseObjectBody(req.body, '通知设置'))),
)
router.get(
  '/checks',
  asyncRoute('读取检查计划失败', async () => ({ checks: await listChecks(), prices: relayOpsService.priceState() })),
)
router.put(
  '/checks',
  asyncRoute('设置模型检查失败', (req) => configureCheck(parseObjectBody(req.body, '检查计划'))),
)
router.post(
  '/checks/run',
  asyncRoute('执行模型检查失败', (req) => checkNow(req.body?.type, req.body?.id)),
)
router.get(
  '/checks/pending',
  asyncRoute('读取待确认变化失败', async (req) => {
    const { diff } = await getPendingChange(req.query.type, req.query.id, req.query.changeId)
    return diff
  }),
)
router.post(
  '/checks/decide',
  asyncRoute('处理模型变化失败', (req) => decideChange(parseObjectBody(req.body, '模型变更'), req.admin.username)),
)
router.post('/prices', asyncRoute('检查计价依据失败', reviewPrices))
router.get(
  '/simulate',
  asyncRoute('模拟路由失败', (req) => simulateRelayRoute(req.query)),
)
