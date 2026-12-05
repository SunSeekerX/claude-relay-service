import express from 'express'
import { authenticateAdmin } from '../../infra/middleware_auth.js'
import { asyncRoute } from '../../common/route_handler.js'
import { queryAdminAuditLogs } from './admin_audit_service.js'

export const router = express.Router()

router.get(
  '/audit-logs',
  authenticateAdmin,
  asyncRoute('Failed to query admin audit logs', async (req) =>
    queryAdminAuditLogs({
      page: req.query.page || 1,
      pageSize: req.query.pageSize || 20,
      module: req.query.module || '',
      method: req.query.method || '',
      operator: req.query.operator || '',
      search: req.query.search || '',
      startTime: req.query.startTime || '',
      endTime: req.query.endTime || '',
      sortOrder: req.query.sortOrder || 'desc',
    }),
  ),
)
