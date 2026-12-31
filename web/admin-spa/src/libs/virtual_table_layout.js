// 虚拟表格无正反馈固有内容测宽内核（L0 共享层：admin + client 共用）
// 铁律：测量结果严格只依赖文本、图标、显式像素尺寸与内边距/边框/间距，绝不回读被列宽拉伸后的容器渲染宽度。

export const MAX_AUTO_SINGLE_LINE_WIDTH = 420
export const MAX_ACTION_COLUMN_WIDTH = 560

const MONTH_NAME_PART = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
const TIME_PART = '\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[AP]M)?'
const DATE_TIME_PATTERN = new RegExp(
  `(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}|\\d{2}[-/]\\d{2})[ T]${TIME_PART}` +
  `|\\b${MONTH_NAME_PART}\\.?\\s+\\d{1,2},?\\s+\\d{4},?\\s+${TIME_PART}` +
  `|\\b\\d{1,2}\\s+${MONTH_NAME_PART}\\.?\\s+\\d{4},?\\s+${TIME_PART}`,
  'i',
)
const PX_RE = /^\d+(?:\.\d+)?px$/

// Computed font shorthand can be empty when the theme sets font variants.
// Use the resolved longhands so canvas never keeps its default 10px font.
export const setTableCanvasFont = (context, style) => {
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
}

const measureCanvasText = (text, style, context) => {
  const normalized = text.replace(/\s+/g, ' ')
  if (!normalized.trim()) return 0
  setTableCanvasFont(context, style)
  return context.measureText(normalized).width + Math.max(0, normalized.length - 1) * (parseFloat(style.letterSpacing) || 0)
}

const hasMeaningfulContent = node =>
  node.nodeType === Node.ELEMENT_NODE || (node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0)

const isPercentOrFullWidth = (node, style) => {
  const inlineW = node.style?.width || ''
  if (inlineW.includes('%') || inlineW.includes('vw') || inlineW.includes('calc(')) return true
  if (node.classList?.contains('w-full')) return true
  if (parseFloat(style.flexGrow) > 0) return true
  return false
}

// 仅当 CSS 计算值本身是与父容器无关的固定像素（px/rem/em/ch 在 Typed OM 下归约成 unit === 'px'）时返回该像素值。
// width: auto -> keyword, width: 100% -> percent, calc(100% - X) -> math sum，均返回 0，数学上不可能随列宽放大。
export const getFixedCssPxWidth = (node, style) => {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return 0
  if (isPercentOrFullWidth(node, style)) return 0
  const typed = node.computedStyleMap?.().get('width')
  if (typed) {
    return typed.unit === 'px' && Number.isFinite(typed.value) && typed.value > 0 ? typed.value : 0
  }
  const inlineW = node.style?.width || ''
  if (PX_RE.test(inlineW)) return parseFloat(inlineW)
  return 0
}

const isHiddenElement = (node, style) => style.display === 'none' || node.hidden === true

const isOutOfFlow = style => style.position === 'absolute' || style.position === 'fixed'

const getBoxPaddingAndBorderX = style =>
  (parseFloat(style.paddingLeft) || 0) +
  (parseFloat(style.paddingRight) || 0) +
  (parseFloat(style.borderLeftWidth) || 0) +
  (parseFloat(style.borderRightWidth) || 0)

const getMarginX = style => (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0)

const measureElSelectIntrinsic = (node, style, context, clamp) => {
  const tags = [...node.querySelectorAll('.el-tag')].filter(tag => getComputedStyle(tag).display !== 'none')
  if (tags.length) {
    let maxTagW = 0
    for (const tag of tags) {
      maxTagW = Math.max(maxTagW, measureIntrinsicNode(tag, context, node))
    }
    return clamp(maxTagW + 44)
  }
  const labelEl =
    node.querySelector('.el-select__selected-item:not(.is-hidden):not(.el-select__input-wrapper)') ||
    node.querySelector('.el-select__placeholder:not(.is-transparent)') ||
    node.querySelector('.el-select__placeholder')
  const text = labelEl?.textContent?.trim() || ''
  const labelStyle = labelEl ? getComputedStyle(labelEl) : style
  const textW = text ? measureCanvasText(text, labelStyle, context) : 0
  return clamp(textW + 44)
}

