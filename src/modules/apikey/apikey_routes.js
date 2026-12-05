import express from 'express'
import { apiKeyService } from './apikey_service.js'
import { redis } from '../../infra/redis.js'
import { RedisKeys, TTL } from '../../infra/redis_key.js'
import { authenticateAdmin } from '../../infra/middleware_auth.js'
import { logger } from '../../common/logger.js'
import { CostCalculator } from '../pricing/pricing_cost_calculator.js'
import { config } from '../../../config/config.js'
import * as requestBodyRuleService from '../relay/relay_request_body_rule_service.js'
import { userService } from '../user/user_service.js'
import { accountNameCacheService } from '../account/account_name_cache_service.js'
import { costRankService } from '../pricing/pricing_cost_rank_service.js'
import { apiKeyIndexService } from './apikey_index_service.js'
import { ClientValidator } from '../../common/validator_client_validator.js'
import { weeklyClaudeCostInitService as weeklyInitService } from '../pricing/pricing_weekly_claude_cost_init_service.js'
import { asyncRoute } from '../../common/route_handler.js'
import { ok, badRequest, notFound, HttpError, conflict } from '../../common/http_result.js'
import { parseObjectBody } from '../../common/parse_body.js'
import { queryCredentialHistory } from './apikey_credential_history.js'
import { queryGlobalChangeHistory, revokeQuickAddEntry } from './apikey_change_history_service.js'
import { balanceLedger } from '../payment/payment_balance_ledger.js'
import {
  getApiKeyStatus,
  isApiKeyDeleted,
  isApiKeyExpired,
  matchesApiKeyStatusFilter,
  normalizeStatusFilter,
} from './apikey_status.js'
import { looksLikeApiKeySecret, resolveApiKeyBySecret } from './apikey_lookup.js'
import { notifySecurityAlert } from '../webhook/webhook_alert_service.js'
export const router = express.Router()

router.get(
  '/api-key-history',
  authenticateAdmin,
  asyncRoute('Key 轨迹查询失败', (req) => queryCredentialHistory(req.query)),
)
router.post(
  '/api-keys/:keyId/regenerate',
  authenticateAdmin,
  asyncRoute('更换 Key 失败', async (req) => {
    const { requestId } = parseObjectBody(req.body, '更换 Key')
    const result = await apiKeyService.regenerateApiKey(req.params.keyId, requestId, {
      kind: 'admin',
      id: req.admin.username,
      name: req.admin.username,
      ip: req.ip,
    })
    void notifySecurityAlert('admin_key_rotated', {
      actor: req.admin.username,
      keyId: req.params.keyId,
      keyName: result?.name || '',
      ip: req.ip,
      reason: '管理员已为 API Key 换发新凭据',
    }).catch(() => {})
    return result
  }),
)

// 有效的权限值列表
const VALID_PERMISSIONS = ['claude', 'gemini', 'openai', 'droid', 'grok']

/**
 * 验证权限数组格式
 * @param {any} permissions - 权限值（可以是数组或其他）
 * @returns {string|null} - 返回错误消息，null 表示验证通过
 */
const validatePermissions = (permissions) => {
  // 空值或未定义表示全部服务
  if (permissions === undefined || permissions === null || permissions === '') {
    return null
  }
  // 兼容旧格式字符串
  if (typeof permissions === 'string') {
    if (permissions === 'all' || VALID_PERMISSIONS.includes(permissions)) {
      return null
    }
    return `Invalid permissions value. Must be an array of: ${VALID_PERMISSIONS.join(', ')}`
  }
  // 新格式数组
  if (Array.isArray(permissions)) {
    // 空数组表示全部服务
    if (permissions.length === 0) {
      return null
    }
    // 验证数组中的每个值
    for (const perm of permissions) {
      if (!VALID_PERMISSIONS.includes(perm)) {
        return `Invalid permission value "${perm}". Valid values are: ${VALID_PERMISSIONS.join(', ')}`
      }
    }
    return null
  }
  return `Permissions must be an array. Valid values are: ${VALID_PERMISSIONS.join(', ')}`
}

/**
 * 验证 serviceRates 格式
 * @param {any} serviceRates - 服务倍率对象
 * @returns {string|null} - 返回错误消息，null 表示验证通过
 */
const validateServiceRates = (serviceRates) => {
  if (serviceRates === undefined || serviceRates === null) {
    return null
  }
  if (typeof serviceRates !== 'object' || Array.isArray(serviceRates)) {
    return 'Service rates must be an object'
  }
  for (const [service, rate] of Object.entries(serviceRates)) {
    const numRate = Number(rate)
    if (!Number.isFinite(numRate) || numRate < 0) {
      return `Invalid rate for service "${service}": must be a non-negative number`
    }
  }
  return null
}

// 用户管理 (用于API Key分配)

// 获取所有用户列表（用于API Key分配）
router.get(
  '/users',
  authenticateAdmin,
  asyncRoute('Failed to get users list', async (req) => {
    // Extract query parameters for filtering
    const { role, isActive } = req.query
    const options = { limit: 1000 }

    // Apply role filter if provided
    if (role) {
      options.role = role
    }

    // Apply isActive filter if provided, otherwise default to active users only
    if (isActive !== undefined) {
      options.isActive = isActive === 'true'
    } else {
      options.isActive = true // Default to active users for backwards compatibility
    }

    const result = await userService.getAllUsers(options)

    // Extract users array from the paginated result
    const allUsers = result.users || []

    // Map to the format needed for the dropdown
    const activeUsers = allUsers.map((user) => ({
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      email: user.email,
      role: user.role,
    }))

    // 添加Admin选项作为第一个
    const usersWithAdmin = [
      {
        id: 'admin',
        username: 'admin',
        displayName: 'Admin',
        email: '',
        role: 'admin',
      },
      ...activeUsers,
    ]

    return usersWithAdmin
  }),
)

// API Keys 管理

// 调试：获取API Key费用详情
router.get(
  '/api-keys/:keyId/cost-debug',
  authenticateAdmin,
  asyncRoute('Failed to get cost debug info', async (req) => {
    const { keyId } = req.params
    const costStats = await redis.getCostStats(keyId)
    const dailyCost = await redis.getDailyCost(keyId)
    const today = redis.getDateStringInTimezone()

    // 获取所有相关的Redis键
    const costKeys = await redis.scanKeys(`usage:cost:*:${keyId}:*`)
    const costValues = await redis.batchGetChunked(costKeys)
    const keyValues = {}

    for (let i = 0; i < costKeys.length; i++) {
      keyValues[costKeys[i]] = costValues[i]
    }

    return {
      keyId,
      today,
      dailyCost,
      costStats,
      redisKeys: keyValues,
      timezone: config.system.timezoneOffset || 8,
    }
  }),
)

// 获取所有被使用过的模型列表
router.get(
  '/api-keys/used-models',
  authenticateAdmin,
  asyncRoute('Failed to get used models', async (_req) => {
    const models = await redis.getAllUsedModels()
    return models
  }),
)

// 从请求头 X-Api-Key-Search（优先，避免完整凭据进入 URL 与代理/错误日志）或 query.search 读取搜索词
const extractSearchFromRequest = (req) => {
  const headerValue = req.headers?.['x-api-key-search']
  if (typeof headerValue === 'string' && headerValue.length > 0) {
    try {
      return decodeURIComponent(headerValue)
    } catch {
      return headerValue
    }
  }
  return typeof req.query?.search === 'string' ? req.query.search : ''
}

// 获取所有API Keys
router.get(
  '/api-keys',
  authenticateAdmin,
  asyncRoute('Failed to get API keys', async (req) => {
    const {
      // 分页参数
      page = 1,
      pageSize = 20,
      // 搜索参数
      searchMode = 'apiKey',
      // 筛选参数
      tag = '',
      isActive = '',
      status = '',
      models = '', // 模型筛选（逗号分隔）
      // 排序参数
      sortBy = 'createdAt',
      sortOrder = 'desc',
      // 费用排序参数
      costTimeRange = '7days', // 费用排序的时间范围
      costStartDate = '', // custom 时间范围的开始日期
      costEndDate = '', // custom 时间范围的结束日期
      // 兼容旧参数（不再用于费用计算，仅标记）
      timeRange = 'all',
    } = req.query

    // 解析模型筛选参数
    const modelFilter = models ? models.split(',').filter((m) => m.trim()) : []
    const rawSearch = extractSearchFromRequest(req)
    const trimmedSearch = rawSearch.trim()
    const effectiveSearchMode = ['apiKey', 'exactKey', 'bindingAccount'].includes(searchMode) ? searchMode : 'apiKey'
    const normalizedStatus = normalizeStatusFilter(status)

    // 验证分页参数
    const pageNum = Math.max(1, parseInt(page) || 1)
    const pageSizeNum = [10, 20, 50, 100].includes(parseInt(pageSize)) ? parseInt(pageSize) : 20

    // 验证排序参数（新增 cost 排序）
    const validSortFields = ['name', 'createdAt', 'expiresAt', 'lastUsedAt', 'isActive', 'status', 'cost']
    const validSortBy = validSortFields.includes(sortBy) ? sortBy : 'createdAt'
    const validSortOrder = ['asc', 'desc'].includes(sortOrder) ? sortOrder : 'desc'

    // 精确 Key 查表（exactKey 模式直接走 O(1) 哈希查表；默认 apiKey 模式下若粘贴完整 Key 也自动尝试精确命中）
    let exactResolved = null
    if (
      trimmedSearch &&
      (effectiveSearchMode === 'exactKey' || (effectiveSearchMode === 'apiKey' && looksLikeApiKeySecret(trimmedSearch)))
    ) {
      exactResolved = await resolveApiKeyBySecret(trimmedSearch, { scanDeletedFallback: true })
    }

    // 如果是绑定账号搜索模式，先刷新账户名称缓存
    if (effectiveSearchMode === 'bindingAccount' && trimmedSearch) {
      await accountNameCacheService.refreshIfNeeded()
    }

    let result
    let costSortStatus = null
    let exactKeyMatch = null

    if (effectiveSearchMode === 'exactKey' && trimmedSearch) {
      result = await getApiKeyByExactMatch({
        resolved: exactResolved,
        pageSize: pageSizeNum,
        tag,
        status: normalizedStatus,
        isActive,
        modelFilter,
      })
      ;({ exactKeyMatch } = result)
    } else if (validSortBy === 'cost') {
      // 验证费用排序的时间范围
      const validCostTimeRanges = ['today', '7days', '30days', 'all', 'custom']
      const effectiveCostTimeRange = validCostTimeRanges.includes(costTimeRange) ? costTimeRange : '7days'

      // 如果是 custom 时间范围，使用实时计算
      if (effectiveCostTimeRange === 'custom') {
        // 验证日期参数
        if (!costStartDate || !costEndDate) {
          throw badRequest('自定义时间范围需要提供 costStartDate 和 costEndDate 参数', { reason: 'INVALID_DATE_RANGE' })
        }

        const start = new Date(costStartDate)
        const end = new Date(costEndDate)
        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
          throw badRequest('日期格式无效', { reason: 'INVALID_DATE_FORMAT' })
        }

        if (start > end) {
          throw badRequest('开始日期不能晚于结束日期', { reason: 'INVALID_DATE_RANGE' })
        }

        // 限制最大范围为 365 天
        const daysDiff = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1
        if (daysDiff > 365) {
          throw badRequest('日期范围不能超过365天', { reason: 'DATE_RANGE_TOO_LARGE' })
        }

        logger.info(`Cost sort with custom range: ${costStartDate} to ${costEndDate}`)

        // 实时计算费用排序
        result = await getApiKeysSortedByCostCustom({
          page: pageNum,
          pageSize: pageSizeNum,
          sortOrder: validSortOrder,
          startDate: costStartDate,
          endDate: costEndDate,
          search: trimmedSearch,
          searchMode: effectiveSearchMode,
          exactKeyId: exactResolved?.keyId || null,
          tag,
          isActive,
          status: normalizedStatus,
          modelFilter,
        })

        costSortStatus = {
          status: 'ready',
          isRealTimeCalculation: true,
        }
      } else {
        // 使用预计算索引
        const rankStatus = await costRankService.getRankStatus()
        costSortStatus = rankStatus[effectiveCostTimeRange]

        // 检查索引是否就绪
        if (!costSortStatus || costSortStatus.status !== 'ready') {
          throw new HttpError(503, `费用排序索引 (${effectiveCostTimeRange}) 正在更新中，请稍后重试`, {
            reason: 'RANK_NOT_READY',
            data: { costSortStatus: costSortStatus || { status: 'unknown' } },
            expose: true,
          })
        }

        logger.info(`Cost sort using precomputed index: ${effectiveCostTimeRange}`)

        // 使用预计算索引排序
        result = await getApiKeysSortedByCostPrecomputed({
          page: pageNum,
          pageSize: pageSizeNum,
          sortOrder: validSortOrder,
          costTimeRange: effectiveCostTimeRange,
          search: trimmedSearch,
          searchMode: effectiveSearchMode,
          exactKeyId: exactResolved?.keyId || null,
          tag,
          isActive,
          status: normalizedStatus,
          modelFilter,
        })

        costSortStatus.isRealTimeCalculation = false
      }
    } else {
      // 原有的非费用排序逻辑
      result = await redis.getApiKeysPaginated({
        page: pageNum,
        pageSize: pageSizeNum,
        searchMode: effectiveSearchMode,
        search: trimmedSearch,
        exactKeyId: exactResolved?.keyId || null,
        tag,
        isActive,
        status: normalizedStatus,
        sortBy: validSortBy,
        sortOrder: validSortOrder,
        modelFilter,
      })
    }

    if (!exactKeyMatch && exactResolved?.keyId) {
      const [matchedKey] = await redis.batchGetApiKeys([exactResolved.keyId])
      if (matchedKey) {
        const nowMs = Date.now()
        const deleted = isApiKeyDeleted(matchedKey)
        const inItems = result.items.some((item) => item.id === matchedKey.id)
        exactKeyMatch = {
          found: true,
          keyId: matchedKey.id,
          keyName: matchedKey.name || '',
          matchedBy: exactResolved.matchedBy,
          isDeleted: deleted,
          status: getApiKeyStatus(matchedKey, nowMs),
          filteredOut: !deleted && !inItems,
        }
      }
    }

    // 为每个API Key添加owner的displayName（批量获取优化）
    const userIdsToFetch = [...new Set(result.items.filter((k) => k.userId).map((k) => k.userId))]
    const userMap = new Map()

    if (userIdsToFetch.length > 0) {
      // 批量获取用户信息
      const users = await Promise.all(userIdsToFetch.map((id) => userService.getUserById(id, false).catch(() => null)))
      userIdsToFetch.forEach((id, i) => {
        if (users[i]) {
          userMap.set(id, users[i])
        }
      })
    }

    const statusNowMs = Date.now()
    for (const apiKey of result.items) {
      if (apiKey.userId && userMap.has(apiKey.userId)) {
        const user = userMap.get(apiKey.userId)
        apiKey.ownerDisplayName = user.displayName || user.username || 'Unknown User'
      } else if (apiKey.userId) {
        apiKey.ownerDisplayName = 'Unknown User'
      } else {
        apiKey.ownerDisplayName = apiKey.createdBy === 'admin' ? 'Admin' : apiKey.createdBy || 'Admin'
      }

      apiKey.status = getApiKeyStatus(apiKey, statusNowMs)
      apiKey.isExpired = isApiKeyExpired(apiKey, statusNowMs)

      // 初始化空的 usage 对象（费用通过 batch-stats 接口获取）
      if (!apiKey.usage) {
        apiKey.usage = { total: { requests: 0, tokens: 0, cost: 0, formattedCost: '$0.00' } }
      }
    }

    const prepaidKeys = result.items.filter((item) => item.billingMode === 'prepaid')
    if (prepaidKeys.length > 0) {
      try {
        const balanceMap = await balanceLedger.batchGet(prepaidKeys.map((item) => item.id))
        for (const item of prepaidKeys) {
          if (balanceMap.has(item.id)) {
            item.prepaidBalance = balanceMap.get(item.id)
          }
        }
      } catch (error) {
        logger.warn('Failed to batch read prepaid balances:', error)
      }
    }

    // 返回分页数据
    const responseData = {
      items: result.items,
      pagination: result.pagination,
      availableTags: result.availableTags,
      // 标记当前请求的时间范围（供前端参考）
      timeRange,
    }

    if (exactKeyMatch) {
      responseData.exactKeyMatch = exactKeyMatch
    }

    // 如果是费用排序，附加排序状态
    if (costSortStatus) {
      responseData.costSortStatus = costSortStatus
    }

    return responseData
  }),
)

