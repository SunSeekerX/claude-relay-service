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
import { createTableMeasurementCache } from '@/libs/table_measurement_cache.js'
import {
  MAX_AUTO_SINGLE_LINE_WIDTH,
  getFixedCssPxWidth,
  measureActionCell,
  measureDateTimeCell,
  measureSingleLineCell
} from '@/libs/virtual_table_layout.js'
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
  typeof props.rowKey === 'function' ? props.rowKey(row, index) : (row?.[props.rowKey] ?? index)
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

const ACTION_HEADER_RE = /^(?:操作|业务操作|查看|测试|Actions?)$/i
const DATE_HEADER_RE = /时间|日期|Time|Date|Created|Updated|Expires|最后使用|过期|创建|更新/i
const ACTION_CELL_SELECTOR = '.admin-action-row, .table-action-stack'
const PX_RE = /^\d+(?:\.\d+)?px$/

let sharedTextMeasureCtx = null
const getTextMeasureCtx = () => {
  if (!sharedTextMeasureCtx && typeof document !== 'undefined') {
    sharedTextMeasureCtx = document.createElement('canvas').getContext('2d')
  }
  return sharedTextMeasureCtx
}

const buildRowKeySet = (list) => {
  const set = new Set()
  for (let i = 0; i < list.length; i++) {
    const key = getRowKey(list[i], i)
    set.add(`${typeof key}:${String(key)}`)
  }
  return set
}
const sameRowKeySet = (prev, next) => {
  if (!prev || prev.size !== next.size) return false
  for (const key of next) if (!prev.has(key)) return false
  return true
}

let observer
let frame = 0
let cellFrame = 0
let header
let headerSignature = ''
let columnMeta = []
let measuredWidths = []
let previousRowKeys = buildRowKeySet(props.rows)
let skipNextUpdated = false
let managedTable = null
let managedOriginalTableWidth = ''

const cellMeasurements = createTableMeasurementCache((headerChanged) => {
  if (headerChanged) {
    headerSignature = ''
    scheduleLayout()
  } else {
    scheduleCellsOnly()
  }
})

const cleanupColgroup = (table) => {
  if (!table) return
  const existing = table.querySelector(':scope > colgroup[data-virtual-colgroup]')
  if (existing) existing.remove()
  if (table.dataset.virtualFixed === '1') {
    delete table.dataset.virtualFixed
    table.style.width = managedOriginalTableWidth
  }
  if (managedTable === table) {
    managedTable = null
    managedOriginalTableWidth = ''
  }
}

const isExternallyFixedTable = (table) => {
  if (table.querySelector(':scope > colgroup:not([data-virtual-colgroup])')) return true
  if (table.classList.contains('table-fixed')) return true
  if (table.dataset.virtualFixed !== '1' && getComputedStyle(table).tableLayout === 'fixed') return true
  return false
}

const canManageColgroup = (table, thead) => {
  if (!thead || thead.rows.length !== 1) return false
  const cells = [...thead.rows[0].cells]
  if (!cells.length) return false
  return cells.every((cell) => (cell.colSpan || 1) === 1 && (cell.rowSpan || 1) === 1)
}

const applyColgroupWidths = (table, widths) => {
  if (!widths.length) return
  const visibleIndices = columnMeta.map((meta, idx) => (!meta.isHidden ? idx : -1)).filter((idx) => idx >= 0)
  if (!visibleIndices.length) return
  const tableStyle = getComputedStyle(table)
  const borderSpacingX = tableStyle.borderCollapse === 'separate' ? (parseFloat(tableStyle.borderSpacing) || 0) : 0
  const spacingTotal = borderSpacingX > 0 ? borderSpacingX * (visibleIndices.length + 1) : 0
  const tableBorderX = (parseFloat(tableStyle.borderLeftWidth) || 0) + (parseFloat(tableStyle.borderRightWidth) || 0)
  const finalTotal = visibleIndices.reduce((sum, idx) => sum + widths[idx], 0)
  const tableCssWidth = Math.ceil(finalTotal + spacingTotal + (tableStyle.boxSizing === 'border-box' ? tableBorderX : 0))

  let colgroup = table.querySelector(':scope > colgroup[data-virtual-colgroup]')
  if (!colgroup) {
    colgroup = document.createElement('colgroup')
    colgroup.dataset.virtualColgroup = '1'
    table.insertBefore(colgroup, table.firstChild)
  }
  while (colgroup.children.length > visibleIndices.length) colgroup.lastElementChild.remove()
  while (colgroup.children.length < visibleIndices.length) colgroup.appendChild(document.createElement('col'))
  for (let i = 0; i < visibleIndices.length; i++) {
    const nextW = `${widths[visibleIndices[i]]}px`
    if (colgroup.children[i].style.width !== nextW) colgroup.children[i].style.width = nextW
  }
  if (managedTable !== table) {
    managedTable = table
    managedOriginalTableWidth = table.style.width
  }
  if (table.dataset.virtualFixed !== '1') table.dataset.virtualFixed = '1'
  const nextTableW = `${tableCssWidth}px`
  if (table.style.width !== nextTableW) table.style.width = nextTableW
}

