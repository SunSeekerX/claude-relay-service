<template>
  <button
    v-if="mode === 'key' && (apiKey || pending)"
    class="btn btn-secondary px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
    :disabled="disabled && !pending"
    :title="disabled && !pending ? disabledTitle : ''"
    type="button"
    @click="open()"
  >
    {{ pending ? '恢复换 Key 结果' : '更换 Key' }}
  </button>
  <AppDialog :closable="!busy" :model-value="visible" size="lg" title="更换 API Key" @close="close">
    <div class="space-y-3 text-sm text-gray-700 dark:text-gray-200">
      <template v-if="newKey">
        <div
          class="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-300"
        >
          <p class="font-medium">更换成功，旧 Key 已立即失效。</p>
          <p class="mt-1">
            此新 Key 仅展示一次，关闭窗口后无法再次查看完整明文，请先复制并更新客户端配置。
          </p>
        </div>
        <div
          class="rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-900/60"
        >
          <div class="mb-2 flex items-center justify-between gap-2">
            <span class="text-sm font-medium text-gray-600 dark:text-gray-300">新的 API Key</span>
            <button class="btn btn-primary h-8 px-3 text-sm" type="button" @click="copyNewKey">
              <i :class="copied ? 'i-lucide-check mr-1.5' : 'i-lucide-copy mr-1.5'" />
              {{ copied ? '已复制' : '复制新 Key' }}
            </button>
          </div>
          <code
            class="block cursor-pointer select-all break-all rounded bg-white p-2.5 font-mono text-sm text-gray-900 ring-1 ring-gray-200 dark:bg-gray-800 dark:text-gray-100 dark:ring-gray-700"
            title="点击复制新 Key"
            @click="copy(newKey)"
          >
            {{ newKey }}
          </code>
        </div>
      </template>

      <template v-else>
        <div
          v-if="targetName || targetId"
          class="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2.5 dark:border-gray-700 dark:bg-gray-900/50"
        >
          <div class="text-sm font-medium text-gray-900 dark:text-gray-100">
            目标 Key：{{ targetName || targetId }}
          </div>
          <div
            v-if="targetName && targetId"
            class="mt-0.5 break-all font-mono text-sm text-gray-500 dark:text-gray-400"
          >
            ID：{{ targetId }}
          </div>
        </div>
        <p>
          {{
            pending
              ? '上次结果尚未确认。请在 10 分钟内恢复同一次请求；逾期请联系管理员处理。'
              : '确认生成全新 Key？更换后旧 Key 将立即失效，原有额度、用量、订单和限制均保持不变。'
          }}
        </p>
        <p v-if="mode === 'key'" class="text-gray-500 dark:text-gray-400">
          账号所属 Key 请登录账号管理页进行操作。
        </p>
        <p
          v-if="error"
          class="rounded-lg bg-red-50 px-3 py-2 text-red-600 dark:bg-red-900/20 dark:text-red-400"
        >
          {{ error }}
        </p>
      </template>
    </div>

    <template #footer>
      <button class="btn btn-secondary" :disabled="busy" type="button" @click="close">关闭</button>
      <button v-if="!newKey" class="btn btn-primary" :disabled="busy" type="button" @click="submit">
        {{ busy ? '处理中...' : pending ? '恢复结果' : '确认更换' }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { ref } from 'vue'

import AppDialog from '@/components/common/app_dialog.vue'
import { copyText } from '@/libs/tools'
import { regenerateAdminKeyApi, regenerateUserKeyApi, regenerateSelfKeyApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'

const props = defineProps({
  mode: { type: String, default: 'key' },
  apiKey: { type: String, default: '' },
  disabled: { type: Boolean, default: false },
  disabledTitle: { type: String, default: '' }
})
const emit = defineEmits(['rotated'])

const visible = ref(false)
const busy = ref(false)
const newKey = ref('')
const copied = ref(false)
const error = ref('')
const pending = ref(null)
const targetName = ref('')
const targetId = ref('')
let keyId = ''
const storageKey = 'crsKeyRotationPending'

if (props.mode === 'key') {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
    if (saved && typeof saved.apiKey === 'string' && typeof saved.requestId === 'string') {
      pending.value = saved
    }
  } catch (failure) {
    console.error('[key rotation]', failure)
  }
}

const markCopied = () => {
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 2000)
}

const copyNewKey = async () => {
  if (!newKey.value) return
  const ok = await copyText(newKey.value, '新 API Key 已复制')
  if (ok) markCopied()
}

const copy = async (value) => {
  if (window.getSelection()?.toString()) return
  const ok = await copyText(value, '新 API Key 已复制')
  if (ok) markCopied()
}

const close = () => {
  if (busy.value) return
  visible.value = false
}

const open = (row) => {
  if (props.mode !== 'key' && keyId !== row?.id) pending.value = null
  keyId = row?.id ?? ''
  targetId.value = keyId
  targetName.value = row?.name || ''
  newKey.value = ''
  copied.value = false
  error.value = ''
  visible.value = true
}

const submit = async () => {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (!pending.value) {
      const request = { apiKey: props.apiKey, keyId, requestId: crypto.randomUUID() }
      if (props.mode === 'key') sessionStorage.setItem(storageKey, JSON.stringify(request))
      pending.value = request
    }
    const request = pending.value
    const response = await (props.mode === 'admin'
      ? regenerateAdminKeyApi(request.keyId, request.requestId)
      : props.mode === 'user'
        ? regenerateUserKeyApi(request.keyId, request.requestId)
        : regenerateSelfKeyApi(request.apiKey, request.requestId))
    if (!isOk(response)) {
      error.value = msgOf(response, '更换失败，请重试同一次请求')
      if ([400, 401, 403, 404, 409].includes(response?.code)) {
        pending.value = null
        if (props.mode === 'key') sessionStorage.removeItem(storageKey)
      }
      return
    }
    newKey.value = response.data.key
    emit('rotated', response.data)
    pending.value = null
    if (props.mode === 'key') sessionStorage.removeItem(storageKey)
  } catch (failure) {
    console.error('[key rotation]', failure)
    error.value = failure.response?.data?.msg ?? failure.message ?? '结果尚未确认，请恢复同一次请求'
    if ([400, 401, 403, 404, 409].includes(failure.response?.status)) {
      pending.value = null
      if (props.mode === 'key') sessionStorage.removeItem(storageKey)
    }
  } finally {
    busy.value = false
  }
}

defineExpose({ open })
</script>