/**
 * 精确 Key 哈希查找（O(1)，无需全量扫描，同时返回已删除/被筛选/历史旧 Key 命中提示）
 */
const getApiKeyByExactMatch = async ({ resolved, pageSize, tag, status, isActive, modelFilter = [] }) => {
  const availableTags = await redis.scanAllApiKeyTags().catch(() => [])
  if (!resolved?.keyId) {
    return {
      items: [],
      pagination: { page: 1, pageSize, total: 0, totalPages: 1 },
      availableTags,
      exactKeyMatch: { found: false },
    }
  }

  const [matchedKey] = await redis.batchGetApiKeys([resolved.keyId])
  if (!matchedKey) {
    return {
      items: [],
      pagination: { page: 1, pageSize, total: 0, totalPages: 1 },
      availableTags,
      exactKeyMatch: { found: false },
    }
  }

  const nowMs = Date.now()
  const keyDeleted = isApiKeyDeleted(matchedKey)
  const keyStatus = getApiKeyStatus(matchedKey, nowMs)
  let items = keyDeleted ? [] : [matchedKey]

  if (items.length > 0 && (status || (isActive !== '' && isActive !== undefined && isActive !== null))) {
    items = items.filter((k) => matchesApiKeyStatusFilter(k, status, isActive, nowMs))
  }

  if (items.length > 0 && tag) {
    items = items.filter((k) => (Array.isArray(k.tags) ? k.tags : []).includes(tag))
  }

  if (items.length > 0 && modelFilter.length > 0) {
    const keyIdsWithModels = await redis.getKeyIdsWithModels([matchedKey.id], modelFilter)
    items = items.filter((k) => keyIdsWithModels.has(k.id))
  }

  return {
    items,
    pagination: { page: 1, pageSize, total: items.length, totalPages: 1 },
    availableTags,
    exactKeyMatch: {
      found: true,
      keyId: matchedKey.id,
      keyName: matchedKey.name || '',
      matchedBy: resolved.matchedBy,
      isDeleted: keyDeleted,
      status: keyStatus,
      filteredOut: !keyDeleted && items.length === 0,
    },
  }
}

/**
 * 使用预计算索引进行费用排序的分页查询
 */
const getApiKeysSortedByCostPrecomputed = async (options) => {
  const {
    page,
    pageSize,
    sortOrder,
    costTimeRange,
    search,
    searchMode,
    exactKeyId = null,
    tag,
    isActive,
    status = '',
    modelFilter = [],
  } = options

  // 1. 获取排序后的全量 keyId 列表
  const rankedKeyIds = await costRankService.getSortedKeyIds(costTimeRange, sortOrder)

  if (rankedKeyIds.length === 0) {
    return {
      items: [],
      pagination: { page: 1, pageSize, total: 0, totalPages: 1 },
      availableTags: [],
    }
  }

  // 2. 批量获取 API Key 基础数据
  const allKeys = await redis.batchGetApiKeys(rankedKeyIds)

  // 3. 保持排序顺序（使用 Map 优化查找）
  const keyMap = new Map(allKeys.map((k) => [k.id, k]))
  let orderedKeys = rankedKeyIds.map((id) => keyMap.get(id)).filter((k) => k && !k.isDeleted)
  const nowMs = Date.now()

  // 4. 应用筛选条件
  // 状态筛选（支持 active / expired / disabled，兼容旧 isActive）
  if (status || (isActive !== '' && isActive !== undefined && isActive !== null)) {
    orderedKeys = orderedKeys.filter((k) => matchesApiKeyStatusFilter(k, status, isActive, nowMs))
  }

  // 标签筛选
  if (tag) {
    orderedKeys = orderedKeys.filter((k) => {
      const tags = Array.isArray(k.tags) ? k.tags : []
      return tags.includes(tag)
    })
  }

  // 搜索筛选
  if (search) {
    const lowerSearch = search.toLowerCase().trim()
    if (searchMode === 'exactKey') {
      orderedKeys = exactKeyId ? orderedKeys.filter((k) => k.id === exactKeyId) : []
    } else if (searchMode === 'apiKey') {
      orderedKeys = orderedKeys.filter(
        (k) =>
          (exactKeyId && k.id === exactKeyId) ||
          (k.name && k.name.toLowerCase().includes(lowerSearch)) ||
          (k.description && k.description.toLowerCase().includes(lowerSearch)),
      )
    } else if (searchMode === 'bindingAccount') {
      orderedKeys = accountNameCacheService.searchByBindingAccount(orderedKeys, lowerSearch)
    }
  }

  // 模型筛选
  if (modelFilter.length > 0) {
    const keyIdsWithModels = await redis.getKeyIdsWithModels(
      orderedKeys.map((k) => k.id),
      modelFilter,
    )
    orderedKeys = orderedKeys.filter((k) => keyIdsWithModels.has(k.id))
  }

  // 5. 收集所有可用标签
  const allTags = new Set()
  for (const key of allKeys) {
    if (!key.isDeleted) {
      const tags = Array.isArray(key.tags) ? key.tags : []
      tags.forEach((t) => allTags.add(t))
    }
  }
  const availableTags = [...allTags].sort()

  // 6. 分页
  const total = orderedKeys.length
  const totalPages = Math.ceil(total / pageSize) || 1
  const validPage = Math.min(Math.max(1, page), totalPages)
  const start = (validPage - 1) * pageSize
  const items = orderedKeys.slice(start, start + pageSize)

  // 7. 为当前页的 Keys 附加费用数据
  const keyCosts = await costRankService.getBatchKeyCosts(
    costTimeRange,
    items.map((k) => k.id),
  )
  for (const key of items) {
    key._cost = keyCosts.get(key.id) || 0
  }

  return {
    items,
    pagination: {
      page: validPage,
      pageSize,
      total,
      totalPages,
    },
    availableTags,
  }
}

/**
 * 使用实时计算进行 custom 时间范围的费用排序
 */
const getApiKeysSortedByCostCustom = async (options) => {
  const {
    page,
    pageSize,
    sortOrder,
    startDate,
    endDate,
    search,
    searchMode,
    exactKeyId = null,
    tag,
    isActive,
    status = '',
    modelFilter = [],
  } = options

  // 1. 实时计算所有 Keys 的费用
  const costs = await costRankService.calculateCustomRangeCosts(startDate, endDate)

  if (costs.size === 0) {
    return {
      items: [],
      pagination: { page: 1, pageSize, total: 0, totalPages: 1 },
      availableTags: [],
    }
  }

  // 2. 转换为数组并排序
  const sortedEntries = [...costs.entries()].sort((a, b) => (sortOrder === 'desc' ? b[1] - a[1] : a[1] - b[1]))
  const rankedKeyIds = sortedEntries.map(([keyId]) => keyId)

  // 3. 批量获取 API Key 基础数据
  const allKeys = await redis.batchGetApiKeys(rankedKeyIds)

  // 4. 保持排序顺序
  const keyMap = new Map(allKeys.map((k) => [k.id, k]))
  let orderedKeys = rankedKeyIds.map((id) => keyMap.get(id)).filter((k) => k && !k.isDeleted)
  const nowMs = Date.now()

  // 5. 应用筛选条件
  // 状态筛选（支持 active / expired / disabled，兼容旧 isActive）
  if (status || (isActive !== '' && isActive !== undefined && isActive !== null)) {
    orderedKeys = orderedKeys.filter((k) => matchesApiKeyStatusFilter(k, status, isActive, nowMs))
  }

  // 标签筛选
  if (tag) {
    orderedKeys = orderedKeys.filter((k) => {
      const tags = Array.isArray(k.tags) ? k.tags : []
      return tags.includes(tag)
    })
  }

  // 搜索筛选
  if (search) {
    const lowerSearch = search.toLowerCase().trim()
    if (searchMode === 'exactKey') {
      orderedKeys = exactKeyId ? orderedKeys.filter((k) => k.id === exactKeyId) : []
    } else if (searchMode === 'apiKey') {
      orderedKeys = orderedKeys.filter(
        (k) =>
          (exactKeyId && k.id === exactKeyId) ||
          (k.name && k.name.toLowerCase().includes(lowerSearch)) ||
          (k.description && k.description.toLowerCase().includes(lowerSearch)),
      )
    } else if (searchMode === 'bindingAccount') {
      orderedKeys = accountNameCacheService.searchByBindingAccount(orderedKeys, lowerSearch)
    }
  }

  // 模型筛选
  if (modelFilter.length > 0) {
    const keyIdsWithModels = await redis.getKeyIdsWithModels(
      orderedKeys.map((k) => k.id),
      modelFilter,
    )
    orderedKeys = orderedKeys.filter((k) => keyIdsWithModels.has(k.id))
  }

  // 6. 收集所有可用标签
  const allTags = new Set()
  for (const key of allKeys) {
    if (!key.isDeleted) {
      const tags = Array.isArray(key.tags) ? key.tags : []
      tags.forEach((t) => allTags.add(t))
    }
  }
  const availableTags = [...allTags].sort()

  // 7. 分页
  const total = orderedKeys.length
  const totalPages = Math.ceil(total / pageSize) || 1
  const validPage = Math.min(Math.max(1, page), totalPages)
  const start = (validPage - 1) * pageSize
  const items = orderedKeys.slice(start, start + pageSize)

  // 8. 为当前页的 Keys 附加费用数据
  for (const key of items) {
    key._cost = costs.get(key.id) || 0
  }

  return {
    items,
    pagination: {
      page: validPage,
      pageSize,
      total,
      totalPages,
    },
    availableTags,
  }
}

// 统一查询全部 API Key 额度与配置变更流水（静态路径需早于 :keyId 路由）
router.get(
  '/api-keys/change-history',
  authenticateAdmin,
  asyncRoute('获取额度变化记录失败', (req) =>
    queryGlobalChangeHistory({
      page: req.query.page ?? 1,
      pageSize: req.query.pageSize ?? 20,
      scope: req.query.scope ?? 'quota',
      action: req.query.action ?? '',
      source: req.query.source ?? '',
      direction: req.query.direction ?? '',
      keyId: req.query.keyId ?? '',
      operator: req.query.operator ?? '',
      search: extractSearchFromRequest(req),
      startTime: req.query.startTime ?? '',
      endTime: req.query.endTime ?? '',
      sortOrder: req.query.sortOrder ?? 'desc',
    }),
  ),
)

// 误加额度一键撤回（静态路径需早于 :keyId 路由）
router.post(
  '/api-keys/change-history/:entryId/revoke',
  authenticateAdmin,
  asyncRoute('撤回增额记录失败', async (req) => {
    const { entryId } = req.params
    const { reason = '' } = parseObjectBody(req.body, '撤回增额记录')
    const operator = req.admin?.username || 'admin'
    const data = await revokeQuickAddEntry(entryId, {
      operator,
      operatorType: 'admin',
      reason,
      deductFn: (keyId, amount, options) => apiKeyService.deductTotalCostLimit(keyId, amount, options),
    })
    logger.success(`Admin ${operator} revoked add_cost_limit entry ${entryId} for key ${data.keyId}`)
    return ok(data, '已撤回该笔增额记录')
  }),
)

// 获取费用排序索引状态
router.get(
  '/api-keys/cost-sort-status',
  authenticateAdmin,
  asyncRoute('Failed to get cost sort status', async (_req) => {
    const status = await costRankService.getRankStatus()
    return status
  }),
)

