<template>
  <ModalTransition>
    <div
      v-if="show"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      @click.self="handleClose"
    >
      <div
        class="modal-panel flex h-[min(76dvh,640px)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl dark:bg-gray-800"
        @click.stop
      >
        <!-- 头部 -->
        <div
          class="flex shrink-0 items-center justify-between border-b border-gray-200 px-6 py-4 dark:border-gray-700"
        >
          <h3 class="text-lg font-semibold text-gray-900 dark:text-gray-100">
            <i class="i-lucide-tags mr-2 text-purple-500" />
            标签管理
          </h3>
          <button
            aria-label="关闭"
            class="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
            type="button"
            @click="handleClose"
          >
            <i class="i-lucide-x" />
          </button>
        </div>

        <!-- 内容 -->
        <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          <!-- 新增标签 -->
          <div class="mb-4 flex gap-2">
            <input
              v-model="newTagInput"
              class="form-input flex-1"
              placeholder="输入新标签名称"
              type="text"
              @keyup.enter="createTag"
            />
            <button
              class="shrink-0 rounded-lg bg-purple-500 px-4 py-2 text-sm font-medium text-white hover:bg-purple-600 disabled:opacity-50"
              :disabled="!newTagInput.trim() || creating || processing"
              type="button"
              @click="createTag"
            >
              <i v-if="creating" class="i-lucide-loader-circle mr-1 animate-spin" />
              <i v-else class="i-lucide-plus mr-1" />
              新增
            </button>
          </div>

          <div v-if="loading" class="py-5 text-center">
            <i class="i-lucide-loader-circle animate-spin text-2xl text-gray-400" />
            <p class="mt-2 text-gray-500 dark:text-gray-400">加载中...</p>
          </div>

          <div v-else-if="tags.length === 0" class="py-5 text-center">
            <i class="i-lucide-tag text-4xl text-gray-300 dark:text-gray-600" />
            <p class="mt-2 text-gray-500 dark:text-gray-400">暂无标签</p>
          </div>

          <div v-else class="space-y-2">
            <div
              v-for="tag in tags"
              :key="tag.name"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 dark:border-gray-700 dark:bg-gray-700/50"
            >
              <div class="flex min-w-0 items-center gap-2.5">
                <i class="i-lucide-tag shrink-0 text-purple-500" />
                <span class="truncate font-medium text-gray-700 dark:text-gray-200">{{
                  tag.name
                }}</span>
                <span
                  class="shrink-0 rounded-full bg-purple-100 px-2 py-0.5 text-sm text-purple-700 dark:bg-purple-900/30 dark:text-purple-300"
                >
                  {{ tag.count }} 个 Key
                </span>
              </div>
              <div class="flex shrink-0 items-center gap-1">
                <button
                  class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm text-gray-600 transition-colors hover:bg-blue-100 hover:text-blue-700 dark:text-gray-300 dark:hover:bg-blue-900/30 dark:hover:text-blue-400"
                  :disabled="processing"
                  type="button"
                  @click="startRename(tag)"
                >
                  <i class="i-lucide-pen-line" />
                  <span>重命名</span>
                </button>
                <button
                  class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm text-red-600 transition-colors hover:bg-red-100 dark:text-red-400 dark:hover:bg-red-900/30"
                  :disabled="processing"
                  type="button"
                  @click="confirmDelete(tag)"
                >
                  <i class="i-lucide-trash-2" />
                  <span>删除</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 底部 -->
        <div
          class="flex shrink-0 items-center justify-between gap-2 border-t border-gray-200 px-6 py-3.5 dark:border-gray-700"
        >
          <span class="text-sm text-gray-500 dark:text-gray-400">
            标签新增、重命名与删除会立即生效
          </span>
          <button
            class="btn btn-secondary px-4 py-1.5 text-sm"
            :disabled="creating || processing"
            type="button"
            @click="handleClose"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  </ModalTransition>

  <!-- 删除确认弹窗 -->
  <ConfirmModal
    cancel-text="取消"
    confirm-text="确定删除"
    :message="`此操作将从 ${confirmingTag?.count || 0} 个 API Key 中移除该标签，不可恢复。`"
    :show="showDeleteConfirm"
    :title="`删除标签「${confirmingTag?.name || ''}」`"
    type="danger"
    @cancel="showDeleteConfirm = false"
    @confirm="executeDelete"
  />

  <!-- 重命名弹窗 -->
  <ModalTransition>
    <div
      v-if="showRenameModal"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      @click.self="showRenameModal = false"
    >
      <div class="modal-panel w-full max-w-md rounded-2xl bg-white p-4 shadow-2xl dark:bg-gray-800">
        <h3 class="mb-4 text-lg font-semibold text-gray-900 dark:text-white">重命名标签</h3>
        <div class="mb-4">
          <label class="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
            新名称
          </label>
          <input
            v-model="newTagName"
            class="form-input w-full"
            placeholder="请输入新标签名称"
            type="text"
            @keyup.enter="executeRename(false)"
          />
        </div>
        <div class="flex justify-end gap-3">
          <DialogSaveActions
            :disabled="!newTagName.trim()"
            :loading="processing"
            @cancel="showRenameModal = false"
            @save="executeRename"
          />
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { onUnmounted, ref, watch } from 'vue'

