<template>
  <ModalTransition>
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-3"
      @click.self="close"
    >
      <div
        class="modal-content flex h-[min(760px,90dvh)] max-h-full w-full max-w-6xl flex-col p-4 dark:bg-gray-800"
      >
        <div class="mb-2 flex shrink-0 items-center justify-between gap-2">
          <h3 class="text-lg font-semibold text-gray-900 dark:text-gray-100">Key 轨迹</h3>
          <button
            aria-label="关闭"
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            type="button"
            @click="close"
          >
            <i class="i-lucide-x text-lg" />
          </button>
        </div>

        <div class="mb-2 flex shrink-0 flex-wrap items-center gap-1">
          <input
            v-model="apiKey"
            class="form-input w-96 max-w-full"
            placeholder="输入完整的新 Key 或旧 Key"
            @keyup.enter="search"
          />
          <button class="btn btn-primary" :disabled="loading" type="button" @click="search">
            查询
          </button>
          <button class="btn btn-secondary" :disabled="loading" type="button" @click="showAll">
            全部记录
          </button>
          <button class="btn btn-secondary" :disabled="loading" type="button" @click="toggleSort">
            {{ sortOrder === 'desc' ? '时间降序' : '时间升序' }}
          </button>
        </div>

        <div class="mb-2 min-h-14 shrink-0 text-sm text-gray-700 dark:text-gray-200">
          <p v-if="error" class="text-red-600 dark:text-red-400">{{ error }}</p>
          <template v-else-if="target">
            <div class="flex flex-wrap items-center gap-2">
              <button
                class="inline-flex items-center gap-1 font-medium text-gray-900 hover:text-blue-600 dark:text-gray-100 dark:hover:text-blue-400"
                title="点击复制 Key 名称"
                type="button"
                @click="copy(target.keyName)"
              >
                <span>{{ target.keyName }}</span>
                <i class="i-lucide-copy text-sm opacity-60" />
              </button>
              <span class="text-gray-600 dark:text-gray-300">{{
                target.ownerName || (target.ownerId ? '原用户 ' + target.ownerId : '独立 Key')
              }}</span>
              <span
                :class="
                  target.deleted
                    ? 'rounded bg-gray-100 px-1.5 py-0.5 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
                    : 'rounded bg-green-100 px-1.5 py-0.5 text-green-700 dark:bg-green-900/30 dark:text-green-300'
                "
                >{{ target.deleted ? '已删除' : '当前存在' }}</span
              >
              <button
                v-if="!target.deleted"
                class="btn btn-secondary"
                type="button"
                @click="rotation.open({ id: target.keyId, name: target.keyName })"
              >
                换发新 Key
              </button>
            </div>
            <div class="mt-0.5 text-gray-500 dark:text-gray-400">
              Key ID:
              <button
                class="inline-flex items-center gap-1 font-mono hover:text-blue-600 dark:hover:text-blue-400"
                title="点击复制 Key ID"
                type="button"
                @click="copy(target.keyId)"
              >
                <span>{{ target.keyId }}</span>
                <i class="i-lucide-copy text-sm opacity-60" />
              </button>
            </div>
          </template>
          <span v-else class="text-gray-500 dark:text-gray-400">{{
            apiKey || keyId
              ? '未找到此 Key'
              : '仅保留上线后的轨迹；输入完整 Key 可检索，表中显示凭据指纹'
          }}</span>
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
                <th class="whitespace-nowrap p-2">Key / 当时归属</th>
                <th class="whitespace-nowrap p-2">操作</th>
                <th class="whitespace-nowrap p-2">旧凭据指纹</th>
                <th class="whitespace-nowrap p-2">新凭据指纹</th>
                <th class="whitespace-nowrap p-2">操作人 / IP</th>
                <th class="whitespace-nowrap p-2">北京时间</th>
              </tr>
            </thead>
            <VirtualTableRows v-slot="{ row: row }">
              <tr :key="row.id" class="border-t border-gray-200 dark:border-gray-700">
                <td class="p-2">
                  <span
                    class="cursor-pointer font-medium hover:text-blue-600 dark:hover:text-blue-400"
                    title="点击复制 Key 名称"
                    @click="copy(row.keyName)"
                    >{{ row.keyName }}</span
                  >
                  <div class="text-gray-500 dark:text-gray-400">
                    {{ row.ownerName || (row.ownerId ? '原用户 ' + row.ownerId : '独立 Key') }}
                  </div>
                </td>
                <td class="whitespace-nowrap p-2">{{ actions[row.action] || row.action || '-' }}</td>
                <td class="whitespace-nowrap p-2 font-mono">
                  <span
                    v-if="row.oldHash"
                    class="cursor-pointer hover:text-blue-600 dark:hover:text-blue-400"
                    :title="`点击复制完整指纹：${row.oldHash}`"
                    @click="copy(row.oldHash)"
                    >{{ row.oldHash.slice(0, 12) }}...</span
                  >
                  <span v-else class="text-gray-400">-</span>
                </td>
                <td class="whitespace-nowrap p-2 font-mono">
                  <span
                    v-if="row.newHash"
                    class="cursor-pointer hover:text-blue-600 dark:hover:text-blue-400"
                    :title="`点击复制完整指纹：${row.newHash}`"
                    @click="copy(row.newHash)"
                    >{{ row.newHash.slice(0, 12) }}...</span
                  >
                  <span v-else class="text-gray-400">-</span>
                </td>
                <td class="p-2">
                  <span>{{ actors[row.actorKind] || row.actorKind || '-' }} {{ row.actorName }}</span>
                  <div
                    v-if="row.ip"
                    class="cursor-pointer font-mono text-gray-500 hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-400"
                    title="点击复制 IP"
                    @click="copy(row.ip)"
                  >
                    {{ row.ip }}
                  </div>
                </td>
                <td class="whitespace-nowrap p-2 tabular-nums">
                  <span
                    class="cursor-pointer hover:text-blue-600 dark:hover:text-blue-400"
                    title="点击复制时间"
                    @click="copy(formatBeijingDateTime(row.eventTime))"
                    >{{ formatBeijingDateTime(row.eventTime) || '-' }}</span
                  >
                </td>
              </tr>
            </VirtualTableRows>
            <tbody v-if="loading || error || !rows.length">
              <tr>
                <td
                  class="p-6 text-center text-gray-500 dark:text-gray-400"
                  :class="error ? 'text-red-600 dark:text-red-400' : ''"
                  colspan="6"
                >
                  {{ loading ? '正在加载 Key 轨迹...' : error || '暂无 Key 轨迹记录' }}
                </td>
              </tr>
            </tbody>
          </table>
        </VirtualTable>

        <div class="mt-3 flex shrink-0 flex-wrap items-center justify-end gap-1">
          <button class="btn btn-secondary" type="button" @click="close">关闭</button>
        </div>
      </div>
    </div>
  </ModalTransition>
  <RotateKeyModal ref="rotation" mode="admin" @rotated="load" />
