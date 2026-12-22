<template>
  <div class="settings-container">
    <!-- 安全事件与操作审计由表格内部滚动；其他移动端设置页自然滚动 -->
    <div
      ref="shellRef"
      class="settings-shell flex flex-col transition-none md:flex-row md:overflow-hidden md:gap-0"
      :class="{ 'overflow-hidden': isFullTableSection }"
      :style="shellStyle"
    >
      <!-- 设置侧栏：PC 竖栏固定 / 移动端顶栏横滑；样式走主题工具类 -->
      <div class="settings-side-nav shrink-0 md:flex md:h-full md:flex-col">
        <div class="t-side-nav-mobile flex md:hidden">
          <router-link
            v-for="tab in sectionTabs"
            :key="tab.key"
            class="t-side-nav-mobile__item"
            :class="{ 'is-active': activeSection === tab.key }"
            :to="{ name: 'Settings', params: { section: tab.key } }"
          >
            <i v-if="tab.icon" class="text-sm" :class="tab.icon" />
            {{ tab.label }}
          </router-link>
        </div>

        <nav
          class="t-side-nav custom-scrollbar hidden h-full w-44 shrink-0 flex-col overflow-y-auto border-r pr-3 md:flex"
          style="border-color: var(--divider-color)"
        >
          <template v-for="group in sectionGroups" :key="group.key">
            <div
              class="px-2 pb-1 pt-3 text-sm font-semibold text-gray-500 first:pt-1 dark:text-gray-400"
            >
              {{ group.label }}
            </div>
            <router-link
              v-for="tab in group.tabs"
              :key="tab.key"
              class="t-side-nav__item"
              :class="{ 'is-active': activeSection === tab.key }"
              :title="tab.hint || tab.label"
              :to="{ name: 'Settings', params: { section: tab.key } }"
            >
              <span class="t-side-nav__icon">
                <i v-if="tab.icon" :class="tab.icon" />
              </span>
              <span class="t-side-nav__label">{{ tab.label }}</span>
            </router-link>
          </template>
        </nav>
      </div>

      <div
        class="settings-main custom-scrollbar min-h-0 min-w-0 flex-1 px-3 sm:px-4 md:px-6"
        :class="
          isFullTableSection
            ? 'flex flex-col overflow-hidden'
            : isDesktopFullHeight
              ? 'md:flex md:flex-col md:overflow-hidden'
              : 'md:overflow-y-auto'
        "
      >
        <div v-if="bootLoading" class="py-12 text-center">
          <div class="loading-spinner mx-auto mb-4"></div>
          <p class="t-text-secondary text-sm">正在加载设置...</p>
        </div>

        <div
          v-else
          class="settings-panel py-1"
          :class="{
            'min-h-0 flex-1 overflow-hidden': isFullTableSection,
            'md:flex md:min-h-0 md:flex-1 md:flex-col md:overflow-hidden': isDesktopFullHeight
          }"
        >
          <!-- 首次进入某分区才挂载；之后 v-show 保活，避免切 tab 丢草稿，也避免一进设置就全量打接口 -->
          <BrandingSettingsSection
            v-if="visitedSections.branding"
            v-show="activeSection === 'branding'"
          />
          <AdminSettingsSection v-if="visitedSections.admin" v-show="activeSection === 'admin'" />
          <WebhookSettingsSection
            v-if="visitedSections.webhook"
            v-show="activeSection === 'webhook'"
          />
          <ClaudeSettingsSection
            v-if="visitedSections.claude"
            v-show="activeSection === 'claude'"
          />
          <RequestResourcesSettingsSection
            v-if="visitedSections.requestResources"
            v-show="activeSection === 'requestResources'"
          />
          <ServiceRatesSettingsSection
            v-if="visitedSections.serviceRates"
            v-show="activeSection === 'serviceRates'"
          />
          <GrokMediaPricingSection
            v-if="visitedSections.grokMediaPricing"
            v-show="activeSection === 'grokMediaPricing'"
          />
          <ModelPricingSection
            v-if="visitedSections.modelPricing"
            v-show="activeSection === 'modelPricing'"
          />
          <TestModelsSettingsSection
            v-if="visitedSections.testModels"
            v-show="activeSection === 'testModels'"
          />
          <TestPromptSettingsSection
            v-if="visitedSections.testPrompts"
            v-show="activeSection === 'testPrompts'"
          />
          <TranslatorRegistrySection
            v-if="visitedSections.protocol"
            v-show="activeSection === 'protocol'"
          />
          <TokenizerManagementSection
            v-if="visitedSections.tokenizers"
            v-show="activeSection === 'tokenizers'"
            :active="activeSection === 'tokenizers'"
          />
          <SecurityEventsView
            v-if="visitedSections.securityEvents"
            v-show="activeSection === 'securityEvents'"
          />
          <AdminAuditLogsView
            v-if="visitedSections.auditLogs"
            v-show="activeSection === 'auditLogs'"
          />
          <DataBackupSection
            v-if="visitedSections.dataBackup"
            v-show="activeSection === 'dataBackup'"
          />
          <SystemUpdateSection
            v-if="visitedSections.systemUpdate"
            v-show="activeSection === 'systemUpdate'"
            :active="activeSection === 'systemUpdate'"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, reactive, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { showToast, calcViewportBottomReserve } from '@/libs/tools'
