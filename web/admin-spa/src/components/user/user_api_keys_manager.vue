<template>
  <div class="space-y-6">
    <div class="sm:flex sm:items-center">
      <div class="sm:flex-auto">
        <h1 class="text-2xl font-semibold text-gray-900 dark:text-gray-100">我的 API Key</h1>
        <p class="mt-2 text-sm text-gray-700 dark:text-gray-200">
          管理用于访问中转服务的 API Key，支持查看详情、换 Key 与追踪记录
        </p>
      </div>
      <div class="mt-4 sm:ml-16 sm:mt-0 sm:flex-none">
        <button
          class="inline-flex items-center justify-center rounded-md border border-transparent bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto dark:focus:ring-offset-gray-800"
          :disabled="activeApiKeysCount >= maxApiKeys"
          type="button"
          @click="showCreateModal = true"
        >
          <i aria-hidden="true" class="i-lucide-plus -ml-1 mr-2 h-4 w-4" />
          新建 API Key
        </button>
      </div>
    </div>

    <!-- API Key 数量限制提示 -->
    <div
      v-if="activeApiKeysCount >= maxApiKeys"
      class="rounded-md border border-yellow-200 bg-yellow-50 p-4 dark:border-yellow-800 dark:bg-yellow-900/20"
    >
      <div class="flex">
        <div class="flex-shrink-0">
          <i aria-hidden="true" class="i-lucide-triangle-alert h-5 w-5 text-yellow-500" />
        </div>
        <div class="ml-3">
          <p class="text-sm text-yellow-700 dark:text-yellow-300">
            您的可用 API Key 已达到上限（{{ maxApiKeys }} 个）。请先删除不需要的 Key 再新建。
          </p>
        </div>
      </div>
    </div>

    <!-- 加载中 -->
    <div v-if="loading" class="py-12 text-center">
      <i
        aria-hidden="true"
        class="i-lucide-loader-circle mx-auto h-8 w-8 animate-spin text-blue-600"
      />
      <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">正在加载 API Key 列表...</p>
    </div>

    <!-- API Key 列表 -->
    <div
      v-else-if="sortedApiKeys.length > 0"
      class="overflow-hidden bg-white shadow sm:rounded-md dark:bg-gray-800"
    >
      <ul class="list-none divide-y divide-gray-200 pl-0 dark:divide-gray-700" role="list">
        <li v-for="apiKey in sortedApiKeys" :key="apiKey.id" class="px-5 py-4">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="flex min-w-0 items-start sm:items-center">
              <div class="mt-1.5 flex-shrink-0 sm:mt-0">
                <div
                  :class="[
                    'h-2 w-2 rounded-full',
                    isKeyDeleted(apiKey)
                      ? 'bg-gray-400'
                      : !apiKey.isActive
                        ? 'bg-red-500'
                        : isKeyExpired(apiKey)
                          ? 'bg-amber-500'
                          : 'bg-green-500'
                  ]"
                ></div>
              </div>
              <div class="ml-3.5 min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <p class="truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                    {{ apiKey.name }}
                  </p>
                  <span
                    v-if="isKeyDeleted(apiKey)"
                    class="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-sm font-medium text-gray-800 dark:bg-gray-700 dark:text-gray-300"
                  >
                    已删除
                  </span>
                  <span
                    v-else-if="!apiKey.isActive"
                    class="inline-flex items-center rounded-full bg-red-100 px-2.5 py-0.5 text-sm font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300"
                  >
                    已禁用
                  </span>
                  <span
                    v-else-if="isKeyExpired(apiKey)"
                    class="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-sm font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                  >
                    已过期
                  </span>
                </div>
                <div class="mt-1">
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ apiKey.description || '暂无备注' }}
                  </p>
                  <div
                    class="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-gray-400"
                  >
                    <span>创建：{{ formatDate(apiKey.createdAt) || '-' }}</span>
                    <span v-if="isKeyDeleted(apiKey)"
                      >删除：{{ formatDate(apiKey.deletedAt) || '-' }}</span
                    >
                    <span v-else-if="apiKey.lastUsedAt"
                      >最后使用：{{ formatDate(apiKey.lastUsedAt) }}</span
                    >
                    <span v-else>尚未使用</span>
                    <span v-if="apiKey.expiresAt && !isKeyDeleted(apiKey)"
                      >过期：{{ formatDate(apiKey.expiresAt) }}</span
                    >
                    <span
                      v-if="
                        !isKeyDeleted(apiKey) &&
                        apiKey.selfRenewal?.enabled &&
                        getUserSelfRenewReason(apiKey)
                      "
                      class="text-amber-600 dark:text-amber-400"
                    >
                      {{ getUserSelfRenewReason(apiKey) }}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div class="flex flex-wrap items-center justify-end gap-3">
              <!-- 用量概览 -->
              <div class="text-right text-sm text-gray-500 dark:text-gray-400">
                <div>{{ formatNumber(apiKey.usage?.requests || 0) }} 次请求</div>
                <div v-if="apiKey.usage?.totalCost">
                  ${{ Number(apiKey.usage.totalCost).toFixed(4) }}
                </div>
              </div>

              <!-- 操作 -->
              <div class="flex flex-wrap items-center gap-1">
                <button
                  class="btn btn-secondary px-2.5 py-1.5 text-sm"
                  type="button"
                  @click="showApiKey(apiKey)"
                >
                  <i aria-hidden="true" class="i-lucide-eye mr-1" />
                  详情
                </button>
                <button
                  v-if="!isKeyDeleted(apiKey) && apiKey.selfRenewal?.enabled"
                  class="btn btn-primary px-2.5 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                  :disabled="!apiKey.selfRenewal.canRenew || renewingKeyId === apiKey.id"
                  :title="getUserSelfRenewReason(apiKey)"
                  type="button"
                  @click="handleUserSelfRenew(apiKey)"
                >
                  {{
                    renewingKeyId === apiKey.id
                      ? '续期中...'
                      : `续期 +${apiKey.selfRenewal.renewalDays}天`
                  }}
                </button>
                <button
                  class="btn btn-secondary px-2.5 py-1.5 text-sm"
                  :disabled="isKeyDeleted(apiKey)"
                  type="button"
                  @click="credentialHistory.open(apiKey)"
                >
                  换 Key 记录
                </button>
                <button
                  v-if="!isKeyDeleted(apiKey)"
                  class="btn btn-secondary px-2.5 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                  :disabled="!apiKey.isActive || isKeyExpired(apiKey)"
                  :title="
                    !apiKey.isActive
                      ? '已禁用 Key 不能自助更换'
                      : isKeyExpired(apiKey)
                        ? '已过期 Key 不能自助更换，请先续期或联系管理员'
                        : ''
                  "
                  type="button"
                  @click="keyRotation.open(apiKey)"
                >
                  更换 Key
                </button>
                <button
                  v-if="!isKeyDeleted(apiKey) && apiKey.isActive && allowUserDeleteApiKeys"
                  class="inline-flex items-center rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-sm font-medium text-red-600 transition-colors hover:bg-red-100 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/40"
                  type="button"
                  @click="deleteApiKey(apiKey)"
                >
                  <i aria-hidden="true" class="i-lucide-trash-2 mr-1" />
                  删除
                </button>
              </div>
            </div>
          </div>
        </li>
      </ul>
    </div>

    <!-- 空态 -->
    <div v-else class="py-12 text-center">
      <i
        aria-hidden="true"
        class="i-lucide-key mx-auto h-12 w-12 text-gray-400 dark:text-gray-500"
      />
      <h3 class="mt-2 text-sm font-medium text-gray-900 dark:text-gray-100">暂无 API Key</h3>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
        创建一个 API Key 即可开始调用服务。
      </p>
      <div class="mt-6">
        <button
          class="inline-flex items-center rounded-md border border-transparent bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
          type="button"
          @click="showCreateModal = true"
        >
          <i aria-hidden="true" class="i-lucide-plus -ml-1 mr-2 h-4 w-4" />
          新建 API Key
        </button>
      </div>
    </div>

    <!-- 弹窗 -->
    <RotateKeyModal ref="keyRotation" mode="user" @rotated="loadApiKeys" />
    <CustomerCredentialHistoryModal ref="credentialHistory" mode="user" />
    <CreateApiKeyModal
      :show="showCreateModal"
      @close="showCreateModal = false"
      @created="handleApiKeyCreated"
    />

    <ViewApiKeyModal
      :api-key="selectedApiKey"
      :show="showViewModal"
      @close="showViewModal = false"
    />

    <ConfirmModal
      cancel-text="取消"
      confirm-text="确认删除"
      :message="`确定删除 API Key「${selectedApiKey?.name || ''}」吗？删除后该 Key 将立即失效。`"
      :show="showDeleteModal"
      title="删除 API Key"
      type="danger"
      @cancel="showDeleteModal = false"
      @confirm="handleDeleteConfirm"
    />
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useUserStore } from '@/stores/user'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast, formatNumber, formatDate } from '@/libs/tools'
import CreateApiKeyModal from './create_api_key_modal.vue'
import ViewApiKeyModal from './view_api_key_modal.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import RotateKeyModal from '@/components/api_keys/rotate_key_modal.vue'
import CustomerCredentialHistoryModal from '@/components/api_keys/customer_credential_history_modal.vue'

