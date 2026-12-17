<template>
  <fieldset
    class="cs-block m-0 min-w-0 border-0"
    :disabled="busy"
    :aria-busy="busy"
    :class="{
      'is-config-error': hasError,
      'is-config-pending': items.length && !hasError,
      'is-config-active': active && !items.length
    }"
  >
    <slot />
    <div
      v-for="item in items"
      :key="item.key"
      class="mt-2 flex flex-wrap items-center gap-2 break-all text-sm"
      :class="{ 'is-config-error': item.error }"
      :data-config-key="item.key"
    >
      <span>{{ item.label }} · 上次生效 {{ item.current }}</span>
      <span>{{ item.saving ? '保存中' : '待保存' }} · {{ item.target }}</span>
      <span v-if="item.error" role="alert" class="text-red-600 dark:text-red-400">{{ item.error }}</span>
      <button
        v-if="item.error && !item.invalid"
        type="button"
        class="btn btn-secondary"
        :disabled="busy"
        @pointerdown.prevent
        @click="emit('retry', item.key)"
      >重试</button>
      <button
        type="button"
        class="config-revert-pill"
        :disabled="busy"
        @pointerdown.prevent
        @click="emit('revert', item.key)"
      >还原 ↺</button>
    </div>
  </fieldset>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  active: Boolean,
  busy: Boolean,
  items: { type: Array, required: true }
})
const emit = defineEmits(['retry', 'revert'])
const hasError = computed(() => props.items.some((item) => item.error))
</script>
