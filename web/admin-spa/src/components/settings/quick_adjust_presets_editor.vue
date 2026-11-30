<template>
  <div class="preset-box">
    <div class="preset-box__head">
      <div class="flex items-center gap-2">
        <h4 class="text-sm font-semibold t-text">{{ label }}</h4>
        <span class="preset-count">{{ modelValue.length }} / 20</span>
      </div>
      <button
        v-if="modelValue.length > 1"
        class="preset-sort-btn"
        title="按数值从小到大排序"
        type="button"
        @click="sortAscending"
      >
        <i class="i-lucide-arrow-up-narrow-wide" />
        升序
      </button>
    </div>

    <div v-if="modelValue.length > 0" class="preset-chips">
      <div v-for="(val, index) in modelValue" :key="`${index}-${val}`" class="preset-chip">
        <span class="preset-chip__val">{{ formatValue(val) }}</span>
        <span class="preset-chip__ops">
          <button
            :aria-label="`${label} ${index + 1} 左移`"
            class="preset-chip__btn"
            :disabled="index === 0"
            title="前移"
            type="button"
            @click="move(index, -1)"
          >
            <i class="i-lucide-chevron-left" />
          </button>
          <button
            :aria-label="`${label} ${index + 1} 右移`"
            class="preset-chip__btn"
            :disabled="index === modelValue.length - 1"
            title="后移"
            type="button"
            @click="move(index, 1)"
          >
            <i class="i-lucide-chevron-right" />
          </button>
          <button
            :aria-label="`${label} ${index + 1} 移除`"
            class="preset-chip__btn preset-chip__btn--danger"
            title="移除"
            type="button"
            @click="remove(index)"
          >
            <i class="i-lucide-x" />
          </button>
        </span>
      </div>
    </div>
    <p v-else class="preset-empty">未设置快捷值，仍可在弹窗中手动输入。</p>

    <div class="preset-add">
      <input
        v-model="draft"
        :aria-label="`新增${label}`"
        class="form-input preset-add__input"
        :disabled="modelValue.length >= 20"
        :max="maximum"
        :min="step"
        :placeholder="placeholder || `输入${label}，回车添加`"
        :step="step"
        type="number"
        @keydown.enter.prevent="addDraft"
      />
      <button
        class="btn btn-secondary h-8 shrink-0 px-3 text-sm"
        :disabled="modelValue.length >= 20 || !canAdd"
        type="button"
        @click="addDraft"
      >
        <i class="i-lucide-plus" />
        添加
      </button>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { showToast } from '@/libs/tools'

const props = defineProps({
  modelValue: { type: Array, required: true },
  label: { type: String, required: true },
  step: { type: Number, required: true },
  maximum: { type: Number, required: true },
  prefix: { type: String, default: '' },
  suffix: { type: String, default: '' },
  placeholder: { type: String, default: '' }
})
const emit = defineEmits(['update:modelValue'])

const draft = ref('')

const parsedDraft = computed(() => {
  if (draft.value === '' || draft.value === null || draft.value === undefined) return NaN
  return Number(draft.value)
})

const canAdd = computed(
  () =>
    Number.isFinite(parsedDraft.value) &&
    parsedDraft.value >= props.step &&
    parsedDraft.value <= props.maximum
)

const formatValue = (val) => `${props.prefix}${val}${props.suffix}`

const addDraft = () => {
  if (props.modelValue.length >= 20 || !canAdd.value) return
  const num = props.step === 1 ? Math.round(parsedDraft.value) : Number(parsedDraft.value.toFixed(2))
  if (num < props.step || num > props.maximum) {
    showToast(`数值需在 ${props.step} 至 ${props.maximum} 之间`, 'warning')
    return
  }
  if (props.modelValue.includes(num)) {
    showToast(`${formatValue(num)} 已存在于列表中`, 'warning')
    return
  }
  emit('update:modelValue', [...props.modelValue, num])
  draft.value = ''
}

const remove = (index) =>
  emit(
    'update:modelValue',
    props.modelValue.filter((_, i) => i !== index)
  )

const move = (index, offset) => {
  const target = index + offset
  if (target < 0 || target >= props.modelValue.length) return
  const values = [...props.modelValue]
  const previous = values[index]
  values[index] = values[target]
  values[target] = previous
  emit('update:modelValue', values)
}

const sortAscending = () => {
  const sorted = [...props.modelValue].sort((a, b) => Number(a) - Number(b))
  emit('update:modelValue', sorted)
}
</script>

<style scoped>
.preset-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--surface-muted);
}
.preset-box__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.preset-count {
  padding: 1px 7px;
  border-radius: 9999px;
  background: var(--surface-color);
  border: 1px solid var(--border-color);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}
.preset-sort-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.preset-sort-btn:hover {
  background: var(--surface-color);
  color: var(--primary-color);
}
.preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  min-height: 36px;
}
.preset-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 4px 0 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--surface-color);
  color: var(--text-primary);
  font-size: 14px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.preset-chip__ops {
  display: inline-flex;
  align-items: center;
  border-left: 1px solid var(--divider-color);
  padding-left: 3px;
}
.preset-chip__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.preset-chip__btn:hover:not(:disabled) {
  background: var(--surface-muted);
  color: var(--text-primary);
}
.preset-chip__btn--danger:hover:not(:disabled) {
  color: #dc2626;
}
.preset-chip__btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}
.preset-empty {
  margin: 0;
  padding: 8px 0;
  font-size: 13px;
  color: var(--text-secondary);
}
.preset-add {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: auto;
}
.preset-add__input {
  min-width: 0;
  flex: 1;
  height: 32px;
  background: var(--surface-color);
}
</style>