const keyRotation = ref(null)
const credentialHistory = ref(null)

const userStore = useUserStore()

const loading = ref(true)
const apiKeys = ref([])
const maxApiKeys = computed(() => userStore.config?.maxApiKeysPerUser || 5)
const allowUserDeleteApiKeys = computed(() => userStore.config?.allowUserDeleteApiKeys === true)

const showCreateModal = ref(false)
const showViewModal = ref(false)
const showDeleteModal = ref(false)
const selectedApiKey = ref(null)
const renewingKeyId = ref('')

const getUserSelfRenewReason = (key) => {
  const renewal = key?.selfRenewal
  if (!renewal?.enabled || renewal.canRenew) return ''
  if (renewal.disabledReason === 'key_disabled') return 'Key 已禁用，不可续期'
  if (renewal.disabledReason === 'pending_activation') return '未激活无需续期'
  if (renewal.disabledReason === 'no_expiry') return '永不过期无需续期'
  if (renewal.disabledReason === 'max_expiry_reached') {
    return `有效期已达上限（${renewal.maxExpiryDays}天）`
  }
  if (renewal.disabledReason === 'cooldown' && renewal.nextRenewalAt) {
    return `续期冷却至 ${formatDate(renewal.nextRenewalAt)}`
  }
  return ''
}

