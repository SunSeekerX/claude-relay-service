let restartHandler = null

export const registerGracefulRestartHandler = (handler) => {
  restartHandler = typeof handler === 'function' ? handler : null
}

export const hasGracefulRestartHandler = () => typeof restartHandler === 'function'

export const triggerGracefulRestart = () => {
  if (!restartHandler) {
    throw new Error('当前进程未注册优雅重启处理器')
  }
  restartHandler()
}
