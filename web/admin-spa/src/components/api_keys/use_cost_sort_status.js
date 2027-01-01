import { computed, onUnmounted, ref } from 'vue'
import { getApiKeysCostSortStatusApi } from '@/libs/http_apis'
import { isOk } from '@/libs/http_envelope'
import { formatLocalDateTime } from '@/libs/time'

export const useCostSortStatus = (globalDateFilter) => {
  const costSortStatus = ref({})
  let costSortStatusTimer = null
  let disposed = false

  const stopCostSortStatusPolling = () => {
    disposed = true
    if (costSortStatusTimer) {
      clearTimeout(costSortStatusTimer)
      costSortStatusTimer = null
    }
  }

  const scheduleNextCostSortStatusRefresh = () => {
    if (disposed) return
    if (costSortStatusTimer) {
      clearTimeout(costSortStatusTimer)
    }
    const hasUpdating = Object.values(costSortStatus.value).some(
      (status) => status?.status === 'updating'
    )
    const interval = hasUpdating ? 10000 : 60000
    costSortStatusTimer = setTimeout(fetchCostSortStatus, interval)
  }

  const fetchCostSortStatus = async () => {
    if (disposed) return
    try {
      const data = await getApiKeysCostSortStatusApi()
      if (!disposed && isOk(data)) {
        costSortStatus.value = data.data || {}
        scheduleNextCostSortStatusRefresh()
      }
    } catch (error) {
      console.error('Failed to fetch cost sort status:', error)
    }
  }

  const canSortByCost = computed(() => {
    if (globalDateFilter.type === 'custom') return true
    const status = costSortStatus.value[globalDateFilter.preset]
    return status?.status === 'ready'
  })

  const costSortTooltip = computed(() => {
    if (globalDateFilter.type === 'custom') {
      return '点击按费用排序（实时计算，可能需要几秒钟）'
    }
    const status = costSortStatus.value[globalDateFilter.preset]
    if (!status) return '费用排序索引未初始化'
    if (status.status === 'updating') return '费用排序索引正在更新中...'
    if (status.status === 'ready') {
      const lastUpdate = status.lastUpdate ? formatLocalDateTime(status.lastUpdate) : '未知'
      return `点击按费用排序（索引更新于: ${lastUpdate}）`
    }
    return '费用排序索引状态未知'
  })

  onUnmounted(stopCostSortStatusPolling)

  return {
    costSortStatus,
    canSortByCost,
    costSortTooltip,
    fetchCostSortStatus,
    stopCostSortStatusPolling
  }
}
