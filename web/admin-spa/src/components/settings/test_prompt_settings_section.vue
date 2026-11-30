<template>
  <section class="tp-panel flex min-w-0 flex-col gap-3 text-sm">
    <!-- 顶栏：选题策略 + 统计 + 快捷操作 -->
    <div class="tp-topbar">
      <div class="tp-topbar__left">
        <SegmentedTabs v-model="form.selectionMode" :disabled="!ready || saving" :tabs="modes" />
        <div v-if="form.selectionMode === 'fixed'" class="tp-default-picker">
          <span class="whitespace-nowrap t-text-secondary">默认题</span>
          <CustomDropdown
            v-model="form.defaultId"
            class="!w-56 max-w-full"
            :disabled="!ready || saving"
            :options="defaultOptions"
            placeholder="选择固定默认题"
            searchable
            size="sm"
          />
        </div>
        <span class="tp-stat-badge">
          启用 <strong>{{ enabledTemplates.length }}</strong> / {{ form.templates.length }}
        </span>
        <span v-if="dirty" class="tp-dirty-badge">未保存</span>
      </div>

      <div class="tp-topbar__right">
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="loading || saving || dirty"
          type="button"
          @click="load"
        >
          <i :class="loading ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-refresh-cw'" />
          刷新
        </button>
        <button
          class="btn btn-secondary h-8 px-3 text-sm"
          :disabled="!ready || saving || form.templates.length >= 100"
          type="button"
          @click="add"
        >
          <i class="i-lucide-plus" />
          新增题目
        </button>
        <button
          class="btn btn-primary h-8 px-3 text-sm"
          :disabled="!ready || loading || saving || !dirty"
          type="button"
          @click="save"
        >
          <i :class="saving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-save'" />
          {{ saving ? '保存中...' : '保存题库' }}
        </button>
      </div>
    </div>

    <div
      v-if="failed"
      class="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300"
      role="alert"
    >
      <span>读取题库失败，请刷新后再编辑。</span>
      <button class="btn btn-secondary h-7 px-2.5 text-sm" type="button" @click="load">重试</button>
    </div>

    <div v-if="loading && !ready" class="py-12 text-center">
      <div class="loading-spinner mx-auto mb-3"></div>
      <p class="t-text-secondary text-sm">正在加载题库...</p>
    </div>

    <!-- 主从双栏工作台 -->
    <div v-else class="tp-workspace">
      <!-- 左侧题目列表 -->
      <div class="tp-list-card">
        <div class="tp-list-head">
          <div class="tp-search-wrap">
            <i class="i-lucide-search tp-search-icon" />
            <input
              v-model="searchQuery"
              aria-label="搜索题目"
              class="form-input tp-search-input"
              placeholder="搜索题目名称或内容"
              type="search"
            />
          </div>
          <div aria-label="按启用状态筛选" class="tp-filter-pills" role="group">
            <button
              v-for="pill in filterPills"
              :key="pill.key"
              :aria-pressed="filterStatus === pill.key"
              class="tp-filter-pill"
              :class="{ 'is-active': filterStatus === pill.key }"
              type="button"
              @click="filterStatus = pill.key"
            >
              {{ pill.label }} <span>{{ pill.count }}</span>
            </button>
          </div>
        </div>

        <div class="tp-list-body custom-scrollbar">
          <div
            v-for="entry in visibleTemplates"
            :key="entry.item.id"
            class="tp-item"
            :class="{
              'is-active': entry.item.id === selectedId,
              'is-disabled': !entry.item.enabled
            }"
          >
            <button
              class="tp-item__main"
              :title="entry.item.name"
              type="button"
              @click="selectedId = entry.item.id"
            >
              <div class="tp-item__title-row">
                <span class="tp-item__index">#{{ entry.order }}</span>
                <span class="tp-item__name">{{ entry.item.name || '未命名' }}</span>
                <span v-if="entry.item.id === form.defaultId" class="tp-default-tag">默认</span>
              </div>
              <div class="tp-item__preview">
                {{ entry.item.prompt?.trim() || '暂未填写问题正文' }}
              </div>
            </button>

            <label
              class="tp-switch"
              :title="entry.item.enabled ? '已启用，点击停用' : '已停用，点击启用'"
            >
              <input
                aria-label="启用"
                :checked="entry.item.enabled"
                class="tp-switch__input"
                :disabled="!ready || saving"
                type="checkbox"
                @change="setEnabled(entry.item, $event.target.checked)"
              />
              <span aria-hidden="true" class="tp-switch__track">
                <span class="tp-switch__thumb" />
              </span>
            </label>
          </div>

          <div v-if="!form.templates.length" class="tp-list-empty">
            <i class="i-lucide-file-text text-xl opacity-50" />
            <p>暂无题目，可新增或手动输入测试问题。</p>
          </div>
          <div v-else-if="!visibleTemplates.length" class="tp-list-empty">
            <p>没有匹配的题目</p>
            <button
              class="text-blue-600 hover:underline dark:text-blue-400"
              type="button"
              @click="clearFilters"
            >
              清空筛选
            </button>
          </div>
        </div>
      </div>

      <!-- 右侧编辑面板 -->
      <div class="tp-editor-card">
        <template v-if="selected">
          <div class="tp-editor-head">
            <div class="tp-editor-meta">
              <span
                class="tp-status-pill"
                :class="selected.enabled ? 'is-enabled' : 'is-disabled'"
              >
                {{ selected.enabled ? '已启用' : '已停用' }}
              </span>
              <span v-if="selected.id === form.defaultId" class="tp-default-tag">固定默认题</span>
              <span class="t-text-secondary tabular-nums">
                第 {{ selectedIndex + 1 }} / {{ form.templates.length }} 题
              </span>
            </div>

            <div class="tp-editor-actions">
              <button
                class="btn btn-secondary h-8 px-2.5 text-sm"
                :disabled="!ready || saving || selectedIndex <= 0"
                title="上移一位"
                type="button"
                @click="move(-1)"
              >
                <i class="i-lucide-arrow-up" />
                上移
              </button>
              <button
                class="btn btn-secondary h-8 px-2.5 text-sm"
                :disabled="!ready || saving || selectedIndex === form.templates.length - 1"
                title="下移一位"
                type="button"
                @click="move(1)"
              >
                <i class="i-lucide-arrow-down" />
                下移
              </button>
              <button
                class="btn btn-secondary h-8 px-2.5 text-sm"
                :class="{ 'tp-btn-default-active': selected.id === form.defaultId }"
                :disabled="!ready || saving || !selected.enabled"
                type="button"
                @click="setDefault"
              >
                <i class="i-lucide-star" />
                设为默认
              </button>
              <button
                class="btn btn-danger h-8 px-2.5 text-sm"
                :disabled="!ready || saving"
                type="button"
                @click="confirmRemove = true"
              >
                <i class="i-lucide-trash-2" />
                删除题目
              </button>
            </div>
          </div>

          <div class="tp-editor-body custom-scrollbar">
            <div class="tp-field">
              <div class="tp-field__head">
                <label class="tp-field__label" for="tp-name-input">题目名称</label>
                <span class="tp-field__count">{{ selected.name.length }} / 100</span>
              </div>
              <input
                id="tp-name-input"
                v-model="selected.name"
                class="form-input w-full"
                :disabled="!ready || saving"
                maxlength="100"
                placeholder="输入简短易辨识的题目名称"
                type="text"
              />
            </div>

            <div class="tp-field tp-field--grow">
              <div class="tp-field__head">
                <label class="tp-field__label" for="tp-prompt-input">问题正文</label>
                <span class="tp-field__count">{{ selected.prompt.length }} / 32000</span>
              </div>
              <textarea
                id="tp-prompt-input"
                v-model="selected.prompt"
                class="form-input tp-textarea w-full"
                :disabled="!ready || saving"
                maxlength="32000"
                placeholder="输入发送到上游模型的测试提示词内容..."
                rows="8"
              />
            </div>

            <div class="tp-field">
              <div class="tp-field__head">
                <label class="tp-field__label" for="tp-hint-input">说明</label>
                <span class="t-text-secondary">可选，仅后台备注</span>
              </div>
              <input
                id="tp-hint-input"
                v-model="selected.hint"
                class="form-input w-full"
                :disabled="!ready || saving"
                maxlength="2000"
                placeholder="例如：检测模型指令遵循或中文推理能力"
                type="text"
              />
            </div>
          </div>

          <div class="tp-editor-foot">
            打开测试弹窗时按上方模式自动选题；Claude 定时测试也会使用当前启用题库。
          </div>
        </template>

        <div v-else class="tp-editor-empty">
          <i class="i-lucide-file-text text-2xl opacity-45" />
          <p class="t-text-secondary">选择左侧题目进行编辑，或新增一道题目。</p>
          <button
            class="btn btn-primary h-8 px-3 text-sm"
            :disabled="!ready || saving || form.templates.length >= 100"
            type="button"
            @click="add"
          >
            <i class="i-lucide-plus" />
            新增题目
          </button>
        </div>
      </div>
    </div>

    <ConfirmModal
      confirm-text="删除"
      :message="`删除 ${selected?.name ?? '这道题目'}？`"
      :show="confirmRemove"
      title="删除题目"
      type="danger"
      @cancel="confirmRemove = false"
      @confirm="remove"
    />
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'

