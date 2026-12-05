<template>
  <ModalTransition @after-leave="onClosed">
    <div
      v-if="visible"
      class="modal fixed inset-0 z-50 flex items-center justify-center p-4"
      @click.self="!loading && requestClose()"
    >
      <div class="modal-content mx-auto flex max-h-[90vh] w-full max-w-md flex-col p-4">
        <div class="mb-3 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div
              class="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-green-500 to-green-600"
            >
              <i class="i-lucide-clock text-white" />
            </div>
            <h3 class="text-xl font-bold text-gray-900 dark:text-gray-100">续期 API Key</h3>
          </div>
          <button
            class="text-gray-400 transition-colors hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
            :disabled="loading"
            @click="requestClose"
          >
            <i class="i-lucide-x text-xl" />
          </button>
        </div>

        <div class="modal-scroll-content custom-scrollbar flex-1 space-y-3">
          <div
            class="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20"
          >
            <div class="flex items-start gap-3">
              <div
                class="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-blue-500"
              >
                <i class="i-lucide-info text-sm text-white" />
              </div>
              <div>
                <h4 class="mb-1 font-semibold text-gray-800 dark:text-gray-100">API Key 信息</h4>
                <p class="text-sm text-gray-700 dark:text-gray-200">
                  {{ apiKey.name }}
                </p>
                <p class="mt-1 text-sm text-gray-600 dark:text-gray-300">
                  当前过期时间：{{
                    currentExpiresAt ? formatExpireDate(currentExpiresAt) : '永不过期'
                  }}
                </p>
              </div>
            </div>
          </div>

          <div>
            <label class="mb-3 block text-sm font-semibold text-gray-700 dark:text-gray-200"
              >续期时长</label
            >
            <CustomDropdown
              v-model="form.renewDuration"
              accent="green"
              icon="i-lucide-clock"
              :options="renewDurationOptions"
              placeholder="续期时长"
              @change="updateRenewExpireAt"
            />
            <div v-if="form.renewDuration === 'custom'" class="mt-3">
              <AppDateRangePicker
                v-model="form.customExpireDate"
                class="w-full"
                :min="minDateTime"
                mode="single"
                :presets="false"
                @change="updateCustomRenewExpireAt"
              />
            </div>
            <p v-if="form.newExpiresAt" class="mt-2 text-sm text-gray-500 dark:text-gray-400">
              新的过期时间：{{ formatExpireDate(form.newExpiresAt) }}
            </p>
          </div>

          <div
            v-if="!currentIsActive"
            class="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-200"
          >
            <p class="font-medium">
              <i class="i-lucide-triangle-alert mr-1" />
              当前 Key 处于手动禁用状态，仅续期不会自动恢复启用。
            </p>
            <label class="mt-2 flex cursor-pointer items-center gap-2">
              <input
                v-model="form.enableKey"
                class="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700"
                type="checkbox"
              />
              <span>续期时同时恢复启用此 Key</span>
            </label>
          </div>
        </div>

        <div class="flex items-center gap-2 border-t border-gray-200 pt-3 dark:border-gray-700">
          <DialogSaveActions
            class="w-full"
            :disabled="!form.renewDuration || (form.renewDuration === 'custom' && !form.newExpiresAt)"
            :loading="loading"
            @cancel="requestClose"
            @save="renewApiKey"
          />
        </div>
      </div>
    </div>
  </ModalTransition>
</template>

<script setup>
import { ref, reactive, computed, watch, onMounted, onUnmounted } from 'vue'

import ModalTransition from '@/components/common/modal_transition.vue'
import AppDateRangePicker from '@/components/common/app_date_range_picker.vue'
import { registerModalEscape } from '@/libs/modal_escape'
import { showToast } from '@/libs/tools'
import {
  formatLocalDateTime,
  toStoreDateTime,
  localDateTimeInputToISOString
} from '@/libs/time'
import * as httpApis from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'

const props = defineProps({
  apiKey: {
    type: Object,
    required: true
  }
})

const emit = defineEmits(['close', 'success'])

// 弹窗进入/退出动画：挂载后置 visible 触发进入，关闭时先播退出动画再通知父级卸载
const visible = ref(false)
const loading = ref(false)
const requestClose = () => {
  if (loading.value) return
  visible.value = false
}
const onClosed = () => emit('close')

let releaseEsc = null
onMounted(() => {
  visible.value = true
  releaseEsc = registerModalEscape(requestClose)
})
onUnmounted(() => {
  if (releaseEsc) {
    releaseEsc()
    releaseEsc = null
  }
})