const measureElSwitchIntrinsic = (node, context, clamp) => {
  const core = node.querySelector('.el-switch__core')
  let total = 0
  if (core) {
    const coreStyle = getComputedStyle(core)
    const fixedCoreW = getFixedCssPxWidth(core, coreStyle)
    total += fixedCoreW > 0 ? fixedCoreW : Math.min(120, core.getBoundingClientRect?.().width || 40)
  } else {
    total += 40
  }
  for (const label of node.querySelectorAll('.el-switch__label')) {
    const labelStyle = getComputedStyle(label)
    if (isHiddenElement(label, labelStyle)) continue
    total += measureCanvasText(label.textContent || '', labelStyle, context) + 10
  }
  return clamp(total)
}

// 递归测量任意 DOM 节点的固有内容宽度（绝不回读被列宽撑开的块级/全宽容器 rect.width）。
export const measureIntrinsicNode = (node, context, rootCell = node) => {
  if (!node) return 0
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent.replace(/\s+/g, ' ')
    if (!text.trim()) return 0
    const parent = node.parentElement
    if (!parent) return 0
    const style = getComputedStyle(parent)
    let measured = measureCanvasText(text, style, context)
    if (style.whiteSpace === 'nowrap') {
      const meaningfulCount = [...parent.childNodes].filter(hasMeaningfulContent).length
      if (meaningfulCount === 1 && parent.scrollWidth > parent.clientWidth) {
        const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
        measured = Math.max(measured, parent.scrollWidth - padX)
      } else if (parent.scrollWidth <= parent.clientWidth && typeof document !== 'undefined' && document.createRange) {
        const range = document.createRange()
        range.selectNodeContents(node)
        if (!range.getClientRects || range.getClientRects().length <= 1) {
          measured = Math.max(measured, range.getBoundingClientRect().width)
        }
      }
    }
    return measured
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return 0
  const style = getComputedStyle(node)
  if (isHiddenElement(node, style)) return 0

  const minW = PX_RE.test(style.minWidth) ? parseFloat(style.minWidth) : 0
  const maxW = node !== rootCell && PX_RE.test(style.maxWidth) ? parseFloat(style.maxWidth) : Infinity
  const clamp = value => Math.min(maxW, Math.max(minW, value))

  // Element Plus 选择器内部 placeholder 为 position: absolute，需在跳过脱离文档流前专项处理。
  if (node.matches?.('.el-select, .el-select-v2')) {
    return measureElSelectIntrinsic(node, style, context, clamp)
  }
  if (node.matches?.('.el-switch')) {
    return measureElSwitchIntrinsic(node, context, clamp)
  }
  if (node !== rootCell && isOutOfFlow(style)) return 0
  // 单元格内嵌子表（如端点用量表、模型矩阵表）随外层列宽自适应，绝不反推外层单行宽。
  if (node !== rootCell && node.tagName === 'TABLE') return minW

  if (node.matches?.('input,textarea')) {
    if (node.type === 'hidden') return 0
    if (node.type === 'checkbox' || node.type === 'radio') {
      const fixedW = getFixedCssPxWidth(node, style)
      return clamp(fixedW > 0 ? Math.min(44, fixedW) : 18)
    }
    const text = (node.value || node.placeholder || '').replace(/\s+/g, ' ')
    const textW = text ? measureCanvasText(text, style, context) : 0
    return clamp(textW + getBoxPaddingAndBorderX(style))
  }

  if (node.matches?.('select')) {
    const selectedText = node.options?.[node.selectedIndex]?.text || ''
    const textW = selectedText ? measureCanvasText(selectedText, style, context) : 0
    return clamp(textW + 28 + getBoxPaddingAndBorderX(style))
  }

  if (node.matches?.('svg,img')) {
    if (isPercentOrFullWidth(node, style)) return minW
    const fixedW = getFixedCssPxWidth(node, style)
    if (fixedW > 0) return clamp(fixedW)
    return clamp(node.getBoundingClientRect().width)
  }

  if (!node.childNodes.length) {
    if (node.tagName === 'COL' || node.tagName === 'HR' || node.tagName === 'BR') return 0
    if (isPercentOrFullWidth(node, style)) return minW
    const fixedW = getFixedCssPxWidth(node, style)
    if (fixedW > 0) return clamp(fixedW)
    // 仅允许行内空图标/圆点/树缩进占位读取渲染宽；块级空节点（如进度条填充、分隔条）绝不读 rect.width。
    if (/^inline/.test(style.display) || node.classList?.contains('virtual-table-tree-indent') || node.classList?.contains('virtual-table-tree-placeholder')) {
      return clamp(node.getBoundingClientRect().width)
    }
    return minW
  }

  // 所有容器（包含全部 <button>，彻底免疫 w-full / max-w-full 按钮正反馈）均递归测量子节点固有宽。
  const children = [...node.childNodes].filter(hasMeaningfulContent)
  const measuredChildren = []
  for (const child of children) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const childStyle = getComputedStyle(child)
      if (isHiddenElement(child, childStyle) || isOutOfFlow(childStyle)) continue
      const innerW = measureIntrinsicNode(child, context, rootCell)
      const outerW = Math.max(0, innerW + getMarginX(childStyle))
      measuredChildren.push({ child, childStyle, outerW })
    } else {
      measuredChildren.push({ child, childStyle: null, outerW: measureIntrinsicNode(child, context, rootCell) })
    }
  }

  const isFlex = style.display.includes('flex')
  const isGrid = style.display.includes('grid')
  let contentW = 0
  if (isFlex) {
    if (style.flexDirection.startsWith('column') || style.flexWrap !== 'nowrap') {
      contentW = measuredChildren.reduce((max, item) => Math.max(max, item.outerW), 0)
    } else {
      const gap = parseFloat(style.columnGap) || 0
      contentW =
        measuredChildren.reduce((sum, item) => sum + item.outerW, 0) +
        Math.max(0, measuredChildren.length - 1) * gap
    }
  } else if (isGrid) {
    contentW = measuredChildren.reduce((max, item) => Math.max(max, item.outerW), 0)
  } else {
    let width = 0
    let line = 0
    for (const { child, childStyle, outerW } of measuredChildren) {
      if (child.nodeType === Node.ELEMENT_NODE && !/^(?:inline|contents)/.test(childStyle.display)) {
        width = Math.max(width, line, outerW)
        line = 0
      } else {
        line += outerW
      }
    }
    contentW = Math.max(width, line)
  }

  let total = contentW + getBoxPaddingAndBorderX(style)
  // 保留固定像素宽的定宽短标签（如 <span class="w-14 inline-block">过期</span>、<span class="w-20 shrink-0">）
  if (node !== rootCell && (node.tagName === 'SPAN' || node.tagName === 'LABEL' || node.tagName === 'I')) {
    const fixedW = getFixedCssPxWidth(node, style)
    if (fixedW > 0) total = Math.max(total, fixedW)
  }
  return clamp(total)
}

