import { ref } from 'vue'

// 统一封装 ConfirmModal 的 Promise 确认框样板
export const useConfirmModal = (defaults = {}) => {
  const showConfirmModal = ref(false)
  const confirmModalConfig = ref({
    title: '',
    message: '',
    confirmText: defaults.confirmText ?? '继续',
    cancelText: defaults.cancelText ?? '取消',
    type: defaults.type ?? 'warning'
  })
  let confirmResolve = null

  const showConfirm = (
    title,
    message,
    confirmText = defaults.confirmText ?? '继续',
    cancelText = defaults.cancelText ?? '取消',
    type = defaults.type ?? 'warning'
  ) => {
    confirmModalConfig.value = { title, message, confirmText, cancelText, type }
    showConfirmModal.value = true
    return new Promise((resolve) => {
      confirmResolve = resolve
    })
  }

  const handleConfirmModal = () => {
    showConfirmModal.value = false
    if (confirmResolve) {
      const resolve = confirmResolve
      confirmResolve = null
      resolve(true)
    }
  }

  const handleCancelModal = () => {
    showConfirmModal.value = false
    if (confirmResolve) {
      const resolve = confirmResolve
      confirmResolve = null
      resolve(false)
    }
  }

  return {
    showConfirmModal,
    confirmModalConfig,
    showConfirm,
    handleConfirmModal,
    handleCancelModal
  }
}