import { useSettingsStore } from '@/stores/settings'
import BrandingSettingsSection from '@/components/settings/branding_settings_section.vue'
import AdminSettingsSection from '@/components/settings/admin_settings_section.vue'
import WebhookSettingsSection from '@/components/settings/webhook_settings_section.vue'
import ClaudeSettingsSection from '@/components/settings/claude_settings_section.vue'
import RequestResourcesSettingsSection from '@/components/settings/request_resources_settings_section.vue'
import ServiceRatesSettingsSection from '@/components/settings/service_rates_settings_section.vue'
import GrokMediaPricingSection from '@/components/settings/grok_media_pricing_section.vue'
import TestModelsSettingsSection from '@/components/settings/test_models_settings_section.vue'
import TestPromptSettingsSection from '@/components/settings/test_prompt_settings_section.vue'
import ModelPricingSection from '@/components/settings/model_pricing_section.vue'
import TranslatorRegistrySection from '@/components/settings/translator_registry_section.vue'
import TokenizerManagementSection from '@/components/settings/tokenizer_management_section.vue'
import SystemUpdateSection from '@/components/settings/system_update_section.vue'
import DataBackupSection from '@/components/settings/data_backup_section.vue'
import SecurityEventsView from '@/views/security_events_view.vue'
import AdminAuditLogsView from '@/views/admin_audit_logs_view.vue'

defineOptions({
  name: 'SettingsView'
})

const route = useRoute()
const router = useRouter()
const settingsStore = useSettingsStore()

const sectionGroups = [
  {
    key: 'general',
    label: '基础设置',
    tabs: [
      {
        key: 'branding',
        label: '品牌设置',
        icon: 'i-lucide-palette',
        hint: '站点名称、图标与入口展示'
      },
      {
        key: 'admin',
        label: '后台管理',
        icon: 'i-lucide-settings',
        hint: '登录有效期、快捷调整与自助续期'
      },
      { key: 'webhook', label: '通知设置', icon: 'i-lucide-bell', hint: 'Webhook 推送与通知渠道' }
    ]
  },
  {
    key: 'relay',
    label: '转发与协议',
    tabs: [
      {
        key: 'claude',
        label: '转发配置',
        icon: 'i-lucide-bot',
        hint: '客户端限制、会话绑定、请求明细与错误收集'
      },
      {
        key: 'requestResources',
        label: '实例资源保护',
        icon: 'i-lucide-shield-check',
        hint: '在途请求数量和请求体总预算，默认不限制'
      },
      {
        key: 'protocol',
        label: '协议转换',
        icon: 'i-lucide-git-branch',
        hint: '跨协议转换注册表与桥接说明'
      },
      {
        key: 'tokenizers',
        label: '词表管理',
        icon: 'i-lucide-book-open',
        hint: '词表下载、更新应用、启停与模型规则'
      }
    ]
  },
  {
    key: 'pricing',
    label: '计费与模型',
    tabs: [
      { key: 'serviceRates', label: '服务倍率', icon: 'i-lucide-scale', hint: '各服务计费倍率' },
      {
        key: 'grokMediaPricing',
        label: 'Grok 计费',
        icon: 'i-lucide-image',
        hint: 'Grok 图片、视频与服务端工具单价'
      },
      { key: 'modelPricing', label: '模型价格', icon: 'i-lucide-coins', hint: '模型单价与价格表' }
    ]
  },
  {
    key: 'operations',
    label: '安全与运维',
    tabs: [
      {
        key: 'testModels',
        label: '测试模型',
        icon: 'i-lucide-flask-conical',
        hint: '连通性测试默认模型'
      },
      {
        key: 'testPrompts',
        label: '访问测试题库',
        icon: 'i-lucide-list-checks',
        hint: '测试题目与选题方式'
      },
      {
        key: 'securityEvents',
        label: '安全事件',
        icon: 'i-lucide-shield-alert',
        hint: '管理员登录尝试和限速结果'
      },
      {
        key: 'auditLogs',
        label: '操作审计',
        icon: 'i-lucide-clipboard-list',
        hint: '全站管理后台写操作审计日志'
      },
      {
        key: 'dataBackup',
        label: '数据备份',
        icon: 'i-lucide-database-backup',
        hint: '一键下载脱敏或完整业务备份快照'
      },
      {
        key: 'systemUpdate',
        label: '系统更新',
        icon: 'i-lucide-download',
        hint: '在线版本更新、历史版本切换与一键回滚'
      }
    ]
  }
]
const sectionTabs = sectionGroups.flatMap((group) => group.tabs)
const validSections = sectionTabs.map((tab) => tab.key)

const DESKTOP_FULL_HEIGHT_SECTIONS = new Set([
  'modelPricing',
  'tokenizers',
  'protocol',
  'testPrompts'
])

const FULL_TABLE_SECTIONS = new Set(['securityEvents', 'auditLogs'])

