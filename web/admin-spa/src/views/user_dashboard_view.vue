<template>
  <div class="h-full min-h-0 overflow-y-auto bg-gray-50 dark:bg-gray-900">
    <!-- 导航栏 -->
    <nav class="bg-white shadow dark:bg-gray-800">
      <div class="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div class="flex flex-wrap items-center justify-between gap-3 py-3">
          <div class="flex flex-wrap items-center gap-4">
            <div class="flex flex-shrink-0 items-center">
              <i
                aria-hidden="true"
                class="i-lucide-circle-check h-7 w-7 text-blue-600 dark:text-blue-400"
              />
              <span class="ml-2 text-lg font-bold text-gray-900 dark:text-white">Claude Relay</span>
            </div>
            <div class="flex flex-wrap items-center gap-1">
              <button
                :class="[
                  'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                  activeTab === 'overview'
                    ? 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300'
                    : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white'
                ]"
                type="button"
                @click="handleTabChange('overview')"
              >
                概览
              </button>
              <button
                :class="[
                  'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                  activeTab === 'api-keys'
                    ? 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300'
                    : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white'
                ]"
                type="button"
                @click="handleTabChange('api-keys')"
              >
                API Key
              </button>
              <button
                :class="[
                  'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                  activeTab === 'usage'
                    ? 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300'
                    : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white'
                ]"
                type="button"
                @click="handleTabChange('usage')"
              >
                用量统计
              </button>
              <button
                :class="[
                  'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                  activeTab === 'tutorial'
                    ? 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300'
                    : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white'
                ]"
                type="button"
                @click="handleTabChange('tutorial')"
              >
                使用教程
              </button>
            </div>
          </div>
          <div class="flex items-center gap-3">
            <div class="text-sm text-gray-700 dark:text-gray-300">
              你好，<span class="font-medium">{{ userStore.userName }}</span>
            </div>

            <!-- 主题切换按钮 -->
            <ThemeToggle mode="icon" />

            <button
              class="rounded-md px-3 py-1.5 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white"
              type="button"
              @click="showLogoutConfirm = true"
            >
              退出登录
            </button>
          </div>
        </div>
      </div>
    </nav>

    <!-- 主内容 -->
    <main class="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <!-- 概览 -->
      <div v-if="activeTab === 'overview'" class="space-y-4">
        <div>
          <h1 class="text-2xl font-semibold text-gray-900 dark:text-white">控制台概览</h1>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            查看账号状态、API Key 数量与累计用量
          </p>
        </div>

        <div v-if="overviewLoading" class="py-12 text-center">
          <i
            aria-hidden="true"
            class="i-lucide-loader-circle mx-auto h-8 w-8 animate-spin text-blue-600"
          />
          <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">正在加载账号概览...</p>
        </div>

        <template v-else>
          <!-- 统计卡片 -->
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-5">
            <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
              <div class="p-4">
                <div class="flex items-center">
                  <div class="flex-shrink-0">
                    <i aria-hidden="true" class="i-lucide-key h-6 w-6 text-green-500" />
                  </div>
                  <div class="ml-4 w-0 flex-1">
                    <dl>
                      <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                        可用 API Key
                      </dt>
                      <dd class="text-lg font-medium text-gray-900 dark:text-white">
                        {{ apiKeysStats.active }}
                      </dd>
                    </dl>
                  </div>
                </div>
              </div>
            </div>

            <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
              <div class="p-4">
                <div class="flex items-center">
                  <div class="flex-shrink-0">
                    <i aria-hidden="true" class="i-lucide-trash-2 h-6 w-6 text-gray-400" />
                  </div>
                  <div class="ml-4 w-0 flex-1">
                    <dl>
                      <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                        已删除 API Key
                      </dt>
                      <dd class="text-lg font-medium text-gray-900 dark:text-white">
                        {{ apiKeysStats.deleted }}
                      </dd>
                    </dl>
                  </div>
                </div>
              </div>
            </div>

            <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
              <div class="p-4">
                <div class="flex items-center">
                  <div class="flex-shrink-0">
                    <i aria-hidden="true" class="i-lucide-zap h-6 w-6 text-blue-500" />
                  </div>
                  <div class="ml-4 w-0 flex-1">
                    <dl>
                      <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                        累计请求数
                      </dt>
                      <dd class="text-lg font-medium text-gray-900 dark:text-white">
                        {{ formatNumber(userProfile?.totalUsage?.requests || 0) }}
                      </dd>
                    </dl>
                  </div>
                </div>
              </div>
            </div>

            <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
              <div class="p-4">
                <div class="flex items-center">
                  <div class="flex-shrink-0">
                    <i aria-hidden="true" class="i-lucide-tags h-6 w-6 text-purple-500" />
                  </div>
                  <div class="ml-4 w-0 flex-1">
                    <dl>
                      <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                        输入 Token
                      </dt>
                      <dd class="text-lg font-medium text-gray-900 dark:text-white">
                        {{ formatNumber(userProfile?.totalUsage?.inputTokens || 0) }}
                      </dd>
                    </dl>
                  </div>
                </div>
              </div>
            </div>

            <div class="overflow-hidden rounded-lg bg-white shadow dark:bg-gray-800">
              <div class="p-4">
                <div class="flex items-center">
                  <div class="flex-shrink-0">
                    <i aria-hidden="true" class="i-lucide-dollar-sign h-6 w-6 text-yellow-500" />
                  </div>
                  <div class="ml-4 w-0 flex-1">
                    <dl>
                      <dt class="truncate text-sm font-medium text-gray-500 dark:text-gray-400">
                        累计费用
                      </dt>
                      <dd class="text-lg font-medium text-gray-900 dark:text-white">
                        ${{ Number(userProfile?.totalUsage?.totalCost || 0).toFixed(4) }}
                      </dd>
                    </dl>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 账号信息 -->
          <div class="rounded-lg bg-white shadow dark:bg-gray-800">
            <div class="px-4 py-4 sm:p-5">
              <h3 class="text-lg font-medium leading-6 text-gray-900 dark:text-white">账号信息</h3>
              <div class="mt-4 border-t border-gray-200 dark:border-gray-700">
                <dl class="divide-y divide-gray-200 dark:divide-gray-700">
                  <div class="py-3.5 sm:grid sm:grid-cols-3 sm:gap-4">
                    <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">用户名</dt>
                    <dd class="mt-1 text-sm text-gray-900 dark:text-white sm:col-span-2 sm:mt-0">
                      {{ userProfile?.username || '-' }}
                    </dd>
                  </div>
                  <div class="py-3.5 sm:grid sm:grid-cols-3 sm:gap-4">
                    <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">显示名称</dt>
                    <dd class="mt-1 text-sm text-gray-900 dark:text-white sm:col-span-2 sm:mt-0">
                      {{ userProfile?.displayName || '-' }}
                    </dd>
                  </div>
                  <div class="py-3.5 sm:grid sm:grid-cols-3 sm:gap-4">
                    <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">邮箱</dt>
                    <dd class="mt-1 text-sm text-gray-900 dark:text-white sm:col-span-2 sm:mt-0">
                      {{ userProfile?.email || '-' }}
                    </dd>
                  </div>
                  <div class="py-3.5 sm:grid sm:grid-cols-3 sm:gap-4">
                    <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">角色</dt>
                    <dd class="mt-1 text-sm text-gray-900 dark:text-white sm:col-span-2 sm:mt-0">
                      <span
                        class="inline-flex items-center rounded-full bg-blue-100 px-2.5 py-0.5 text-sm font-medium text-blue-800 dark:bg-blue-900 dark:text-blue-200"
                      >
                        {{ roleLabel(userProfile?.role) }}
                      </span>
                    </dd>
                  </div>
                  <div class="py-3.5 sm:grid sm:grid-cols-3 sm:gap-4">
                    <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">注册时间</dt>
                    <dd class="mt-1 text-sm text-gray-900 dark:text-white sm:col-span-2 sm:mt-0">
                      {{ formatDate(userProfile?.createdAt) || '-' }}
                    </dd>
                  </div>
                  <div class="py-3.5 sm:grid sm:grid-cols-3 sm:gap-4">
                    <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">最后登录</dt>
                    <dd class="mt-1 text-sm text-gray-900 dark:text-white sm:col-span-2 sm:mt-0">
                      {{ formatDate(userProfile?.lastLoginAt) || '-' }}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- API Key 管理 -->
      <div v-else-if="activeTab === 'api-keys'">
        <UserApiKeysManager />
      </div>

      <!-- 用量统计 -->
      <div v-else-if="activeTab === 'usage'">
        <UserUsageStats />
      </div>

      <!-- 使用教程 -->
      <div v-else-if="activeTab === 'tutorial'" class="space-y-3">
        <TutorialView />
      </div>
    </main>

    <ConfirmModal
      cancel-text="取消"
      confirm-text="退出登录"
      message="确定要退出当前账号吗？"
      :show="showLogoutConfirm"
      title="确认退出登录"
      type="warning"
      @cancel="showLogoutConfirm = false"
      @confirm="handleLogout"
    />
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useUserStore } from '@/stores/user'
import { useThemeStore } from '@/stores/theme'
import { showToast, formatNumber, formatDate } from '@/libs/tools'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import ThemeToggle from '@/components/common/theme_toggle.vue'
import UserApiKeysManager from '@/components/user/user_api_keys_manager.vue'
import UserUsageStats from '@/components/user/user_usage_stats.vue'
import TutorialView from '@/views/tutorial_view.vue'