// 获取 API Key 索引状态
router.get(
  '/api-keys/index-status',
  authenticateAdmin,
  asyncRoute('Failed to get API Key index status', async (_req) => {
    const status = await apiKeyIndexService.getStatus()
    return status
  }),
)

// 手动重建 API Key 索引
router.post(
  '/api-keys/index-rebuild',
  authenticateAdmin,
  asyncRoute('Failed to trigger API Key index rebuild', async (_req) => {
    const status = await apiKeyIndexService.getStatus()

    if (status.building) {
      throw conflict('索引正在重建中，请稍后再试', { reason: 'INDEX_BUILDING', data: { progress: status.progress } })
    }

    // 异步重建，不等待完成
    apiKeyIndexService.rebuildIndexes().catch((err) => {
      logger.error('Failed to rebuild API Key index:', err)
    })

    return ok(undefined, 'API Key 索引重建已开始')
  }),
)

// 强制刷新费用排序索引
router.post(
  '/api-keys/cost-sort-refresh',
  authenticateAdmin,
  asyncRoute('Failed to trigger cost sort refresh', async (req) => {
    const { timeRange } = parseObjectBody(req.body, '费用排序刷新')

    // 验证时间范围
    if (timeRange) {
      const validTimeRanges = ['today', '7days', '30days', 'all']
      if (!validTimeRanges.includes(timeRange)) {
        throw badRequest('无效的时间范围，可选值：today, 7days, 30days, all', { reason: 'INVALID_TIME_RANGE' })
      }
    }

    // 异步刷新，不等待完成
    costRankService.forceRefresh(timeRange || null).catch((err) => {
      logger.error('Failed to refresh cost rank:', err)
    })

    return ok(undefined, timeRange ? `费用排序索引 (${timeRange}) 刷新已开始` : '所有费用排序索引刷新已开始')
  }),
)

// 获取支持的客户端列表（使用新的验证器）
router.get(
  '/supported-clients',
  authenticateAdmin,
  asyncRoute('Failed to get supported clients', async (_req) => {
    // 使用新的 ClientValidator 获取所有可用客户端
    const availableClients = ClientValidator.getAvailableClients()

    // 格式化返回数据
    const clients = availableClients.map((client) => ({
      id: client.id,
      name: client.name,
      description: client.description,
      icon: client.icon,
    }))

    logger.info(`Returning ${clients.length} supported clients`)
    return clients
  }),
)

// 获取已存在的标签列表
router.get(
  '/api-keys/tags',
  authenticateAdmin,
  asyncRoute('Failed to get API key tags', async (_req) => {
    const tags = await apiKeyService.getAllTags()

    logger.info(`Retrieved ${tags.length} unique tags from API keys`)
    return tags
  }),
)

// 获取标签详情（含使用数量）
router.get(
  '/api-keys/tags/details',
  authenticateAdmin,
  asyncRoute('Failed to get tag details', async (_req) => {
    const tagDetails = await apiKeyService.getTagsWithCount()
    logger.info(`Retrieved ${tagDetails.length} tags with usage counts`)
    return tagDetails
  }),
)

// 创建新标签
router.post(
  '/api-keys/tags',
  authenticateAdmin,
  asyncRoute('Failed to create tag', async (req) => {
    const { name } = parseObjectBody(req.body, '创建标签')
    if (!name || !name.trim()) {
      throw badRequest('标签名称不能为空')
    }

    const result = await apiKeyService.createTag(name.trim())
    if (!result.success) {
      throw badRequest(result.error)
    }

    logger.info(`Created new tag: ${name}`)
    return ok(undefined, '标签创建成功')
  }),
)

// 删除标签（从所有 API Key 中移除）
router.delete(
  '/api-keys/tags/:tagName',
  authenticateAdmin,
  asyncRoute('Failed to delete tag', async (req) => {
    const { tagName } = req.params
    if (!tagName) {
      throw badRequest('标签名称不能为空')
    }

    const decodedTagName = decodeURIComponent(tagName)
    const result = await apiKeyService.removeTagFromAllKeys(decodedTagName)

    logger.info(`Removed tag "${decodedTagName}" from ${result.affectedCount} API keys`)
    return ok(
      { affectedCount: result.affectedCount },
      `已从 ${result.affectedCount} 个 API Key 中移除标签“${decodedTagName}”`,
    )
  }),
)

// 重命名标签
router.put(
  '/api-keys/tags/:tagName',
  authenticateAdmin,
  asyncRoute('Failed to rename tag', async (req) => {
    const { tagName } = req.params
    const { newName } = parseObjectBody(req.body, '重命名标签')
    if (!tagName || !newName || !newName.trim()) {
      throw badRequest('原标签名称和新标签名称不能为空')
    }

    const decodedTagName = decodeURIComponent(tagName)
    const trimmedNewName = newName.trim()
    const result = await apiKeyService.renameTag(decodedTagName, trimmedNewName)

    if (result.error) {
      throw badRequest(result.error)
    }

    logger.info(`Renamed tag "${decodedTagName}" to "${trimmedNewName}" in ${result.affectedCount} API keys`)
    return ok({ affectedCount: result.affectedCount }, `已更新 ${result.affectedCount} 个 API Key 的标签`)
  }),
)

/**
 * 获取账户绑定的 API Key 数量统计
 * GET /admin/accounts/binding-counts
 *
 * 返回每种账户类型的绑定数量统计，用于账户列表页面显示"绑定: X 个API Key"
 * 这是一个轻量级接口，只返回计数而不是完整的 API Key 数据
 */
router.get(
  '/accounts/binding-counts',
  authenticateAdmin,
  asyncRoute('Failed to get account binding counts', async (_req) => {
    // 使用优化的分页方法获取所有非删除的 API Keys（只需要绑定字段）
    const result = await redis.getApiKeysPaginated({
      page: 1,
      pageSize: 10000, // 获取所有
      excludeDeleted: true,
    })

    const apiKeys = result.items

    // 初始化统计对象
    const bindingCounts = {
      claudeAccountId: {},
      claudeConsoleAccountId: {},
      geminiAccountId: {},
      openaiAccountId: {},
      azureOpenaiAccountId: {},
      bedrockAccountId: {},
      droidAccountId: {},
      grokAccountId: {},
      ccrAccountId: {},
    }

    // 遍历一次，统计每个账户的绑定数量
    for (const key of apiKeys) {
      // Claude 账户
      if (key.claudeAccountId) {
        const id = key.claudeAccountId
        bindingCounts.claudeAccountId[id] = (bindingCounts.claudeAccountId[id] || 0) + 1
      }

      // Claude Console 账户
      if (key.claudeConsoleAccountId) {
        const id = key.claudeConsoleAccountId
        bindingCounts.claudeConsoleAccountId[id] = (bindingCounts.claudeConsoleAccountId[id] || 0) + 1
      }

      // Gemini 账户（包括 api: 前缀的 Gemini-API 账户）
      if (key.geminiAccountId) {
        const id = key.geminiAccountId
        bindingCounts.geminiAccountId[id] = (bindingCounts.geminiAccountId[id] || 0) + 1
      }

      // OpenAI 账户（包括 responses: 前缀的 OpenAI-Responses 账户）
      if (key.openaiAccountId) {
        const id = key.openaiAccountId
        bindingCounts.openaiAccountId[id] = (bindingCounts.openaiAccountId[id] || 0) + 1
      }

      // Azure OpenAI 账户
      if (key.azureOpenaiAccountId) {
        const id = key.azureOpenaiAccountId
        bindingCounts.azureOpenaiAccountId[id] = (bindingCounts.azureOpenaiAccountId[id] || 0) + 1
      }

      // Bedrock 账户
      if (key.bedrockAccountId) {
        const id = key.bedrockAccountId
        bindingCounts.bedrockAccountId[id] = (bindingCounts.bedrockAccountId[id] || 0) + 1
      }

      // Droid 账户
      if (key.droidAccountId) {
        const id = key.droidAccountId
        bindingCounts.droidAccountId[id] = (bindingCounts.droidAccountId[id] || 0) + 1
      }

      // Grok 账户
      if (key.grokAccountId) {
        const id = key.grokAccountId
        bindingCounts.grokAccountId[id] = (bindingCounts.grokAccountId[id] || 0) + 1
      }

      // CCR 账户
      if (key.ccrAccountId) {
        const id = key.ccrAccountId
        bindingCounts.ccrAccountId[id] = (bindingCounts.ccrAccountId[id] || 0) + 1
      }
    }

    logger.debug(`Account binding counts calculated from ${apiKeys.length} API keys`)
    return bindingCounts
  }),
)

/**
 * 批量获取指定 Keys 的统计数据和费用
 * POST /admin/api-keys/batch-stats
 *
 * 用于 API Keys 列表页面异步加载统计数据
 */
router.post(
  '/api-keys/batch-stats',
  authenticateAdmin,
  asyncRoute('Failed to calculate batch stats', async (req) => {
    const {
      keyIds, // 必需：API Key ID 数组
      timeRange = 'all', // 时间范围：all, today, 7days, monthly, custom
      startDate, // custom 时必需
      endDate, // custom 时必需
    } = parseObjectBody(req.body, '批量统计')

    // 参数验证
    if (!Array.isArray(keyIds) || keyIds.length === 0) {
      throw badRequest('keyIds 必须为非空数组')
    }

    // 限制单次最多处理 100 个 Key
    if (keyIds.length > 100) {
      throw badRequest('单次最多查询 100 个 API Key')
    }

    // 验证 custom 时间范围的参数
    if (timeRange === 'custom') {
      if (!startDate || !endDate) {
        throw badRequest('自定义时间范围必须提供 startDate 和 endDate')
      }
      const start = new Date(startDate)
      const end = new Date(endDate)
      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        throw badRequest('日期格式无效')
      }
      if (start > end) {
        throw badRequest('开始日期不能晚于结束日期')
      }
      // 限制最大范围为 365 天
      const daysDiff = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1
      if (daysDiff > 365) {
        throw badRequest('日期范围不能超过 365 天')
      }
    }

    logger.info(
      `Batch stats request: ${keyIds.length} keys, timeRange=${timeRange}`,
      timeRange === 'custom' ? `, ${startDate} to ${endDate}` : '',
    )

    const stats = {}

    // DEC_20260906_230856 batch-stats 一次收集 usage key，禁止 100 路并行 SCAN
    const allUsageKeys = await collectUsageKeysForKeyIds(keyIds, timeRange, startDate, endDate)
    const keysByKeyId = new Map(keyIds.map((id) => [id, []]))
    for (const key of allUsageKeys) {
      const usageKeyId = extractUsageKeyId(key)
      const list = keysByKeyId.get(usageKeyId)
      if (list) {
        list.push(key)
      }
    }

    await Promise.all(
      keyIds.map(async (keyId) => {
        try {
          stats[keyId] = await calculateKeyStats(keyId, timeRange, startDate, endDate, keysByKeyId.get(keyId) || [])
        } catch (error) {
          logger.error(`Failed to calculate stats for key ${keyId}:`, error)
          stats[keyId] = {
            requests: 0,
            tokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheCreateTokens: 0,
            cacheReadTokens: 0,
            cost: 0,
            formattedCost: '$0.00',
            dailyCost: 0,
            weeklyOpusCost: 0,
            currentWindowCost: 0,
            currentWindowRequests: 0,
            currentWindowTokens: 0,
            windowRemainingSeconds: null,
            windowStartTime: null,
            windowEndTime: null,
            allTimeCost: 0,
            error: error.message,
          }
        }
      }),
    )

    return stats
  }),
)

const extractUsageKeyId = (key) => {
  const match = key.match(/^usage:([^:]+):model:/)
  return match ? match[1] : null
}

// DEC_20260906_230856 batch-stats 一次收集 usage key 再按本页 id 过滤
const collectUsageKeysForKeyIds = async (keyIds, timeRange, startDate, endDate) => {
  const keyIdSet = new Set(keyIds)
  const client = redis.getClientSafe()
  const tzDate = redis.getDateInTimezone()
  const today = redis.getDateStringInTimezone()
  const filterKeys = (keys) => keys.filter((key) => keyIdSet.has(extractUsageKeyId(key)))

  const fromDailyDates = async (dateStrs) => {
    const collected = []
    for (const dateStr of dateStrs) {
      const members = await client.smembers(RedisKeys.usage.keymodelDailyIndex(dateStr))
      if (members && members.length > 0) {
        for (const member of members) {
          const sep = member.indexOf(':')
          if (sep <= 0) {
            continue
          }
          const keyId = member.slice(0, sep)
          if (!keyIdSet.has(keyId)) {
            continue
          }
          const model = member.slice(sep + 1)
          collected.push(RedisKeys.usage.keyModelDaily(keyId, model, dateStr))
        }
        continue
      }
      const scanned = await redis.scanKeys(`usage:*:model:daily:*:${dateStr}`)
      collected.push(...filterKeys(scanned))
    }
    return collected
  }

  if (timeRange === 'custom' && startDate && endDate) {
    const dates = []
    const start = new Date(startDate)
    const end = new Date(endDate)
    for (let day = new Date(start); day <= end; day.setDate(day.getDate() + 1)) {
      dates.push(redis.getDateStringInTimezone(day))
    }
    return fromDailyDates(dates)
  }
  if (timeRange === 'today') {
    return fromDailyDates([today])
  }
  if (timeRange === '7days') {
    const dates = []
    for (let i = 0; i < 7; i++) {
      const day = new Date(tzDate)
      day.setDate(day.getDate() - i)
      dates.push(redis.getDateStringInTimezone(day))
    }
    return fromDailyDates(dates)
  }
  if (timeRange === 'monthly') {
    const currentMonth = `${tzDate.getUTCFullYear()}-${String(tzDate.getUTCMonth() + 1).padStart(2, '0')}`
    const scanned = await redis.scanKeys(`usage:*:model:monthly:*:${currentMonth}`)
    return filterKeys(scanned)
  }
  const scanned = await redis.scanKeys('usage:*:model:alltime:*')
  return filterKeys(scanned)
}

