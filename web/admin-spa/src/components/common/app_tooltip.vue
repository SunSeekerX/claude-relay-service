<template>
  <span
    ref="triggerRef"
    class="app-tooltip inline-flex max-w-full items-center"
    @focusin="openTip"
    @focusout="closeTip"
    @mouseenter="openTip"
    @mouseleave="closeTip"
  >
    <slot />
    <Teleport to="body">
      <span
        v-if="hasTip && visible"
        ref="tipRef"
        :class="[
          'pointer-events-none fixed z-[10050] rounded-md bg-gray-900 px-2.5 py-1.5 text-sm text-white shadow-lg dark:border dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100',
          rich ? 'max-w-xs whitespace-normal text-left' : 'whitespace-nowrap'
        ]"
        role="tooltip"
        :style="tipStyle"
      >
        <slot v-if="$slots.content" name="content" />
        <template v-else>{{ content }}</template>
      </span>
    </Teleport>
  </span>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, useSlots } from 'vue'

const props = defineProps({
  content: { type: String, default: '' },
  placement: { type: String, default: 'top' }
})

const slots = useSlots()
const hasTip = computed(() => !!props.content || !!slots.content)
const rich = computed(() => !!slots.content)

const triggerRef = ref(null)
const tipRef = ref(null)
const visible = ref(false)
const tipStyle = ref({ top: '-9999px', left: '-9999px' })

const updatePosition = () => {
  const trigger = triggerRef.value
  const tip = tipRef.value
  if (!trigger || !tip) return
  const rect = trigger.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  const gap = 8
  const pad = 8
  const vw = window.innerWidth
  const vh = window.innerHeight

  let placement = props.placement || 'top'
  if (placement === 'top' && rect.top - tipRect.height - gap < pad) {
    placement = 'bottom'
  } else if (placement === 'bottom' && rect.bottom + tipRect.height + gap > vh - pad) {
    placement = 'top'
  }

  let top = 0
  let left = 0
  if (placement === 'bottom') {
    top = rect.bottom + gap
    left = rect.left + (rect.width - tipRect.width) / 2
  } else if (placement === 'left') {
    top = rect.top + (rect.height - tipRect.height) / 2
    left = rect.left - tipRect.width - gap
  } else if (placement === 'right') {
    top = rect.top + (rect.height - tipRect.height) / 2
    left = rect.right + gap
  } else {
    top = rect.top - tipRect.height - gap
    left = rect.left + (rect.width - tipRect.width) / 2
  }

  left = Math.max(pad, Math.min(left, vw - tipRect.width - pad))
  top = Math.max(pad, Math.min(top, vh - tipRect.height - pad))
  tipStyle.value = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` }
}

const openTip = async () => {
  if (!hasTip.value) return
  visible.value = true
  await nextTick()
  updatePosition()
}

const closeTip = () => {
  visible.value = false
}

onBeforeUnmount(closeTip)
</script>