const router = useRouter()
const userStore = useUserStore()
const themeStore = useThemeStore()

const activeTab = ref('overview')
const overviewLoading = ref(true)
const showLogoutConfirm = ref(false)
const userProfile = ref(null)
const apiKeysStats = ref({ active: 0, deleted: 0 })

const isKeyDeleted = (key) =>
  key?.isDeleted === true || key?.isDeleted === 'true' || Boolean(key?.deletedAt)

const roleLabel = (role) => {
  if (role === 'admin') return '管理员'
  if (role === 'user' || !role) return '普通用户'
  return role
}

const handleTabChange = (tab) => {
  activeTab.value = tab
  if (tab === 'overview') {
    loadApiKeysStats()
  }
}

const handleLogout = async () => {
  showLogoutConfirm.value = false
  try {
    await userStore.logout()
    showToast('已退出登录', 'success')
    router.push('/user-login')
  } catch (error) {
    showToast('退出登录失败', 'error')
  }
}

const loadUserProfile = async () => {
  try {
    userProfile.value = await userStore.getUserProfile()
  } catch (error) {
    console.error('Failed to load user profile:', error)
    showToast('加载账号信息失败', 'error')
  }
}

const loadApiKeysStats = async () => {
  try {
    const allApiKeys = await userStore.getUserApiKeys(true)
    const activeKeys = allApiKeys.filter((key) => !isKeyDeleted(key) && key.isActive)
    const deletedKeys = allApiKeys.filter((key) => isKeyDeleted(key))
    apiKeysStats.value = { active: activeKeys.length, deleted: deletedKeys.length }
  } catch (error) {
    console.error('Failed to load API keys stats:', error)
    apiKeysStats.value = { active: 0, deleted: 0 }
  }
}

onMounted(async () => {
  themeStore.initTheme()
  overviewLoading.value = true
  try {
    await Promise.all([loadUserProfile(), loadApiKeysStats()])
  } finally {
    overviewLoading.value = false
  }
})
</script>
