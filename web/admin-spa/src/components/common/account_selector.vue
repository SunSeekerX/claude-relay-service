<template>
  <div ref="triggerRef" class="relative">
    <!-- 选择器主体 -->
    <button
      :aria-controls="dropdownId"
      :aria-expanded="showDropdown"
      aria-haspopup="dialog"
      class="form-input flex w-full cursor-pointer items-center justify-between border-transparent text-left dark:border-transparent dark:bg-gray-700 dark:text-gray-200"
      :class="{ 'opacity-50': disabled }"
      :disabled="disabled"
      type="button"
      @click="!disabled && toggleDropdown()"
    >
      <span
        class="min-w-0 flex-1 truncate"
        :class="
          modelValue ? 'text-gray-900 dark:text-gray-200' : 'text-gray-500 dark:text-gray-400'
        "
        :title="selectedLabel"
        >{{ selectedLabel }}</span
      >
      <i
        class="i-lucide-chevron-down text-gray-400 transition-transform duration-200 dark:text-gray-500"
        :class="{ 'rotate-180': showDropdown }"
      />
    </button>

    <!-- 下拉菜单 -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition ease-out duration-100"
        enter-from-class="transform opacity-0 scale-95"
        enter-to-class="transform opacity-100 scale-100"
        leave-active-class="transition ease-in duration-75"
        leave-from-class="transform opacity-100 scale-100"
        leave-to-class="transform opacity-0 scale-95"
      >
        <div
          v-if="showDropdown"
          :id="dropdownId"
          ref="dropdownRef"
          :aria-label="placeholder"
          class="absolute z-50 flex flex-col overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg dark:border-gray-600 dark:bg-gray-800"
          role="dialog"
          :style="dropdownStyle"
        >
          <!-- 搜索框 -->
          <div class="flex-shrink-0 border-b border-gray-200 p-3 dark:border-gray-600">
            <div class="relative">
              <input
                ref="searchInput"
                v-model="searchQuery"
                class="form-input w-full border-transparent text-sm dark:border-transparent dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-400"
                placeholder="搜索账号名称..."
                style="padding-left: 40px; padding-right: 36px"
                type="text"
                @input="handleSearch"
              />
              <i
                class="input-affix-icon input-affix-icon--left i-lucide-search"
              />
              <button
                v-if="searchQuery"
                class="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-400"
                type="button"
                @click="clearSearch"
              >
                <i class="i-lucide-x text-sm" />
              </button>
            </div>
          </div>

          <!-- 选项列表 -->
          <div :aria-label="placeholder" class="custom-scrollbar min-h-0 flex-1 overflow-y-auto" role="listbox">
            <!-- 特殊选项 -->
            <div
              v-if="specialOptionsList.length > 0"
              class="border-b border-gray-200 dark:border-gray-600"
            >
              <div
                v-for="option in specialOptionsList"
                :key="`special-${option.value}`"
                :aria-selected="modelValue === option.value"
                class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                :class="{ 'bg-blue-50 dark:bg-blue-900/20': modelValue === option.value }"
               role="option" tabindex="0" @click="selectAccount(option.value)" @keydown.enter.prevent="selectAccount(option.value)" @keydown.space.prevent="selectAccount(option.value)">
                <span class="text-gray-700 dark:text-gray-300">{{ option.label }}</span>
                <span
                  v-if="option.description"
                  class="ml-2 text-sm text-gray-400 dark:text-gray-500"
                >
                  {{ option.description }}
                </span>
              </div>
            </div>

            <!-- 默认选项 -->
            <div
              :aria-selected="!modelValue"
              class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
              :class="{ 'bg-blue-50 dark:bg-blue-900/20': !modelValue }"
             role="option" tabindex="0" @click="selectAccount(null)" @keydown.enter.prevent="selectAccount(null)" @keydown.space.prevent="selectAccount(null)">
              <span class="text-gray-700 dark:text-gray-300">{{ defaultOptionText }}</span>
            </div>

            <!-- 分组选项 -->
            <div v-if="filteredGroups.length > 0">
              <div
                class="bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-500 dark:bg-gray-700 dark:text-gray-400"
              >
                调度分组
              </div>
              <div
                v-for="group in filteredGroups"
                :key="`group:${group.id}`"
                :aria-selected="modelValue === `group:${group.id}`"
                class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                :class="{ 'bg-blue-50 dark:bg-blue-900/20': modelValue === `group:${group.id}` }"
               role="option" tabindex="0" @click="selectAccount(`group:${group.id}`)" @keydown.enter.prevent="selectAccount(`group:${group.id}`)" @keydown.space.prevent="selectAccount(`group:${group.id}`)">
                <div class="flex items-center justify-between">
                  <span class="text-gray-700 dark:text-gray-300">{{ group.name }}</span>
                  <span class="text-sm text-gray-500 dark:text-gray-400"
                    >{{ group.memberCount || 0 }} 个成员</span
                  >
                </div>
              </div>
            </div>

            <!-- OAuth 账号 -->
            <div v-if="filteredOAuthAccounts.length > 0">
              <div
                class="bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-500 dark:bg-gray-700 dark:text-gray-400"
              >
                {{ oauthSectionTitle }}
              </div>
              <div
                v-for="account in filteredOAuthAccounts"
                :key="account.id"
                :aria-selected="modelValue === account.id"
                class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                :class="{ 'bg-blue-50 dark:bg-blue-900/20': modelValue === account.id }"
               role="option" tabindex="0" @click="selectAccount(account.id)" @keydown.enter.prevent="selectAccount(account.id)" @keydown.space.prevent="selectAccount(account.id)">
                <div class="flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <span class="text-gray-700 dark:text-gray-300">{{ account.name }}</span>
                    <span
                      class="ml-2 rounded-full px-2 py-0.5 text-sm"
                      :class="getAccountStatusBadgeClass(account)"
                    >
                      {{ getAccountStatusText(account) }}
                    </span>
                  </div>
                  <span class="shrink-0 whitespace-nowrap text-sm text-gray-400 dark:text-gray-500">
                    {{ formatDate(account.createdAt) }}
                  </span>
                </div>
              </div>
            </div>

            <!-- Console 账号（仅 Claude） -->
            <div v-if="platform === 'claude' && filteredConsoleAccounts.length > 0">
              <div
                class="bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-500 dark:bg-gray-700 dark:text-gray-400"
              >
                Claude Console 专属账号
              </div>
              <div
                v-for="account in filteredConsoleAccounts"
                :key="account.id"
                :aria-selected="modelValue === `console:${account.id}`"
                class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                :class="{
                  'bg-blue-50 dark:bg-blue-900/20': modelValue === `console:${account.id}`
                }"
               role="option" tabindex="0" @click="selectAccount(`console:${account.id}`)" @keydown.enter.prevent="selectAccount(`console:${account.id}`)" @keydown.space.prevent="selectAccount(`console:${account.id}`)">
                <div class="flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <span class="text-gray-700 dark:text-gray-300">{{ account.name }}</span>
                    <span
                      class="ml-2 rounded-full px-2 py-0.5 text-sm"
                      :class="getAccountStatusBadgeClass(account)"
                    >
                      {{ getAccountStatusText(account) }}
                    </span>
                  </div>
                  <span class="shrink-0 whitespace-nowrap text-sm text-gray-400 dark:text-gray-500">
                    {{ formatDate(account.createdAt) }}
                  </span>
                </div>
              </div>
            </div>

            <!-- OpenAI-Responses 账号（仅 OpenAI） -->
            <div v-if="platform === 'openai' && filteredOpenAIResponsesAccounts.length > 0">
              <div
                class="bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-500 dark:bg-gray-700 dark:text-gray-400"
              >
                OpenAI-Responses 专属账号
              </div>
              <div
                v-for="account in filteredOpenAIResponsesAccounts"
                :key="account.id"
                :aria-selected="modelValue === `responses:${account.id}`"
                class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                :class="{
                  'bg-blue-50 dark:bg-blue-900/20': modelValue === `responses:${account.id}`
                }"
               role="option" tabindex="0" @click="selectAccount(`responses:${account.id}`)" @keydown.enter.prevent="selectAccount(`responses:${account.id}`)" @keydown.space.prevent="selectAccount(`responses:${account.id}`)">
                <div class="flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <span class="text-gray-700 dark:text-gray-300">{{ account.name }}</span>
                    <span
                      class="ml-2 rounded-full px-2 py-0.5 text-sm"
                      :class="getAccountStatusBadgeClass(account)"
                    >
                      {{ getAccountStatusText(account) }}
                    </span>
                  </div>
                  <span class="shrink-0 whitespace-nowrap text-sm text-gray-400 dark:text-gray-500">
                    {{ formatDate(account.createdAt) }}
                  </span>
                </div>
              </div>
            </div>

            <!-- Gemini-API 账号（仅 Gemini） -->
            <div v-if="platform === 'gemini' && filteredGeminiApiAccounts.length > 0">
              <div
                class="bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-500 dark:bg-gray-700 dark:text-gray-400"
              >
                Gemini-API 专属账号
              </div>
              <div
                v-for="account in filteredGeminiApiAccounts"
                :key="account.id"
                :aria-selected="modelValue === `api:${account.id}`"
                class="cursor-pointer px-4 py-2 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                :class="{
                  'bg-blue-50 dark:bg-blue-900/20': modelValue === `api:${account.id}`
                }"
               role="option" tabindex="0" @click="selectAccount(`api:${account.id}`)" @keydown.enter.prevent="selectAccount(`api:${account.id}`)" @keydown.space.prevent="selectAccount(`api:${account.id}`)">
                <div class="flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <span class="text-gray-700 dark:text-gray-300">{{ account.name }}</span>
                    <span
                      class="ml-2 rounded-full px-2 py-0.5 text-sm"
                      :class="getAccountStatusBadgeClass(account)"
                    >
                      {{ getAccountStatusText(account) }}
                    </span>
                  </div>
                  <span class="shrink-0 whitespace-nowrap text-sm text-gray-400 dark:text-gray-500">
                    {{ formatDate(account.createdAt) }}
                  </span>
                </div>
              </div>
            </div>

            <!-- 无搜索结果 -->
            <div
              v-if="searchQuery && !hasResults"
              class="px-4 py-8 text-center text-gray-500 dark:text-gray-400"
            >
              <i class="i-lucide-search mb-2 text-2xl" />
              <p class="text-sm">没有找到匹配的账号</p>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted, useId } from 'vue'
