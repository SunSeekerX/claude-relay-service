<template>
  <div class="flex h-full min-h-0 flex-col gap-4 overflow-hidden">
    <div class="admin-section-heading shrink-0">
      <span class="admin-inline-label">管理员登录尝试与限速记录</span>
      <button
        class="btn btn-primary inline-flex h-9 items-center gap-2 px-3 text-sm"
        :disabled="loading"
        type="button"
        @click="load()"
      >
        <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
        刷新
      </button>
    </div>

    <AppPagination
      v-model:current-page="pagination.currentPage"
      v-model:page-size="pagination.pageSize"
      class="shrink-0"
      :page-sizes="[20, 50, 100, 200]"
      :total="pagination.totalRecords"
      @current-change="handlePageChange"
      @size-change="handleSizeChange"
    />
<VirtualTable aria-label="安全事件列表" class="custom-scrollbar min-h-0 flex-1 overflow-auto rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-900" fill-height mobile-fill role="region" :row-key="(event, index) => event.at + '-' + index" :rows="events" tabindex="0">
<table class="w-full min-w-[650px] text-left text-sm">
        <thead class="sticky top-0 z-10 bg-gray-50 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
          <tr>
            <th class="px-3 py-2 font-medium">时间</th>
            <th class="px-3 py-2 font-medium">来源 IP</th>
            <th class="px-3 py-2 font-medium">对端地址</th>
            <th class="px-3 py-2 font-medium">结果</th>
          </tr>
        </thead>
        <tbody v-if="loading && !events.length" class="divide-y divide-gray-100 dark:divide-gray-800">
          <tr>
            <td class="px-3 py-10 text-center text-gray-500 dark:text-gray-400" colspan="4">
              <i class="i-lucide-loader-circle mr-1.5 inline-block animate-spin" />正在加载安全事件...
            </td>
          </tr>
        </tbody>
        <tbody v-else-if="!loading && !events.length" class="divide-y divide-gray-100 dark:divide-gray-800">
          <tr>
            <td class="px-3 py-10 text-center text-gray-500 dark:text-gray-400" colspan="4">
              暂无事件
            </td>
          </tr>
        </tbody>
        <VirtualTableRows v-else v-slot="{ row: event, index: index }" class="divide-y divide-gray-100 dark:divide-gray-800">
          <tr :key="event.at + '-' + index">
            <td class="whitespace-nowrap px-3 py-2 text-gray-500 dark:text-gray-400">{{ formatDate(event.at) }}</td>
            <td class="px-3 py-2 font-mono text-gray-800 dark:text-gray-200">
              <button
                v-if="event.ip"
                class="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
                title="点击复制来源 IP"
                type="button"
                @click="copyText(event.ip, '已复制来源 IP')"
              >
                <span>{{ event.ip }}</span>
                <i class="i-lucide-copy text-sm opacity-60" />
              </button>
              <span v-else>-</span>
            </td>
            <td class="px-3 py-2 font-mono text-gray-800 dark:text-gray-200">
              <button
                v-if="event.peer"
                class="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
                title="点击复制对端地址"
                type="button"
                @click="copyText(event.peer, '已复制对端地址')"
              >
                <span>{{ event.peer }}</span>
                <i class="i-lucide-copy text-sm opacity-60" />
              </button>
              <span v-else>-</span>
            </td>
            <td class="px-3 py-2">
              <span
                :class="
                  event.blocked
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-amber-600 dark:text-amber-400'
                "
                >{{ event.blocked ? '已限速' : '尝试' }}</span
              >
            </td>
          </tr>
        </VirtualTableRows>
      </table>
</VirtualTable>


  </div>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import AppPagination from '@/components/common/app_pagination.vue'
import { getSecurityEventsApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { copyText, showToast, formatDateTime } from '@/libs/tools'

const events = ref([])
const loading = ref(false)
const pagination = reactive({
  currentPage: 1,
  pageSize: 50,
  totalRecords: 0
})
const formatDate = (value) => (value ? formatDateTime(value) : '-')
const load = async (page = pagination.currentPage) => {
  loading.value = true
  try {
    const response = await getSecurityEventsApi({ page, pageSize: pagination.pageSize })
    if (!isOk(response)) throw new Error(msgOf(response, '加载安全事件失败'))
    const data = response.data || {}
    events.value = Array.isArray(data) ? data : data.records || []
    if (!Array.isArray(data)) {
      const pageInfo = data.pagination || {}
      pagination.currentPage = pageInfo.currentPage || 1
      pagination.pageSize = pageInfo.pageSize || pagination.pageSize
      pagination.totalRecords = pageInfo.totalRecords || 0
    } else {
      pagination.currentPage = 1
      pagination.totalRecords = events.value.length
    }
  } catch (error) {
    showToast(error.message || '加载安全事件失败', 'error')
  } finally {
    loading.value = false
  }
}

const handlePageChange = (page) => load(page)

const handleSizeChange = (size) => {
  pagination.pageSize = size
  pagination.currentPage = 1
  load(1)
}

onMounted(load)
</script>
