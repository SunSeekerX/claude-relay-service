// 管理弹窗栈顶 Escape 关闭，避免多层弹窗同时关闭
const handlers = []
let listening = false

const onKeyDown = (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || handlers.length === 0) {
    return
  }
  const top = handlers[handlers.length - 1]
  if (top?.()) {
    event.preventDefault()
    event.stopPropagation()
  }
}

export const registerModalEscape = (handler) => {
  handlers.push(handler)
  if (!listening && typeof document !== 'undefined') {
    document.addEventListener('keydown', onKeyDown)
    listening = true
  }
  return () => {
    const index = handlers.lastIndexOf(handler)
    if (index > -1) {
      handlers.splice(index, 1)
    }
    if (handlers.length === 0 && listening && typeof document !== 'undefined') {
      document.removeEventListener('keydown', onKeyDown)
      listening = false
    }
  }
}
