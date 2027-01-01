import { computed, onBeforeUnmount, onMounted, ref, unref, watch } from 'vue'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/vue-virtual'

let nextScope = 0

// A logical row may contain several native tr elements. Measure their common
// tbody so expanded content participates in the same height and focus lifetime.
export const useVirtualRows = ({
  rows,
  scroller,
  root = scroller,
  getRowKey,
  headerHeight = 0,
  estimateSize = () => 80,
  overscan = 2,
  activeKey = ref(null)
}) => {
  const scope = `virtual-rows-${++nextScope}`
  const keys = computed(() => unref(rows).map(getRowKey))
  const indexes = computed(() => new Map(keys.value.map((key, index) => [key, index])))
  const domKeys = computed(() => new Map(keys.value.map((key) => [`${typeof key}:${String(key)}`, key])))

  // 批量预读待测行高，避免 Vue 同批挂载多行时逐行触发 offsetHeight + 写 endGap 的 O(N^2) 交错回流
  const pendingMeasureEls = new Set()
  const preMeasuredHeights = new WeakMap()
  let pendingCleanup = false
  let measureBatchQueued = false
  let disposed = false

  const virtualizer = useVirtualizer(
    computed(() => {
      const element = unref(scroller)
      const margin = unref(headerHeight)
      const activeIndex = indexes.value.get(activeKey.value)
      return {
        count: keys.value.length,
        getScrollElement: () => element,
        getItemKey: (index) => keys.value[index],
        estimateSize,
        overscan,
        scrollMargin: margin,
        scrollPaddingStart: margin,
        measureElement: (el, entry, instance) => {
          if (entry?.borderBoxSize?.[0]) {
            return Math.round(entry.borderBoxSize[0].blockSize)
          }
          const preMeasured = preMeasuredHeights.get(el)
          if (preMeasured !== undefined) {
            return preMeasured
          }
          if (!entry) {
            const idx = instance.indexFromElement(el)
            const key = instance.options.getItemKey(idx)
            const cached = instance.itemSizeCache.get(key)
            if (cached !== undefined) return cached
          }
          return el.offsetHeight
        },
        rangeExtractor: (range) => {
          const visible = defaultRangeExtractor(range)
          // Focus can precede a programmatic scroll in the same task, before
          // Vue flushes the changed options into the adapter.
          const focusedIndex = indexes.value.get(activeKey.value) ?? activeIndex
          return focusedIndex === undefined || visible.includes(focusedIndex)
            ? visible
            : [...visible, focusedIndex].sort((a, b) => a - b)
        }
      }
    })
  )

  const flushMeasureBatch = () => {
    measureBatchQueued = false
    if (disposed) {
      pendingMeasureEls.clear()
      pendingCleanup = false
      return
    }
    const v = virtualizer.value
    if (pendingCleanup) {
      pendingCleanup = false
      v.measureElement(null)
    }
    if (pendingMeasureEls.size === 0) return
    const els = [...pendingMeasureEls].filter((el) => el.isConnected)
    pendingMeasureEls.clear()
    if (els.length === 0) return

    // Phase 1: 一次性纯读全部待测 tbody 高度（仅 1 次布局计算）
    for (const el of els) {
      preMeasuredHeights.set(el, el.offsetHeight)
    }
    // Phase 2: 统一交给 virtualizer 注册 ResizeObserver 并写入缓存高度（零二次回流）
    for (const el of els) {
      v.measureElement(el)
    }
    for (const el of els) {
      preMeasuredHeights.delete(el)
    }
  }

  const measureElement = (element) => {
    if (element) {
      pendingMeasureEls.add(element)
    } else {
      pendingCleanup = true
    }
    if (!measureBatchQueued) {
      measureBatchQueued = true
      queueMicrotask(flushMeasureBatch)
    }
  }

  const virtualRows = computed(() => {
    let previousEnd = unref(headerHeight)
    return virtualizer.value.getVirtualItems().map((item) => {
      const gap = Math.max(0, item.start - previousEnd)
      previousEnd = item.end
      return { ...item, gap, domKey: `${typeof item.key}:${String(item.key)}` }
    })
  })
  const totalSize = computed(() => virtualizer.value.getTotalSize())
  const endGap = computed(() => {
    const last = virtualRows.value.at(-1)
    return Math.max(0, totalSize.value - (last ? last.end - unref(headerHeight) : 0))
  })
  const rowAttrs = (item) => ({
    'data-index': item.index,
    'data-virtual-scope': scope,
    'data-virtual-key': item.domKey
  })
  const scrollToIndex = (index, options) => virtualizer.value.scrollToIndex(index, options)
  const scrollToOffset = (offset, options) => virtualizer.value.scrollToOffset(offset, options)
  const retainFocusedRow = (event) => {
    const row = event.target.closest?.(`[data-virtual-scope="${scope}"]`)
    activeKey.value = row ? domKeys.value.get(row.dataset.virtualKey) ?? null : null
  }
  // Root-local listeners avoid document work for every table on a page. A
  // teleported editor retains its originating row until the next table action.
  let listeningRoot
  const bindRoot = (element) => {
    if (element === listeningRoot) return
    listeningRoot?.removeEventListener('focusin', retainFocusedRow, true)
    listeningRoot?.removeEventListener('pointerdown', retainFocusedRow, true)
    listeningRoot = element
    element?.addEventListener('focusin', retainFocusedRow, true)
    element?.addEventListener('pointerdown', retainFocusedRow, true)
  }
  const stopRoot = watch(() => unref(root), bindRoot, { flush: 'post' })
  onMounted(() => bindRoot(unref(root)))
  watch(indexes, (value) => {
    if (activeKey.value !== null && !value.has(activeKey.value)) activeKey.value = null
  })
  onBeforeUnmount(() => {
    disposed = true
    pendingMeasureEls.clear()
    stopRoot()
    bindRoot(null)
  })
  return {
    virtualRows,
    endGap,
    totalSize,
    measureElement,
    rowAttrs,
    scrollToIndex,
    scrollToOffset,
    activeKey,
    virtualizer
  }
}
