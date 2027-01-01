// Toast 通知管理与剪贴板工具
let toastContainer = null
let toastId = 0

export const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

export const showToast = (message, type = 'info', title = '', duration) => {
  const effectiveDuration =
    duration === undefined ? (type === 'error' || type === 'warning' ? 4500 : 2500) : duration

  // 创建容器
  if (!toastContainer) {
    toastContainer = document.createElement('div')
    toastContainer.id = 'toast-container'
    toastContainer.style.cssText =
      'position:fixed;top:16px;right:16px;z-index:10000;display:flex;flex-direction:column;gap:8px;pointer-events:none;'
    document.body.appendChild(toastContainer)
  }

  const id = ++toastId
  const toast = document.createElement('div')
  toast.className = `app-toast app-toast--${type}`
  toast.style.cssText = 'pointer-events:auto;transform:translateX(120%);transition:transform .25s ease;'

  const iconMap = {
    success: 'i-lucide-circle-check',
    error: 'i-lucide-circle-x',
    warning: 'i-lucide-triangle-alert',
    info: 'i-lucide-info'
  }

  // message/title 可能来自后端 error 字符串，禁止直接拼 innerHTML（DOM XSS）
  const safeTitle = escapeHtml(title)
  const safeMessage = escapeHtml(message).replace(/\n/g, '<br>')
  const titleHtml = safeTitle ? `<div class="app-toast__title">${safeTitle}</div>` : ''
  toast.innerHTML = `
    <i class="app-toast__icon ${iconMap[type] || iconMap.info}"></i>
    <div class="app-toast__body">
      ${titleHtml}
      <div class="app-toast__msg">${safeMessage}</div>
    </div>
    <button type="button" class="app-toast__close" aria-label="关闭">
      <i class="i-lucide-x"></i>
    </button>
  `

  let dismissed = false
  let timer = null
  let remaining = effectiveDuration
  let startedAt = Date.now()
  const closeBtn = toast.querySelector('.app-toast__close')
  const dismiss = () => {
    if (dismissed) return
    dismissed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    toast.style.transform = 'translateX(120%)'
    setTimeout(() => toast.remove(), 250)
  }
  const startTimer = (ms) => {
    if (ms <= 0) return
    startedAt = Date.now()
    timer = setTimeout(dismiss, ms)
  }
  toast.addEventListener('mouseenter', () => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
    remaining = Math.max(0, remaining - (Date.now() - startedAt))
  })
  toast.addEventListener('mouseleave', () => {
    if (dismissed || effectiveDuration <= 0 || timer) return
    startTimer(Math.max(400, remaining))
  })
  closeBtn?.addEventListener('click', (e) => {
    e.stopPropagation()
    dismiss()
  })
  toast.addEventListener('click', () => {
    if (window.getSelection?.()?.toString()) return
    dismiss()
  })

  toastContainer.appendChild(toast)
  requestAnimationFrame(() => {
    toast.style.transform = 'translateX(0)'
  })

  if (effectiveDuration > 0) {
    startTimer(effectiveDuration)
  }

  return id
}

// 复制文本到剪贴板
export const copyText = async (text, successMsg = '已复制') => {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const textarea = document.createElement('textarea')
      textarea.value = text
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    if (successMsg) showToast(successMsg, 'success')
    return true
  } catch (error) {
    console.error('Failed to copy:', error)
    showToast('复制失败', 'error')
    return false
  }
}