const activeSection = computed(() => {
  const section = route.params.section
  return validSections.includes(section) ? section : 'branding'
})

const isDesktopFullHeight = computed(() => DESKTOP_FULL_HEIGHT_SECTIONS.has(activeSection.value))
const isFullTableSection = computed(() => FULL_TABLE_SECTIONS.has(activeSection.value))

// 仅挂载访问过的分区：兼顾「按需加载」与「切回保留草稿」
const visitedSections = reactive(Object.fromEntries(validSections.map((key) => [key, false])))

watch(
  activeSection,
  (section) => {
    if (validSections.includes(section)) {
      visitedSections[section] = true
    }
  },
  { immediate: true }
)

watch(
  () => route.params.section,
  (section) => {
    if (!validSections.includes(section)) {
      router.replace({ name: 'Settings', params: { section: 'branding' }, query: route.query })
    }
  },
  { immediate: true }
)

const bootLoading = ref(true)

// 页面加载时获取设置
// PC 与安全事件页锁定可用高度；其他移动端设置页不锁高
const shellRef = ref(null)
const shellHeight = ref(null)
const MOBILE_BREAKPOINT = 768
const isMobileLayout = ref(typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT)

// 扣除 .tab-content 进场动画 translateY，避免动画期 top 偏大导致高度跳
const getStableTop = (el) => {
  let top = el.getBoundingClientRect().top
  let node = el.parentElement
  while (node && node !== document.documentElement) {
    if (node.classList?.contains('tab-content')) {
      const transform = getComputedStyle(node).transform
      if (transform && transform !== 'none') {
        try {
          top -= new DOMMatrixReadOnly(transform).m42
        } catch {
          // ignore
        }
      }
    }
    node = node.parentElement
  }
  return top
}

const shellStyle = computed(() => {
  if (isMobileLayout.value && !isFullTableSection.value) {
    return {}
  }
  if (shellHeight.value != null) {
    return { height: `${shellHeight.value}px` }
  }
  if (typeof window === 'undefined') {
    return {}
  }
  return { height: `${Math.max(0, window.innerHeight - 220)}px` }
})

const updateShellHeight = () => {
  const el = shellRef.value
  if (!el) {
    return
  }
  isMobileLayout.value = window.innerWidth < MOBILE_BREAKPOINT
  if (isMobileLayout.value && !isFullTableSection.value) {
    shellHeight.value = null
    return
  }
  const top = getStableTop(el)
  const next = Math.max(0, Math.floor(window.innerHeight - top - calcViewportBottomReserve(el)))
  if (shellHeight.value == null || Math.abs(next - shellHeight.value) > 1) {
    shellHeight.value = next
  }
}

let shellHeightRaf = 0
const scheduleUpdateShellHeight = () => {
  if (shellHeightRaf) {
    return
  }
  shellHeightRaf = window.requestAnimationFrame(() => {
    shellHeightRaf = 0
    updateShellHeight()
  })
}

let shellResizeObserver = null
let shellAnimationTarget = null

const observeShellLayoutTargets = () => {
  if (!shellResizeObserver || !shellRef.value) {
    return
  }
  let node = shellRef.value.parentElement
  while (node && node !== document.documentElement) {
    shellResizeObserver.observe(node)
    let sibling = node.previousElementSibling
    while (sibling) {
      shellResizeObserver.observe(sibling)
      sibling = sibling.previousElementSibling
    }
    node = node.parentElement
  }
}

// 切 section 后右栏滚回顶部，并复测高度（各分区组件自行加载）
watch(activeSection, () => {
  nextTick(() => {
    const main = shellRef.value?.querySelector?.('.settings-main')
    if (main) {
      main.scrollTop = 0
    }
    scheduleUpdateShellHeight()
  })
})

onMounted(async () => {
  try {
    await settingsStore.loadOemSettings()
  } catch (error) {
    showToast('加载设置失败', 'error')
    console.error(error)
  } finally {
    bootLoading.value = false
  }

  window.addEventListener('resize', scheduleUpdateShellHeight)
  if (typeof ResizeObserver !== 'undefined') {
    shellResizeObserver = new ResizeObserver(scheduleUpdateShellHeight)
  }
  updateShellHeight()
  shellAnimationTarget = shellRef.value?.closest('.tab-content') || null
  if (shellAnimationTarget) {
    shellAnimationTarget.addEventListener('animationend', scheduleUpdateShellHeight)
  }
  nextTick(() => {
    updateShellHeight()
    observeShellLayoutTargets()
  })
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', scheduleUpdateShellHeight)
  if (shellAnimationTarget) {
    shellAnimationTarget.removeEventListener('animationend', scheduleUpdateShellHeight)
    shellAnimationTarget = null
  }
  if (shellResizeObserver) {
    shellResizeObserver.disconnect()
    shellResizeObserver = null
  }
  if (shellHeightRaf) {
    window.cancelAnimationFrame(shellHeightRaf)
    shellHeightRaf = 0
  }
})
</script>

<style scoped>
.settings-shell {
  min-height: 0;
}
.settings-main {
  min-width: 0;
  min-height: 0;
}
.settings-panel {
  min-width: 0;
}
</style>
