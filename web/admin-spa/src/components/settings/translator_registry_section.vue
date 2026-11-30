<template>
  <section class="translator-panel flex min-w-0 flex-col gap-3 text-sm">
    <div class="translator-top-bar">
      <SegmentedTabs v-model="activeTab" :tabs="sectionTabs" variant="underline">
        <template #extra>
          <div class="translator-header-actions">
            <button
              :aria-expanded="showNotes"
              class="btn btn-secondary"
              :class="{ 'is-active-note': showNotes }"
              type="button"
              @click="showNotes = !showNotes"
            >
              <i class="i-lucide-info" />协议说明
            </button>
            <button
              class="btn btn-secondary"
              :disabled="loading"
              type="button"
              @click="loadRegistry"
            >
              <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />刷新
            </button>
          </div>
        </template>
      </SegmentedTabs>
    </div>

    <div
      v-if="showNotes"
      class="rounded-lg border border-blue-200 bg-blue-50/90 px-3.5 py-2.5 text-sm text-blue-900 dark:border-blue-800/80 dark:bg-blue-900/20 dark:text-blue-200"
    >
      <div class="flex items-start justify-between gap-3">
        <ul class="list-disc space-y-1 pl-4">
          <li>
            API Key 绑定 OpenAI / Grok 专属账号后，Claude 客户端
            <code class="font-mono">/v1/messages</code> 可按 model 跨协议桥接（仅专属绑定）。
          </li>
          <li>
            Bedrock / CCR 的 <code class="font-mono">count_tokens</code> 可能返回本地估算（带
            <code class="font-mono">_crs_estimate</code>）。
          </li>
          <li>
            Gemini Interactions 路径：<code class="font-mono">/v1beta/interactions</code>
          </li>
        </ul>
        <button
          class="shrink-0 text-blue-700 hover:underline dark:text-blue-300"
          type="button"
          @click="showNotes = false"
        >
          收起
        </button>
      </div>
    </div>

    <div v-if="loading && !loaded" class="py-12 text-center">
      <div class="loading-spinner mx-auto mb-4"></div>
      <p class="t-text-secondary text-sm">正在加载转换注册表...</p>
    </div>

    <div
      v-else-if="error"
      class="rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-800 dark:bg-red-900/20"
    >
      <p class="text-sm text-red-700 dark:text-red-300">{{ error }}</p>
      <button class="btn btn-primary mt-3 px-3 py-2 text-sm" type="button" @click="loadRegistry">
        重试
      </button>
    </div>

    <template v-else-if="activeTab === 'translators'">
      <div class="translator-toolbar">
        <div aria-label="按兼容程度筛选" class="translator-chips" role="group">
          <button
            v-for="chip in qualityChips"
            :key="chip.value || 'all'"
            :aria-pressed="qualityFilter === chip.value"
            class="translator-chip"
            :class="[chip.tone, { 'is-active': qualityFilter === chip.value }]"
            type="button"
            @click="qualityFilter = chip.value"
          >
            <span v-if="chip.dot" class="translator-chip__dot" :class="chip.dot" />
            <span>{{ chip.label }}</span>
            <span class="translator-chip__count">{{ chip.count }}</span>
          </button>
        </div>

        <div class="translator-search-group">
          <input
            v-model="keyword"
            aria-label="搜索协议或转换器标识"
            class="form-input translator-search"
            placeholder="搜索来源协议、目标协议或标识"
            type="search"
          />
          <span
            v-if="keyword.trim() || qualityFilter"
            class="whitespace-nowrap text-gray-500 dark:text-gray-400"
          >
            {{ filteredEntries.length }} / {{ counts.total }}
          </span>
        </div>
      </div>

      <VirtualTable
        class="translator-table-wrap"
        fill-height
        mobile-fill
        :row-key="(entry) => entry.key"
        :rows="filteredEntries"
      >
        <table class="translator-table">
          <thead>
            <tr>
              <th>转换方向</th>
              <th>兼容程度</th>
              <th>支持能力</th>
              <th>转换器标识</th>
            </tr>
          </thead>
          <tbody v-if="filteredEntries.length === 0">
            <tr>
              <td class="translator-empty" colspan="4">无匹配的协议转换条目</td>
            </tr>
          </tbody>
          <VirtualTableRows v-else v-slot="{ row: entry }">
            <tr :key="entry.key">
              <td class="whitespace-nowrap">
                <div class="translator-direction">
                  <span class="translator-proto">{{ entry.from }}</span>
                  <i class="i-lucide-arrow-right text-gray-400 dark:text-gray-500" />
                  <span class="translator-proto">{{ entry.to }}</span>
                </div>
              </td>
              <td class="whitespace-nowrap">
                <span
                  class="inline-flex rounded-full px-2.5 py-0.5 text-sm font-medium"
                  :class="qualityClass(entry.quality)"
                >
                  {{ qualityLabel(entry.quality ?? '-') }}
                </span>
              </td>
              <td class="whitespace-nowrap">
                <div
                  v-if="entry.hasRequest || entry.hasResponse || entry.hasStream"
                  class="translator-caps"
                >
                  <span v-if="entry.hasRequest" class="translator-cap">请求</span>
                  <span v-if="entry.hasResponse" class="translator-cap">响应</span>
                  <span v-if="entry.hasStream" class="translator-cap">流式</span>
                </div>
                <span v-else class="text-gray-400">—</span>
              </td>
              <td class="whitespace-nowrap">
                <button
                  class="translator-copy-btn font-mono text-gray-600 dark:text-gray-300"
                  :title="`复制转换器标识：${entry.key}`"
                  type="button"
                  @click="copyText(entry.key, '已复制转换器标识')"
                >
                  <span>{{ entry.key }}</span>
                  <i class="i-lucide-copy translator-copy-icon" />
                </button>
              </td>
            </tr>
          </VirtualTableRows>
        </table>
      </VirtualTable>
    </template>

    <template v-else>
      <div class="translator-toolbar">
        <div aria-label="按覆盖状态筛选" class="translator-chips" role="group">
          <button
            v-for="chip in surfaceStatusChips"
            :key="chip.value || 'all'"
            :aria-pressed="surfaceStatusFilter === chip.value"
            class="translator-chip"
            :class="[chip.tone, { 'is-active': surfaceStatusFilter === chip.value }]"
            type="button"
            @click="surfaceStatusFilter = chip.value"
          >
            <span v-if="chip.dot" class="translator-chip__dot" :class="chip.dot" />
            <span>{{ chip.label }}</span>
            <span class="translator-chip__count">{{ chip.count }}</span>
          </button>
        </div>

        <div class="translator-search-group">
          <input
            v-model="surfaceKeyword"
            aria-label="搜索协议、接口路径或说明"
            class="form-input translator-search"
            placeholder="搜索协议、接口路径或说明"
            type="search"
          />
          <span
            v-if="surfaceKeyword.trim() || surfaceStatusFilter"
            class="whitespace-nowrap text-gray-500 dark:text-gray-400"
          >
            {{ filteredSurface.length }} / {{ protocolSurface.length }}
          </span>
        </div>
      </div>

      <VirtualTable
        class="translator-table-wrap"
        fill-height
        mobile-fill
        :row-key="(row) => row.protocol"
        :rows="filteredSurface"
      >
        <table class="translator-table translator-table--surface">
          <colgroup>
            <col style="width: 168px" />
            <col style="width: 92px" />
            <col style="width: 176px" />
            <col />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th>协议 / 来源</th>
              <th>覆盖状态</th>
              <th>最近成功</th>
              <th>接口路径</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody v-if="filteredSurface.length === 0">
            <tr>
              <td class="translator-empty" colspan="5">无匹配的 CLI 路径覆盖条目</td>
            </tr>
          </tbody>
          <VirtualTableRows v-else v-slot="{ row }">
            <tr :key="row.protocol">
              <td>
                <div class="break-words font-medium text-gray-900 dark:text-gray-100">
                  {{ row.protocol }}
                </div>
                <div class="break-words text-gray-500 dark:text-gray-400">{{ row.source }}</div>
              </td>
              <td class="whitespace-nowrap">
                <span
                  class="inline-flex rounded-full px-2.5 py-0.5 text-sm font-medium"
                  :class="statusClass(row.status)"
                  :title="row.status"
                >
                  {{ statusLabel(row.status) }}
                </span>
              </td>
              <td class="text-gray-600 dark:text-gray-300">
                <div class="whitespace-nowrap tabular-nums">
                  {{ row.lastObservedAt ? formatDateTime(row.lastObservedAt) : '暂无成功样本' }}
                </div>
                <button
                  v-if="row.testAvailable"
                  class="mt-0.5 inline-flex items-center gap-1 whitespace-nowrap text-blue-600 hover:underline dark:text-blue-400"
                  type="button"
                  @click="router.push('/accounts')"
                >
                  <span>去账号测试</span>
                  <i class="i-lucide-arrow-up-right text-xs" />
                </button>
              </td>
              <td>
                <div class="translator-paths">
                  <button
                    v-for="pathItem in row.paths"
                    :key="pathItem"
                    class="translator-path-chip font-mono"
                    :title="`复制路径：${pathItem}`"
                    type="button"
                    @click="copyText(pathItem, '已复制接口路径')"
                  >
                    <span class="min-w-0 break-all">{{ pathItem }}</span>
                    <i class="i-lucide-copy translator-copy-icon shrink-0" />
                  </button>
                </div>
              </td>
              <td class="translator-note-cell text-gray-600 dark:text-gray-300">
                {{ row.note || '—' }}
              </td>
            </tr>
          </VirtualTableRows>
        </table>
      </VirtualTable>
    </template>
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'