const renewDurationOptions = [
  { value: '7d', label: '延长 7 天' },
  { value: '30d', label: '延长 30 天' },
  { value: '90d', label: '延长 90 天' },
  { value: '180d', label: '延长 180 天' },
  { value: '365d', label: '延长 365 天' },
  { value: 'custom', label: '自定义日期' },
  { value: 'permanent', label: '设为永不过期' }
]

// 弹窗当前展示/提交所使用的实时状态（点击「保存」不关闭弹窗时就地同步，避免仍显示手动禁用或重复提交 isActive）
const currentIsActive = ref(!!props.apiKey.isActive)
const currentExpiresAt = ref(props.apiKey.expiresAt || null)

// 表单数据
const form = reactive({
  renewDuration: '30d',
  customExpireDate: '',
  newExpiresAt: null,
  enableKey: false
})

watch(
  () => [props.apiKey?.id, props.apiKey?.isActive, props.apiKey?.expiresAt],
  ([, isActive, expiresAt]) => {
    currentIsActive.value = !!isActive
    currentExpiresAt.value = expiresAt || null
    if (currentIsActive.value) {
      form.enableKey = false
    }
  }
)

// 计算最小日期时间（保留供后续校验；选择器本身不限制 min）
const minDateTime = computed(() => {
  // 如果有当前过期时间且未过期，从当前过期时间开始
  if (currentExpiresAt.value && new Date(currentExpiresAt.value) > new Date()) {
    return toStoreDateTime(currentExpiresAt.value)
  }
  // 否则从现在开始
  return toStoreDateTime(new Date(Date.now() + 60_000))
})

// 格式化过期日期
const formatExpireDate = (dateString) => formatLocalDateTime(dateString, 'YYYY-MM-DD HH:mm') || '-'

// 更新续期后的过期时间
const updateRenewExpireAt = () => {
  if (!form.renewDuration) {
    form.newExpiresAt = null
    return
  }

  if (form.renewDuration === 'permanent') {
    form.newExpiresAt = null
    return
  }

  if (form.renewDuration === 'custom') {
    form.newExpiresAt = form.customExpireDate
      ? localDateTimeInputToISOString(form.customExpireDate)
      : null
    return
  }

  // 计算新的过期时间
  const baseDate =
    currentExpiresAt.value && new Date(currentExpiresAt.value) > new Date()
      ? new Date(currentExpiresAt.value)
      : new Date()

  const duration = form.renewDuration
  const match = duration.match(/(\d+)([dhmy])/)

  if (match) {
    const [, value, unit] = match
    const num = parseInt(value)

    switch (unit) {
      case 'd':
        baseDate.setDate(baseDate.getDate() + num)
        break
      case 'h':
        baseDate.setHours(baseDate.getHours() + num)
        break
      case 'm':
        baseDate.setMonth(baseDate.getMonth() + num)
        break
      case 'y':
        baseDate.setFullYear(baseDate.getFullYear() + num)
        break
    }

    form.newExpiresAt = baseDate.toISOString()
  }
}

// 更新自定义续期时间
const updateCustomRenewExpireAt = () => {
  if (form.customExpireDate) {
    form.newExpiresAt = localDateTimeInputToISOString(form.customExpireDate)
  }
}

// 续期 API Key
const renewApiKey = async (closeAfter = false) => {
  loading.value = true

  try {
    const nextExpiresAt = form.renewDuration === 'permanent' ? null : form.newExpiresAt
    const shouldEnable = !currentIsActive.value && form.enableKey
    const data = {
      expiresAt: nextExpiresAt
    }
    if (shouldEnable) {
      data.isActive = true
    }

    const result = await httpApis.updateApiKeyApi(props.apiKey.id, data)

    if (isOk(result)) {
      currentExpiresAt.value = nextExpiresAt
      if (shouldEnable) {
        currentIsActive.value = true
        form.enableKey = false
      }
      emit('success', {
        keyId: props.apiKey.id,
        expiresAt: nextExpiresAt,
        isActive: shouldEnable ? true : currentIsActive.value,
        closeAfter
      })
      if (closeAfter) visible.value = false
    } else {
      showToast(msgOf(result, '续期失败'), 'error')
    }
  } catch (error) {
    showToast('续期失败', 'error')
  } finally {
    loading.value = false
  }
}

// 初始化
updateRenewExpireAt()
</script>