import { formatDate } from '@/libs/tools'

const props = defineProps({
  modelValue: {
    type: String,
    default: ''
  },
  platform: {
    type: String,
    required: true,
    validator: (value) =>
      ['claude', 'gemini', 'openai', 'bedrock', 'droid', 'grok', 'antigravity'].includes(value)
  },
  accounts: {
    type: Array,
    default: () => []
  },
  groups: {
    type: Array,
    default: () => []
  },
  disabled: {
    type: Boolean,
    default: false
  },
  placeholder: {
    type: String,
    default: '请选择账号'
  },
  defaultOptionText: {
    type: String,
    default: '使用共享账号池'
  },
  specialOptions: {
    type: Array,
    default: () => []
  }
})

const emit = defineEmits(['update:modelValue'])

const showDropdown = ref(false)
const searchQuery = ref('')
const searchInput = ref(null)
const dropdownRef = ref(null)
const dropdownStyle = ref({})
const triggerRef = ref(null)
const dropdownId = useId()
const lastDirection = ref('') // 记住上次的显示方向
const specialOptionsList = computed(() => props.specialOptions || [])

// 获取选中的标签
const selectedLabel = computed(() => {
  const matchedSpecial = specialOptionsList.value.find(
    (option) => option.value === props.modelValue
  )
  if (matchedSpecial) {
    return matchedSpecial.label
  }

  // 如果没有选中值，显示默认选项文本
  if (!props.modelValue) return props.defaultOptionText

  // 分组
  if (props.modelValue.startsWith('group:')) {
    const groupId = props.modelValue.substring(6)
    const group = props.groups.find((g) => g.id === groupId)
    return group ? `${group.name} (${group.memberCount || 0} 个成员)` : '未找到所选分组，请重新选择'
  }

  // Console 账号
  if (props.modelValue.startsWith('console:')) {
    const accountId = props.modelValue.substring(8)
    const account = props.accounts.find(
      (a) => a.id === accountId && a.platform === 'claude-console'
    )
    return account ? `${account.name} (${getAccountStatusText(account)})` : '未找到所选账号，请重新选择'
  }

  // OpenAI-Responses 账号
  if (props.modelValue.startsWith('responses:')) {
    const accountId = props.modelValue.substring(10)
    const account = props.accounts.find(
      (a) => a.id === accountId && a.platform === 'openai-responses'
    )
    return account ? `${account.name} (${getAccountStatusText(account)})` : '未找到所选账号，请重新选择'
  }

  // Gemini-API 账号
  if (props.modelValue.startsWith('api:')) {
    const accountId = props.modelValue.substring(4)
    const account = props.accounts.find((a) => a.id === accountId && a.platform === 'gemini-api')
    return account ? `${account.name} (${getAccountStatusText(account)})` : '未找到所选账号，请重新选择'
  }

  // OAuth 账号
  const account = props.accounts.find((a) => a.id === props.modelValue)
  return account ? `${account.name} (${getAccountStatusText(account)})` : '未找到所选账号，请重新选择'
})

