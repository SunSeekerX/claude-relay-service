<template>
  <div class="space-y-6">
    <div class="sm:flex sm:items-center">
      <div class="sm:flex-auto">
        <h1 class="text-2xl font-semibold text-gray-900 dark:text-gray-100">用量统计</h1>
        <p class="mt-2 text-sm text-gray-700 dark:text-gray-200">
          查看指定时间范围内的 API 请求量、Token 消耗与费用明细
        </p>
      </div>
      <div class="mt-4 w-44 sm:ml-16 sm:mt-0 sm:flex-none">
        <CustomDropdown
          v-model="selectedPeriod"
          accent="blue"
          icon="i-lucide-calendar-days"
          :options="periodOptions"
          placeholder="选择统计范围"
          size="sm"
          @change="loadUsageStats"
        />
      </div>
    </div>

    <!-- 加载中 -->
    <div v-if="loading" class="py-12 text-center">
      <i
        aria-hidden="true"
        class="i-lucide-loader-circle mx-auto h-8 w-8 animate-spin text-blue-600"
      />
      <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">正在加载用量统计...</p>
    </div>

    <!-- 汇总卡片 -->
    <div v-else class="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
      <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
        <div class="p-5">
          <div class="flex items-center">
            <div class="flex-shrink-0">
              <i aria-hidden="true" class="i-lucide-zap h-6 w-6 text-blue-500" />
            </div>
            <div class="ml-5 w-0 flex-1">
              <dl>
                <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                  请求总数
                </dt>
                <dd class="text-lg font-medium text-gray-900 dark:text-gray-100">
                  {{ formatNumber(usageStats?.totalRequests || 0) }}
                </dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
        <div class="p-5">
          <div class="flex items-center">
            <div class="flex-shrink-0">
              <i aria-hidden="true" class="i-lucide-tags h-6 w-6 text-green-500" />
            </div>
            <div class="ml-5 w-0 flex-1">
              <dl>
                <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                  输入 Token
                </dt>
                <dd class="text-lg font-medium text-gray-900 dark:text-gray-100">
                  {{ formatNumber(usageStats?.totalInputTokens || 0) }}
                </dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
        <div class="p-5">
          <div class="flex items-center">
            <div class="flex-shrink-0">
              <i aria-hidden="true" class="i-lucide-tags h-6 w-6 text-purple-500" />
            </div>
            <div class="ml-5 w-0 flex-1">
              <dl>
                <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                  输出 Token
                </dt>
                <dd class="text-lg font-medium text-gray-900 dark:text-gray-100">
                  {{ formatNumber(usageStats?.totalOutputTokens || 0) }}
                </dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
        <div class="p-5">
          <div class="flex items-center">
            <div class="flex-shrink-0">
              <i aria-hidden="true" class="i-lucide-dollar-sign h-6 w-6 text-yellow-500" />
            </div>
            <div class="ml-5 w-0 flex-1">
              <dl>
                <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                  总费用
                </dt>
                <dd class="text-lg font-medium text-gray-900 dark:text-gray-100">
                  ${{ Number(usageStats?.totalCost || 0).toFixed(4) }}
                </dd>
              </dl>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 模型分布 -->
    <div
      v-if="!loading && usageStats && usageStats.modelStats?.length > 0"
      class="rounded-lg bg-white shadow dark:bg-gray-800"
    >
      <div class="px-4 py-5 sm:p-6">
        <h3 class="mb-4 text-lg font-medium leading-6 text-gray-900 dark:text-gray-100">
          按模型统计
        </h3>
        <div class="space-y-3">
          <div
            v-for="model in usageStats.modelStats"
            :key="model.name"
            class="flex items-center justify-between gap-3"
          >
            <div class="flex min-w-0 items-center">
              <div class="flex-shrink-0">
                <div class="h-2 w-2 rounded-full bg-blue-500"></div>
              </div>
              <div class="ml-3 min-w-0">
                <p class="truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                  {{ model.name }}
                </p>
              </div>
            </div>
            <div class="shrink-0 text-right">
              <p class="text-sm text-gray-900 dark:text-gray-100">
                {{ formatNumber(model.requests) }} 次请求
              </p>
              <p class="text-sm text-gray-500 dark:text-gray-400">
                ${{ Number(model.cost || 0).toFixed(4) }}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 按 API Key 明细 -->
    <div v-if="!loading && userApiKeys.length > 0" class="rounded-lg bg-white shadow dark:bg-gray-800">
      <div class="px-4 py-5 sm:p-6">
        <h3 class="mb-4 text-lg font-medium leading-6 text-gray-900 dark:text-gray-100">
          按 API Key 统计
        </h3>
        <VirtualTable class="overflow-x-auto" :row-key="apiKey => apiKey.id" :rows="userApiKeys">
          <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead class="bg-gray-50 dark:bg-gray-900/40">
              <tr>
                <th
                  class="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400"
                  scope="col"
                >
                  API Key
                </th>
                <th
                  class="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400"
                  scope="col"
                >
                  请求数
                </th>
                <th
                  class="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400"
                  scope="col"
                >
                  输入 Token
                </th>
                <th
                  class="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400"
                  scope="col"
                >
                  输出 Token
                </th>
                <th
                  class="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400"
                  scope="col"
                >
                  费用
                </th>
                <th
                  class="px-4 py-3 text-left text-sm font-medium text-gray-500 dark:text-gray-400"
                  scope="col"
                >
                  状态
                </th>
              </tr>
            </thead>
            <VirtualTableRows
              class="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800"
              v-slot="{ row: apiKey }"
            >
              <tr :key="apiKey.id">
                <td class="whitespace-nowrap px-4 py-3">
                  <div class="text-sm font-medium text-gray-900 dark:text-gray-100">
                    {{ apiKey.name }}
                  </div>
                  <div class="font-mono text-sm text-gray-500 dark:text-gray-400">
                    {{ apiKey.keyPreview }}
                  </div>
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-sm text-gray-900 dark:text-gray-100">
                  {{ formatNumber(apiKey.usage?.requests || 0) }}
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-sm text-gray-900 dark:text-gray-100">
                  {{ formatNumber(apiKey.usage?.inputTokens || 0) }}
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-sm text-gray-900 dark:text-gray-100">
                  {{ formatNumber(apiKey.usage?.outputTokens || 0) }}
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-sm text-gray-900 dark:text-gray-100">
                  ${{ Number(apiKey.usage?.totalCost || 0).toFixed(4) }}
                </td>
                <td class="whitespace-nowrap px-4 py-3">
                  <span
                    :class="[
                      'inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-medium',
                      isKeyDeleted(apiKey)
                        ? 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
                        : !apiKey.isActive
                          ? 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300'
                          : isKeyExpired(apiKey)
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
                            : 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300'
                    ]"
                  >
                    {{
                      isKeyDeleted(apiKey)
                        ? '已删除'
                        : !apiKey.isActive
                          ? '已禁用'
                          : isKeyExpired(apiKey)
                            ? '已过期'
                            : '正常'
                    }}
                  </span>
                </td>
              </tr>
            </VirtualTableRows>
          </table>
        </VirtualTable>
      </div>
    </div>

    <!-- 空态 -->
    <div
      v-if="!loading && (!usageStats || usageStats.totalRequests === 0)"
      class="py-12 text-center"
    >
      <i
        aria-hidden="true"
        class="i-lucide-chart-column mx-auto h-12 w-12 text-gray-400 dark:text-gray-500"
      />
      <h3 class="mt-2 text-sm font-medium text-gray-900 dark:text-gray-100">暂无用量数据</h3>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
        所选时间范围内尚无请求记录，创建 API Key 并发起调用后即可查看统计。
      </p>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import { useUserStore } from '@/stores/user'
