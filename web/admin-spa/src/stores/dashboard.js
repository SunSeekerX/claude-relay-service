import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

import { getDashboardApi, getUsageCostsApi, getUsageStatsApi } from '@/libs/http_apis'
import { isOk } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import {
  buildQueryUrl,
  calculateInclusiveDaysBetween,
  countDashboardHourBuckets,
  formatSystemTimezoneDateTime,
  getEffectiveDashboardGranularity,
  getPresetDateRange,
  parseSystemWallTimeUtcMs,
  resolveDashboardQueryContext
} from '@/libs/dashboard_date_range'

export const useDashboardStore = defineStore('dashboard', () => {
  // 状态
  const loading = ref(false)
  // 面板也可单独刷新，按面板跟踪最后一次请求，互不取消。
  let overviewRequest = 0
  let trendRequest = 0
  let modelRequest = 0
  let apiKeysRequest = 0
  let accountRequest = 0
  const dashboardData = ref({
    totalApiKeys: 0,
    activeApiKeys: 0,
    totalAccounts: 0,
    normalAccounts: 0,
    abnormalAccounts: 0,
    pausedAccounts: 0,
    activeAccounts: 0, // 保留兼容
    rateLimitedAccounts: 0,
    accountsByPlatform: {
      claude: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
      'claude-console': { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
      gemini: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
      openai: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
      azure_openai: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
      bedrock: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 }
    },
    todayRequests: 0,
    totalRequests: 0,
    todayTokens: 0,
    todayInputTokens: 0,
    todayOutputTokens: 0,
    totalTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheCreateTokens: 0,
    totalCacheReadTokens: 0,
    todayCacheCreateTokens: 0,
    todayCacheReadTokens: 0,
    systemRPM: 0,
    systemTPM: 0,
    realtimeRPM: 0,
    realtimeTPM: 0,
    metricsWindow: 5,
    isHistoricalMetrics: false,
    systemStatus: '正常',
    uptime: 0,
    systemTimezone: 8 // 默认 UTC+8
  })

  const costsData = ref({
    todayCosts: { totalCost: 0, formatted: { totalCost: '$0.000000' } },
    totalCosts: { totalCost: 0, formatted: { totalCost: '$0.000000' } }
  })

  const trendData = ref([])
  let chartRange = ''
  const dashboardModelStats = ref([])
  const modelStatsMeta = ref({
    granularity: 'day',
    coverage: null
  })
  const apiKeysTrendData = ref({
    data: [],
    topApiKeys: [],
    totalApiKeys: 0
  })
  const accountUsageTrendData = ref({
    data: [],
    topAccounts: [],
    totalAccounts: 0,
    group: 'claude',
    groupLabel: 'Claude账户'
  })

  // 本地偏好
  const STORAGE_KEYS = {
    preset: 'dashboard:date:preset',
    granularity: 'dashboard:trend:granularity'
  }
  const defaultPreset = 'today'
  const defaultGranularity = 'day'

  const getPresetOptions = (granularity) =>
    granularity === 'hour'
      ? [
          { value: 'last24h', label: '近24小时', hours: 24 },
          { value: 'yesterday', label: '昨天', hours: 24 },
          { value: 'dayBefore', label: '前天', hours: 24 }
        ]
      : [
          { value: 'today', label: '今日', days: 1 },
          { value: '7days', label: '7天', days: 7 },
          { value: '30days', label: '30天', days: 30 }
        ]

  const readFromStorage = (key, fallback) => {
    try {
      const value = localStorage.getItem(key)
      return value || fallback
    } catch (error) {
      return fallback
    }
  }

  const saveToStorage = (key, value) => {
    try {
      localStorage.setItem(key, value)
    } catch (error) {
      // 忽略存储错误，避免影响渲染
    }
  }

  const normalizePresetForGranularity = (preset, granularity) => {
    const options = getPresetOptions(granularity)
    const hasPreset = options.some((opt) => opt.value === preset)
    if (hasPreset) return preset
    return granularity === 'hour' ? 'last24h' : defaultPreset
  }

  const storedGranularity = readFromStorage(STORAGE_KEYS.granularity, defaultGranularity)
  const initialGranularity = ['day', 'hour'].includes(storedGranularity)
    ? storedGranularity
    : defaultGranularity
  const initialPreset = normalizePresetForGranularity(
    readFromStorage(STORAGE_KEYS.preset, defaultPreset),
    initialGranularity
  )

  // 日期筛选
  const dateFilter = ref({
    type: 'preset', // preset 或 custom
    preset: initialPreset, // today, 7days, 30days
    customStart: '',
    customEnd: '',
    customRange: null,
    presetOptions: getPresetOptions(initialGranularity)
  })

  // 趋势图粒度
  const trendGranularity = ref(initialGranularity) // 'day' 或 'hour'
  const apiKeysTrendMetric = ref('requests') // 'requests' 或 'tokens'
  const accountUsageGroup = ref('claude') // claude | openai | gemini

  // 计算属性
  const formattedUptime = computed(() => {
    const seconds = dashboardData.value.uptime
    const days = Math.floor(seconds / 86400)
    const hours = Math.floor((seconds % 86400) / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)

    if (days > 0) {
      return `${days}天 ${hours}小时`
    } else if (hours > 0) {
      return `${hours}小时 ${minutes}分钟`
    } else {
      return `${minutes}分钟`
    }
  })

  const persistDatePreferences = (
    preset = dateFilter.value.preset,
    granularity = trendGranularity.value
  ) => {
    saveToStorage(STORAGE_KEYS.preset, preset)
    saveToStorage(STORAGE_KEYS.granularity, granularity)
  }

  const getEffectiveGranularity = () =>
    getEffectiveDashboardGranularity(dateFilter.value, trendGranularity.value)

  const effectiveGranularity = computed(() => getEffectiveGranularity())
  const isAutoHourlyForToday = computed(
    () =>
      dateFilter.value.type === 'preset' &&
      dateFilter.value.preset === 'today' &&
      trendGranularity.value === 'day'
  )

  const createRefreshId = () =>
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  const getCurrentQueryContext = (options = {}) => {
    if (options?.queryContext) {
      return options.queryContext
    }
    return resolveDashboardQueryContext({
      dateFilter: dateFilter.value,
      trendGranularity: options?.granularity || trendGranularity.value,
      systemTimezone: dashboardData.value.systemTimezone ?? 8,
      now: options?.now || new Date(),
      refreshId: options?.refreshId || ''
    })
  }

  // 方法
  const loadDashboardData = async (timeRange = null) => {
    const request = ++overviewRequest
    loading.value = true
    try {
      // 根据timeRange动态设置costs查询参数
      let costsParams = { today: 'today', all: 'all' }

      if (timeRange) {
        const periodMapping = {
          today: { today: 'today', all: 'today' },
          '7days': { today: '7days', all: '7days' },
          monthly: { today: 'monthly', all: 'monthly' },
          all: { today: 'today', all: 'all' }
        }
        costsParams = periodMapping[timeRange] || costsParams
      }

      const [dashboardResponse, todayCostsResponse, totalCostsResponse] = await Promise.all([
        getDashboardApi(),
        getUsageCostsApi(costsParams.today),
        getUsageCostsApi(costsParams.all)
      ])

      if (request !== overviewRequest) return
      if (isOk(dashboardResponse)) {
        const overview = dashboardResponse.data.overview || {}
        const recentActivity = dashboardResponse.data.recentActivity || {}
        const systemAverages = dashboardResponse.data.systemAverages || {}
        const realtimeMetrics = dashboardResponse.data.realtimeMetrics || {}
        const systemHealth = dashboardResponse.data.systemHealth || {}
        // 记录旧时区：首屏 store 初始化时用默认 +8 算过一次预设范围，
        // 后端真实时区（可能非 +8）到达后若不同，需按真实时区重算，否则首屏图表按 +8 查询发生跨日偏移
        const prevTimezone = dashboardData.value.systemTimezone

        dashboardData.value = {
          totalApiKeys: overview.totalApiKeys || 0,
          activeApiKeys: overview.activeApiKeys || 0,
          // 使用新的统一统计字段
          totalAccounts: overview.totalAccounts || overview.totalClaudeAccounts || 0,
          normalAccounts: overview.normalAccounts || 0,
          abnormalAccounts: overview.abnormalAccounts || 0,
          pausedAccounts: overview.pausedAccounts || 0,
          activeAccounts: overview.activeAccounts || overview.activeClaudeAccounts || 0, // 兼容
          rateLimitedAccounts:
            overview.rateLimitedAccounts || overview.rateLimitedClaudeAccounts || 0,
          // 各平台详细统计
          accountsByPlatform: overview.accountsByPlatform || {
            claude: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
            'claude-console': { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
            gemini: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
            openai: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
            azure_openai: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 },
            bedrock: { total: 0, normal: 0, abnormal: 0, paused: 0, rateLimited: 0 }
          },
          todayRequests: recentActivity.requestsToday || 0,
          totalRequests: overview.totalRequestsUsed || 0,
          todayTokens: recentActivity.tokensToday || 0,
          todayInputTokens: recentActivity.inputTokensToday || 0,
          todayOutputTokens: recentActivity.outputTokensToday || 0,
          totalTokens: overview.totalTokensUsed || 0,
          totalInputTokens: overview.totalInputTokensUsed || 0,
          totalOutputTokens: overview.totalOutputTokensUsed || 0,
          totalCacheCreateTokens: overview.totalCacheCreateTokensUsed || 0,
          totalCacheReadTokens: overview.totalCacheReadTokensUsed || 0,
          todayCacheCreateTokens: recentActivity.cacheCreateTokensToday || 0,
          todayCacheReadTokens: recentActivity.cacheReadTokensToday || 0,
          systemRPM: systemAverages.rpm || 0,
          systemTPM: systemAverages.tpm || 0,
          realtimeRPM: realtimeMetrics.rpm || 0,
          realtimeTPM: realtimeMetrics.tpm || 0,
          metricsWindow: realtimeMetrics.windowMinutes || 5,
          isHistoricalMetrics: realtimeMetrics.isHistorical || false,
          systemStatus: systemHealth.redisConnected ? '正常' : '异常',
          uptime: systemHealth.uptime || 0,
          systemTimezone: dashboardResponse.data.systemTimezone ?? 8
        }

        // 时区变更且当前是预设范围：按真实时区静默重算范围（自定义范围是用户输入的墙钟串，不重算）
        // skipSave 避免污染本地偏好；silent 避免在此处触发额外图表刷新（由调用方统一刷新）
        if (
          dashboardData.value.systemTimezone !== prevTimezone &&
          dateFilter.value.type === 'preset'
        ) {
          setDateFilterPreset(dateFilter.value.preset, { silent: true, skipSave: true })
        }
      }

      // 更新费用数据
      if (isOk(todayCostsResponse) && isOk(totalCostsResponse)) {
        costsData.value = {
          todayCosts: todayCostsResponse.data.totalCosts || {
            totalCost: 0,
            formatted: { totalCost: '$0.000000' }
          },
          totalCosts: totalCostsResponse.data.totalCosts || {
            totalCost: 0,
            formatted: { totalCost: '$0.000000' }
          }
        }
      }
    } catch (error) {
      console.error('加载仪表板数据失败:', error)
    } finally {
      if (request === overviewRequest) loading.value = false
    }
  }

  const loadUsageTrend = async (days = 7, granularity = getEffectiveGranularity(), options = {}) => {
    const request = ++trendRequest
    try {
      const context = getCurrentQueryContext({ ...options, granularity })
      const params =
        context.granularity === 'day' && !context.trendParams.startDate && days
          ? { ...context.trendParams, days }
          : context.trendParams
      const url = buildQueryUrl('/admin/usage-trend', params)

      const response = await getUsageStatsApi(url)
      if (request === trendRequest && isOk(response)) {
        trendData.value = response.data
      }
    } catch (error) {
      console.error('加载使用趋势失败:', error)
    }
  }

  const loadModelStats = async (period = 'daily', granularity = null, options = {}) => {
    const request = ++modelRequest
    const currentGranularity = granularity || getEffectiveGranularity()
    try {
      const context = getCurrentQueryContext({ ...options, granularity: currentGranularity })
      const params = {
        ...context.modelStatsParams,
        period: period || context.modelStatsParams.period,
        granularity: context.granularity
      }
      const url = buildQueryUrl('/admin/model-stats', params)

      const response = await getUsageStatsApi(url)
      if (request === modelRequest && isOk(response)) {
        const payload = response.data
        if (Array.isArray(payload)) {
          dashboardModelStats.value = payload
          modelStatsMeta.value = {
            granularity: context.granularity,
            coverage: null
          }
        } else if (payload && typeof payload === 'object') {
          dashboardModelStats.value = Array.isArray(payload.items) ? payload.items : []
          modelStatsMeta.value = {
            granularity: payload.granularity || context.granularity,
            coverage: payload.coverage || null
          }
        }
      }
    } catch (error) {
      console.error('加载模型统计失败:', error)
    }
  }

  const loadApiKeysTrend = async (metric = 'requests', granularity = null, options = {}) => {
    const request = ++apiKeysRequest
    const currentGranularity = granularity || getEffectiveGranularity()
    if (metric && metric !== apiKeysTrendMetric.value) {
      apiKeysTrendMetric.value = metric
    }
    try {
      const context = getCurrentQueryContext({ ...options, granularity: currentGranularity })
      const url = buildQueryUrl('/admin/api-keys-usage-trend', {
        ...context.trendParams,
        metric
      })

      const response = await getUsageStatsApi(url)
      if (request === apiKeysRequest && isOk(response)) {
        // 信封 data 承载原顶层 sibling：{ data, topApiKeys, totalApiKeys, granularity }
        const payload = response.data && !Array.isArray(response.data) ? response.data : response
        apiKeysTrendData.value = {
          data: payload.data || (Array.isArray(response.data) ? response.data : []) || [],
          topApiKeys: payload.topApiKeys || [],
          totalApiKeys: payload.totalApiKeys || 0
        }
      }
    } catch (error) {
      console.error('加载API Keys趋势失败:', error)
    }
  }

  const loadAccountUsageTrend = async (
    group = accountUsageGroup.value,
    granularity = null,
    options = {}
  ) => {
    const request = ++accountRequest
    const currentGranularity = granularity || getEffectiveGranularity()
    try {
      const context = getCurrentQueryContext({ ...options, granularity: currentGranularity })
      const url = buildQueryUrl('/admin/account-usage-trend', {
        ...context.trendParams,
        group
      })

      const response = await getUsageStatsApi(url)
      if (request === accountRequest && isOk(response)) {
        // 信封 data 承载原顶层 sibling：{ data, topAccounts, totalAccounts, group, groupLabel, granularity }
        const payload = response.data && !Array.isArray(response.data) ? response.data : response
        accountUsageTrendData.value = {
          data: payload.data || (Array.isArray(response.data) ? response.data : []) || [],
          topAccounts: payload.topAccounts || [],
          totalAccounts: payload.totalAccounts || 0,
          group: payload.group || group,
          groupLabel: payload.groupLabel || ''
        }
      }
    } catch (error) {
      console.error('加载账号使用趋势失败:', error)
    }
  }

  // 日期筛选相关方法
  const setDateFilterPreset = (preset, options = {}) => {
    const { silent = false, skipSave = false, now = new Date() } = options
    const normalizedPreset = normalizePresetForGranularity(preset, trendGranularity.value)

    dateFilter.value.type = 'preset'
    dateFilter.value.preset = normalizedPreset

    const tz = dashboardData.value.systemTimezone ?? 8
    const range = getPresetDateRange({
      preset: normalizedPreset,
      granularity: trendGranularity.value,
      presetOptions: dateFilter.value.presetOptions,
      systemTimezone: tz,
      now
    })
    const startDate = range?.start || null
    const endDate = range?.end || null

    const formattedStart = startDate ? formatSystemTimezoneDateTime(startDate, tz) : ''
    const formattedEnd = endDate ? formatSystemTimezoneDateTime(endDate, tz) : ''
    dateFilter.value.customStart = formattedStart ? formattedStart.split(' ')[0] : ''
    dateFilter.value.customEnd = formattedEnd ? formattedEnd.split(' ')[0] : ''
    dateFilter.value.customRange = formattedStart && formattedEnd ? [formattedStart, formattedEnd] : null

    if (!skipSave) {
      persistDatePreferences(dateFilter.value.preset, trendGranularity.value)
    }

    if (!silent) {
      refreshChartsData()
    }
  }

  const onCustomDateRangeChange = (value) => {
    if (value && value.length === 2) {
      const startMs = parseSystemWallTimeUtcMs(value[0])
      const endMs = parseSystemWallTimeUtcMs(value[1])

      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        showToast('日期格式无效', 'warning')
        return
      }
      if (startMs > endMs) {
        showToast('开始日期不能晚于结束日期', 'warning')
        return
      }

      if (trendGranularity.value === 'hour') {
        if (countDashboardHourBuckets(startMs, endMs) > 24) {
          showToast('最多选择24个小时桶', 'warning')
          return
        }
      } else {
        // 天粒度：包含式自然日限制 31 天
        const daysDiff = calculateInclusiveDaysBetween(value[0], value[1])
        if (daysDiff > 31) {
          showToast('日期范围不能超过 31 天', 'warning')
          return
        }
      }

      dateFilter.value.type = 'custom'
      dateFilter.value.preset = '' // 清除预设选择
      dateFilter.value.customRange = value
      dateFilter.value.customStart = value[0].split(' ')[0]
      dateFilter.value.customEnd = value[1].split(' ')[0]

      // 触发数据刷新
      refreshChartsData()
    } else if (value === null) {
      // 清空时恢复默认
      setDateFilterPreset(trendGranularity.value === 'hour' ? 'last24h' : defaultPreset)
    }
  }

  const setTrendGranularity = (granularity, options = {}) => {
    const { silent = false, skipSave = false, presetOverride } = options
    trendGranularity.value = granularity

    // 根据粒度更新预设选项
    if (granularity === 'hour') {
      dateFilter.value.presetOptions = getPresetOptions('hour')

      // 检查当前自定义日期范围是否超过24小时
      if (
        dateFilter.value.type === 'custom' &&
        dateFilter.value.customRange &&
        dateFilter.value.customRange.length === 2
      ) {
        const startMs = parseSystemWallTimeUtcMs(dateFilter.value.customRange[0])
        const endMs = parseSystemWallTimeUtcMs(dateFilter.value.customRange[1])
        if (countDashboardHourBuckets(startMs, endMs) > 24) {
          showToast('所选范围超过24个小时桶，已切换到近24小时', 'warning')
          setDateFilterPreset('last24h', { silent, skipSave })
          return
        }
      }
    } else {
      // 天粒度
      dateFilter.value.presetOptions = getPresetOptions('day')
    }

    if (dateFilter.value.type === 'custom') {
      if (!skipSave) {
        persistDatePreferences(dateFilter.value.preset || defaultPreset, trendGranularity.value)
      }

      if (!silent) {
        refreshChartsData()
      }
      return
    }

    const nextPreset =
      presetOverride ||
      normalizePresetForGranularity(dateFilter.value.preset, trendGranularity.value)

    setDateFilterPreset(nextPreset, { silent: true, skipSave: true })

    if (!skipSave) {
      persistDatePreferences(dateFilter.value.preset, trendGranularity.value)
    }

    if (!silent) {
      refreshChartsData()
    }
  }

  const refreshChartsData = async () => {
    // 同一次刷新固定时刻与 refreshId，确保模型分布与各趋势图共用一致范围并复用原始桶数据
    const now = new Date()
    if (dateFilter.value.type === 'preset') {
      setDateFilterPreset(dateFilter.value.preset, { silent: true, skipSave: true, now })
    }
    const queryContext = resolveDashboardQueryContext({
      dateFilter: dateFilter.value,
      trendGranularity: trendGranularity.value,
      systemTimezone: dashboardData.value.systemTimezone ?? 8,
      now,
      refreshId: createRefreshId()
    })

    const { startDate, endDate } = queryContext.modelStatsParams
    const endBucket = dateFilter.value.preset === 'last24h' ? endDate.slice(0, 13) : endDate
    const range = `${queryContext.granularity}:${startDate}:${endBucket}`
    if (range !== chartRange) {
      chartRange = range
      trendData.value = []
      dashboardModelStats.value = []
      modelStatsMeta.value = { granularity: queryContext.granularity, coverage: null }
      apiKeysTrendData.value = { data: [], topApiKeys: [], totalApiKeys: 0 }
      accountUsageTrendData.value = {
        data: [],
        topAccounts: [],
        totalAccounts: 0,
        group: accountUsageGroup.value,
        groupLabel: ''
      }
    }

    await Promise.all([
      loadUsageTrend(queryContext.days, queryContext.granularity, { queryContext }),
      loadModelStats(queryContext.modelPeriod, queryContext.granularity, { queryContext }),
      loadApiKeysTrend(apiKeysTrendMetric.value, queryContext.granularity, { queryContext }),
      loadAccountUsageTrend(accountUsageGroup.value, queryContext.granularity, { queryContext })
    ])
  }

  const setAccountUsageGroup = (group) => {
    accountUsageGroup.value = group
    return loadAccountUsageTrend(group, getEffectiveGranularity())
  }

  const disabledDate = (date) => {
    return date > new Date()
  }

  // 初始化日期筛选：同步本地偏好并填充范围
  setDateFilterPreset(dateFilter.value.preset, { silent: true, skipSave: true })
  persistDatePreferences(dateFilter.value.preset, trendGranularity.value)

  return {
    // 状态
    loading,
    dashboardData,
    costsData,
    trendData,
    dashboardModelStats,
    modelStatsMeta,
    apiKeysTrendData,
    accountUsageTrendData,
    dateFilter,
    trendGranularity,
    effectiveGranularity,
    isAutoHourlyForToday,
    apiKeysTrendMetric,
    accountUsageGroup,

    // 计算属性
    formattedUptime,

    // 方法
    loadDashboardData,
    loadUsageTrend,
    loadModelStats,
    loadApiKeysTrend,
    loadAccountUsageTrend,
    setDateFilterPreset,
    onCustomDateRangeChange,
    setTrendGranularity,
    refreshChartsData,
    setAccountUsageGroup,
    disabledDate
  }
})