const OAUTH_SECTION_TITLES = {
  claude: 'Claude OAuth 专属账号',
  openai: 'OpenAI 专属账号',
  droid: 'Droid 专属账号',
  gemini: 'Gemini OAuth 专属账号',
  bedrock: 'AWS Bedrock 专属账号',
  grok: 'Grok 专属账号',
  antigravity: 'Antigravity 专属账号'
}
const oauthSectionTitle = computed(() => OAUTH_SECTION_TITLES[props.platform] || '专属账号')

const getAccountStatusBadgeClass = (account) => {
  const isActive = account?.isActive === 'true' || account?.isActive === true
  if (isActive && account?.status === 'rate_limited') {
    return 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  }
  if (isActive) {
    return 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
  }
  if (account?.status === 'unauthorized' || account?.status === 'rate_limited') {
    return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400'
  }
  return 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
}

// 获取账户状态文本
const getAccountStatusText = (account) => {
  if (!account) return '未知'

  // 处理 OpenAI-Responses 账号（isActive 可能是字符串）
  const isActive = account.isActive === 'true' || account.isActive === true

  // 优先使用 isActive 判断
  if (!isActive) {
    // 根据 status 提供更详细的状态信息
    switch (account.status) {
      case 'unauthorized':
        return '未授权'
      case 'error':
        return 'Token错误'
      case 'created':
        return '待验证'
      case 'rate_limited':
        return '限流中'
      case 'quota_exceeded':
        return '额度超限'
      default:
        return '异常'
    }
  }

  // 对于激活的账号，如果是限流状态也要显示
  if (account.status === 'rate_limited') {
    return '限流中'
  }

  return '正常'
}