/**
 * 计算单个 Key 的统计数据
 * @param {string} keyId - API Key ID
 * @param {string} timeRange - 时间范围
 * @param {string} startDate - 开始日期 (custom 模式)
 * @param {string} endDate - 结束日期 (custom 模式)
 * @param {string[]|undefined} preloadedUsageKeys - 已收集的 usage key，传入则不再 SCAN
 * @returns {Object} 统计数据
 */
const calculateKeyStats = async (keyId, timeRange, startDate, endDate, preloadedUsageKeys) => {
  const client = redis.getClientSafe()
  const tzDate = redis.getDateInTimezone()
  const today = redis.getDateStringInTimezone()

  let uniqueKeys
  if (preloadedUsageKeys) {
    uniqueKeys = [...new Set(preloadedUsageKeys)]
  } else {
    const searchPatterns = []

    if (timeRange === 'custom' && startDate && endDate) {
      const start = new Date(startDate)
      const end = new Date(endDate)
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const dateStr = redis.getDateStringInTimezone(d)
        searchPatterns.push(`usage:${keyId}:model:daily:*:${dateStr}`)
      }
    } else if (timeRange === 'today') {
      searchPatterns.push(`usage:${keyId}:model:daily:*:${today}`)
    } else if (timeRange === '7days') {
      for (let i = 0; i < 7; i++) {
        const d = new Date(tzDate)
        d.setDate(d.getDate() - i)
        const dateStr = redis.getDateStringInTimezone(d)
        searchPatterns.push(`usage:${keyId}:model:daily:*:${dateStr}`)
      }
    } else if (timeRange === 'monthly') {
      const currentMonth = `${tzDate.getUTCFullYear()}-${String(tzDate.getUTCMonth() + 1).padStart(2, '0')}`
      searchPatterns.push(`usage:${keyId}:model:monthly:*:${currentMonth}`)
    } else {
      searchPatterns.push(RedisKeys.usage.keyAlltimePattern(keyId))
    }

    const allKeys = []
    for (const pattern of searchPatterns) {
      let cursor = '0'
      do {
        const [newCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
        cursor = newCursor
        allKeys.push(...keys)
      } while (cursor !== '0')
    }
    uniqueKeys = [...new Set(allKeys)]
  }

  // 获取实时限制数据（窗口数据不受时间范围筛选影响，始终获取当前窗口状态）
  let dailyCost = 0
  let weeklyOpusCost = 0 // 字段名沿用 weeklyOpusCost*，语义为"Claude 周费用"
  let currentWindowCost = 0
  let currentWindowRequests = 0 // 当前窗口请求次数
  let currentWindowTokens = 0 // 当前窗口 Token 使用量
  let windowRemainingSeconds = null
  let windowStartTime = null
  let windowEndTime = null
  let allTimeCost = 0

  try {
    // 先获取 API Key 配置，判断是否需要查询限制相关数据
    const apiKey = await redis.getApiKey(keyId)
    const rateLimitWindow = parseInt(apiKey?.rateLimitWindow) || 0
    const dailyCostLimit = parseFloat(apiKey?.dailyCostLimit) || 0
    const weeklyOpusCostLimit = parseFloat(apiKey?.weeklyOpusCostLimit) || 0

    // 只在启用了每日费用限制时查询
    if (dailyCostLimit > 0) {
      dailyCost = await redis.getDailyCost(keyId)
    }

    // 始终查询 allTimeCost（用于展示和限额校验）
    const totalCostKey = RedisKeys.usage.costTotal(keyId)
    allTimeCost = parseFloat((await client.get(totalCostKey)) || '0')

    // 只在启用了 Claude 周费用限制时查询（字段名沿用 weeklyOpusCostLimit）
    if (weeklyOpusCostLimit > 0) {
      const resetDay = parseInt(apiKey?.weeklyResetDay || 1)
      const resetHour = parseInt(apiKey?.weeklyResetHour || 0)
      weeklyOpusCost = await redis.getWeeklyOpusCost(keyId, resetDay, resetHour)
    }

    // 只在启用了窗口限制时查询窗口数据
    if (rateLimitWindow > 0) {
      const requestCountKey = RedisKeys.rateLimit.requests(keyId)
      const tokenCountKey = RedisKeys.rateLimit.tokens(keyId)
      const costCountKey = RedisKeys.rateLimit.cost(keyId)
      const windowStartKey = RedisKeys.rateLimit.windowStart(keyId)

      currentWindowRequests = parseInt((await client.get(requestCountKey)) || '0')
      currentWindowTokens = parseInt((await client.get(tokenCountKey)) || '0')
      currentWindowCost = parseFloat((await client.get(costCountKey)) || '0')

      // 获取窗口开始时间和计算剩余时间
      const windowStart = await client.get(windowStartKey)
      if (windowStart) {
        const now = Date.now()
        windowStartTime = parseInt(windowStart)
        const windowDuration = TTL.rateLimitWindowMs(rateLimitWindow) // 转换为毫秒
        windowEndTime = windowStartTime + windowDuration

        // 如果窗口还有效
        if (now < windowEndTime) {
          windowRemainingSeconds = Math.max(0, Math.floor((windowEndTime - now) / 1000))
        } else {
          // 窗口已过期
          windowRemainingSeconds = 0
          currentWindowRequests = 0
          currentWindowTokens = 0
          currentWindowCost = 0
        }
      }
    }
  } catch (error) {
    logger.warn(`获取实时限制数据失败 (key: ${keyId}):`, error.message)
  }

  // 构建实时限制数据对象（各分支复用）
  const limitData = {
    dailyCost,
    weeklyOpusCost,
    currentWindowCost,
    currentWindowRequests,
    currentWindowTokens,
    windowRemainingSeconds,
    windowStartTime,
    windowEndTime,
    allTimeCost,
  }

  // 如果没有使用数据，返回零值但包含窗口数据
  if (uniqueKeys.length === 0) {
    return {
      requests: 0,
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreateTokens: 0,
      cacheReadTokens: 0,
      cost: 0,
      realCost: 0,
      formattedCost: '$0.00',
      ...limitData,
    }
  }

  // 使用 Pipeline 批量获取数据
  const pipeline = client.pipeline()
  for (const key of uniqueKeys) {
    pipeline.hgetall(key)
  }
  const results = await pipeline.exec()

  // 汇总计算
  const modelStatsMap = new Map()
  let totalRequests = 0

  // alltime key 的模式：usage:{keyId}:model:alltime:{model}
  const alltimeKeyPattern = /usage:.+:model:alltime:(.+)$/
  // 用于去重：先统计月数据，避免与日数据重复
  const dailyKeyPattern = /usage:.+:model:daily:(.+):\d{4}-\d{2}-\d{2}$/
  const monthlyKeyPattern = /usage:.+:model:monthly:(.+):\d{4}-\d{2}$/
  const currentMonth = `${tzDate.getUTCFullYear()}-${String(tzDate.getUTCMonth() + 1).padStart(2, '0')}`
  const isAlltimeQuery = timeRange === 'all'

  for (let i = 0; i < results.length; i++) {
    const [err, data] = results[i]
    if (err || !data || Object.keys(data).length === 0) {
      continue
    }

    const key = uniqueKeys[i]
    let model = null
    let isMonthly = false

    // 提取模型名称
    if (isAlltimeQuery) {
      const alltimeMatch = key.match(alltimeKeyPattern)
      if (alltimeMatch) {
        model = alltimeMatch[1]
      }
    } else {
      const dailyMatch = key.match(dailyKeyPattern)
      const monthlyMatch = key.match(monthlyKeyPattern)

      if (dailyMatch) {
        model = dailyMatch[1]
      } else if (monthlyMatch) {
        model = monthlyMatch[1]
        isMonthly = true
      }
    }

    if (!model) {
      continue
    }

    // 日/月去重逻辑（alltime 不需要去重）
    if (!isAlltimeQuery) {
      // 跳过当前月的月数据（当前月用日数据更精确）
      if (isMonthly && key.includes(`:${currentMonth}`)) {
        continue
      }
      // 跳过非当前月的日数据（非当前月用月数据）
      if (!isMonthly && !key.includes(`:${currentMonth}-`)) {
        continue
      }
    }

    if (!modelStatsMap.has(model)) {
      modelStatsMap.set(model, {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreateTokens: 0,
        cacheReadTokens: 0,
        allTokens: 0,
        ephemeral5mTokens: 0,
        ephemeral1hTokens: 0,
        requests: 0,
        realCostMicro: 0,
        ratedCostMicro: 0,
        costedRequests: 0,
        costedInputTokens: 0,
        costedOutputTokens: 0,
        costedCacheCreateTokens: 0,
        costedCacheReadTokens: 0,
        costedEphemeral5mTokens: 0,
        costedEphemeral1hTokens: 0,
      })
    }

    const stats = modelStatsMap.get(model)
    stats.inputTokens += parseInt(data.totalInputTokens) || parseInt(data.inputTokens) || 0
    stats.outputTokens += parseInt(data.totalOutputTokens) || parseInt(data.outputTokens) || 0
    stats.cacheCreateTokens += parseInt(data.totalCacheCreateTokens) || parseInt(data.cacheCreateTokens) || 0
    stats.cacheReadTokens += parseInt(data.totalCacheReadTokens) || parseInt(data.cacheReadTokens) || 0
    const inputTokenCount = parseInt(data.totalInputTokens) || parseInt(data.inputTokens) || 0
    const outputTokenCount = parseInt(data.totalOutputTokens) || parseInt(data.outputTokens) || 0
    const cacheCreateTokenCount = parseInt(data.totalCacheCreateTokens) || parseInt(data.cacheCreateTokens) || 0
    const cacheReadTokenCount = parseInt(data.totalCacheReadTokens) || parseInt(data.cacheReadTokens) || 0
    const baseTokenCount = inputTokenCount + outputTokenCount + cacheCreateTokenCount + cacheReadTokenCount
    // alltime 的历史键可能带有旧实现写入的部分 allTokens，不能采用；由分项与 thinkingInAllTokens 统一推导。
    const storedAllTokens = isAlltimeQuery ? Number.NaN : parseInt(data.allTokens)
    stats.allTokens += Number.isFinite(storedAllTokens)
      ? storedAllTokens
      : baseTokenCount + (isAlltimeQuery ? parseInt(data.thinkingInAllTokens) || 0 : 0)
    stats.ephemeral5mTokens += parseInt(data.totalEphemeral5mTokens) || parseInt(data.ephemeral5mTokens) || 0
    stats.ephemeral1hTokens += parseInt(data.totalEphemeral1hTokens) || parseInt(data.ephemeral1hTokens) || 0
    stats.requests += parseInt(data.totalRequests) || parseInt(data.requests) || 0
    stats.realCostMicro += parseInt(data.realCostMicro) || 0
    stats.ratedCostMicro += parseInt(data.ratedCostMicro) || 0
    stats.costedRequests += parseInt(data.costedRequests) || 0
    stats.costedInputTokens += parseInt(data.costedInputTokens) || 0
    stats.costedOutputTokens += parseInt(data.costedOutputTokens) || 0
    stats.costedCacheCreateTokens += parseInt(data.costedCacheCreateTokens) || 0
    stats.costedCacheReadTokens += parseInt(data.costedCacheReadTokens) || 0
    stats.costedEphemeral5mTokens += parseInt(data.costedEphemeral5mTokens) || 0
    stats.costedEphemeral1hTokens += parseInt(data.costedEphemeral1hTokens) || 0

    totalRequests += parseInt(data.totalRequests) || parseInt(data.requests) || 0
  }

  // 汇总费用：优先使用已存储的费用，仅对无存储费用的旧数据 fallback 到 token 重算
  let totalRatedCost = 0
  let totalRealCost = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheCreateTokens = 0
  let cacheReadTokens = 0
  let allTokens = 0

  for (const [model, stats] of modelStatsMap) {
    inputTokens += stats.inputTokens
    outputTokens += stats.outputTokens
    cacheCreateTokens += stats.cacheCreateTokens
    cacheReadTokens += stats.cacheReadTokens
    allTokens += stats.allTokens

    const resolved = CostCalculator.resolveModelStatsCost(stats, model)
    totalRatedCost += resolved.rated
    totalRealCost += resolved.real
  }

  return {
    requests: totalRequests,
    tokens: allTokens,
    inputTokens,
    outputTokens,
    cacheCreateTokens,
    cacheReadTokens,
    cost: totalRatedCost,
    realCost: totalRealCost,
    formattedCost: CostCalculator.formatCost(totalRatedCost),
    ...limitData,
  }
}

/**
 * 批量获取指定 Keys 的最后使用账号信息
 * POST /admin/api-keys/batch-last-usage
 *
 * 用于 API Keys 列表页面异步加载最后使用账号数据
 */