import ModalTransition from '@/components/common/modal_transition.vue'
import {
  getApiKeyTagsDetailsApi,
  createApiKeyTagApi,
  deleteApiKeyTagApi,
  renameApiKeyTagApi
} from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { registerModalEscape } from '@/libs/modal_escape'
import { showToast } from '@/libs/tools'
import ConfirmModal from '@/components/common/confirm_modal.vue'

const props = defineProps({
  show: { type: Boolean, default: false }
})

const emit = defineEmits(['close', 'updated'])

const loading = ref(false)
const processing = ref(false)
const creating = ref(false)
const tags = ref([])
const newTagInput = ref('')
const showDeleteConfirm = ref(false)
const showRenameModal = ref(false)
const confirmingTag = ref(null)
const renamingTag = ref(null)
const newTagName = ref('')

const loadTags = async () => {
  loading.value = true
  const res = await getApiKeyTagsDetailsApi()
  loading.value = false
  if (isOk(res)) {
    tags.value = res.data
  }
}

const createTag = async () => {
  if (!newTagInput.value.trim()) return

  creating.value = true
  const res = await createApiKeyTagApi(newTagInput.value.trim())
  creating.value = false

  if (isOk(res)) {
    showToast('标签创建成功', 'success')
    newTagInput.value = ''
    loadTags()
    emit('updated')
    return true
  } else {
    showToast(msgOf(res, '创建失败'), 'error')
  }
  return false
}

const confirmDelete = (tag) => {
  confirmingTag.value = tag
  showDeleteConfirm.value = true
}

const executeDelete = async () => {
  if (!confirmingTag.value) return

  showDeleteConfirm.value = false
  processing.value = true
  const tagName = confirmingTag.value.name
  const res = await deleteApiKeyTagApi(tagName)
  processing.value = false

  if (isOk(res)) {
    showToast(`标签「${tagName}」已删除`, 'success')
    tags.value = tags.value.filter((t) => t.name !== tagName)
    confirmingTag.value = null
    emit('updated')
  } else {
    showToast(msgOf(res, '删除失败'), 'error')
  }
}

const startRename = (tag) => {
  renamingTag.value = tag
  newTagName.value = tag.name
  showRenameModal.value = true
}

const executeRename = async (closeAfter = false) => {
  if (!renamingTag.value || !newTagName.value.trim()) return

  processing.value = true
  const oldName = renamingTag.value.name
  const submittedName = newTagName.value.trim()
  const res = await renameApiKeyTagApi(oldName, submittedName)
  processing.value = false

  if (isOk(res)) {
    showToast('标签已重命名', 'success')
    renamingTag.value = { ...renamingTag.value, name: submittedName }
    if (closeAfter) showRenameModal.value = false
    loadTags()
    emit('updated')
  } else {
    showToast(msgOf(res, '重命名失败'), 'error')
  }
}

const handleClose = () => {
  confirmingTag.value = null
  emit('close')
}

let releaseMainEsc = null
let releaseRenameEsc = null

watch(
  () => props.show,
  (val) => {
    if (val) {
      if (!releaseMainEsc) {
        releaseMainEsc = registerModalEscape(() => {
          handleClose()
          return true
        })
      }
      confirmingTag.value = null
      newTagInput.value = ''
      loadTags()
    } else {
      showRenameModal.value = false
      showDeleteConfirm.value = false
      if (releaseMainEsc) {
        releaseMainEsc()
        releaseMainEsc = null
      }
    }
  },
  { immediate: true }
)

watch(showRenameModal, (open) => {
  if (open) {
    if (!releaseRenameEsc) {
      releaseRenameEsc = registerModalEscape(() => {
        showRenameModal.value = false
        return true
      })
    }
  } else if (releaseRenameEsc) {
    releaseRenameEsc()
    releaseRenameEsc = null
  }
})

onUnmounted(() => {
  if (releaseRenameEsc) {
    releaseRenameEsc()
    releaseRenameEsc = null
  }
  if (releaseMainEsc) {
    releaseMainEsc()
    releaseMainEsc = null
  }
})
</script>