// 按创建时间倒序排序账号
const sortedAccounts = computed(() => {
  return [...props.accounts].sort((a, b) => {
    const dateA = new Date(a.createdAt || 0)
    const dateB = new Date(b.createdAt || 0)
    return dateB - dateA // 倒序排序
  })
})

// 过滤的分组（根据平台类型过滤）
const filteredGroups = computed(() => {
  // 只显示与当前平台匹配的分组
  let groups = props.groups.filter((group) => {
    if (group.platform) {
      if (props.platform === 'gemini') {
        // Gemini 绑定字段同时承载 antigravity 分组
        return group.platform === 'gemini' || group.platform === 'antigravity'
      }
      if (props.platform === 'antigravity') {
        return group.platform === 'antigravity'
      }
      return group.platform === props.platform
    }
    // 向后兼容：如果没有 platform 字段，保留
    return true
  })

  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    groups = groups.filter((group) => group.name.toLowerCase().includes(query))
  }

  return groups
})

// 过滤的 OAuth 账号
const filteredOAuthAccounts = computed(() => {
  let accounts = []

  if (props.platform === 'claude') {
    accounts = sortedAccounts.value.filter((a) => a.platform === 'claude-oauth')
  } else if (props.platform === 'openai') {
    // 对于 OpenAI，只显示 openai 类型的账号
    accounts = sortedAccounts.value.filter((a) => a.platform === 'openai')
  } else if (props.platform === 'droid') {
    accounts = sortedAccounts.value.filter((a) => a.platform === 'droid')
  } else if (props.platform === 'gemini') {
    // 对于 Gemini，只显示 OAuth 类型的账号（排除 gemini-api）
    accounts = sortedAccounts.value.filter((a) => a.platform === 'gemini')
  } else {
    // 其他平台显示所有非特殊类型的账号
    accounts = sortedAccounts.value.filter(
      (a) =>
        !['claude-oauth', 'claude-console', 'openai-responses', 'gemini-api'].includes(a.platform)
    )
  }

  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    accounts = accounts.filter((account) => account.name.toLowerCase().includes(query))
  }

  return accounts
})