router.post(
  '/api-keys/batch-last-usage',
  authenticateAdmin,
  asyncRoute('Failed to get batch last-usage', async (req) => {
    const { keyIds } = parseObjectBody(req.body, '批量最后使用')

    // 参数验证
    if (!Array.isArray(keyIds) || keyIds.length === 0) {
      throw badRequest('keyIds 必须为非空数组')
    }

    // 限制单次最多处理 100 个 Key
    if (keyIds.length > 100) {
      throw badRequest('单次最多查询 100 个 API Key')
    }

    logger.debug(`Batch last-usage request: ${keyIds.length} keys`)

    const client = redis.getClientSafe()
    const lastUsageData = {}
    const accountInfoCache = new Map()

    // 并行获取每个 Key 的最后使用记录
    await Promise.all(
      keyIds.map(async (keyId) => {
        try {
          // 获取最新的使用记录
          const usageRecords = await redis.getUsageRecords(keyId, 1)
          if (!Array.isArray(usageRecords) || usageRecords.length === 0) {
            lastUsageData[keyId] = null
            return
          }

          const lastUsageRecord = usageRecords[0]
          if (!lastUsageRecord || (!lastUsageRecord.accountId && !lastUsageRecord.accountType)) {
            lastUsageData[keyId] = null
            return
          }

          // 解析账号信息
          const resolvedAccount = await apiKeyService._resolveAccountByUsageRecord(
            lastUsageRecord,
            accountInfoCache,
            client,
          )

          if (resolvedAccount) {
            lastUsageData[keyId] = {
              accountId: resolvedAccount.accountId,
              rawAccountId: lastUsageRecord.accountId || resolvedAccount.accountId,
              accountType: resolvedAccount.accountType,
              accountCategory: resolvedAccount.accountCategory,
              accountName: resolvedAccount.accountName,
              recordedAt: lastUsageRecord.timestamp || null,
            }
          } else {
            // 账号已删除
            lastUsageData[keyId] = {
              accountId: null,
              rawAccountId: lastUsageRecord.accountId || null,
              accountType: 'deleted',
              accountCategory: 'deleted',
              accountName: '已删除',
              recordedAt: lastUsageRecord.timestamp || null,
            }
          }
        } catch (error) {
          logger.debug(`获取 API Key ${keyId} 的最后使用记录失败:`, error)
          lastUsageData[keyId] = null
        }
      }),
    )

    return lastUsageData
  }),
)

// 创建新的API Key
router.post(
  '/api-keys',
  authenticateAdmin,
  asyncRoute('Failed to create API key', async (req) => {
    const {
      name,
      description,
      tokenLimit,
      expiresAt,
      claudeAccountId,
      claudeConsoleAccountId,
      geminiAccountId,
      openaiAccountId,
      bedrockAccountId,
      droidAccountId,
      grokAccountId,
      permissions,
      concurrencyLimit,
      rateLimitWindow,
      rateLimitRequests,
      rateLimitCost,
      enableModelRestriction,
      restrictedModels,
      enableClientRestriction,
      allowedClients,
      dailyCostLimit,
      totalCostLimit,
      weeklyOpusCostLimit,
      tags,
      activationDays, // 新增：激活后有效天数
      activationUnit, // 新增：激活时间单位 (hours/days)
      expirationMode, // 新增：过期模式
      icon, // 新增：图标
      serviceRates, // API Key 级别服务倍率
      weeklyResetDay, // 周费用重置日 (1-7)
      weeklyResetHour, // 周费用重置时 (0-23)
      enableOpenAIResponsesCodexAdaptation,
      enableOpenAIResponsesPayloadRules,
      openaiResponsesPayloadRules,
    } = parseObjectBody(req.body, '创建 API Key')
    const { relayRouting } = req.body

    // 输入验证
    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      throw badRequest('API Key 名称不能为空')
    }

    if (name.length > 100) {
      throw badRequest('API Key 名称不能超过 100 个字符')
    }

    if (description && (typeof description !== 'string' || description.length > 500)) {
      throw badRequest('备注说明不能超过 500 个字符')
    }

    if (tokenLimit && (!Number.isInteger(Number(tokenLimit)) || Number(tokenLimit) < 0)) {
      throw badRequest('Token 限制必须为非负整数')
    }

    if (
      concurrencyLimit !== undefined &&
      concurrencyLimit !== null &&
      concurrencyLimit !== '' &&
      (!Number.isInteger(Number(concurrencyLimit)) || Number(concurrencyLimit) < 0)
    ) {
      throw badRequest('并发限制必须为非负整数')
    }

    if (
      rateLimitWindow !== undefined &&
      rateLimitWindow !== null &&
      rateLimitWindow !== '' &&
      (!Number.isInteger(Number(rateLimitWindow)) || Number(rateLimitWindow) < 1)
    ) {
      throw badRequest('限流时间窗口必须为正整数（分钟）')
    }

    if (
      rateLimitRequests !== undefined &&
      rateLimitRequests !== null &&
      rateLimitRequests !== '' &&
      (!Number.isInteger(Number(rateLimitRequests)) || Number(rateLimitRequests) < 1)
    ) {
      throw badRequest('限流请求次数必须为正整数')
    }

    // 验证模型限制字段
    if (enableModelRestriction !== undefined && typeof enableModelRestriction !== 'boolean') {
      throw badRequest('模型限制开关必须为布尔值')
    }

    if (restrictedModels !== undefined && !Array.isArray(restrictedModels)) {
      throw badRequest('受限模型列表必须为数组')
    }

    // 验证客户端限制字段
    if (enableClientRestriction !== undefined && typeof enableClientRestriction !== 'boolean') {
      throw badRequest('客户端限制开关必须为布尔值')
    }

    if (allowedClients !== undefined && !Array.isArray(allowedClients)) {
      throw badRequest('允许的客户端列表必须为数组')
    }

    // 验证标签字段
    if (tags !== undefined && !Array.isArray(tags)) {
      throw badRequest('标签必须为数组')
    }

    if (tags && tags.some((tag) => typeof tag !== 'string' || tag.trim().length === 0)) {
      throw badRequest('标签内容必须为非空字符串')
    }

    if (
      totalCostLimit !== undefined &&
      totalCostLimit !== null &&
      totalCostLimit !== '' &&
      (Number.isNaN(Number(totalCostLimit)) || Number(totalCostLimit) < 0)
    ) {
      throw badRequest('总费用上限必须为非负数')
    }

    // 验证激活相关字段
    if (expirationMode && !['fixed', 'activation'].includes(expirationMode)) {
      throw badRequest('过期模式仅支持 fixed（固定时间）或 activation（首次激活）')
    }

    if (expirationMode === 'activation') {
      // 验证激活时间单位
      if (!activationUnit || !['hours', 'days'].includes(activationUnit)) {
        throw badRequest('激活模式下，有效期单位仅支持 hours（小时）或 days（天）')
      }

      // 验证激活时间数值
      if (!activationDays || !Number.isInteger(Number(activationDays)) || Number(activationDays) < 1) {
        const unitText = activationUnit === 'hours' ? '小时数' : '天数'
        throw badRequest(`激活模式下，有效${unitText}必须为正整数`)
      }
      // 激活模式下不应该设置固定过期时间
      if (expiresAt) {
        throw badRequest('激活模式下不能同时设置固定过期时间')
      }
    }

    // 验证服务权限字段（支持数组格式）
    const permissionsError = validatePermissions(permissions)
    if (permissionsError) {
      throw badRequest(permissionsError)
    }

    // 验证服务倍率
    const serviceRatesError = validateServiceRates(serviceRates)
    if (serviceRatesError) {
      throw badRequest(serviceRatesError)
    }

    if (
      enableOpenAIResponsesCodexAdaptation !== undefined &&
      typeof enableOpenAIResponsesCodexAdaptation !== 'boolean'
    ) {
      throw badRequest('enableOpenAIResponsesCodexAdaptation 必须为布尔值')
    }

    if (enableOpenAIResponsesPayloadRules !== undefined && typeof enableOpenAIResponsesPayloadRules !== 'boolean') {
      throw badRequest('enableOpenAIResponsesPayloadRules 必须为布尔值')
    }

    const payloadRulesValidation = requestBodyRuleService.validateAndNormalizeRules(openaiResponsesPayloadRules)
    if (!payloadRulesValidation.valid) {
      throw badRequest(payloadRulesValidation.error)
    }

    // 验证周费用重置配置
    if (weeklyResetDay !== undefined && weeklyResetDay !== null && weeklyResetDay !== '') {
      const day = Number(weeklyResetDay)
      if (!Number.isInteger(day) || day < 1 || day > 7) {
        throw badRequest('周费用重置日必须为 1（周一）到 7（周日）的整数')
      }
    }
    if (weeklyResetHour !== undefined && weeklyResetHour !== null && weeklyResetHour !== '') {
      const hour = Number(weeklyResetHour)
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
        throw badRequest('周费用重置小时必须为 0 到 23 的整数')
      }
    }

    const newKey = await apiKeyService.generateApiKey({
      relayRouting,
      name,
      description,
      tokenLimit,
      expiresAt,
      claudeAccountId,
      claudeConsoleAccountId,
      geminiAccountId,
      openaiAccountId,
      bedrockAccountId,
      droidAccountId,
      grokAccountId,
      permissions,
      concurrencyLimit,
      rateLimitWindow,
      rateLimitRequests,
      rateLimitCost,
      enableModelRestriction,
      restrictedModels,
      enableClientRestriction,
      allowedClients,
      dailyCostLimit,
      totalCostLimit,
      weeklyOpusCostLimit,
      tags,
      activationDays,
      activationUnit,
      expirationMode,
      icon,
      serviceRates,
      weeklyResetDay:
        weeklyResetDay !== undefined && weeklyResetDay !== null && weeklyResetDay !== '' ? Number(weeklyResetDay) : 1,
      weeklyResetHour:
        weeklyResetHour !== undefined && weeklyResetHour !== null && weeklyResetHour !== ''
          ? Number(weeklyResetHour)
          : 0,
      enableOpenAIResponsesCodexAdaptation:
        enableOpenAIResponsesCodexAdaptation !== undefined ? enableOpenAIResponsesCodexAdaptation : true,
      enableOpenAIResponsesPayloadRules:
        enableOpenAIResponsesPayloadRules !== undefined ? enableOpenAIResponsesPayloadRules : false,
      openaiResponsesPayloadRules: payloadRulesValidation.rules,
    })

    logger.success(`Admin created new API key: ${name}`)
    return newKey
  }),
)

// 批量创建API Keys
router.post(
  '/api-keys/batch',
  authenticateAdmin,
  asyncRoute('Failed to batch create API keys', async (req) => {
    const {
      baseName,
      count,
      description,
      tokenLimit,
      expiresAt,
      claudeAccountId,
      claudeConsoleAccountId,
      geminiAccountId,
      openaiAccountId,
      bedrockAccountId,
      droidAccountId,
      grokAccountId,
      permissions,
      concurrencyLimit,
      rateLimitWindow,
      rateLimitRequests,
      rateLimitCost,
      enableModelRestriction,
      restrictedModels,
      enableClientRestriction,
      allowedClients,
      dailyCostLimit,
      totalCostLimit,
      weeklyOpusCostLimit,
      tags,
      activationDays,
      activationUnit,
      expirationMode,
      icon,
      serviceRates,
    } = parseObjectBody(req.body, '批量创建 API Key')
    const { relayRouting } = req.body

    // 输入验证
    if (!baseName || typeof baseName !== 'string' || baseName.trim().length === 0) {
      throw badRequest('基础名称不能为空')
    }

    if (!count || !Number.isInteger(count) || count < 2 || count > 500) {
      throw badRequest('批量创建数量必须为 2 到 500 之间的整数')
    }

    if (baseName.length > 90) {
      throw badRequest('基础名称不能超过 90 个字符（需预留编号长度）')
    }

    // 验证服务权限字段（支持数组格式）
    const batchPermissionsError = validatePermissions(permissions)
    if (batchPermissionsError) {
      throw badRequest(batchPermissionsError)
    }

    // 验证服务倍率
    const batchServiceRatesError = validateServiceRates(serviceRates)
    if (batchServiceRatesError) {
      throw badRequest(batchServiceRatesError)
    }

    // 生成批量API Keys
    const createdKeys = []
    const errors = []

    for (let i = 1; i <= count; i++) {
      try {
        const name = `${baseName}_${i}`
        const newKey = await apiKeyService.generateApiKey({
          relayRouting,
          name,
          description,
          tokenLimit,
          expiresAt,
          claudeAccountId,
          claudeConsoleAccountId,
          geminiAccountId,
          openaiAccountId,
          bedrockAccountId,
          droidAccountId,
          grokAccountId,
          permissions,
          concurrencyLimit,
          rateLimitWindow,
          rateLimitRequests,
          rateLimitCost,
          enableModelRestriction,
          restrictedModels,
          enableClientRestriction,
          allowedClients,
          dailyCostLimit,
          totalCostLimit,
          weeklyOpusCostLimit,
          tags,
          activationDays,
          activationUnit,
          expirationMode,
          icon,
          serviceRates,
        })

        // 保留原始 API Key 供返回
        createdKeys.push({
          ...newKey,
          apiKey: newKey.apiKey,
        })
      } catch (error) {
        errors.push({
          index: i,
          name: `${baseName}_${i}`,
          error: error.message,
        })
      }
    }

    // 如果有部分失败，返回部分成功的结果
    if (errors.length > 0 && createdKeys.length === 0) {
      throw badRequest('所有 API Key 均创建失败', { data: { errors } })
    }

    // 返回创建的keys（包含完整的apiKey）
    return ok(createdKeys)
  }),
)

