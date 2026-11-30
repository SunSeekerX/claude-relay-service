<template>
  <ModalTransition>
    <div
      v-if="show"
      class="balance-script-dialog fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4"
      @click.self="emitClose"
    >
      <div
        class="modal-content flex h-[min(92dvh,900px)] w-full max-w-[720px] flex-col overflow-hidden rounded-2xl bg-white shadow-xl dark:bg-gray-900"
      >
        <div
          class="flex shrink-0 items-center justify-between gap-2 border-b border-gray-200 px-5 py-4 dark:border-gray-700"
        >
          <h3 class="truncate text-lg font-bold text-gray-900 dark:text-gray-100">
            配置余额脚本 - {{ account?.name || '' }}
          </h3>
          <button
            aria-label="关闭"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 disabled:opacity-50 dark:hover:bg-gray-800 dark:hover:text-gray-200"
            :disabled="saving"
            type="button"
            @click="emitClose"
          >
            <i class="i-lucide-x text-lg" />
          </button>
        </div>
        <div
          v-if="loadingConfig"
          class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-5 py-8 text-sm text-gray-500 dark:text-gray-400"
        >
          <i class="i-lucide-loader-circle animate-spin text-2xl text-indigo-500" />
          <span>正在加载余额脚本配置...</span>
        </div>
        <div v-else class="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <div class="grid gap-3 md:grid-cols-2">
        <div class="space-y-2">
          <label class="text-sm font-medium text-gray-700 dark:text-gray-200">API Key</label>
          <input v-model="form.apiKey" class="input-text" placeholder="access token / key" />
        </div>
        <div class="space-y-2">
          <label class="text-sm font-medium text-gray-700 dark:text-gray-200"
            >请求地址（baseUrl）</label
          >
          <input v-model="form.baseUrl" class="input-text" placeholder="https://api.example.com" />
        </div>
        <div class="space-y-2">
          <label class="text-sm font-medium text-gray-700 dark:text-gray-200">Token（可选）</label>
          <input v-model="form.token" class="input-text" placeholder="Bearer token" />
        </div>
        <div class="space-y-2">
          <label class="text-sm font-medium text-gray-700 dark:text-gray-200"
            >额外参数 (extra / userId)</label
          >
          <input v-model="form.extra" class="input-text" placeholder="用户ID等" />
        </div>
        <div class="space-y-2">
          <label class="text-sm font-medium text-gray-700 dark:text-gray-200">超时时间(秒)</label>
          <input v-model.number="form.timeoutSeconds" class="input-text" min="1" type="number" />
        </div>
        <div class="space-y-2">
          <label class="text-sm font-medium text-gray-700 dark:text-gray-200"
            >自动查询间隔(分钟)</label
          >
          <input
            v-model.number="form.autoIntervalMinutes"
            class="input-text"
            min="0"
            type="number"
          />
          <p class="text-sm text-gray-500 dark:text-gray-400">0 表示仅手动刷新</p>
        </div>
        <div class="text-sm text-gray-500 dark:text-gray-400 md:col-span-2">
          可用变量：{{ '{' }}{{ '{' }}baseUrl{{ '}' }}{{ '}' }}、{{ '{' }}{{ '{' }}apiKey{{ '}'
          }}{{ '}' }}、{{ '{' }}{{ '{' }}token{{ '}' }}{{ '}' }}、{{ '{' }}{{ '{' }}accountId{{ '}'
          }}{{ '}' }}、{{ '{' }}{{ '{' }}platform{{ '}' }}{{ '}' }}、{{ '{' }}{{ '{' }}extra{{ '}'
          }}{{ '}' }}
        </div>
      </div>

      <div>
        <div class="mb-2 flex items-center justify-between">
          <div class="text-sm font-semibold text-gray-800 dark:text-gray-100">提取器代码</div>
          <button
            class="rounded bg-gray-200 px-2 py-1 text-sm dark:bg-gray-700"
            @click="applyPreset"
          >
            使用示例
          </button>
        </div>
        <textarea
          v-model="form.scriptBody"
          class="min-h-[260px] w-full rounded-xl bg-gray-900 p-3 font-mono text-sm text-gray-100 shadow-inner focus:outline-none focus:ring-2 focus:ring-indigo-500"
          spellcheck="false"
        ></textarea>
        <div class="mt-1 text-sm text-gray-500 dark:text-gray-400">
          extractor 可返回：isValid、invalidMessage、remaining、unit、planName、total、used、extra
        </div>
      </div>

      <div v-if="testResult" class="rounded-lg bg-gray-50 p-3 text-sm dark:bg-gray-800/60">
        <div class="flex items-center justify-between">
          <span class="font-semibold">测试结果</span>
          <span
            :class="[
              'rounded px-2 py-0.5 text-sm',
              testResult.mapped?.status === 'success'
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-200'
                : 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-200'
            ]"
          >
            {{ formatTestStatus(testResult.mapped?.status) }}
          </span>
        </div>
        <div class="mt-2 text-sm text-gray-600 dark:text-gray-300">
          <div>余额: {{ displayAmount(testResult.mapped?.balance) }}</div>
          <div>单位: {{ testResult.mapped?.currency || '—' }}</div>
          <div v-if="testResult.mapped?.planName">套餐: {{ testResult.mapped.planName }}</div>
          <div v-if="testResult.mapped?.errorMessage" class="text-red-500">
            错误: {{ testResult.mapped.errorMessage }}
          </div>
        </div>
        <details class="text-sm text-gray-500 dark:text-gray-400">
          <summary class="cursor-pointer">查看 extractor 输出</summary>
          <pre class="mt-1 whitespace-pre-wrap break-all">{{
            formatJson(testResult.extracted)
          }}</pre>
        </details>
        <details class="text-sm text-gray-500 dark:text-gray-400">
          <summary class="cursor-pointer">查看原始响应</summary>
          <pre class="mt-1 whitespace-pre-wrap break-all">{{
            formatJson(testResult.response)
          }}</pre>
        </details>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-2 border-t border-gray-200 px-5 py-3 dark:border-gray-700">
        <button class="inline-flex h-10 items-center justify-center rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800" :disabled="loadingConfig || testing || saving" type="button" @click="testScript"><i v-if="testing" class="i-lucide-loader-circle animate-spin mr-1" />测试脚本</button>
        <DialogSaveActions
          class="ml-auto"
          :disabled="loadingConfig"
          :loading="saving"
          @cancel="emitClose"
          @save="saveConfig"
        />
      </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import ModalTransition from '@/components/common/modal_transition.vue'