const initColumnsFromHeader = (table, cells) => {
  const ctx = getTextMeasureCtx()
  columnMeta = cells.map((th) => {
    const style = getComputedStyle(th)
    if (style.display === 'none') {
      return { isHidden: true, explicitWidth: 0, minWidth: 0, isSelection: false, isAction: false, isDateTime: false, base: 0 }
    }
    const text = (th.textContent || '').trim()
    const explicitWidth = getFixedCssPxWidth(th, style)
    const minWidth = PX_RE.test(style.minWidth) ? parseFloat(style.minWidth) : 0
    const isSelection = Boolean(th.querySelector('input[type="checkbox"], [role="checkbox"]'))
    const isAction = ACTION_HEADER_RE.test(text)
    const isDateTime = DATE_HEADER_RE.test(text)
    const headerIntrinsic = ctx ? Math.min(MAX_AUTO_SINGLE_LINE_WIDTH, measureSingleLineCell(th, ctx)) : 0
    const base = Math.ceil(Math.max(explicitWidth, minWidth, headerIntrinsic, isSelection ? 40 : 56))
    return { isHidden: false, explicitWidth, minWidth, isSelection, isAction, isDateTime, base }
  })
  measuredWidths = columnMeta.map((item) => item.base)
  applyColgroupWidths(table, measuredWidths)
}

const measureVisibleRowsIntrinsic = (table, cells) =>
  cellMeasurements.measure(() => {
    const ctx = getTextMeasureCtx()
    if (!ctx || !columnMeta.length) return
    let changed = false
    for (const tbody of table.querySelectorAll(':scope > tbody[data-virtual-key]')) {
      if (cellMeasurements.has(tbody)) continue
      const row = tbody.querySelector(':scope > tr')
      if (row && row.cells.length === cells.length) {
        for (let i = 0; i < cells.length; i++) {
          const meta = columnMeta[i]
          if (meta.isHidden || meta.isSelection) continue
          const td = row.cells[i]
          if (!td || getComputedStyle(td).display === 'none') continue
          let needed = measuredWidths[i] ?? meta.base
          const isAction = meta.isAction || Boolean(td.querySelector(ACTION_CELL_SELECTOR))
          if (isAction) {
            needed = Math.max(needed, measureActionCell(td, ctx, { hasDeclaredWidth: meta.explicitWidth > 0, fallbackGap: 4 }))
          } else if (meta.isDateTime) {
            const measuredDate = measureDateTimeCell(td, ctx)
            if (measuredDate > 0) {
              needed = Math.max(needed, measuredDate)
            } else if (meta.explicitWidth <= 0 && !td.querySelector('div, p, table')) {
              needed = Math.max(needed, Math.min(MAX_AUTO_SINGLE_LINE_WIDTH, measureSingleLineCell(td, ctx)))
            }
          } else if (meta.explicitWidth <= 0) {
            needed = Math.max(needed, Math.min(MAX_AUTO_SINGLE_LINE_WIDTH, measureSingleLineCell(td, ctx)))
          }
          if (needed > measuredWidths[i]) {
            measuredWidths[i] = needed
            changed = true
          }
        }
      }
      cellMeasurements.mark(tbody)
    }
    if (changed) applyColgroupWidths(table, measuredWidths)
  })

