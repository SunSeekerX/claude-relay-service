import { onScopeDispose, shallowRef, watchEffect } from 'vue'
import { parsePromoTimestampMs } from './model_promo.js'

export const usePromoClock = (getPromos) => {
  const now = shallowRef(Date.now())
  let timer
  const refresh = () => {
    clearTimeout(timer)
    const at = Date.now()
    now.value = at
    let next = Infinity
    for (const promo of getPromos()) {
      if (!promo || promo.enabled !== true) continue
      const end = parsePromoTimestampMs(promo.endAt)
      for (const boundary of [
        parsePromoTimestampMs(promo.startAt),
        end,
        end == null ? null : end - 7 * 86400_000
      ]) {
        if (boundary != null && boundary > at) next = Math.min(next, boundary)
      }
    }
    if (Number.isFinite(next)) timer = setTimeout(refresh, Math.min(next - at, 2147483647))
  }
  const stop = watchEffect(refresh)
  const onVisible = () => {
    if (document.visibilityState === 'visible') refresh()
  }
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', refresh)
  onScopeDispose(() => {
    stop()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', refresh)
  })
  return now
}
