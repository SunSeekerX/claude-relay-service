<template>
  <div class="flex items-center gap-2">
    <!-- 下拉选择模式 -->
    <CustomDropdown
      v-if="!customMode"
      accent="blue"
      class="flex-1"
      :disabled="disabled"
      icon="i-lucide-box"
      :model-value="modelValue"
      :options="dropdownOptions"
      placeholder="选择模型"
      searchable
      size="sm"
      @update:model-value="handleSelectChange"
    />

    <!-- 自定义输入模式 -->
    <template v-else>
      <input
        class="form-input min-w-0 flex-1"
        :disabled="disabled"
        :placeholder="placeholder"
        type="text"
        :value="modelValue"
        @input="$emit('update:modelValue', $event.target.value)"
      />
      <button
        class="inline-flex flex-shrink-0 items-center gap-1 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-sm text-gray-600 transition hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
        :disabled="disabled"
        title="返回预设模型列表"
        type="button"
        @click="exitCustomMode"
      >
        <i class="i-lucide-list text-sm" />
        <span>列表</span>
      </button>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue'

const props = defineProps({
  modelValue: { type: String, default: '' },
  models: { type: Array, default: () => [] },
  disabled: { type: Boolean, default: false },
  placeholder: { type: String, default: '输入模型 ID...' }
})

const emit = defineEmits(['update:modelValue'])

const customMode = ref(false)

watch(
  () => [props.modelValue, props.models],
  ([val, models]) => {
    if (!val || !Array.isArray(models) || models.length === 0) return
    const exists = models.some((model) => model?.value === val)
    if (!exists) {
      customMode.value = true
    }
  },
  { immediate: true }
)

const dropdownOptions = computed(() => [
  ...props.models.map((model) => ({
    value: model.value,
    label: model.label
  })),
  { value: '__custom__', label: '自定义模型...', icon: 'i-lucide-pen-line' }
])

const handleSelectChange = (value) => {
  if (value === '__custom__') {
    customMode.value = true
    emit('update:modelValue', '')
    return
  }
  emit('update:modelValue', value)
}

const exitCustomMode = () => {
  customMode.value = false
  // 切回列表时选中第一个预设模型
  if (props.models.length > 0) {
    emit('update:modelValue', props.models[0].value)
  }
}
</script>