</template>

<script setup>
import { onUnmounted, ref, watch } from 'vue'

import AppPagination from '@/components/common/app_pagination.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import { registerModalEscape } from '@/libs/modal_escape'
import { formatBeijingDateTime } from '@/libs/time'
import { copyText } from '@/libs/tools'
import RotateKeyModal from './rotate_key_modal.vue'
import { getKeyCredentialHistoryApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'

const visible = ref(false)
const apiKey = ref('')
const keyId = ref('')
const rows = ref([])
const target = ref(null)
const page = ref(1)
const pageSize = ref(20)
const total = ref(0)
const error = ref('')
const loading = ref(false)
const rotation = ref(null)
const sortOrder = ref('desc')

const actions = { create: '创建', rotate: '更换', delete: '删除', purge: '彻底删除' }
const actors = { admin: '管理员', user: '用户', key: '独立 Key', system: '系统' }

const copy = (value) => {
  if (value && !window.getSelection()?.toString()) return copyText(value)
}

let sequence = 0

const close = () => {
  visible.value = false
}

let releaseEsc = null
watch(visible, (open) => {
  if (open) {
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
  error.value = ''
  try {
    const response = await getKeyCredentialHistoryApi({
      apiKey: apiKey.value.trim(),
      keyId: keyId.value,
      page: page.value,
      pageSize: pageSize.value,
      sortOrder: sortOrder.value
    })
    if (run !== sequence) return
    if (!isOk(response)) {
      error.value = msgOf(response, 'Key 轨迹加载失败')
      rows.value = []
      total.value = 0
      return
    }
    rows.value = response.data?.rows || []
    total.value = Number(response.data?.total) || 0
    target.value = response.data?.target || null
  } catch (failure) {
    console.error('[key history]', failure)
    if (run === sequence) error.value = failure?.message || 'Key 轨迹加载失败'
  } finally {
    if (run === sequence) loading.value = false
  }
}

const toggleSort = () => {
  sortOrder.value = sortOrder.value === 'desc' ? 'asc' : 'desc'
  page.value = 1
  return load()
}

const search = () => {
  keyId.value = ''
  page.value = 1
  return load()
}

const showAll = () => {
  apiKey.value = ''
  return search()
}

const handleSizeChange = () => {
  page.value = 1
  return load()
}

const open = (row) => {
  keyId.value = row?.id ?? ''
  apiKey.value = ''
  rows.value = []
  target.value = null
  page.value = 1
  total.value = 0
  visible.value = true
  return load()
}

defineExpose({ open })
</script>