import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import VirtualTable from '@/components/common/virtual_table.vue'
import VirtualTableRows from '@/components/common/virtual_table_rows.vue'
import { isOk, msgOf } from '@/libs/http_envelope'
import * as httpApis from '@/libs/http_apis.js'
import { copyText, formatDateTime, showToast } from '@/libs/tools.js'

defineOptions({
  name: 'TranslatorRegistrySection'
})

const router = useRouter()
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
const activeTab = ref('translators')
const showNotes = ref(false)

const entries = ref([])
const protocolSurface = ref([])
const counts = ref({ total: 0, good: 0, fair: 0, discouraged: 0 })

const keyword = ref('')
const qualityFilter = ref('')
const surfaceKeyword = ref('')
const surfaceStatusFilter = ref('')

const sectionTabs = computed(() => [
  { key: 'translators', label: '跨协议转换', badge: counts.value.total },
  { key: 'surface', label: 'CLI 路径覆盖', badge: protocolSurface.value.length }
])

const qualityChips = computed(() => [
  { value: '', label: '全部', count: counts.value.total, tone: 'tone-neutral', dot: '' },
  { value: 'good', label: '兼容良好', count: counts.value.good, tone: 'tone-good', dot: 'bg-green-500' },
  { value: 'fair', label: '部分兼容', count: counts.value.fair, tone: 'tone-fair', dot: 'bg-amber-500' },
  {
    value: 'discouraged',
    label: '不推荐',
    count: counts.value.discouraged,
    tone: 'tone-bad',
    dot: 'bg-red-500'
  }
])