import CustomDropdown from '@/components/common/custom_dropdown.vue'
import SegmentedTabs from '@/components/common/segmented_tabs.vue'
import ConfirmModal from '@/components/common/confirm_modal.vue'
import { getTestPromptConfigApi, updateTestPromptConfigApi } from '@/libs/http_apis'
import { isOk, msgOf } from '@/libs/http_envelope'
import { showToast } from '@/libs/tools'
import { parseTestPromptConfig } from '@/libs/use_test_prompts'

const modes = [
  { key: 'random_simple', label: '打开随机选题' },
  { key: 'fixed', label: '固定默认题' }
]
const form = ref({ selectionMode: 'random_simple', defaultId: '', templates: [] })
const baseline = ref(JSON.stringify(form.value))
const ready = ref(false)
const loading = ref(false)
const failed = ref(false)
const saving = ref(false)
const selectedId = ref('')
const confirmRemove = ref(false)
const searchQuery = ref('')
const filterStatus = ref('all')

const selectedIndex = computed(() =>
  form.value.templates.findIndex((item) => item.id === selectedId.value)
)
const selected = computed(() => form.value.templates[selectedIndex.value])
const enabledTemplates = computed(() => form.value.templates.filter((item) => item.enabled))
const disabledCount = computed(() => form.value.templates.length - enabledTemplates.value.length)

