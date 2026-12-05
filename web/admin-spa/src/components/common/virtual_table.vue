<template>
  <div
    ref="scroller"
    class="virtual-table-scroll virtual-table-watermarked"
    :class="{ 'virtual-table-fill': fillHeight, 'virtual-table-mobile-fill': mobileFill }"
    :style="viewportStyle"
  >
    <slot />
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, provide, ref, watch } from 'vue'
import { useVirtualRows } from '@/libs/use_virtual_rows.js'
import { measureTableAvailableHeight, tableViewportAncestors } from '@/libs/table_viewport.js'
import '@/assets/styles/virtual_table.css'

const props = defineProps({
  rows: { type: Array, required: true },
  rowKey: { type: [String, Function], default: 'id' },
  maxHeight: { type: String, default: '24rem' },
  fillHeight: { type: Boolean, default: false },
  mobileFill: { type: Boolean, default: false },
  estimateSize: { type: Number, default: 72 }
})
const scroller = ref(null)
const headerHeight = ref(0)
const columnCount = ref(1)
const availableHeight = ref(null)
const rows = computed(() => props.rows)
const getRowKey = (row, index) =>
  typeof props.rowKey === 'function' ? props.rowKey(row, index) : (row[props.rowKey] ?? index)
const virtual = useVirtualRows({
  rows,
  scroller,
  getRowKey,
  headerHeight,
  estimateSize: () => props.estimateSize
})
provide('crs.virtual.table', { ...virtual, rows, columnCount })

const viewportStyle = computed(() => {
  const cap = props.maxHeight
  if (props.fillHeight) {
    if (availableHeight.value === null) {
      // 首帧同步测量完成前先给合理视口上限，防止 @tanstack/vue-virtual 将无界高度误判为全量可见而挂载 100+ 行
      const fallbackHeight =
        typeof window !== 'undefined' ? `${Math.max(240, window.innerHeight - 260)}px` : cap
      return { height: fallbackHeight, maxHeight: fallbackHeight }
    }
    const height = `${availableHeight.value}px`
    return { height, maxHeight: height }
  }
  return {
    maxHeight: availableHeight.value === null ? cap : `min(${cap}, ${availableHeight.value}px)`
  }
})
let observer
let frame = 0
let header
let signature = ''
let widths = []
const originalMinWidths = new WeakMap()
const measuredActionGroups = new WeakMap()
const DATE_TIME_TEXT_RE = /\d{4}[-/]\d{2}[-/]\d{2}\s+\d{2}:\d{2}/