const filteredEntries = computed(() => {
  const keywordValue = keyword.value.trim().toLowerCase()
  const quality = qualityFilter.value
  return entries.value.filter((entry) => {
    if (quality && entry.quality !== quality) {
      return false
    }
    if (!keywordValue) {
      return true
    }
    const haystack = `${entry.from} ${entry.to} ${entry.key}`.toLowerCase()
    return haystack.includes(keywordValue)
  })
})

const STATUS_LABELS = {
  covered: '已覆盖',
  passthrough: '透传',
  'covered-prefixed': '前缀覆盖',
  gap: '待补齐'
}

const surfaceStatusChips = computed(() => {
  const tally = { covered: 0, passthrough: 0, 'covered-prefixed': 0, gap: 0 }
  for (const row of protocolSurface.value) {
    if (row.status in tally) {
      tally[row.status] += 1
    }
  }
  const chips = [
    { value: '', label: '全部', count: protocolSurface.value.length, tone: 'tone-neutral', dot: '' }
  ]
  const defs = [
    { value: 'covered', label: '已覆盖', tone: 'tone-good', dot: 'bg-green-500' },
    { value: 'passthrough', label: '透传', tone: 'tone-fair', dot: 'bg-amber-500' },
    { value: 'covered-prefixed', label: '前缀覆盖', tone: 'tone-fair', dot: 'bg-amber-500' },
    { value: 'gap', label: '待补齐', tone: 'tone-bad', dot: 'bg-red-500' }
  ]
  for (const def of defs) {
    if (tally[def.value] > 0 || def.value === 'gap') {
      chips.push({ ...def, count: tally[def.value] })
    }
  }
  return chips
})

const filteredSurface = computed(() => {
  const keywordValue = surfaceKeyword.value.trim().toLowerCase()
  const status = surfaceStatusFilter.value
  return protocolSurface.value.filter((row) => {
    if (status && row.status !== status) {
      return false
    }
    if (!keywordValue) {
      return true
    }
    const paths = Array.isArray(row.paths) ? row.paths.join(' ') : ''
    const haystack = `${row.protocol} ${row.source || ''} ${paths} ${row.note || ''}`.toLowerCase()
    return haystack.includes(keywordValue)
  })
})

const qualityLabel = (quality) =>
  ({ good: '兼容良好', fair: '部分兼容', discouraged: '不推荐' })[quality] ?? quality

const qualityClass = (quality) => {
  if (quality === 'good') {
    return 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
  }
  if (quality === 'fair') {
    return 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
  }
  if (quality === 'discouraged') {
    return 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
  }
  return 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'
}