export const measureSingleLineCell = (cell, context) => {
  if (!cell) return 0
  return Math.ceil(measureIntrinsicNode(cell, context, cell) + 2)
}

const isHorizontalNowrapFlex = style =>
  style.display.includes('flex') && !style.flexDirection.startsWith('column') && style.flexWrap === 'nowrap'

const filterActionButtons = buttons =>
  buttons.filter(button => {
    if (button.classList.contains('virtual-table-expand')) return false
    if (button.closest('.copy-text')) return false
    const style = getComputedStyle(button)
    return !isHiddenElement(button, style) && !isOutOfFlow(style)
  })

const measureActionChunkWidth = (widths, gap, perRow) => {
  let maxRow = 0
  for (let i = 0; i < widths.length; i += perRow) {
    const chunk = widths.slice(i, i + perRow)
    const rowW = chunk.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, chunk.length - 1)
    if (rowW > maxRow) maxRow = rowW
  }
  return maxRow
}

// 测量操作列固有宽：跳过隐藏按钮与 CopyText 复制按钮，按钮宽走固有内容测算（杜绝 w-full 按钮正反馈）。
// 精确支持 .client-action-grid-3 三列网格、.client-action-row / .table-action-row 语义行及 3 按钮单行。
export const measureActionCell = (cell, context, { hasDeclaredWidth = false, fallbackGap = 4 } = {}) => {
  if (!cell) return 0
  const cellStyle = getComputedStyle(cell)
  const cellChromeX = getBoxPaddingAndBorderX(cellStyle)

  const grid3 = cell.querySelector('.client-action-grid-3')
  if (grid3) {
    const gridButtons = filterActionButtons([...grid3.querySelectorAll('button')])
    if (gridButtons.length) {
      const gridStyle = getComputedStyle(grid3)
      const gridGap = parseFloat(gridStyle.columnGap) || fallbackGap
      const colWidths = [0, 0, 0]
      gridButtons.forEach((button, idx) => {
        const w = measureIntrinsicNode(button, context, cell)
        if (w > colWidths[idx % 3]) colWidths[idx % 3] = w
      })
      const activeCols = colWidths.filter(w => w > 0)
      if (activeCols.length) {
        const gridW =
          activeCols.reduce((sum, w) => sum + w, 0) +
          gridGap * Math.max(0, activeCols.length - 1) +
          getBoxPaddingAndBorderX(gridStyle)
        return Math.min(MAX_ACTION_COLUMN_WIDTH, Math.ceil(gridW + cellChromeX + 2))
      }
    }
  }

  const buttons = filterActionButtons([...cell.querySelectorAll('button')])
  if (!buttons.length) return 0
  const buttonWidths = buttons.map(button => measureIntrinsicNode(button, context, cell)).filter(w => w > 0)
  if (!buttonWidths.length) return 0
  const maxButton = Math.max(...buttonWidths)
  const firstParentStyle = buttons[0].parentElement ? getComputedStyle(buttons[0].parentElement) : null
  const gap = (firstParentStyle && parseFloat(firstParentStyle.columnGap)) || fallbackGap

  const clientRows = [...cell.querySelectorAll('.client-action-row')]
  if (clientRows.length) {
    let maxRowW = maxButton
    for (const rowEl of clientRows) {
      const rowButtons = filterActionButtons([...rowEl.querySelectorAll('button')])
      const rowWidths = rowButtons.map(btn => measureIntrinsicNode(btn, context, cell)).filter(w => w > 0)
      if (!rowWidths.length) continue
      const rowStyle = getComputedStyle(rowEl)
      const rowGap = parseFloat(rowStyle.columnGap) || gap
      const rowW = rowWidths.reduce((sum, w) => sum + w, 0) + rowGap * (rowWidths.length - 1) + getBoxPaddingAndBorderX(rowStyle)
      if (rowW > maxRowW) maxRowW = rowW
    }
    return Math.min(MAX_ACTION_COLUMN_WIDTH, Math.ceil(maxRowW + cellChromeX + 2))
  }

  const stackedActionCell =
    cell.querySelectorAll('.table-action-row').length > 1 ||
    Boolean(cell.querySelector('.table-action-stack, .client-action-stack'))
  const contentWidth =
    stackedActionCell && hasDeclaredWidth
      ? maxButton
      : Math.max(maxButton, measureActionChunkWidth(buttonWidths, gap, 3))
  return Math.min(MAX_ACTION_COLUMN_WIDTH, Math.ceil(contentWidth + cellChromeX + 2))
}

