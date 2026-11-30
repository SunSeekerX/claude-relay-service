<template>
  <AppDialog
    :closable="!loading"
    :model-value="show"
    size="xl"
    title="新建 API Key"
    @close="handleClose"
  >
    <form id="user-create-apikey-form" class="space-y-4" @submit.prevent="handleSubmit(false)">
      <div>
        <label class="block text-sm font-medium text-gray-700 dark:text-gray-200" for="name">
          名称 *
        </label>
        <input
          id="name"
          v-model="form.name"
          class="form-input mt-1 w-full"
          :disabled="loading || !!newApiKey"
          placeholder="请输入 API Key 名称"
          required
          type="text"
        />
      </div>

      <div>
        <label
          class="block text-sm font-medium text-gray-700 dark:text-gray-200"
          for="description"
        >
          备注说明
        </label>
        <textarea
          id="description"
          v-model="form.description"
          class="form-input mt-1 w-full"
          :disabled="loading || !!newApiKey"
          placeholder="可选，记录此 Key 的用途"
          rows="3"
        ></textarea>
      </div>

      <div
        v-if="error"
        class="rounded-md border border-red-200 bg-red-50 p-3 dark:border-red-800 dark:bg-red-900/20"
      >
        <div class="flex">
          <div class="flex-shrink-0">
            <i aria-hidden="true" class="i-lucide-circle-x h-5 w-5 text-red-400" />
          </div>
          <div class="ml-3">
            <p class="text-sm text-red-700 dark:text-red-300">{{ error }}</p>
          </div>
        </div>
      </div>
    </form>

    <!-- 创建成功后展示新 API Key -->
    <div
      v-if="newApiKey"
      class="mt-5 rounded-md border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-900/20"
    >
      <div class="flex items-start">
        <div class="flex-shrink-0">
          <i aria-hidden="true" class="i-lucide-circle-check h-5 w-5 text-green-500" />
        </div>
        <div class="ml-3 min-w-0 flex-1">
          <h4 class="text-sm font-medium text-green-800 dark:text-green-300">
            API Key 创建成功
          </h4>
          <div class="mt-2">
            <p class="mb-2 text-sm text-green-700 dark:text-green-300">
              <strong>重要提示：</strong>请立即复制并保存此 API Key，关闭窗口后将无法再次查看完整明文。
            </p>
            <div
              class="rounded-md border border-green-300 bg-white p-3 dark:border-green-700 dark:bg-gray-800"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <code class="min-w-0 flex-1 select-all break-all font-mono text-sm text-gray-900 dark:text-gray-100">{{
                  newApiKey.key
                }}</code>
                <button
                  class="inline-flex flex-shrink-0 items-center rounded border border-transparent bg-green-100 px-3 py-1.5 text-sm font-medium text-green-700 hover:bg-green-200 focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2 dark:bg-green-900/40 dark:text-green-300 dark:hover:bg-green-900/60 dark:focus:ring-offset-gray-800"
                  type="button"
                  @click="copyToClipboard(newApiKey.key)"
                >
                  <i aria-hidden="true" class="i-lucide-copy mr-1.5" />
                  复制 Key
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <button
        v-if="newApiKey"
        class="btn btn-primary px-4 py-2 text-sm"
        type="button"
        @click="handleClose"
      >
        完成
      </button>
      <DialogSaveActions
        v-else
        :disabled="!form.name.trim()"
        :loading="loading"
        @cancel="handleClose"
        @save="handleSubmit"
      />
    </template>
  </AppDialog>
</template>

<script setup>
import { ref, reactive, watch } from 'vue'

import AppDialog from '@/components/common/app_dialog.vue'
import { useUserStore } from '@/stores/user'
import { isOk, msgOf } from '@/libs/http_envelope'
import { copyText, showToast } from '@/libs/tools'

const props = defineProps({
  show: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['close', 'created'])

const userStore = useUserStore()

const loading = ref(false)
const error = ref('')
const newApiKey = ref(null)

const form = reactive({
  name: '',
  description: ''
})

const resetForm = () => {
  form.name = ''
  form.description = ''
  error.value = ''
  newApiKey.value = null
}

const handleSubmit = async (closeAfter = false) => {
  if (newApiKey.value) {
    if (closeAfter) handleClose()
    return
  }
  if (!form.name.trim()) {
    error.value = '请输入 API Key 名称'
    return
  }

  loading.value = true
  error.value = ''

  try {
    const apiKeyData = {
      name: form.name.trim(),
      description: form.description.trim() || undefined
    }

    const result = await userStore.createApiKey(apiKeyData)

    if (isOk(result)) {
      newApiKey.value = result.data.apiKey
      showToast('API Key 创建成功', 'success')
      emit('created', newApiKey.value, closeAfter)
      if (closeAfter) emit('close')
    } else {
      error.value = msgOf(result, '创建 API Key 失败')
    }
  } catch (err) {
    console.error('Create API key error:', err)
    error.value =
      err.response?.data?.msg || err.response?.data?.message || err.message || '创建 API Key 失败'
  } finally {
    loading.value = false
  }
}

const copyToClipboard = (text) => {
  copyText(text, 'API Key 已复制到剪贴板')
}

const handleClose = () => {
  if (loading.value) return
  resetForm()
  emit('close')
}

watch(
  () => props.show,
  (newValue) => {
    if (newValue) {
      resetForm()
    }
  }
)
</script>