const measureLayout = () => {
  frame = 0
  const scrollerEl = scroller.value
  const table = scrollerEl?.querySelector(':scope > table')
  if (!table || !table.getBoundingClientRect().width) return
  cellMeasurements.observe(table)
  const nextAvail = window.innerWidth < 768 && props.mobileFill ? null : measureTableAvailableHeight(scrollerEl, 24)
  if (nextAvail !== availableHeight.value && (nextAvail == null || availableHeight.value == null || Math.abs(nextAvail - availableHeight.value) > 1)) {
    skipNextUpdated = true
    availableHeight.value = nextAvail
  }
  const nextHeader = table.tHead
  if (nextHeader !== header) {
    if (header) observer?.unobserve(header)
    header = nextHeader
    if (header) observer?.observe(header)
  }
  const nextHeaderH = header?.getBoundingClientRect().height ?? 0
  if (Math.abs(nextHeaderH - headerHeight.value) > 0.5) {
    skipNextUpdated = true
    headerHeight.value = nextHeaderH
  }
  const cells = [...(header?.rows[header.rows.length - 1]?.cells ?? [])]
  const nextColCount = cells.reduce((count, cell) => count + (getComputedStyle(cell).display === 'none' ? 0 : (cell.colSpan || 1)), 0) || 1
  if (nextColCount !== columnCount.value) {
    skipNextUpdated = true
    columnCount.value = nextColCount
  }

  if (isExternallyFixedTable(table) || !canManageColgroup(table, header)) {
    cleanupColgroup(table)
    return
  }

  const nextSignature = cells
    .map((cell) => {
      const style = getComputedStyle(cell)
      return [
        style.display,
        cell.textContent,
        style.fontSize,
        style.fontWeight,
        style.fontFamily,
        style.paddingLeft,
        style.paddingRight,
        style.borderLeftWidth,
        style.borderRightWidth,
        style.letterSpacing
      ].join(':')
    })
    .join('\u0000')
  if (nextSignature !== headerSignature) {
    headerSignature = nextSignature
    cellMeasurements.reset()
    cellMeasurements.measure(() => initColumnsFromHeader(table, cells))
  }
  measureVisibleRowsIntrinsic(table, cells)
}

const measureCellsOnly = () => {
  cellFrame = 0
  const table = scroller.value?.querySelector(':scope > table')
  if (!table || isExternallyFixedTable(table) || !canManageColgroup(table, table.tHead)) return
  const cells = [...(table.tHead?.rows[table.tHead.rows.length - 1]?.cells ?? [])]
  if (!cells.length) return
  if (!columnMeta.length || columnMeta.length !== cells.length) {
    scheduleLayout()
    return
  }
  measureVisibleRowsIntrinsic(table, cells)
}

const scheduleLayout = () => {
  if (!frame) frame = requestAnimationFrame(measureLayout)
}
const scheduleCellsOnly = () => {
  if (frame || cellFrame) return
  cellFrame = requestAnimationFrame(measureCellsOnly)
}

watch(
  () => props.rows,
  (nextRows) => {
    const nextKeys = buildRowKeySet(nextRows)
    const changedSet = !sameRowKeySet(previousRowKeys, nextKeys)
    previousRowKeys = nextKeys
    if (changedSet) {
      headerSignature = ''
      cellMeasurements.reset()
      void nextTick(scheduleLayout)
    } else {
      void nextTick(scheduleCellsOnly)
    }
  },
  { flush: 'post' }
)
watch(
  virtual.virtualRows,
  () => {
    scheduleCellsOnly()
  },
  { flush: 'post' }
)

onMounted(() => {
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
  }
  const directParent = scroller.value?.parentElement
  if (directParent) {
    for (const sibling of directParent.children) {
      if (sibling !== scroller.value) observer.observe(sibling)
    }
  }
  window.addEventListener('resize', scheduleLayout)
  scheduleLayout()
})
onUpdated(() => {
  if (skipNextUpdated) {
    skipNextUpdated = false
    return
  }
  scheduleCellsOnly()
})
onBeforeUnmount(() => {
  cleanupColgroup(managedTable)
  observer?.disconnect()
  cellMeasurements.disconnect()
  window.removeEventListener('resize', scheduleLayout)
  cancelAnimationFrame(frame)
  cancelAnimationFrame(cellFrame)
})
defineExpose({ scrollToIndex: virtual.scrollToIndex, scrollToOffset: virtual.scrollToOffset })
</script>