// 批量编辑API Keys
router.put(
  '/api-keys/batch',
  authenticateAdmin,
  asyncRoute('Failed to batch edit API keys', async (req) => {
    const { keyIds, updates } = parseObjectBody(req.body, '批量编辑 API Key')

    if (!keyIds || !Array.isArray(keyIds) || keyIds.length === 0) {
      throw badRequest('keyIds 必须为非空数组')
    }

    if (!updates || typeof updates !== 'object') {
      throw badRequest('updates 必须为对象')
    }

    // 验证服务权限字段（支持数组格式）
    if (updates.permissions !== undefined) {
      const updatePermissionsError = validatePermissions(updates.permissions)
      if (updatePermissionsError) {
        throw badRequest(updatePermissionsError)
      }
    }

    // 验证服务倍率
    if (updates.serviceRates !== undefined) {
      const updateServiceRatesError = validateServiceRates(updates.serviceRates)
      if (updateServiceRatesError) {
        throw badRequest(updateServiceRatesError)
      }
    }

    // 验证操作备注
    let trimmedReason = ''
    if (updates.reason !== undefined && updates.reason !== null) {
      if (typeof updates.reason !== 'string') {
        throw badRequest('操作备注必须为字符串')
      }
      trimmedReason = updates.reason.trim()
      if (trimmedReason.length > 200) {
        throw badRequest('操作备注不能超过 200 个字符')
      }
    }
    const historyMeta = trimmedReason ? { reason: trimmedReason } : null

    // 验证相对增减总额度
    const hasCostDelta =
      updates.totalCostLimitDelta !== undefined &&
      updates.totalCostLimitDelta !== null &&
      updates.totalCostLimitDelta !== ''
    let costDelta = 0
    if (hasCostDelta) {
      if (updates.totalCostLimit !== undefined && updates.totalCostLimit !== null && updates.totalCostLimit !== '') {
        throw badRequest('不能同时设置固定总额度和相对增减额度')
      }
      costDelta = Number(updates.totalCostLimitDelta)
      if (!Number.isFinite(costDelta) || costDelta === 0) {
        throw badRequest('相对增减额度必须为非零数字')
      }
    }

    // 验证批量延长有效期
    const hasExtend = updates.extendAmount !== undefined && updates.extendAmount !== null && updates.extendAmount !== ''
    let extendAmountNum = 0
    let resolvedExtendUnit = 'days'
    if (hasExtend) {
      extendAmountNum = Number(updates.extendAmount)
      if (!Number.isFinite(extendAmountNum) || extendAmountNum <= 0) {
        throw badRequest('延长有效期数量必须为大于 0 的数字')
      }
      resolvedExtendUnit = updates.extendUnit ?? 'days'
      if (!['hours', 'days', 'months'].includes(resolvedExtendUnit)) {
        throw badRequest('延长有效期单位仅支持 hours、days 或 months')
      }
    }

    const operator = req.admin?.username || 'admin'

    logger.info(`Admin batch editing ${keyIds.length} API keys with updates: ${JSON.stringify(updates)}`)
    logger.debug(`Batch edit keyIds received: ${JSON.stringify(keyIds)}`)

    const results = {
      successCount: 0,
      failedCount: 0,
      errors: [],
    }

    // 处理每个API Key
    for (const keyId of keyIds) {
      try {
        // 获取当前API Key信息
        const currentKey = await redis.getApiKey(keyId)
        if (!currentKey || Object.keys(currentKey).length === 0) {
          results.failedCount++
          results.errors.push(`API key ${keyId} not found`)
          continue
        }
        if (isApiKeyDeleted(currentKey)) {
          results.failedCount++
          results.errors.push(`${currentKey.name || keyId}: 已删除的 API Key 无法编辑，请先恢复`)
          continue
        }
        if (hasCostDelta && currentKey.billingMode === 'prepaid') {
          results.failedCount++
          results.errors.push(`${currentKey.name || keyId}: 预付费模式 Key 不支持批量相对增减总额度`)
          continue
        }
        if (hasCostDelta && (parseFloat(currentKey.totalCostLimit || 0) || 0) <= 0) {
          results.failedCount++
          results.errors.push(
            `${currentKey.name || keyId}: 总额度为无限制的 Key 不支持批量相对增减总额度（已跳过，避免改为有限额）`,
          )
          continue
        }

        // 构建最终更新数据
        const finalUpdates = {}

        // 处理普通字段
        if (updates.name) {
          finalUpdates.name = updates.name
        }
        if (updates.tokenLimit !== undefined) {
          finalUpdates.tokenLimit = updates.tokenLimit
        }
        if (updates.rateLimitCost !== undefined) {
          finalUpdates.rateLimitCost = updates.rateLimitCost
        }
        if (updates.concurrencyLimit !== undefined) {
          finalUpdates.concurrencyLimit = updates.concurrencyLimit
        }
        if (updates.rateLimitWindow !== undefined) {
          finalUpdates.rateLimitWindow = updates.rateLimitWindow
        }
        if (updates.rateLimitRequests !== undefined) {
          finalUpdates.rateLimitRequests = updates.rateLimitRequests
        }
        if (updates.dailyCostLimit !== undefined) {
          finalUpdates.dailyCostLimit = updates.dailyCostLimit
        }
        if (updates.totalCostLimit !== undefined && !hasCostDelta) {
          finalUpdates.totalCostLimit = updates.totalCostLimit
        }
        if (updates.weeklyOpusCostLimit !== undefined) {
          finalUpdates.weeklyOpusCostLimit = updates.weeklyOpusCostLimit
        }
        if (updates.permissions !== undefined) {
          finalUpdates.permissions = updates.permissions
        }
        if (updates.isActive !== undefined) {
          finalUpdates.isActive = updates.isActive
        }
        if (updates.monthlyLimit !== undefined) {
          finalUpdates.monthlyLimit = updates.monthlyLimit
        }
        if (updates.priority !== undefined) {
          finalUpdates.priority = updates.priority
        }
        if (updates.enabled !== undefined) {
          finalUpdates.enabled = updates.enabled
        }
        if (updates.serviceRates !== undefined) {
          finalUpdates.serviceRates = updates.serviceRates
        }
        if (updates.relayRouting !== undefined) {
          finalUpdates.relayRouting = updates.relayRouting
        }
        if (updates.weeklyResetDay !== undefined) {
          const day = Number(updates.weeklyResetDay)
          if (Number.isInteger(day) && day >= 1 && day <= 7) {
            finalUpdates.weeklyResetDay = day
          }
        }
        if (updates.weeklyResetHour !== undefined) {
          const hour = Number(updates.weeklyResetHour)
          if (Number.isInteger(hour) && hour >= 0 && hour <= 23) {
            finalUpdates.weeklyResetHour = hour
          }
        }

        // 处理账户绑定
        if (updates.claudeAccountId !== undefined) {
          finalUpdates.claudeAccountId = updates.claudeAccountId
        }
        if (updates.claudeConsoleAccountId !== undefined) {
          finalUpdates.claudeConsoleAccountId = updates.claudeConsoleAccountId
        }
        if (updates.geminiAccountId !== undefined) {
          finalUpdates.geminiAccountId = updates.geminiAccountId
        }
        if (updates.openaiAccountId !== undefined) {
          finalUpdates.openaiAccountId = updates.openaiAccountId
        }
        if (updates.bedrockAccountId !== undefined) {
          finalUpdates.bedrockAccountId = updates.bedrockAccountId
        }
        if (updates.droidAccountId !== undefined) {
          finalUpdates.droidAccountId = updates.droidAccountId || ''
        }
        if (updates.grokAccountId !== undefined) {
          finalUpdates.grokAccountId = updates.grokAccountId || ''
        }

        // 处理标签操作
        if (updates.tags !== undefined) {
          if (updates.tagOperation) {
            const currentTags = currentKey.tags ? JSON.parse(currentKey.tags) : []
            const operationTags = updates.tags

            switch (updates.tagOperation) {
              case 'replace': {
                finalUpdates.tags = operationTags
                break
              }
              case 'add': {
                const newTags = [...currentTags]
                operationTags.forEach((tag) => {
                  if (!newTags.includes(tag)) {
                    newTags.push(tag)
                  }
                })
                finalUpdates.tags = newTags
                break
              }
              case 'remove': {
                finalUpdates.tags = currentTags.filter((tag) => !operationTags.includes(tag))
                break
              }
            }
          } else {
            // 如果没有指定操作类型，默认为替换
            finalUpdates.tags = updates.tags
          }
        }

        // 执行普通字段更新
        if (Object.keys(finalUpdates).length > 0 || (!hasCostDelta && !hasExtend)) {
          await apiKeyService.updateApiKey(keyId, finalUpdates, {
            operator,
            operatorType: 'admin',
            source: 'batch_edit',
            meta: historyMeta,
          })
        }

        // 执行相对增减总额度（后付费）
        if (hasCostDelta) {
          if (costDelta > 0) {
            await apiKeyService.addTotalCostLimit(keyId, costDelta, {
              recordHistory: true,
              source: 'batch_edit',
              operator,
              operatorType: 'admin',
              meta: historyMeta,
              rejectUnlimited: true,
            })
          } else {
            await apiKeyService.deductTotalCostLimit(keyId, Math.abs(costDelta), {
              recordHistory: true,
              source: 'batch_edit',
              operator,
              operatorType: 'admin',
              meta: historyMeta,
              rejectDeleted: true,
              rejectUnlimited: true,
              rejectZeroDeduct: true,
            })
          }
        }

        // 执行批量延长有效期
        if (hasExtend) {
          await apiKeyService.extendExpiry(keyId, extendAmountNum, resolvedExtendUnit, {
            recordHistory: true,
            activateIfUnactivated: true,
            restoreActiveOnExtend: false,
            operator,
            operatorType: 'admin',
            source: 'batch_edit',
            meta: historyMeta,
          })
        }

        // 重置配置变更后触发单 Key 回填
        if (finalUpdates.weeklyResetDay !== undefined || finalUpdates.weeklyResetHour !== undefined) {
          setImmediate(async () => {
            try {
              await weeklyInitService.backfillSingleKey(keyId)
            } catch (err) {
              logger.error(`批量编辑回填单 Key 周费用失败 (${keyId})：`, err)
            }
          })
        }

        results.successCount++
        logger.success(`Batch edit: API key ${keyId} updated successfully`)
      } catch (error) {
        results.failedCount++
        results.errors.push(`Failed to update key ${keyId}: ${error.message}`)
        logger.error(`Batch edit failed for key ${keyId}:`, error)
      }
    }

    // 记录批量编辑结果
    if (results.successCount > 0) {
      logger.success(`Batch edit completed: ${results.successCount} successful, ${results.failedCount} failed`)
    } else {
      logger.warn(`Batch edit completed with no successful updates: ${results.failedCount} failed`)
    }

    return ok(results, `批量编辑完成`)
  }),
)