const measureLayout = () => {
  frame = 0
  const scrollerEl = scroller.value
  const table = scrollerEl?.querySelector(':scope > table')
  if (!table || !table.getBoundingClientRect().width) return
  availableHeight.value =
    window.innerWidth < 768 && props.mobileFill ? null : measureTableAvailableHeight(scrollerEl, 24)
  const nextHeader = table.tHead
  if (nextHeader !== header) {
    if (header) observer?.unobserve(header)
    header = nextHeader
    if (header) observer?.observe(header)
  }
  headerHeight.value = header?.getBoundingClientRect().height ?? 0
  const cells = [...(header?.rows[header.rows.length - 1]?.cells ?? [])]
  columnCount.value = cells.reduce((count, cell) => count + cell.colSpan, 0) || 1

  // Phase 1 (DOM Reads): 表头签名 + 单元格日期识别 + 未缓存的操作按钮组宽度测量
  const headerStyles = cells.map((cell) => {
    if (!originalMinWidths.has(cell)) originalMinWidths.set(cell, cell.style.minWidth)
    return getComputedStyle(cell)
  })
  const nextSignature = cells
    .map((cell, idx) => {
      const style = headerStyles[idx]
      return [cell.textContent, style.font, style.padding, style.letterSpacing].join(':')
    })
    .join('\u0000')
  const signatureChanged = signature !== nextSignature

  const nowrapCells = []
  const actionUpdates = []
  for (const cell of table.querySelectorAll('tbody:not([aria-hidden]) td')) {
    if (cell.style.whiteSpace !== 'nowrap' && DATE_TIME_TEXT_RE.test(cell.textContent)) {
      nowrapCells.push(cell)
    }
    for (const group of cell.querySelectorAll('.flex, .inline-flex, .admin-action-row')) {
      const buttons = [...group.children].filter((child) => child.matches('button'))
      if (buttons.length < 3) continue
      if (measuredActionGroups.get(group) === buttons.length && group.style.minWidth) continue
      const buttonWidths = buttons
        .map((button) => button.getBoundingClientRect().width)
        .sort((a, b) => b - a)
      const gap = Number.parseFloat(getComputedStyle(group).columnGap) || 0
      const minWidth = `${Math.ceil(buttonWidths.slice(0, 3).reduce((sum, width) => sum + width, gap * 2))}px`
      actionUpdates.push({ group, count: buttons.length, minWidth })
    }
  }
  const tableLayoutFixed = getComputedStyle(table).tableLayout === 'fixed'

  // Phase 2 (DOM Writes): 统一落盘，避免逐格读写交错触发同步重排
  if (signatureChanged) {
    signature = nextSignature
    widths = []
    cells.forEach((cell) => {
      cell.style.minWidth = originalMinWidths.get(cell)
    })
  }
  for (const cell of nowrapCells) {
    cell.style.whiteSpace = 'nowrap'
  }
  for (const { group, count, minWidth } of actionUpdates) {
    group.dataset.virtualActions = ''
    if (group.style.minWidth !== minWidth) group.style.minWidth = minWidth
    measuredActionGroups.set(group, count)
  }

  // Phase 3: 按真实内容宽度锁列（先批量读宽再批量写 minWidth）
  if (!tableLayoutFixed && cells.length > 0) {
    // 按真实内容宽度锁列，避免 min-w-full/w-full 拉伸空白与 Math.ceil 累加撑出假横向滚动条
    const prevWidth = table.style.width
    const prevMinWidth = table.style.minWidth
    table.style.width = 'max-content'
    table.style.minWidth = '0px'
    try {
      const nextMinWidths = cells.map((cell, index) => {
        const measured = Math.floor(cell.getBoundingClientRect().width * 100) / 100
        widths[index] = Math.max(measured, widths[index] ?? 0)
        const style = headerStyles[index]
        const extra =
          style.boxSizing === 'border-box'
            ? 0
            : ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce(
                (sum, property) => sum + (Number.parseFloat(style[property]) || 0),
                0
              )
        return `${Math.max(0, widths[index] - extra)}px`
      })
      cells.forEach((cell, index) => {
        if (cell.style.minWidth !== nextMinWidths[index]) {
          cell.style.minWidth = nextMinWidths[index]
        }
      })
    } finally {
      table.style.width = prevWidth
      table.style.minWidth = prevMinWidth
    }
  }
}
const scheduleLayout = () => {
  if (!frame) frame = requestAnimationFrame(measureLayout)
}
watch(
  [virtual.virtualRows, () => props.rows],
  () => {
    void nextTick(scheduleLayout)
  },
  { flush: 'post' }
)
onMounted(() => {
  // 挂载时立即同步锁定可用高度，首帧直接按真实视口虚拟化
  if (scroller.value) {
    availableHeight.value =
      window.innerWidth < 768 && props.mobileFill
        ? null
        : measureTableAvailableHeight(scroller.value, 24)
  }
  observer = new ResizeObserver(scheduleLayout)
  observer.observe(scroller.value)
  for (const ancestor of tableViewportAncestors(scroller.value)) {
    observer.observe(ancestor)
    for (const sibling of ancestor.children) {
      if (!sibling.contains(scroller.value)) observer.observe(sibling)
    }
  }
  window.addEventListener('resize', scheduleLayout)
  scheduleLayout()
})
onUpdated(scheduleLayout)
onBeforeUnmount(() => {
  observer?.disconnect()
  window.removeEventListener('resize', scheduleLayout)
  cancelAnimationFrame(frame)
})
defineExpose({ scrollToIndex: virtual.scrollToIndex, scrollToOffset: virtual.scrollToOffset })
</script>
