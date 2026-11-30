<script setup>
import { onUnmounted, ref, watch } from 'vue'

import AppPagination from '@/components/common/app_pagination.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import { getUserKeyCredentialHistoryApi, getSelfKeyCredentialHistoryApi } from '@/libs/http_apis.js'
import { isOk, msgOf } from '@/libs/http_envelope.js'
import { registerModalEscape } from '@/libs/modal_escape.js'
import { formatBeijingDateTime } from '@/libs/time.js'

const props = defineProps({
  mode: { type: String, default: 'key' },
  apiKey: { type: String, default: '' }
})
const visible = ref(false)
const rows = ref([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(20)
const loading = ref(false)
const error = ref('')
const sortOrder = ref('desc')
const keyName = ref('')
let keyId = ''
let sequence = 0

const actors = { user: '账号操作', key: '持 Key 操作', admin: '管理员', system: '系统' }
const actions = { rotate: '更换', create: '创建', delete: '删除', purge: '删除' }

const close = () => {
  sequence += 1
  visible.value = false
  rows.value = []
  total.value = 0
  loading.value = false
  error.value = ''
}

let releaseEsc = null
watch(visible, (isOpen) => {
  if (isOpen) {
    if (!releaseEsc) releaseEsc = registerModalEscape(close)
  } else if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})
onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})

const load = async () => {
  const run = ++sequence
  loading.value = true
  rows.value = []
  error.value = ''
  try {
    const params = { page: page.value, pageSize: pageSize.value, sortOrder: sortOrder.value }
    const response =
      props.mode === 'user'
        ? await getUserKeyCredentialHistoryApi(keyId, params)
        : await getSelfKeyCredentialHistoryApi(props.apiKey, params)
    if (run !== sequence) return
    if (!isOk(response)) {
      error.value = msgOf(response, '换 Key 记录加载失败，请重试')
      total.value = 0
      return
    }
    rows.value = response.data?.rows || []
    total.value = Number(response.data?.total) || 0
  } catch (failure) {
    console.error('[key history]', failure)
    if (run === sequence) {
      error.value = failure?.message || '换 Key 记录加载失败，请重试'
      total.value = 0
    }
  } finally {
    if (run === sequence) loading.value = false
  }
}

const open = (row) => {
  keyId = row?.id ?? ''
  keyName.value = row?.name ?? ''
  page.value = 1
  sortOrder.value = 'desc'
  total.value = 0
  visible.value = true
  return load()
}

const toggleSort = () => {
  sortOrder.value = sortOrder.value === 'desc' ? 'asc' : 'desc'
  page.value = 1
  return load()
}

const handleSizeChange = () => {
  page.value = 1
  return load()
}

watch(() => props.apiKey, close)
defineExpose({ open, close })
</script>

<template>
  <ModalTransition>
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-3"
      @click.self="close"
    >
      <div
        class="modal-content flex h-[min(640px,90dvh)] max-h-full w-full max-w-4xl flex-col p-4 dark:bg-gray-800"
      >
        <div class="mb-3 flex shrink-0 items-center justify-between gap-2">
          <h3 class="truncate text-lg font-semibold text-gray-900 dark:text-gray-100">
            {{ keyName ? `${keyName} - 换 Key 记录` : '换 Key 记录' }}
          </h3>
          <button
            aria-label="关闭"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            type="button"
            @click="close"
          >
            <i class="i-lucide-x text-lg" />
          </button>
        </div>

        <div
          class="mb-2 flex shrink-0 flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
        >
          <span>历史凭据仅显示末 4 位；未保存尾号的旧记录显示“未记录”。</span>
          <button class="btn btn-secondary" :disabled="loading" type="button" @click="toggleSort">
            {{ sortOrder === 'desc' ? '时间降序' : '时间升序' }}
          </button>
          <button class="btn btn-secondary" :disabled="loading" type="button" @click="load">
            刷新
          </button>
        </div>

        <div class="mb-1 shrink-0">
          <AppPagination
            v-model:current-page="page"
            v-model:page-size="pageSize"
            :class="{ 'pointer-events-none opacity-50': loading }"
            :page-sizes="[20, 50, 100]"
            :total="total"
            @current-change="load"
            @size-change="handleSizeChange"
          />
        </div>

        <VirtualTable
          class="min-h-0 flex-1 overflow-auto rounded border border-gray-200 dark:border-gray-700"
          fill-height
          :row-key="(row) => row.id"
          :rows="rows"
        >
          <table class="w-full text-left text-sm text-gray-700 dark:text-gray-200">
            <thead class="sticky top-0 bg-gray-100 dark:bg-gray-900">
              <tr>
                <th class="whitespace-nowrap p-2">时间（北京时间）</th>
                <th class="whitespace-nowrap p-2">操作来源</th>
                <th class="whitespace-nowrap p-2">操作</th>
                <th class="whitespace-nowrap p-2">更换前</th>
                <th class="whitespace-nowrap p-2">更换后</th>
              </tr>
            </thead>
            <VirtualTableRows v-slot="{ row: row }">
              <tr :key="row.id" class="border-t border-gray-200 dark:border-gray-700">
                <td class="whitespace-nowrap p-2 tabular-nums">
                  {{ formatBeijingDateTime(row.eventTime) || '-' }}
                </td>
                <td class="whitespace-nowrap p-2">{{ actors[row.actorKind] ?? '未记录' }}</td>
                <td class="whitespace-nowrap p-2">{{ actions[row.action] ?? '未记录' }}</td>
                <td class="whitespace-nowrap p-2 font-mono">{{ row.oldKeyMasked || '未记录' }}</td>
                <td class="whitespace-nowrap p-2 font-mono">{{ row.newKeyMasked || '未记录' }}</td>
              </tr>
            </VirtualTableRows>
            <tbody v-if="loading || error || !rows.length">
              <tr>
                <td
                  class="p-6 text-center text-gray-500 dark:text-gray-400"
                  :class="error ? 'text-red-600 dark:text-red-400' : ''"
                  colspan="5"
                >
                  {{ loading ? '正在加载...' : error || '暂无换 Key 记录' }}
                </td>
              </tr>
            </tbody>
          </table>
        </VirtualTable>

        <div class="mt-3 flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button class="btn btn-secondary" type="button" @click="close">关闭</button>
        </div>
      </div>
    </div>
  </ModalTransition>
</template>