import { onUnmounted, reactive, ref, watch } from 'vue'

import {
  getAccountBalanceScriptApi,
  updateAccountBalanceScriptApi,
  testAccountBalanceScriptApi
} from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { registerModalEscape } from '@/libs/modal_escape'
import { showToast } from '@/libs/tools'

const props = defineProps({
  show: { type: Boolean, default: false },
  account: { type: Object, default: () => ({}) }
})

const emit = defineEmits(['close', 'saved'])

const loadingConfig = ref(false)
const saving = ref(false)
const testing = ref(false)
const testResult = ref(null)
let loadSeq = 0

const presetScript = `({
  request: {
    url: "{{baseUrl}}/api/user/self",
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer {{apiKey}}",
      "New-Api-User": "{{extra}}"
    }
  },
  extractor: function (response) {
    if (response && response.success && response.data) {
      const quota = response.data.quota || 0;
      const used = response.data.used_quota || 0;
      return {
        planName: response.data.group || "默认套餐",
        remaining: quota / 500000,
        used: used / 500000,
        total: (quota + used) / 500000,
        unit: "USD"
      };
    }
    return {
      isValid: false,
      invalidMessage: (response && response.message) || "查询失败"
    };
  }
})`

const form = reactive({
  baseUrl: '',
  apiKey: '',
  token: '',
  extra: '',
  timeoutSeconds: 10,
  autoIntervalMinutes: 0,
  scriptBody: ''
})

const buildDefaultForm = () => ({
  baseUrl: '',
  apiKey: '',
  token: '',
  extra: '',
  timeoutSeconds: 10,
  autoIntervalMinutes: 0,
  // 默认给出示例脚本，字段保持清空，避免“上一个账户的配置污染当前账户”
  scriptBody: presetScript
})

const emitClose = () => {
  if (!saving.value) emit('close')
}

const resetForm = () => {
  Object.assign(form, buildDefaultForm())
  testResult.value = null
  saving.value = false
  testing.value = false
}

const loadConfig = async () => {
  if (!props.account?.id || !props.account?.platform) return
  const seq = ++loadSeq
  loadingConfig.value = true
  try {
    const res = await getAccountBalanceScriptApi(props.account.id, props.account.platform)
    if (seq !== loadSeq) return
    if (isOk(res) && res.data) {
      Object.assign(form, res.data)
    } else if (!isOk(res)) {
      showToast(msgOf(res, '加载余额脚本配置失败'), 'error')
    }
  } finally {
    if (seq === loadSeq) loadingConfig.value = false
  }
}

const saveConfig = async (closeAfter = false) => {
  if (!props.account?.id || !props.account?.platform) return
  saving.value = true
  const res = await updateAccountBalanceScriptApi(props.account.id, props.account.platform, {
    ...form
  })
  if (isOk(res)) {
    showToast('已保存', 'success')
    emit('saved', closeAfter)
  } else {
    showToast(msgOf(res, '保存失败'), 'error')
  }
  saving.value = false
}

const testScript = async () => {
  if (!props.account?.id || !props.account?.platform) return
  testing.value = true
  testResult.value = null
  const res = await testAccountBalanceScriptApi(props.account.id, props.account.platform, {
    ...form
  })
  if (isOk(res)) {
    testResult.value = res.data
    showToast('测试完成', 'success')
  } else {
    showToast(msgOf(res, '测试失败'), 'error')
  }
  testing.value = false
}

const applyPreset = () => {
  form.scriptBody = presetScript
}

const displayAmount = (val) => {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return '—'
  return Number(val).toFixed(2)
}

const TEST_STATUS_LABELS = {
  success: '成功',
  failed: '失败',
  error: '错误',
  invalid: '无效',
  timeout: '超时',
  unknown: '未知'
}
const formatTestStatus = (status) => TEST_STATUS_LABELS[status] || status || '未知'

const formatJson = (data) => {
  try {
    return JSON.stringify(data, null, 2)
  } catch (error) {
    return String(data)
  }
}

let releaseEsc = null
watch(
  () => props.show,
  (val) => {
    if (val) {
      if (!releaseEsc) releaseEsc = registerModalEscape(emitClose)
      resetForm()
      loadConfig()
    } else if (releaseEsc) {
      releaseEsc()
      releaseEsc = null
    }
  },
  { immediate: true }
)

onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})
</script>

<style scoped>



.input-text {
  @apply w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 shadow-sm transition focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:focus:border-indigo-500 dark:focus:ring-indigo-600;
}
</style>
