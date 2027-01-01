export { APP_CONFIG, getAppUrl, getLoginUrl } from '@/libs/app_config'
export { escapeHtml, showToast, copyText } from '@/libs/toast'
export {
  formatNumber,
  formatTokenCount,
  formatBytes,
  formatDate,
  formatRelativeTime,
  formatDateTime,
  formatCost,
  formatDetailedCost,
  filenameFromDisposition
} from '@/libs/format'

// 计算元素底边到视口底之间的固定占用：各级祖先的下内边距/下边框，
// 以及该元素及各级祖先之后兄弟的（上下外边距 + 高度）。用于动态算“填满视口剩余空间”的高度，
// 替代写死魔数。getBoundingClientRect().height 不含 margin，故 margin 单独累加；跨断点自适应。
// safety 为吸收子像素取整的安全垫。
export const calcViewportBottomReserve = (el, safety = 8) => {
  const px = (v) => parseFloat(v) || 0
  let reserve = safety
  for (
    let node = el;
    node && node !== document.body && node.parentElement;
    node = node.parentElement
  ) {
    const parent = node.parentElement
    reserve += px(getComputedStyle(node).marginBottom)
    for (let sib = node.nextElementSibling; sib; sib = sib.nextElementSibling) {
      const ss = getComputedStyle(sib)
      // 跳过浮层（模态框等），它们不占文档流
      if (ss.position === 'fixed' || ss.position === 'absolute') continue
      reserve += px(ss.marginTop) + sib.getBoundingClientRect().height + px(ss.marginBottom)
    }
    const ps = getComputedStyle(parent)
    reserve += px(ps.paddingBottom) + px(ps.borderBottomWidth)
  }
  return reserve
}

// 防抖：延迟 wait 毫秒执行 fn，期间再次触发则重新计时；返回函数带 .cancel() 取消挂起的调用。
// 替代 lodash-es 的 debounce（避免依赖会消失的间接包）
export const debounce = (fn, wait = 300) => {
  let timer = null
  const debounced = (...args) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn(...args)
    }, wait)
  }
  debounced.cancel = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  return debounced
}