const filterPills = computed(() => [
  { key: 'all', label: '全部', count: form.value.templates.length },
  { key: 'enabled', label: '已启用', count: enabledTemplates.value.length },
  { key: 'disabled', label: '已停用', count: disabledCount.value }
])

const visibleTemplates = computed(() => {
  const kw = searchQuery.value.trim().toLowerCase()
  return form.value.templates
    .map((item, idx) => ({ item, order: idx + 1 }))
    .filter(({ item }) => {
      if (filterStatus.value === 'enabled' && !item.enabled) return false
      if (filterStatus.value === 'disabled' && item.enabled) return false
      if (!kw) return true
      return `${item.name || ''} ${item.prompt || ''} ${item.hint || ''}`
        .toLowerCase()
        .includes(kw)
    })
})

const defaultOptions = computed(() => [
  { value: '', label: '不自动填充' },
  ...enabledTemplates.value.map((item) => ({ value: item.id, label: item.name }))
])
const dirty = computed(() => JSON.stringify(form.value) !== baseline.value)

const clearFilters = () => {
  searchQuery.value = ''
  filterStatus.value = 'all'
}

const apply = (value) => {
  form.value = parseTestPromptConfig(value)
  baseline.value = JSON.stringify(form.value)
  if (!form.value.templates.some((item) => item.id === selectedId.value))
    selectedId.value = form.value.templates[0]?.id ?? ''
}
const load = async () => {
  if (loading.value) return
  loading.value = true
  ready.value = false
  failed.value = false
  try {
    const response = await getTestPromptConfigApi()
    if (!isOk(response) || !response.data?.config) throw new Error(msgOf(response, '读取题库失败'))
    apply(response.data.config)
    ready.value = true
  } catch (error) {
    failed.value = true
    console.error('[TestPrompts] editor load failed', error)
  } finally {
    loading.value = false
  }
}
const add = () => {
  clearFilters()
  const item = { id: crypto.randomUUID(), name: '新题目', prompt: '', hint: '', enabled: true }
  form.value.templates.push(item)
  selectedId.value = item.id
}
const setEnabled = (item, enabled) => {
  item.enabled = enabled
  if (!enabled && form.value.defaultId === item.id) form.value.defaultId = ''
}
const setDefault = () => {
  form.value.defaultId = selectedId.value
  form.value.selectionMode = 'fixed'
}
const move = (direction) => {
  const index = selectedIndex.value
  const target = index + direction
  if (index < 0 || target < 0 || target >= form.value.templates.length) return
  const item = form.value.templates.splice(index, 1)[0]
  form.value.templates.splice(target, 0, item)
}
const remove = () => {
  confirmRemove.value = false
  if (form.value.defaultId === selectedId.value) form.value.defaultId = ''
  form.value.templates.splice(selectedIndex.value, 1)
  selectedId.value = form.value.templates[0]?.id ?? ''
}
const save = async () => {
  if (!ready.value || loading.value || saving.value) return
  if (form.value.templates.some((item) => !item.name.trim() || !item.prompt.trim())) {
    showToast('请填写题目名称和正文', 'error')
    return
  }
  saving.value = true
  try {
    const response = await updateTestPromptConfigApi(JSON.parse(JSON.stringify(form.value)))
    if (!isOk(response) || !response.data?.config) throw new Error(msgOf(response, '保存题库失败'))
    apply(response.data.config)
    showToast('测试题库已保存', 'success')
  } catch (error) {
    showToast(error.message, 'error')
    console.error('[TestPrompts] editor save failed', error)
  } finally {
    saving.value = false
  }
}
onMounted(load)
</script>