// 更新API Key
router.put(
  '/api-keys/:keyId',
  authenticateAdmin,
  asyncRoute('Failed to update API key', async (req) => {
    try {
      const { keyId } = req.params
      const relayRouting = req.body?.relayRouting
      const {
        name, // 添加名称字段
        description, // 备注说明
        tokenLimit,
        concurrencyLimit,
        rateLimitWindow,
        rateLimitRequests,
        rateLimitCost,
        isActive,
        claudeAccountId,
        claudeConsoleAccountId,
        geminiAccountId,
        openaiAccountId,
        bedrockAccountId,
        droidAccountId,
        grokAccountId,
        permissions,
        enableModelRestriction,
        restrictedModels,
        enableClientRestriction,
        allowedClients,
        expiresAt,
        dailyCostLimit,
        totalCostLimit,
        weeklyOpusCostLimit,
        tags,
        ownerId, // 新增：所有者ID字段
        serviceRates, // API Key 级别服务倍率
        weeklyResetDay, // 周费用重置日 (1-7)
        weeklyResetHour, // 周费用重置时 (0-23)
        enableOpenAIResponsesCodexAdaptation,
        enableOpenAIResponsesPayloadRules,
        openaiResponsesPayloadRules,
      } = parseObjectBody(req.body, '更新 API Key')

      // 只允许更新指定字段
      const updates = {}

      // 处理名称字段
      if (name !== undefined && name !== null && name !== '') {
        const trimmedName = name.toString().trim()
        if (trimmedName.length === 0) {
          throw badRequest('API Key 名称不能为空')
        }
        if (trimmedName.length > 100) {
          throw badRequest('API Key 名称不能超过 100 个字符')
        }
        updates.name = trimmedName
      }

      // 处理备注说明字段（支持传空字符串清空）
      if (description !== undefined) {
        if (description === null) {
          updates.description = ''
        } else {
          if (typeof description !== 'string') {
            throw badRequest('备注说明必须为字符串')
          }
          const trimmedDescription = description.trim()
          if (trimmedDescription.length > 500) {
            throw badRequest('备注说明不能超过 500 个字符')
          }
          updates.description = trimmedDescription
        }
      }

      if (tokenLimit !== undefined && tokenLimit !== null && tokenLimit !== '') {
        if (!Number.isInteger(Number(tokenLimit)) || Number(tokenLimit) < 0) {
          throw badRequest('Token 限制必须为非负整数')
        }
        updates.tokenLimit = Number(tokenLimit)
      }

      if (concurrencyLimit !== undefined && concurrencyLimit !== null && concurrencyLimit !== '') {
        if (!Number.isInteger(Number(concurrencyLimit)) || Number(concurrencyLimit) < 0) {
          throw badRequest('并发限制必须为非负整数')
        }
        updates.concurrencyLimit = Number(concurrencyLimit)
      }

      if (rateLimitWindow !== undefined && rateLimitWindow !== null && rateLimitWindow !== '') {
        if (!Number.isInteger(Number(rateLimitWindow)) || Number(rateLimitWindow) < 0) {
          throw badRequest('限流时间窗口必须为非负整数（分钟）')
        }
        updates.rateLimitWindow = Number(rateLimitWindow)
      }

      if (rateLimitRequests !== undefined && rateLimitRequests !== null && rateLimitRequests !== '') {
        if (!Number.isInteger(Number(rateLimitRequests)) || Number(rateLimitRequests) < 0) {
          throw badRequest('限流请求次数必须为非负整数')
        }
        updates.rateLimitRequests = Number(rateLimitRequests)
      }

      if (rateLimitCost !== undefined && rateLimitCost !== null && rateLimitCost !== '') {
        const cost = Number(rateLimitCost)
        if (isNaN(cost) || cost < 0) {
          throw badRequest('限流费用上限必须为非负数')
        }
        updates.rateLimitCost = cost
      }

      if (claudeAccountId !== undefined) {
        // 空字符串表示解绑，null或空字符串都设置为空字符串
        updates.claudeAccountId = claudeAccountId || ''
      }

      if (claudeConsoleAccountId !== undefined) {
        // 空字符串表示解绑，null或空字符串都设置为空字符串
        updates.claudeConsoleAccountId = claudeConsoleAccountId || ''
      }

      if (geminiAccountId !== undefined) {
        // 空字符串表示解绑，null或空字符串都设置为空字符串
        updates.geminiAccountId = geminiAccountId || ''
      }

      if (openaiAccountId !== undefined) {
        // 空字符串表示解绑，null或空字符串都设置为空字符串
        updates.openaiAccountId = openaiAccountId || ''
      }

      if (bedrockAccountId !== undefined) {
        // 空字符串表示解绑，null或空字符串都设置为空字符串
        updates.bedrockAccountId = bedrockAccountId || ''
      }

      if (droidAccountId !== undefined) {
        // 空字符串表示解绑，null或空字符串都设置为空字符串
        updates.droidAccountId = droidAccountId || ''
      }

      if (grokAccountId !== undefined) {
        updates.grokAccountId = grokAccountId || ''
      }
      if (relayRouting !== undefined) {
        updates.relayRouting = relayRouting
      }

      if (permissions !== undefined) {
        // 验证服务权限字段（支持数组格式）
        const singlePermissionsError = validatePermissions(permissions)
        if (singlePermissionsError) {
          throw badRequest(singlePermissionsError)
        }
        updates.permissions = permissions
      }

      // 处理模型限制字段
      if (enableModelRestriction !== undefined) {
        if (typeof enableModelRestriction !== 'boolean') {
          throw badRequest('模型限制开关必须为布尔值')
        }
        updates.enableModelRestriction = enableModelRestriction
      }

      if (restrictedModels !== undefined) {
        if (!Array.isArray(restrictedModels)) {
          throw badRequest('受限模型列表必须为数组')
        }
        updates.restrictedModels = restrictedModels
      }

      // 处理客户端限制字段
      if (enableClientRestriction !== undefined) {
        if (typeof enableClientRestriction !== 'boolean') {
          throw badRequest('客户端限制开关必须为布尔值')
        }
        updates.enableClientRestriction = enableClientRestriction
      }

      if (allowedClients !== undefined) {
        if (!Array.isArray(allowedClients)) {
          throw badRequest('允许的客户端列表必须为数组')
        }
        updates.allowedClients = allowedClients
      }

      // 处理过期时间字段（与手动禁用解耦：仅更新 expiresAt，不隐式改写 isActive）
      if (expiresAt !== undefined) {
        if (expiresAt === null) {
          // null 表示永不过期
          updates.expiresAt = null
        } else {
          // 验证日期格式
          const expireDate = new Date(expiresAt)
          if (isNaN(expireDate.getTime())) {
            throw badRequest('过期时间格式无效')
          }
          updates.expiresAt = expireDate.toISOString()
        }
      }

      // 处理每日费用限制
      if (dailyCostLimit !== undefined && dailyCostLimit !== null && dailyCostLimit !== '') {
        const costLimit = Number(dailyCostLimit)
        if (isNaN(costLimit) || costLimit < 0) {
          throw badRequest('每日费用上限必须为非负数')
        }
        updates.dailyCostLimit = costLimit
      }

      if (totalCostLimit !== undefined && totalCostLimit !== null && totalCostLimit !== '') {
        const costLimit = Number(totalCostLimit)
        if (isNaN(costLimit) || costLimit < 0) {
          throw badRequest('总费用上限必须为非负数')
        }
        updates.totalCostLimit = costLimit
      }

      // 处理 Opus 周费用限制
      if (weeklyOpusCostLimit !== undefined && weeklyOpusCostLimit !== null && weeklyOpusCostLimit !== '') {
        const costLimit = Number(weeklyOpusCostLimit)
        // 明确验证非负数（0 表示禁用，负数无意义）
        if (isNaN(costLimit) || costLimit < 0) {
          throw badRequest('Opus 周费用上限必须为非负数')
        }
        updates.weeklyOpusCostLimit = costLimit
      }

      // 处理标签
      if (tags !== undefined) {
        if (!Array.isArray(tags)) {
          throw badRequest('标签必须为数组')
        }
        if (tags.some((tag) => typeof tag !== 'string' || tag.trim().length === 0)) {
          throw badRequest('标签内容必须为非空字符串')
        }
        updates.tags = tags
      }

      // 处理服务倍率
      if (serviceRates !== undefined) {
        const singleServiceRatesError = validateServiceRates(serviceRates)
        if (singleServiceRatesError) {
          throw badRequest(singleServiceRatesError)
        }
        updates.serviceRates = serviceRates
      }

      if (enableOpenAIResponsesCodexAdaptation !== undefined) {
        if (typeof enableOpenAIResponsesCodexAdaptation !== 'boolean') {
          throw badRequest('enableOpenAIResponsesCodexAdaptation 必须为布尔值')
        }
        updates.enableOpenAIResponsesCodexAdaptation = enableOpenAIResponsesCodexAdaptation
      }

      if (enableOpenAIResponsesPayloadRules !== undefined) {
        if (typeof enableOpenAIResponsesPayloadRules !== 'boolean') {
          throw badRequest('enableOpenAIResponsesPayloadRules 必须为布尔值')
        }
        updates.enableOpenAIResponsesPayloadRules = enableOpenAIResponsesPayloadRules
      }

      if (openaiResponsesPayloadRules !== undefined) {
        const payloadRulesValidation = requestBodyRuleService.validateAndNormalizeRules(openaiResponsesPayloadRules)
        if (!payloadRulesValidation.valid) {
          throw badRequest(payloadRulesValidation.error)
        }
        updates.openaiResponsesPayloadRules = payloadRulesValidation.rules
      }

      // 处理周费用重置配置
      let resetConfigChanged = false
      if (weeklyResetDay !== undefined && weeklyResetDay !== null && weeklyResetDay !== '') {
        const day = Number(weeklyResetDay)
        if (!Number.isInteger(day) || day < 1 || day > 7) {
          throw badRequest('周费用重置日必须为 1（周一）到 7（周日）的整数')
        }
        updates.weeklyResetDay = day
        resetConfigChanged = true
      }
      if (weeklyResetHour !== undefined && weeklyResetHour !== null && weeklyResetHour !== '') {
        const hour = Number(weeklyResetHour)
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
          throw badRequest('周费用重置小时必须为 0 到 23 的整数')
        }
        updates.weeklyResetHour = hour
        resetConfigChanged = true
      }

      // 处理活跃/禁用状态状态, 放在过期处理后，以确保后续增加禁用key功能
      if (isActive !== undefined) {
        if (typeof isActive !== 'boolean') {
          throw badRequest('isActive 必须为布尔值')
        }
        updates.isActive = isActive
      }

      // 处理所有者变更
      if (ownerId !== undefined) {
        if (ownerId === 'admin') {
          // 分配给Admin
          updates.userId = ''
          updates.userUsername = ''
          updates.createdBy = 'admin'
        } else if (ownerId) {
          // 分配给用户
          try {
            const user = await userService.getUserById(ownerId, false)
            if (!user) {
              throw badRequest('归属用户不存在')
            }
            if (!user.isActive) {
              throw badRequest('不能将 API Key 分配给已禁用的用户')
            }

            // 设置新的所有者信息
            updates.userId = ownerId
            updates.userUsername = user.username
            updates.createdBy = user.username

            // 管理员重新分配时，不检查用户的API Key数量限制
            logger.info(`Admin reassigning API key ${keyId} to user ${user.username}`)
          } catch (error) {
            if (error instanceof HttpError) {
              throw error
            }
            logger.error('Error fetching user for owner reassignment:', error)
            throw badRequest('归属用户 ID 无效')
          }
        } else {
          // 清空所有者（分配给Admin）
          updates.userId = ''
          updates.userUsername = ''
          updates.createdBy = 'admin'
        }
      }

      await apiKeyService.updateApiKey(keyId, updates, {
        operator: req.admin?.username || 'admin',
        operatorType: 'admin',
        source: 'edit_key',
        // 仅请求体显式带 isActive 时记禁用/激活流水；改过期时间顺带写 isActive 不记，避免污染
        recordIsActiveHistory: isActive !== undefined,
        recordExpiryHistory: expiresAt !== undefined,
      })

      // 重置配置变更后触发单 Key 回填
      if (resetConfigChanged) {
        setImmediate(async () => {
          try {
            await weeklyInitService.backfillSingleKey(keyId)
          } catch (err) {
            logger.error(`回填单 Key 周费用失败 (${keyId})：`, err)
          }
        })
      }

      logger.success(`Admin updated API key: ${keyId}`)
      return ok(undefined, 'API key updated successfully')
    } catch (error) {
      if (error.message === 'Cannot update a deleted API key; restore it first') {
        throw conflict('该 API Key 已删除，请先恢复后再编辑')
      }
      throw error
    }
  }),
)

// 修改API Key过期时间（包括手动激活功能）
router.patch(
  '/api-keys/:keyId/expiration',
  authenticateAdmin,
  asyncRoute('Failed to update API key expiration', async (req) => {
    try {
      const { keyId } = req.params
      const { expiresAt, activateNow, enableKey } = parseObjectBody(req.body, '更新 API Key 过期')

      if (enableKey !== undefined && typeof enableKey !== 'boolean') {
        throw badRequest('enableKey 必须为布尔值')
      }

      // 获取当前API Key信息
      const keyData = await redis.getApiKey(keyId)
      if (!keyData || Object.keys(keyData).length === 0) {
        throw notFound('API Key 不存在')
      }

      const updates = {}

      // 如果是激活操作（用于未激活的key）
      if (activateNow === true) {
        if (keyData.expirationMode !== 'activation' || keyData.isActivated === 'true' || keyData.expiresAt) {
          throw badRequest('该 API Key 已激活，或不属于首次激活模式')
        }
        const result = await apiKeyService.activatePendingApiKey(keyId, {
          admin: true,
          enableKey: enableKey === true,
          operator: req.admin?.username || 'admin',
        })
        logger.success(`API key manually activated by admin: ${keyId} (${keyData.name})`)
        return ok({ updates: result.updates }, 'API key expiration updated successfully')
      }

      // 如果提供了新的过期时间（但不是激活操作）
      if (expiresAt !== undefined && activateNow !== true) {
        // 验证过期时间格式
        if (expiresAt && isNaN(Date.parse(expiresAt))) {
          throw badRequest('过期时间格式无效')
        }

        // 如果设置了过期时间，确保key是激活状态（不改写手动禁用状态 isActive）
        if (expiresAt) {
          const expireDate = new Date(expiresAt)
          updates.expiresAt = expireDate.toISOString()
          // 如果之前是未激活状态，现在激活它
          if (keyData.isActivated !== 'true') {
            updates.isActivated = 'true'
            updates.activatedAt = new Date().toISOString()
          }
        } else {
          // 清除过期时间（永不过期）
          updates.expiresAt = ''
        }
      }

      // 仅当管理员显式要求恢复启用时，才解除手动禁用状态
      if (enableKey === true) {
        updates.isActive = true
      }

      if (Object.keys(updates).length === 0) {
        throw badRequest('未提供有效的更新字段')
      }

      // 更新API Key
      await apiKeyService.updateApiKey(keyId, updates, {
        operator: req.admin?.username || 'admin',
        operatorType: 'admin',
        source: 'expiration',
        // 仅显式要求解除禁用时记启用流水；单纯改过期时间不触碰 isActive
        recordIsActiveHistory: enableKey === true,
        recordExpiryHistory: expiresAt !== undefined,
      })

      // 更新成功后再记审计日志（区分手动激活 / 仅改过期时间）——失败时不会留下假成功记录
      if (activateNow === true) {
        logger.success(
          `API key manually activated by admin: ${keyId} (${keyData.name}), expires at ${updates.expiresAt}`,
        )
      } else {
        logger.success(`Updated API key expiration: ${keyId} (${keyData.name})`)
      }
      return ok({ updates }, 'API key expiration updated successfully')
    } catch (error) {
      if (error.message === 'Cannot update a deleted API key; restore it first') {
        throw conflict('该 API Key 已删除，请先恢复后再编辑')
      }
      throw error
    }
  }),
)

