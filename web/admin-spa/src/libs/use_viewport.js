import { readonly, ref } from 'vue'

// 全局单例断点监听，避免桌面端挂载不可见的移动端卡片 DOM（及大量子组件实例）
const MOBILE_QUERY = '(max-width: 767px)'

let mediaQuery = null
let bound = false
const isMobileState = ref(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_QUERY).matches
    : false
)

const ensureListener = () => {
  if (bound || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return
  }
  bound = true
  mediaQuery = window.matchMedia(MOBILE_QUERY)
  isMobileState.value = mediaQuery.matches
  const handleChange = (event) => {
    isMobileState.value = event.matches
  }
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', handleChange)
  } else if (typeof mediaQuery.addListener === 'function') {
    mediaQuery.addListener(handleChange)
  }
}

export const useIsMobileViewport = () => {
  ensureListener()
  return readonly(isMobileState)
}