<style scoped>
.tp-panel {
  max-width: 100%;
}
.tp-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--divider-color);
}
.tp-topbar__left,
.tp-topbar__right,
.tp-default-picker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.tp-stat-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 9999px;
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.tp-stat-badge strong {
  color: var(--text-primary);
  font-weight: 600;
}
.tp-dirty-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  font-weight: 500;
}
html.dark .tp-dirty-badge {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.tp-workspace {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
.tp-list-card,
.tp-editor-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
}
.tp-list-head {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-bottom: 1px solid var(--divider-color);
  background: var(--surface-muted);
}
.tp-search-wrap {
  position: relative;
}
.tp-search-icon {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-muted);
  pointer-events: none;
}
.tp-search-input {
  width: 100%;
  padding-left: 30px;
  height: 32px;
}
.tp-filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tp-filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: 9999px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}
.tp-filter-pill:hover {
  color: var(--text-primary);
}
.tp-filter-pill.is-active {
  border-color: var(--primary-color);
  background: color-mix(in srgb, var(--primary-color) 12%, var(--surface-color));
  color: var(--primary-color);
}
.tp-filter-pill span {
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
.tp-list-body {
  flex: 1;
  min-height: 240px;
  max-height: 460px;
  overflow-y: auto;
}
.tp-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid var(--divider-color);
  transition: background-color 0.15s ease;
}
.tp-item:last-child {
  border-bottom: 0;
}
.tp-item:hover {
  background: var(--nav-item-hover);
}
.tp-item.is-active {
  background: var(--nav-item-active-bg);
  box-shadow: inset 3px 0 0 var(--primary-color);
}
.tp-item.is-disabled .tp-item__main {
  opacity: 0.58;
}
.tp-item__main {
  min-width: 0;
  flex: 1;
  text-align: left;
  background: transparent;
  border: 0;
  padding: 0;
  cursor: pointer;
}
.tp-item__title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.tp-item__index {
  flex-shrink: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}
