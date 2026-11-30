export const tableViewportAncestors = element => {
  const ancestors = []
  for (let parent = element?.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) ancestors.push(parent)
  return ancestors
}

// Natural-height dialog bodies must grow to their allowed maximum. Their
// current content bottom cannot be a boundary for the table growing inside.
const hasFixedHeight = element => {
  if (!element) return false
  const height = element.computedStyleMap?.().get('height')?.toString()
  if (height != null && height !== 'auto') return !height.includes('%') || element === document.documentElement || hasFixedHeight(element.parentElement)
  const inlineHeight = element.style?.height
  if (inlineHeight && inlineHeight !== 'auto') return !inlineHeight.includes('%') || hasFixedHeight(element.parentElement)
  const parent = element.parentElement
  const style = getComputedStyle(element)
  const parentStyle = parent && getComputedStyle(parent)
  return !!parentStyle && (Number.parseFloat(style.flexGrow) > 0 || parentStyle.display.includes('grid')) && hasFixedHeight(parent)
}

const contentBottom = (element, style) => {
  if (hasFixedHeight(element)) return element.getBoundingClientRect().top + element.clientTop + element.clientHeight - Number.parseFloat(style.paddingBottom)
  if (/^\d+(?:\.\d+)?px$/.test(style.maxHeight)) {
    const extra = style.boxSizing === 'border-box' ? -Number.parseFloat(style.borderBottomWidth) - Number.parseFloat(style.paddingBottom) : element.clientTop + Number.parseFloat(style.paddingTop)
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
    if (siblingStyle.display === 'none' || siblingStyle.position === 'absolute' || siblingStyle.position === 'fixed') continue
    height += sibling.getBoundingClientRect().height
      + (Number.parseFloat(siblingStyle.marginTop) || 0)
      + (Number.parseFloat(siblingStyle.marginBottom) || 0)
      + gap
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
        containerAvailable = Math.min(containerAvailable, bottom - top - scrollOffset - afterReserve)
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
