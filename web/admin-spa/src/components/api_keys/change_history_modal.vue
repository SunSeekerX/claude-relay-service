<template>
  <ModalTransition @after-leave="onClosed">
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-4"
      @click.self="requestClose"
    >
      <div
        class="modal-content mx-auto flex h-[min(84dvh,760px)] w-full max-w-2xl flex-col p-3 dark:bg-gray-800 sm:p-4"
      >
        <div class="mb-3 flex shrink-0 items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-3">
              <div
                class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-purple-500 to-indigo-600"
              >
                <i class="i-lucide-scroll-text text-white" />
              </div>
              <div class="min-w-0">
                <h3 class="text-xl font-bold text-gray-900 dark:text-gray-100">变更记录</h3>
                <p class="truncate text-sm text-gray-500 dark:text-gray-400">
                  {{ apiKeyName || keyId }}
                </p>
              </div>
            </div>
          </div>
          <button
            aria-label="关闭"
            class="text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-200"
            type="button"
            @click="requestClose"
          >
            <i class="i-lucide-x text-xl" />
          </button>
        </div>

        <div class="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-1.5">
            <button
              :class="[
                'rounded-lg px-3 py-1 text-sm font-medium transition-colors',
                scope === 'all'
                  ? 'bg-blue-600 text-white'
                  : 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
              ]"
              type="button"
              @click="switchScope('all')"
            >
              全部变更
            </button>
            <button
              :class="[
                'rounded-lg px-3 py-1 text-sm font-medium transition-colors',
                scope === 'quota'
                  ? 'bg-blue-600 text-white'
                  : 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
              ]"
              type="button"
              @click="switchScope('quota')"
            >
              仅额度变化
            </button>
          </div>
          <button
            class="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1 text-sm font-medium text-indigo-700 transition-colors hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
            type="button"
            @click="openInUnifiedView"
          >
            <i class="i-lucide-arrow-up-right text-sm" />
            <span>在统一额度视图查看</span>
          </button>
        </div>

        <div class="modal-scroll-content custom-scrollbar min-h-0 flex-1">
          <div v-if="loading" class="py-12 text-center">
            <div class="loading-spinner mx-auto" />
            <p class="mt-3 text-sm text-gray-500 dark:text-gray-400">加载变更记录...</p>
          </div>

          <div
            v-else-if="items.length === 0"
            class="rounded-xl border border-dashed border-gray-200 py-12 text-center dark:border-gray-700"
          >
            <i class="i-lucide-inbox mb-3 text-3xl text-gray-300 dark:text-gray-600" />
            <p class="text-sm text-gray-500 dark:text-gray-400">暂无变更记录</p>
            <p class="mt-1 text-sm text-gray-400 dark:text-gray-500">
              快捷调整、编辑改额、额度卡核销、预付费充值和禁用/激活会记在这里
            </p>
          </div>

          <div v-else class="space-y-3">
            <div
              v-for="item in items"
              :key="item.id || item.time"
              class="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-900/40"
            >
              <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    :class="[
                      'inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-medium',
                      actionBadgeClass(item.action)
                    ]"
                  >
                    <i :class="[actionIcon(item.action), 'mr-1.5']" />
                    {{ actionLabel(item.action) }}
                  </span>
                  <span
                    v-if="sourceLabel(item.source)"
                    class="rounded bg-gray-100 px-2 py-0.5 text-sm text-gray-600 dark:bg-gray-800 dark:text-gray-300"
                  >
                    {{ sourceLabel(item.source) }}
                  </span>
                </div>
                <span class="whitespace-nowrap text-sm tabular-nums text-gray-500 dark:text-gray-400">
                  {{ formatDateTime(item.time) }}
                </span>
              </div>

              <p class="text-sm text-gray-700 dark:text-gray-200">
                {{ formatChangeSummary(item) }}
              </p>

              <div
                v-if="extractMetaEntries(item).length > 0"
                class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-500 dark:text-gray-400"
              >
                <span
                  v-for="meta in extractMetaEntries(item)"
                  :key="`${meta.label}-${meta.value}`"
                >
                  {{ meta.label }}：{{ meta.value }}
                </span>
              </div>

              <div
                class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-gray-400"
              >
                <span>
                  <i class="i-lucide-user mr-1" />
                  {{ formatOperator(item) }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="mt-3 shrink-0 border-t border-gray-100 pt-2 dark:border-gray-700">
          <AppPagination
            v-model:current-page="pagination.page"
            v-model:page-size="pagination.pageSize"
            :class="{ 'pointer-events-none opacity-50': loading }"
            :page-sizes="[20, 50, 100]"
            :total="pagination.total"
            @current-change="goPage"
            @size-change="handleSizeChange"
          />
        </div>

        <div
          class="mt-3 flex shrink-0 items-center justify-end gap-2 border-t border-gray-200 pt-3 dark:border-gray-700"
        >
          <button
            class="btn btn-secondary px-5 py-2 text-sm"
            type="button"
            @click="requestClose"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { ref, reactive, onMounted, onUnmounted } from 'vue'

import AppPagination from '@/components/common/app_pagination.vue'
import ModalTransition from '@/components/common/modal_transition.vue'
import {
  actionBadgeClass,
  actionIcon,
  actionLabel,
  extractMetaEntries,
  formatChangeSummary,
  formatOperator,
  sourceLabel
} from '@/libs/api_key_change_history'
import { registerModalEscape } from '@/libs/modal_escape'
import { formatDateTime, showToast } from '@/libs/tools'
import * as httpApis from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'

const props = defineProps({
  keyId: {
    type: String,
    required: true
  },
  apiKeyName: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['close', 'open-unified'])

const visible = ref(false)
const loading = ref(false)
const scope = ref('all')
const items = ref([])
const pagination = reactive({
  page: 1,
  pageSize: 20,
  total: 0,
  totalPages: 0
})
let loadSeq = 0
let releaseEsc = null

const requestClose = () => {
  visible.value = false
}
const onClosed = () => emit('close')

const openInUnifiedView = () => {
  emit('open-unified', { keyId: props.keyId, keyName: props.apiKeyName })
  requestClose()
}

onMounted(() => {
  visible.value = true
  releaseEsc = registerModalEscape(requestClose)
  loadHistory(1)
})

onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})

const loadHistory = async (page) => {
  const seq = ++loadSeq
  loading.value = true
  try {
    const result = await httpApis.getApiKeyChangeHistoryApi(props.keyId, {
      page,
      pageSize: pagination.pageSize,
      scope: scope.value
    })
    if (seq !== loadSeq) return
    if (isOk(result)) {
      items.value = result.data?.items || []
      const pageInfo = result.data?.pagination || {}
      pagination.page = pageInfo.page || page
      pagination.pageSize = pageInfo.pageSize || pagination.pageSize
      pagination.total = pageInfo.total || 0
      pagination.totalPages = pageInfo.totalPages || 0
    } else {
      showToast(msgOf(result, '加载变更记录失败'), 'error')
    }
  } catch (error) {
    if (seq !== loadSeq) return
    showToast('加载变更记录失败', 'error')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const switchScope = (nextScope) => {
  if (scope.value === nextScope) return
  scope.value = nextScope
  pagination.page = 1
  loadHistory(1)
}

const goPage = (page) => {
  if (page < 1 || (pagination.totalPages > 0 && page > pagination.totalPages)) return
  loadHistory(page)
}

const handleSizeChange = () => {
  pagination.page = 1
  loadHistory(1)
}
</script>