.tp-item__name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--text-primary);
}
.tp-item.is-active .tp-item__name {
  color: var(--nav-item-active-fg);
  font-weight: 600;
}
.tp-item__preview {
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  color: var(--text-secondary);
}
.tp-default-tag {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--primary-color) 14%, transparent);
  color: var(--primary-color);
  font-size: 12px;
  font-weight: 600;
}
/* 开关外观复用原生 checkbox，保持表单可访问性与测试选择器兼容 */
.tp-switch {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  cursor: pointer;
}
.tp-switch__input {
  position: absolute;
  inset: 0;
  z-index: 1;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.tp-switch__track {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 32px;
  height: 18px;
  border-radius: 9999px;
  background: rgb(209 213 219);
  pointer-events: none;
  transition: background-color 0.15s ease;
}
html.dark .tp-switch__track {
  background: rgb(75 85 99);
}
.tp-switch__thumb {
  width: 14px;
  height: 14px;
  margin-left: 2px;
  border-radius: 9999px;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  transition: transform 0.15s ease;
}
.tp-switch__input:checked + .tp-switch__track {
  background: var(--primary-color, #3b82f6);
}
.tp-switch__input:checked + .tp-switch__track .tp-switch__thumb {
  transform: translateX(14px);
}
.tp-switch__input:focus-visible + .tp-switch__track {
  outline: 2px solid var(--primary-color, #3b82f6);
  outline-offset: 2px;
}
.tp-switch__input:disabled + .tp-switch__track {
  opacity: 0.45;
  cursor: not-allowed;
}
.tp-list-empty,
.tp-editor-empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 32px 16px;
  text-align: center;
  color: var(--text-secondary);
}
.tp-editor-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--divider-color);
  background: var(--surface-muted);
}
.tp-editor-meta,
.tp-editor-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.tp-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  font-size: 13px;
  font-weight: 600;
}
.tp-status-pill.is-enabled {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}
html.dark .tp-status-pill.is-enabled {
  background: rgba(16, 185, 129, 0.2);
  color: #34d399;
}
.tp-status-pill.is-disabled {
  background: var(--surface-color);
  border: 1px solid var(--border-color);
  color: var(--text-secondary);
}
.tp-btn-default-active {
  border-color: var(--primary-color);
  color: var(--primary-color);
}
.tp-editor-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px;
}
.tp-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tp-field--grow {
  flex: 1;
  min-height: 220px;
}
.tp-field__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tp-field__label {
  font-weight: 600;
  color: var(--text-primary);
}
.tp-field__count {
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}
.tp-textarea {
  flex: 1;
  min-height: 180px;
  line-height: 1.6;
  resize: vertical;
}
.tp-editor-foot {
  padding: 8px 16px;
  border-top: 1px solid var(--divider-color);
  background: var(--surface-muted);
  color: var(--text-secondary);
  font-size: 13px;
}
@media (min-width: 768px) {
  .tp-panel {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .tp-topbar {
    flex-shrink: 0;
  }
  .tp-workspace {
    flex: 1;
    min-height: 0;
    grid-template-columns: 310px minmax(0, 1fr);
  }
  .tp-list-body {
    max-height: none;
  }
  .tp-textarea {
    resize: none;
  }
}
</style>