const findDirectChildContaining = (container, target) => {
  let current = target
  while (current && current.parentNode !== container) current = current.parentNode
  return current?.parentNode === container ? current : null
}

// 测量含日期文本的视觉行固有宽度：
// 1) 识别中/英/俄/ISO 等多语言日期时间格式，并在无匹配时清理陈旧 .virtual-table-date-line；
// 2) 穿透 .copy-text(inline-flex) 与单行水平 nowrap flex 父容器（如 [状态码][时间]），同时保持纵向块级兄弟隔离。
export const measureDateTimeCell = (cell, context) => {
  if (!cell || typeof document === 'undefined') return 0
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
  const dateTextNodes = []
  const matchedParents = new Set()
  while (walker.nextNode()) {
    if (!DATE_TIME_PATTERN.test(walker.currentNode.textContent)) continue
    dateTextNodes.push(walker.currentNode)
    const parent = walker.currentNode.parentElement
    if (parent) {
      matchedParents.add(parent)
      if (!parent.classList.contains('virtual-table-date-line')) {
        parent.classList.add('virtual-table-date-line')
      }
    }
  }
  if (cell.classList?.contains('virtual-table-date-line') && !matchedParents.has(cell)) {
    cell.classList.remove('virtual-table-date-line')
  }
  for (const stale of cell.querySelectorAll('.virtual-table-date-line')) {
    if (!matchedParents.has(stale)) stale.classList.remove('virtual-table-date-line')
  }
  if (!dateTextNodes.length) return 0

  const cellStyle = getComputedStyle(cell)
  if (isHorizontalNowrapFlex(cellStyle)) {
    return Math.min(MAX_AUTO_SINGLE_LINE_WIDTH, Math.ceil(measureIntrinsicNode(cell, context, cell) + 4))
  }

  let width = 0
  const measuredContainers = new Set()

  for (const textNode of dateTextNodes) {
    let line = textNode.parentElement
    while (line && line !== cell) {
      const lineStyle = getComputedStyle(line)
      const parent = line.parentElement
      const insideCopyText = parent?.classList?.contains('copy-text')
      const parentStyle = parent && parent !== cell ? getComputedStyle(parent) : null
      if (insideCopyText || /^(?:inline|contents)/.test(lineStyle.display) || (parentStyle && isHorizontalNowrapFlex(parentStyle))) {
        line = parent
        continue
      }
      break
    }
    if (!line) line = cell

    const lineStyle = getComputedStyle(line)
    if (lineStyle.display.includes('flex')) {
      if (lineStyle.flexDirection.startsWith('column') || lineStyle.flexWrap !== 'nowrap') {
        const directChild = findDirectChildContaining(line, textNode)
        if (directChild) {
          const childW = measureIntrinsicNode(directChild, context, cell)
          width = Math.max(width, childW)
        }
      } else if (!measuredContainers.has(line)) {
        measuredContainers.add(line)
        width = Math.max(width, measureIntrinsicNode(line, context, cell))
      }
      continue
    }

    // 块级容器（含 cell 本身）：按块级子元素分行，仅累加包含当前 textNode 的那一段内联流。
    const targetDirect = findDirectChildContaining(line, textNode)
    if (!targetDirect) continue
    const children = [...line.childNodes]
    const targetIdx = children.indexOf(targetDirect)
    if (targetIdx < 0) continue

    const isInlineFlowChild = node => {
      if (node.nodeType === Node.TEXT_NODE) return true
      if (node.nodeType !== Node.ELEMENT_NODE) return false
      const s = getComputedStyle(node)
      if (isHiddenElement(node, s) || isOutOfFlow(s)) return false
      return /^(?:inline|contents)/.test(s.display)
    }

    if (!isInlineFlowChild(targetDirect)) {
      width = Math.max(width, measureIntrinsicNode(targetDirect, context, cell))
      continue
    }

    let start = targetIdx
    while (start > 0 && isInlineFlowChild(children[start - 1])) start--
    let end = targetIdx
    while (end < children.length - 1 && isInlineFlowChild(children[end + 1])) end++

    let runWidth = 0
    for (let i = start; i <= end; i++) {
      const node = children[i]
      if (!hasMeaningfulContent(node)) continue
      if (node.nodeType === Node.ELEMENT_NODE) {
        const s = getComputedStyle(node)
        if (isHiddenElement(node, s) || isOutOfFlow(s)) continue
        runWidth += Math.max(0, measureIntrinsicNode(node, context, cell) + getMarginX(s))
      } else {
        runWidth += measureIntrinsicNode(node, context, cell)
      }
    }
    if (line !== cell) {
      runWidth += getBoxPaddingAndBorderX(lineStyle)
    }
    width = Math.max(width, runWidth)
  }

  if (!width) return 0
  return Math.min(
    MAX_AUTO_SINGLE_LINE_WIDTH,
    Math.ceil(width + getBoxPaddingAndBorderX(cellStyle) + 4),
  )
}