import { showToast, formatNumber } from '@/libs/tools'

const userStore = useUserStore()

const loading = ref(true)
const selectedPeriod = ref('week')
const periodOptions = [
  { value: 'day', label: '近 24 小时' },
  { value: 'week', label: '近 7 天' },
  { value: 'month', label: '近 30 天' },
  { value: 'quarter', label: '近 90 天' }
]
const usageStats = ref(null)
const userApiKeys = ref([])
let loadSeq = 0

const isKeyDeleted = (key) =>
  key?.isDeleted === true || key?.isDeleted === 'true' || Boolean(key?.deletedAt)

const isKeyExpired = (key) => {
  if (!key) return false
  if (key.isExpired === true) return true
  if (key.expirationMode === 'activation' && !key.isActivated && !key.expiresAt) return false
  if (!key.expiresAt) return false
  const ts = Date.parse(key.expiresAt)
  return Number.isFinite(ts) && ts <= Date.now()
}

const loadUsageStats = async () => {
  const seq = ++loadSeq
  loading.value = true
  try {
    const [stats, apiKeys] = await Promise.all([
      userStore.getUserUsageStats({ period: selectedPeriod.value }),
      userStore.getUserApiKeys(true)
    ])
    if (seq !== loadSeq) return
    usageStats.value = stats
    userApiKeys.value = apiKeys
  } catch (error) {
    if (seq !== loadSeq) return
    console.error('Failed to load usage stats:', error)
    showToast('加载用量统计失败', 'error')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(() => {
  loadUsageStats()
})
</script>