const handleUserSelfRenew = async (key) => {
  if (!key?.id || !key.selfRenewal?.canRenew || renewingKeyId.value) return
  renewingKeyId.value = key.id
  try {
    const res = await userStore.selfRenewApiKey(key.id)
    if (isOk(res)) {
      showToast(`自助续期成功，新到期时间：${formatDate(res.data?.expireAfter)}`, 'success')
      await loadApiKeys()
    } else {
      showToast(msgOf(res, '自助续期失败'), 'error')
      await loadApiKeys()
    }
  } catch (error) {
    showToast(error?.message || '自助续期失败', 'error')
  } finally {
    renewingKeyId.value = ''
  }
}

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

const sortedApiKeys = computed(() => {
  return [...apiKeys.value].sort((a, b) => {
    const dateA = new Date(a.createdAt)
    const dateB = new Date(b.createdAt)
    return dateB - dateA
  })
})

const activeApiKeysCount = computed(() => {
  return apiKeys.value.filter((key) => !isKeyDeleted(key)).length
})

const loadApiKeys = async () => {
  loading.value = true
  try {
    apiKeys.value = await userStore.getUserApiKeys(true)
  } catch (error) {
    console.error('Failed to load API keys:', error)
    showToast('加载 API Key 列表失败', 'error')
  } finally {
    loading.value = false
  }
}

const showApiKey = (apiKey) => {
  selectedApiKey.value = apiKey
  showViewModal.value = true
}

const deleteApiKey = (apiKey) => {
  selectedApiKey.value = apiKey
  showDeleteModal.value = true
}

const handleDeleteConfirm = async () => {
  try {
    const result = await userStore.deleteApiKey(selectedApiKey.value.id)

    if (isOk(result)) {
      showToast('API Key 已删除', 'success')
      await loadApiKeys()
    } else {
      showToast(msgOf(result, '删除 API Key 失败'), 'error')
    }
  } catch (error) {
    console.error('Failed to delete API key:', error)
    showToast('删除 API Key 失败', 'error')
  } finally {
    showDeleteModal.value = false
    selectedApiKey.value = null
  }
}

const handleApiKeyCreated = async (apiKey, closeAfter) => {
  if (closeAfter) {
    showCreateModal.value = false
    selectedApiKey.value = apiKey
    showViewModal.value = true
  }
  await loadApiKeys()
}

onMounted(() => {
  loadApiKeys()
})
</script>