// 过滤的 Console 账号
const filteredConsoleAccounts = computed(() => {
  if (props.platform !== 'claude') return []

  let accounts = sortedAccounts.value.filter((a) => a.platform === 'claude-console')

  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    accounts = accounts.filter((account) => account.name.toLowerCase().includes(query))
  }

  return accounts
})

// 过滤的 OpenAI-Responses 账号
const filteredOpenAIResponsesAccounts = computed(() => {
  if (props.platform !== 'openai') return []

  let accounts = sortedAccounts.value.filter((a) => a.platform === 'openai-responses')

  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    accounts = accounts.filter((account) => account.name.toLowerCase().includes(query))
  }

  return accounts
})

// 过滤的 Gemini-API 账号
const filteredGeminiApiAccounts = computed(() => {
  if (props.platform !== 'gemini') return []

  let accounts = sortedAccounts.value.filter((a) => a.platform === 'gemini-api')

  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase()
    accounts = accounts.filter((account) => account.name.toLowerCase().includes(query))
  }

  return accounts
})

// 是否有搜索结果
const hasResults = computed(() => {
  return (
    filteredGroups.value.length > 0 ||
    filteredOAuthAccounts.value.length > 0 ||
    filteredConsoleAccounts.value.length > 0 ||
    filteredOpenAIResponsesAccounts.value.length > 0 ||
    filteredGeminiApiAccounts.value.length > 0
  )
})

// 格式化日期

// 更新下拉菜单位置
const updateDropdownPosition = () => {
  if (!showDropdown.value || !dropdownRef.value || !triggerRef.value) return

  const trigger = triggerRef.value
  if (!trigger) return

  const rect = trigger.getBoundingClientRect()
  const windowHeight = window.innerHeight
  const windowWidth = window.innerWidth
  const spaceBelow = windowHeight - rect.bottom
  const spaceAbove = rect.top
  const margin = 8 // 边距

  // 获取下拉框的高度
  // const dropdownHeight = dropdownRef.value.offsetHeight

  // 计算最大可用高度
  const maxHeightBelow = spaceBelow - margin
  const maxHeightAbove = spaceAbove - margin

  // 决定显示方向和最大高度
  let showAbove = false
  let maxHeight = maxHeightBelow

  // 优先使用上次的方向，除非空间不足
  if (lastDirection.value === 'above' && maxHeightAbove >= 150) {
    showAbove = true
    maxHeight = maxHeightAbove
  } else if (lastDirection.value === 'below' && maxHeightBelow >= 150) {
    showAbove = false
    maxHeight = maxHeightBelow
  } else {
    // 如果没有历史方向或空间不足，选择空间更大的方向
    if (maxHeightAbove > maxHeightBelow && maxHeightBelow < 200) {
      showAbove = true
      maxHeight = maxHeightAbove
    }
  }

  // 记住这次的方向
  lastDirection.value = showAbove ? 'above' : 'below'

  // 确保下拉框不超出视窗左右边界
  let left = rect.left
  const dropdownWidth = Math.min(rect.width, Math.max(0, windowWidth - margin * 2))
  if (left + dropdownWidth > windowWidth - margin) {
    left = windowWidth - dropdownWidth - margin
  }
  if (left < margin) {
    left = margin
  }

  dropdownStyle.value = {
    position: 'fixed',
    left: `${left}px`,
    width: `${dropdownWidth}px`,
    maxHeight: `${Math.max(0, Math.min(maxHeight, 400))}px`, // 限制最大高度为400px
    ...(showAbove ? { bottom: `${windowHeight - rect.top}px` } : { top: `${rect.bottom}px` })
  }
}

