// VirtualTable 视口可用高度测算与 tbody 测量缓存运行时

export const tableViewportAncestors = (element) => {
  const ancestors = []
  for (
    let parent = element?.parentElement;
    parent && parent !== document.documentElement;
    parent = parent.parentElement
  ) {
    ancestors.push(parent)
  }
  return ancestors
}

// Natural-height dialog bodies must grow to their allowed maximum. Their
// current content bottom cannot be a boundary for the table growing inside.
const hasFixedHeight = (element) => {
  if (!element) return false
  const height = element.computedStyleMap?.().get('height')?.toString()
  if (height != null && height !== 'auto') {
    return (
      !height.includes('%') ||
      element === document.documentElement ||
      hasFixedHeight(element.parentElement)
    )
  }
  const inlineHeight = element.style?.height
  if (inlineHeight && inlineHeight !== 'auto') {
    return !inlineHeight.includes('%') || hasFixedHeight(element.parentElement)
  }
  const parent = element.parentElement
  const style = getComputedStyle(element)
  const parentStyle = parent && getComputedStyle(parent)
  return (
    !!parentStyle &&
    (Number.parseFloat(style.flexGrow) > 0 || parentStyle.display.includes('grid')) &&
    hasFixedHeight(parent)
  )
}

const contentBottom = (element, style) => {
  if (hasFixedHeight(element)) {
    return (
      element.getBoundingClientRect().top +
      element.clientTop +
      element.clientHeight -
      Number.parseFloat(style.paddingBottom)
    )
  }
  if (/^\d+(?:\.\d+)?px$/.test(style.maxHeight)) {
    const extra =
      style.boxSizing === 'border-box'
        ? -Number.parseFloat(style.borderBottomWidth) - Number.parseFloat(style.paddingBottom)
        : element.clientTop + Number.parseFloat(style.paddingTop)
    return element.getBoundingClientRect().top + Number.parseFloat(style.maxHeight) + extra
  }
  return Infinity
}

const followingSiblingsHeight = (parent, child) => {
  const style = getComputedStyle(parent)
  if (!style.display.includes('flex') || !style.flexDirection.startsWith('column')) return 0
  const gap = Number.parseFloat(style.rowGap) || 0
  let height = 0
  for (let sibling = child.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
    const siblingStyle = getComputedStyle(sibling)
    if (
      siblingStyle.display === 'none' ||
      siblingStyle.position === 'absolute' ||
      siblingStyle.position === 'fixed'
    ) {
      continue
    }
    height +=
      sibling.getBoundingClientRect().height +
      (Number.parseFloat(siblingStyle.marginTop) || 0) +
      (Number.parseFloat(siblingStyle.marginBottom) || 0) +
      gap
  }
  return height
}

export const measureTableAvailableHeight = (element, bottomReserve = 24) => {
  const top = element.getBoundingClientRect().top
  const selfMarginBottom = Number.parseFloat(getComputedStyle(element).marginBottom) || 0
  let containerAvailable = Infinity
  let scrollOffset = 0
  let afterReserve = selfMarginBottom
  let child = element
  for (const parent of tableViewportAncestors(element)) {
    if (parent === document.body) {
      child = parent
      continue
    }
    afterReserve += followingSiblingsHeight(parent, child)
    scrollOffset += parent.scrollTop
    const style = getComputedStyle(parent)
    if (/^(auto|scroll|overlay|hidden|clip)$/.test(style.overflowY)) {
      const bottom = contentBottom(parent, style)
      if (Number.isFinite(bottom)) {
        containerAvailable = Math.min(
          containerAvailable,
          bottom - top - scrollOffset - afterReserve
        )
      }
    }
    child = parent
  }
  const viewportAvailable = window.innerHeight - top - scrollOffset - window.scrollY
  const available = Number.isFinite(containerAvailable)
    ? Math.min(containerAvailable, viewportAvailable)
    : viewportAvailable - bottomReserve
  return Math.max(0, Math.floor(available))
}

// 按挂载的 <tbody> DOM 实例缓存测量结果（卸载重建后自动重测，避免离屏期间单位/语言切换残留陈旧窄宽），
// 并在 measure 结束后延后到微任务完成（Vue DOM patch 之后）再重连 MutationObserver，彻底阻断自身写回自旋。
const SELF_LAYOUT_TAGS = new Set(['TABLE', 'COLGROUP', 'COL', 'THEAD', 'TBODY'])

const isIgnoredSelfMutation = (record, element) => {
  if (record.type !== 'attributes') return false
  if (SELF_LAYOUT_TAGS.has(element.tagName)) return true
  if ((element.tagName === 'TD' || element.tagName === 'TH') && record.attributeName === 'style') {
    return true
  }
  if (element.tagName === 'TR' && record.attributeName === 'class') return true
  if (
    record.attributeName === 'class' &&
    element.classList?.contains('cell') &&
    element.parentElement?.tagName === 'TD'
  ) {
    return true
  }
  return false
}

export const createTableMeasurementCache = (onChange) => {
  let table
  let observer
  let generation = 0
  let measuredNodes = new WeakSet()

  const collect = (records, notify = true) => {
    let changed = false
    let headerChanged = false
    for (const record of records) {
      const element = record.target.nodeType === 1 ? record.target : record.target.parentElement
      if (!element || element.closest('table') !== table) continue
      if (isIgnoredSelfMutation(record, element)) continue
      const row = element.closest('tbody[data-virtual-key], tbody.virtual-table-row-group')
      if (row) {
        measuredNodes.delete(row)
        changed = true
      } else if (element.closest('thead')) {
        headerChanged = true
        changed = true
      }
    }
    if (changed && notify) onChange(headerChanged)
  }

  const connect = () => {
    if (table && observer) {
      observer.observe(table, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden']
      })
    }
  }

  return {
    observe: (element) => {
      if (table === element) return
      generation++
      observer?.disconnect()
      table = element
      measuredNodes = new WeakSet()
      observer = new MutationObserver((records) => collect(records))
      connect()
    },
    has: (element) => measuredNodes.has(element),
    mark: (element) => measuredNodes.add(element),
    reset: () => {
      measuredNodes = new WeakSet()
    },
    measure: (readAndWrite) => {
      const currentGen = ++generation
      if (observer) {
        collect(observer.takeRecords(), false)
        observer.disconnect()
      }
      try {
        return readAndWrite()
      } finally {
        if (observer && table) {
          Promise.resolve().then(() => {
            if (generation === currentGen && observer && table) connect()
          })
        }
      }
    },
    disconnect: () => {
      generation++
      observer?.disconnect()
      table = undefined
      measuredNodes = new WeakSet()
    }
  }
}