const statusLabel = (status) => STATUS_LABELS[status] || status || '-'

const statusClass = (status) => {
  if (status === 'covered') {
    return 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
  }
  if (status === 'passthrough' || status === 'covered-prefixed') {
    return 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
  }
  if (status === 'gap') {
    return 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
  }
  return 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'
}

const loadRegistry = async () => {
  loading.value = true
  error.value = ''
  const response = await httpApis.getTranslatorRegistryApi()
  if (!isOk(response)) {
    error.value = msgOf(response, '加载转换注册表失败')
    showToast(error.value, 'error')
    loading.value = false
    return
  }
  const payload = response.data || {}
  entries.value = Array.isArray(payload.entries) ? payload.entries : []
  protocolSurface.value = Array.isArray(payload.protocolSurface) ? payload.protocolSurface : []
  counts.value = payload.counts || {
    total: entries.value.length,
    good: entries.value.filter((entry) => entry.quality === 'good').length,
    fair: entries.value.filter((entry) => entry.quality === 'fair').length,
    discouraged: entries.value.filter((entry) => entry.quality === 'discouraged').length
  }
  loaded.value = true
  loading.value = false
}

onMounted(() => {
  loadRegistry()
})

defineExpose({ loadRegistry })
</script>

<style scoped>
.translator-panel {
  max-width: 100%;
}
.translator-header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding-bottom: 4px;
}
.translator-header-actions .btn {
  min-height: 30px;
  height: 30px;
  padding: 0 10px;
}
.translator-header-actions .is-active-note {
  border-color: var(--primary-color);
  color: var(--primary-color);
}
.translator-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.translator-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.translator-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: 9999px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  color: var(--text-secondary);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}
.translator-chip:hover {
  color: var(--text-primary);
  background: var(--surface-muted);
}
.translator-chip.is-active {
  border-color: var(--primary-color);
  background: color-mix(in srgb, var(--primary-color) 12%, var(--surface-color));
  color: var(--primary-color);
}
.translator-chip__dot {
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  flex-shrink: 0;
}
.translator-chip__count {
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
.translator-search-group {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.translator-search {
  width: 240px;
  max-width: 100%;
}
.translator-table-wrap {
  overflow: auto;
  border: 1px solid var(--border-color);
  border-radius: 8px;
}
.translator-table {
  text-align: left;
  font-size: 14px;
}
.translator-table-wrap.virtual-table-scroll > table.translator-table--surface {
  width: 100%;
  min-width: 780px;
  table-layout: fixed;
}
.translator-table thead {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--surface-muted);
}
.translator-table :is(th, td) {
  padding: 8px 12px;
  vertical-align: middle;
}
.translator-table td {
  border-top: 1px solid var(--divider-color, var(--border-color));
}
.translator-direction {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.translator-proto {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--surface-muted);
  border: 1px solid var(--border-color);
  font-family: var(--font-code, monospace);
  font-size: 13px;
  color: var(--text-primary);
}
.translator-caps {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.translator-cap {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 13px;
}
.translator-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 6px;
  margin: -2px -6px;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.translator-copy-btn:hover {
  background: var(--surface-muted);
  color: var(--primary-color);
}
.translator-copy-icon {
  font-size: 13px;
  opacity: 0.45;
  transition: opacity 0.15s ease;
}
.translator-copy-btn:hover .translator-copy-icon,
.translator-path-chip:hover .translator-copy-icon {
  opacity: 1;
}
.translator-paths {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.translator-path-chip {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  max-width: 100%;
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--surface-muted);
  color: var(--text-primary);
  font-size: 13px;
  line-height: 1.4;
  text-align: left;
  white-space: normal;
  cursor: pointer;
}
.translator-path-chip .translator-copy-icon {
  margin-top: 2px;
}
.translator-path-chip:hover {
  color: var(--primary-color);
}
.translator-note-cell {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.45;
}
.translator-empty {
  padding: 24px;
  text-align: center;
  color: var(--text-secondary);
}
@media (min-width: 768px) {
  .translator-panel {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .translator-panel > :not(.translator-table-wrap) {
    flex-shrink: 0;
  }
  .translator-table-wrap {
    flex: 1;
    min-height: 0;
  }
}
@media (max-width: 767px) {
  .translator-top-bar :deep(.seg-tabs.has-extra) {
    flex-wrap: wrap;
    row-gap: 6px;
    padding-bottom: 6px;
  }
  .translator-header-actions {
    gap: 6px;
    padding-bottom: 0;
  }
  .translator-search-group {
    width: 100%;
    margin-left: 0;
  }
  .translator-search {
    flex: 1;
    width: auto;
  }
}
</style>