// 快捷调整 API Key：增减总额度上限 / 预付费手工调账 / 延长有效期（合并操作）
router.post(
  '/api-keys/:keyId/quick-adjust',
  authenticateAdmin,
  asyncRoute('Failed to quick-adjust API key', async (req) => {
    try {
      const { keyId } = req.params
      const { addCostLimit, adjustBalance, extendAmount, extendUnit, enableKey, reason, requestId } = parseObjectBody(
        req.body,
        '快捷调整 API Key',
      )
      const headerIdempotencyKey =
        typeof req.get === 'function' ? req.get('Idempotency-Key') : req.headers?.['idempotency-key']
      const resolvedRequestId =
        requestId !== undefined && requestId !== null && requestId !== '' ? requestId : headerIdempotencyKey
      if (enableKey !== undefined && typeof enableKey !== 'boolean') {
        throw badRequest('enableKey 必须为布尔值')
      }
      let trimmedReason = ''
      if (reason !== undefined && reason !== null) {
        if (typeof reason !== 'string') {
          throw badRequest('操作备注必须为字符串')
        }
        trimmedReason = reason.trim()
        if (trimmedReason.length > 200) {
          throw badRequest('操作备注不能超过 200 个字符')
        }
      }
      const historyMeta = trimmedReason ? { reason: trimmedReason } : null
      const operator = req.admin?.username || 'admin'
      const historyOptions = {
        recordHistory: true,
        source: 'quick_adjust',
        // 延长有效期默认不解除手动禁用；仅显式传 enableKey=true 时恢复启用
        activateIfUnactivated: true,
        restoreActiveOnExtend: enableKey === true,
        operator,
        operatorType: 'admin',
        meta: historyMeta,
      }

      const keyData = await redis.getApiKey(keyId)
      if (!keyData || Object.keys(keyData).length === 0) {
        throw notFound('API Key 不存在')
      }
      if (isApiKeyDeleted(keyData)) {
        throw conflict('该 API Key 已删除，请先恢复后再编辑')
      }

      // 至少要有一项调整
      const wantAddCost = addCostLimit !== undefined && addCostLimit !== null && addCostLimit !== ''
      const wantAdjustBalance = adjustBalance !== undefined && adjustBalance !== null && adjustBalance !== ''
      const wantExtend = extendAmount !== undefined && extendAmount !== null && extendAmount !== ''
      if (!wantAddCost && !wantAdjustBalance && !wantExtend) {
        throw badRequest('请至少提供调整额度、调整余额或延长有效期其中一项')
      }

      const result = {}

      // DEC_20261205_163300 预付费支持管理员手工加减余额（必填原因、扣减下限 0），暂不允许切回后付费
      if (wantAdjustBalance) {
        if (keyData.billingMode !== 'prepaid') {
          throw badRequest('该 API Key 为后付费模式，请通过调整额度上限进行修改')
        }
        const amount = Number(adjustBalance)
        if (!Number.isFinite(amount) || amount === 0) {
          throw badRequest('调账金额必须为非零数字')
        }
        if (!trimmedReason) {
          throw badRequest('预付费手工调账必须填写原因（1~200 字）')
        }
        const r = await apiKeyService.adjustPrepaidBalance(keyId, amount, {
          operator,
          operatorType: 'admin',
          reason: trimmedReason,
          source: 'quick_adjust',
          requestId: resolvedRequestId,
        })
        result.newBalance = r.newBalance
        result.actualAmount = r.actualAmount
        result.alreadyApplied = r.alreadyApplied === true
        result.requestId = r.requestId
        if (r.actualDeducted !== undefined) {
          result.actualDeducted = r.actualDeducted
        }
      }

      // 后付费增减总额度上限（正数增加，负数扣减）
      if (wantAddCost) {
        const amount = Number(addCostLimit)
        if (!Number.isFinite(amount) || amount === 0) {
          throw badRequest('调整额度必须为非零数字')
        }
        if (keyData.billingMode === 'prepaid') {
          throw badRequest('该 API Key 为预付费模式，请通过预付费手工调账（adjustBalance）调整余额并填写原因')
        }
        if (amount > 0) {
          const r = await apiKeyService.addTotalCostLimit(keyId, amount, historyOptions)
          result.newTotalCostLimit = r.newTotalCostLimit
        } else {
          const r = await apiKeyService.deductTotalCostLimit(keyId, Math.abs(amount), {
            ...historyOptions,
            rejectDeleted: true,
            rejectUnlimited: true,
            rejectZeroDeduct: true,
          })
          result.newTotalCostLimit = r.newTotalCostLimit
          result.actualDeducted = r.actualDeducted
        }
      }

      // 延长有效期
      if (wantExtend) {
        const amount = parseFloat(extendAmount)
        if (isNaN(amount) || amount <= 0) {
          throw badRequest('延长时长必须是大于 0 的数字')
        }
        const unit = ['days', 'hours', 'months'].includes(extendUnit) ? extendUnit : 'days'
        const r = await apiKeyService.extendExpiry(keyId, amount, unit, historyOptions)
        result.newExpiresAt = r.newExpiresAt
        result.isActive = r.isActive
        result.isActivated = r.isActivated
        result.activatedAt = r.activatedAt
      } else if (enableKey === true && keyData.isActive !== 'true') {
        await apiKeyService.updateApiKey(
          keyId,
          { isActive: true },
          { operator, operatorType: 'admin', source: 'quick_adjust', recordIsActiveHistory: true, meta: historyMeta },
        )
        result.isActive = true
      }

      logger.success(`Quick-adjusted API key: ${keyId} (${keyData.name}) by ${operator}`)
      return ok({ ...result }, '快捷调整成功')
    } catch (error) {
      if (error.message === 'Cannot update a deleted API key; restore it first') {
        throw conflict('该 API Key 已删除，请先恢复后再编辑')
      }
      throw error
    }
  }),
)

// 分页查询 API Key 变更流水（快捷调整 / 禁用激活）
router.get(
  '/api-keys/:keyId/change-history',
  authenticateAdmin,
  asyncRoute('Failed to get API key change history', async (req) => {
    const { keyId } = req.params
    const keyData = await redis.getApiKey(keyId)
    if (!keyData || Object.keys(keyData).length === 0) {
      throw notFound('API Key 不存在')
    }

    const page = parseInt(req.query.page, 10) || 1
    const pageSize = parseInt(req.query.pageSize, 10) || 20
    const scope = req.query.scope || 'all'
    const action = req.query.action || ''
    const data = await apiKeyService.getChangeHistory(keyId, { page, pageSize, scope, action })

    return {
      keyId,
      keyName: keyData.name || '',
      ...data,
    }
  }),
)

// 批量删除API Keys（必须在 :keyId 路由之前定义）
router.delete(
  '/api-keys/batch',
  authenticateAdmin,
  asyncRoute('Failed to batch delete API keys', async (req) => {
    const body = parseObjectBody(req.body, '批量删除 API Key')
    const { keyIds } = body

    // 调试信息
    logger.info(`Batch delete request body: ${JSON.stringify(body)}`)
    logger.info(`keyIds type: ${typeof keyIds}, value: ${JSON.stringify(keyIds)}`)

    // 参数验证
    if (!keyIds || !Array.isArray(keyIds) || keyIds.length === 0) {
      logger.warn(
        `Invalid keyIds: ${JSON.stringify({
          keyIds,
          type: typeof keyIds,
          isArray: Array.isArray(keyIds),
        })}`,
      )
      throw badRequest('keyIds 必须是一个非空数组')
    }

    if (keyIds.length > 100) {
      throw badRequest('每次最多只能删除100个API Keys')
    }

    // 验证keyIds格式
    const invalidKeys = keyIds.filter((id) => !id || typeof id !== 'string')
    if (invalidKeys.length > 0) {
      throw badRequest('包含无效的API Key ID')
    }

    logger.info(`Admin attempting batch delete of ${keyIds.length} API keys: ${JSON.stringify(keyIds)}`)

    const results = {
      successCount: 0,
      failedCount: 0,
      errors: [],
    }

    // 逐个删除，记录成功和失败情况
    for (const keyId of keyIds) {
      try {
        // 检查API Key是否存在
        const apiKey = await redis.getApiKey(keyId)
        if (!apiKey || Object.keys(apiKey).length === 0) {
          results.failedCount++
          results.errors.push({ keyId, error: 'API Key 不存在' })
          continue
        }

        // 执行删除
        await apiKeyService.deleteApiKey(keyId)
        results.successCount++

        logger.success(`Batch delete: API key ${keyId} deleted successfully`)
      } catch (error) {
        results.failedCount++
        results.errors.push({
          keyId,
          error: error.message || '删除失败',
        })

        logger.error(`Batch delete failed for key ${keyId}:`, error)
      }
    }

    // 记录批量删除结果
    if (results.successCount > 0) {
      logger.success(`Batch delete completed: ${results.successCount} successful, ${results.failedCount} failed`)
    } else {
      logger.warn(`Batch delete completed with no successful deletions: ${results.failedCount} failed`)
    }

    return ok(results, `批量删除完成`)
  }),
)

// 删除单个API Key（必须在批量删除路由之后定义）
router.delete(
  '/api-keys/:keyId',
  authenticateAdmin,
  asyncRoute('Failed to delete API key', async (req) => {
    const { keyId } = req.params

    await apiKeyService.deleteApiKey(keyId, req.admin.username, 'admin')

    logger.success(`Admin deleted API key: ${keyId}`)
    return ok(undefined, 'API key deleted successfully')
  }),
)

// 获取已删除的API Keys（分页）
router.get(
  '/api-keys/deleted',
  authenticateAdmin,
  asyncRoute('Failed to get deleted API keys', async (req) => {
    const pageNum = Math.max(1, parseInt(req.query.page) || 1)
    const pageSizeNum = [10, 20, 50, 100].includes(parseInt(req.query.pageSize)) ? parseInt(req.query.pageSize) : 20
    const search = extractSearchFromRequest(req)

    const { items, pagination } = await apiKeyService.getDeletedApiKeysPaginated({
      page: pageNum,
      pageSize: pageSizeNum,
      search,
    })

    // 标记为已删除且可恢复（deletedAt/deletedBy/deletedByType 已包含在 items 中）
    const enrichedKeys = items.map((key) => ({
      ...key,
      isDeleted: true,
      canRestore: true,
    }))

    logger.success(
      `Admin retrieved ${enrichedKeys.length}/${pagination.total} deleted API keys (page ${pagination.page})`,
    )
    return { apiKeys: enrichedKeys, pagination, total: pagination.total }
  }),
)

// 恢复已删除的API Key
router.post(
  '/api-keys/:keyId/restore',
  authenticateAdmin,
  asyncRoute('Failed to restore API key', async (req) => {
    try {
      const { keyId } = req.params
      const adminUsername = req.session?.admin?.username || 'unknown'

      // 调用服务层的恢复方法
      const result = await apiKeyService.restoreApiKey(keyId, adminUsername, 'admin')

      if (result.success) {
        logger.success(`Admin ${adminUsername} restored API key: ${keyId}`)
        return ok({ apiKey: result.apiKey }, 'API Key 已成功恢复')
      } else {
        throw badRequest('Failed to restore API key')
      }
    } catch (error) {
      if (error.message === 'API key not found') {
        throw notFound('API Key 不存在')
      }
      if (error.message === 'API key is not deleted') {
        throw badRequest('该 API Key 未被删除，无需恢复')
      }
      throw error
    }
  }),
)

// 彻底删除API Key（物理删除）
router.delete(
  '/api-keys/:keyId/permanent',
  authenticateAdmin,
  asyncRoute('Failed to permanently delete API key', async (req) => {
    try {
      const { keyId } = req.params
      const adminUsername = req.session?.admin?.username || 'unknown'

      // 调用服务层的彻底删除方法
      const result = await apiKeyService.permanentDeleteApiKey(keyId)

      if (result.success) {
        logger.success(`Admin ${adminUsername} permanently deleted API key: ${keyId}`)
        return ok(undefined, 'API Key 已彻底删除')
      }
      throw badRequest('彻底删除 API Key 失败')
    } catch (error) {
      if (error.message === 'API key not found') {
        throw notFound('API Key 不存在')
      }
      if (error.message === '只能彻底删除已经删除的API Key') {
        throw badRequest('只能彻底删除已经删除的API Key')
      }
      throw error
    }
  }),
)

// 清空所有已删除的API Keys
router.delete(
  '/api-keys/deleted/clear-all',
  authenticateAdmin,
  asyncRoute('Failed to clear all deleted API keys', async (req) => {
    const adminUsername = req.session?.admin?.username || 'unknown'

    // 调用服务层的清空方法
    const result = await apiKeyService.clearAllDeletedApiKeys()

    logger.success(`Admin ${adminUsername} cleared deleted API keys: ${result.successCount}/${result.total}`)

    return ok(
      {
        details: {
          total: result.total,
          successCount: result.successCount,
          failedCount: result.failedCount,
          errors: result.errors,
        },
      },
      `成功清空 ${result.successCount} 个已删除的 API Keys`,
    )
  }),
)

// 批量彻底删除选中的已删除 API Keys（物理删除，逐个调用 permanentDeleteApiKey）
router.delete(
  '/api-keys/deleted/batch',
  authenticateAdmin,
  asyncRoute('Failed to batch permanently delete API keys', async (req) => {
    const { keyIds } = parseObjectBody(req.body, '批量彻底删除 API Key')
    const adminUsername = req.session?.admin?.username || 'unknown'

    if (!keyIds || !Array.isArray(keyIds) || keyIds.length === 0) {
      throw badRequest('keyIds 必须是一个非空数组')
    }
    // [人工决策-2026-06-02 23:50:32] 高位安全阈值(非界面限制)：每个 key 的彻底删除很重
    // (SCAN + 删 usage key + 34 天日索引 + 9×24 小时索引清理)，串行跑超大数组会把 Redis/事件循环
    // 拖进长时间重负载。界面每页最多勾 100 个，1000 对正常使用无感，仅挡误传/恶意的异常超大数组。
    if (keyIds.length > 1000) {
      throw badRequest('单次批量彻底删除最多 1000 个 API Keys')
    }
    const invalidKeys = keyIds.filter((id) => !id || typeof id !== 'string')
    if (invalidKeys.length > 0) {
      throw badRequest('包含无效的API Key ID')
    }

    const results = { successCount: 0, failedCount: 0, errors: [] }
    for (const keyId of keyIds) {
      try {
        // permanentDeleteApiKey 内部已校验"必须处于软删除态"，非法项会被下面 catch 记为失败
        await apiKeyService.permanentDeleteApiKey(keyId)
        results.successCount++
      } catch (error) {
        results.failedCount++
        results.errors.push({ keyId, error: error.message || '彻底删除失败' })
        logger.error(`Batch permanent delete failed for key ${keyId}:`, error)
      }
    }

    logger.success(`Admin ${adminUsername} batch permanently deleted ${results.successCount}/${keyIds.length} API keys`)

    // success 诚实反映结果：一个都没删成功(全失败)时返回 false，避免调用方把"全部失败"误判为成功
    return ok(results, '批量彻底删除完成')
  }),
)

// 获取单个 API Key 详情（放于末尾，避免拦截 /api-keys/deleted 等静态路由）
router.get(
  '/api-keys/:keyId',
  authenticateAdmin,
  asyncRoute('Failed to get API key', async (req) => {
    const { keyId } = req.params
    const [apiKey] = await redis.batchGetApiKeys([keyId])
    if (!apiKey) {
      throw notFound('API Key 不存在')
    }
    const statusNowMs = Date.now()
    if (apiKey.userId) {
      const user = await userService.getUserById(apiKey.userId, false).catch(() => null)
      apiKey.ownerDisplayName = user ? user.displayName || user.username || 'Unknown User' : 'Unknown User'
    } else {
      apiKey.ownerDisplayName = apiKey.createdBy === 'admin' ? 'Admin' : apiKey.createdBy || 'Admin'
    }
    apiKey.status = getApiKeyStatus(apiKey, statusNowMs)
    apiKey.isExpired = isApiKeyExpired(apiKey, statusNowMs)
    if (apiKey.billingMode === 'prepaid') {
      try {
        apiKey.prepaidBalance = await balanceLedger.get(apiKey.id)
      } catch (error) {
        logger.warn(`Failed to read prepaid balance for key ${apiKey.id}:`, error)
      }
    }
    return apiKey
  }),
)