// 切换下拉菜单
const toggleDropdown = () => {
  if (!showDropdown.value && triggerRef.value) {
    // 在显示前就设置初始样式，避免闪烁
    const rect = triggerRef.value.getBoundingClientRect()
    const windowHeight = window.innerHeight
    const spaceBelow = windowHeight - rect.bottom
    const margin = 8

    // 预先设置一个合理的初始位置
    dropdownStyle.value = {
      position: 'fixed',
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      maxHeight: `${Math.min(spaceBelow - margin, 400)}px`,
      top: `${rect.bottom}px`
    }
  }
  showDropdown.value = !showDropdown.value
  if (showDropdown.value) {
    nextTick(() => {
      updateDropdownPosition()
      searchInput.value?.focus()
    })
  }
}

// 选择账号
const selectAccount = (value) => {
  if (props.disabled) return
  emit('update:modelValue', value || '')
  showDropdown.value = false
  searchQuery.value = ''
  triggerRef.value?.querySelector('button')?.focus()
}

// 处理搜索
const handleSearch = () => {
  // 搜索时自动触发
}

// 清除搜索
const clearSearch = () => {
  searchQuery.value = ''
  searchInput.value?.focus()
}

// 点击外部关闭
const handleClickOutside = (event) => {
  if (!triggerRef.value?.contains(event.target) && !dropdownRef.value?.contains(event.target)) {
    showDropdown.value = false
  }
}

// 监听滚动更新位置
const handleScroll = () => {
  if (showDropdown.value) {
    updateDropdownPosition()
  }
}

const handleKeydown = (event) => {
  if (!showDropdown.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    showDropdown.value = false
    triggerRef.value?.querySelector('button')?.focus()
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const options = Array.from(dropdownRef.value?.querySelectorAll('[role="option"]') || [])
    if (!options.length) return
    event.preventDefault()
    const currentIndex = options.indexOf(document.activeElement)
    const nextIndex =
      event.key === 'ArrowDown'
        ? currentIndex < options.length - 1
          ? currentIndex + 1
          : 0
        : currentIndex > 0
          ? currentIndex - 1
          : options.length - 1
    options[nextIndex]?.focus()
    options[nextIndex]?.scrollIntoView({ block: 'nearest' })
  }
}
watch(() => props.disabled, disabled => { if (disabled) showDropdown.value = false })

onMounted(() => {
  document.addEventListener('keydown', handleKeydown, true)
  document.addEventListener('click', handleClickOutside)
  window.addEventListener('scroll', handleScroll, true)
  window.addEventListener('resize', updateDropdownPosition)
})

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown, true)
  document.removeEventListener('click', handleClickOutside)
  window.removeEventListener('scroll', handleScroll, true)
  window.removeEventListener('resize', updateDropdownPosition)
})

// 监听下拉菜单状态变化
watch(showDropdown, (newVal) => {
  if (!newVal) {
    searchQuery.value = ''
    // 关闭时重置方向，下次打开重新计算
    lastDirection.value = ''
  }
})
</script>

<style scoped>
.custom-scrollbar {
  scrollbar-width: thin;
  scrollbar-color: #cbd5e0 #f7fafc;
}

.custom-scrollbar::-webkit-scrollbar {
  width: 6px;
}

.custom-scrollbar::-webkit-scrollbar-track {
  background: #f7fafc;
}

.custom-scrollbar::-webkit-scrollbar-thumb {
  background-color: #cbd5e0;
  border-radius: 3px;
}

.custom-scrollbar::-webkit-scrollbar-thumb:hover {
  background-color: #a0aec0;
}

.dark .custom-scrollbar {
  scrollbar-color: #4b5563 #1f2937;
}

.dark .custom-scrollbar::-webkit-scrollbar-track {
  background: #1f2937;
}

.dark .custom-scrollbar::-webkit-scrollbar-thumb {
  background-color: #4b5563;
}

.dark .custom-scrollbar::-webkit-scrollbar-thumb:hover {
  background-color: #6b7280;
}
</style>
