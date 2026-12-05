<template>
  <AppDialog :model-value="show" size="xl" title="API Key 详情" @close="emit('close')">
    <div v-if="apiKey" class="space-y-4">
      <!-- 名称 -->
      <div>
        <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">名称</label>
        <p class="mt-1 text-sm text-gray-900 dark:text-gray-100">{{ apiKey.name }}</p>
      </div>

      <!-- 备注 -->
      <div v-if="apiKey.description">
        <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">备注说明</label>
        <p class="mt-1 text-sm text-gray-900 dark:text-gray-100">{{ apiKey.description }}</p>
      </div>

      <!-- API Key -->
      <div>
        <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">API Key</label>
        <div class="mt-1 flex flex-wrap items-center gap-2">
          <div class="min-w-0 flex-1">
            <div
              class="rounded-md border border-gray-300 bg-gray-50 p-3 dark:border-gray-600 dark:bg-gray-900/40"
            >
              <code
                v-if="showFullKey"
                class="select-all break-all font-mono text-sm text-gray-900 dark:text-gray-100"
                >{{ apiKey.key || '不可用' }}</code
              >
              <code v-else class="font-mono text-sm text-gray-900 dark:text-gray-100">{{
                apiKey.keyPreview || 'cr_****'
              }}</code>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <button
              v-if="apiKey.key"
              class="btn btn-secondary px-2.5 py-1.5 text-sm"
              type="button"
              @click="showFullKey = !showFullKey"
            >
              <i
                aria-hidden="true"
                :class="showFullKey ? 'i-lucide-eye-off mr-1' : 'i-lucide-eye mr-1'"
              />
              {{ showFullKey ? '隐藏' : '显示' }}
            </button>
            <button
              v-if="showFullKey && apiKey.key"
              class="btn btn-secondary px-2.5 py-1.5 text-sm"
              type="button"
              @click="copyToClipboard(apiKey.key)"
            >
              <i aria-hidden="true" class="i-lucide-copy mr-1" />
              复制
            </button>
          </div>
        </div>
        <p v-if="!apiKey.key" class="mt-1 text-sm text-gray-500 dark:text-gray-400">
          完整 API Key 仅在新建或更换 Key 时展示一次
        </p>
      </div>

      <!-- 状态 -->
      <div>
        <label class="block text-sm font-medium text-gray-700 dark:text-gray-200">状态</label>
        <div class="mt-1">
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
        </div>
      </div>

      <!-- 用量统计 -->
      <div v-if="apiKey.usage" class="border-t border-gray-200 pt-4 dark:border-gray-700">
        <label class="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-200"
          >用量统计</label
        >
        <div class="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span class="text-gray-500 dark:text-gray-400">请求数：</span>
            <span class="font-medium text-gray-900 dark:text-gray-100">{{
              formatNumber(apiKey.usage.requests || 0)
            }}</span>
          </div>
          <div>
            <span class="text-gray-500 dark:text-gray-400">输入 Token：</span>
            <span class="font-medium text-gray-900 dark:text-gray-100">{{
              formatNumber(apiKey.usage.inputTokens || 0)
            }}</span>
          </div>
          <div>
            <span class="text-gray-500 dark:text-gray-400">输出 Token：</span>
            <span class="font-medium text-gray-900 dark:text-gray-100">{{
              formatNumber(apiKey.usage.outputTokens || 0)
            }}</span>
          </div>
          <div>
            <span class="text-gray-500 dark:text-gray-400">总费用：</span>
            <span class="font-medium text-gray-900 dark:text-gray-100"
              >${{ Number(apiKey.usage.totalCost || 0).toFixed(4) }}</span
            >
          </div>
        </div>
      </div>

      <!-- 时间记录 -->
      <div class="space-y-2 border-t border-gray-200 pt-4 text-sm dark:border-gray-700">
        <div class="flex justify-between gap-4">
          <span class="text-gray-500 dark:text-gray-400">创建时间</span>
          <span class="whitespace-nowrap text-gray-900 dark:text-gray-100">{{
            formatDate(apiKey.createdAt) || '-'
          }}</span>
        </div>
        <div v-if="apiKey.lastUsedAt" class="flex justify-between gap-4">
          <span class="text-gray-500 dark:text-gray-400">最后使用</span>
          <span class="whitespace-nowrap text-gray-900 dark:text-gray-100">{{
            formatDate(apiKey.lastUsedAt)
          }}</span>
        </div>
        <div v-if="apiKey.expiresAt" class="flex justify-between gap-4">
          <span class="text-gray-500 dark:text-gray-400">过期时间</span>
          <span
            :class="[
              'whitespace-nowrap font-medium',
              new Date(apiKey.expiresAt) < new Date()
                ? 'text-red-600 dark:text-red-400'
                : 'text-gray-900 dark:text-gray-100'
            ]"
          >
            {{ formatDate(apiKey.expiresAt) }}
          </span>
        </div>
      </div>
    </div>

    <template #footer>
      <button class="btn btn-secondary px-4 py-2 text-sm" type="button" @click="emit('close')">
        关闭
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { ref, watch } from 'vue'

import AppDialog from '@/components/common/app_dialog.vue'
import { copyText, formatNumber, formatDate } from '@/libs/tools'

const props = defineProps({
  show: {
    type: Boolean,
    default: false
  },
  apiKey: {
    type: Object,
    default: null
  }
})

const emit = defineEmits(['close'])

const showFullKey = ref(false)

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

const copyToClipboard = (text) => {
  copyText(text, 'API Key 已复制到剪贴板')
}

watch(
  () => [props.show, props.apiKey?.id],
  () => {
    showFullKey.value = false
  }
)
</script>
