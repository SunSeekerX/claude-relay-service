/**
 * Stream Helper Utilities
 * 流处理辅助工具函数
 */

/**
 * 检查响应流是否仍然可写（客户端连接是否有效）
 * @param {import('http').ServerResponse} stream - HTTP响应流
 * @returns {boolean} 如果流可写返回true，否则返回false
 */
export const isStreamWritable = (stream) => {
  if (!stream) {
    return false
  }

  // 检查流是否已销毁
  if (stream.destroyed) {
    return false
  }

  // 检查底层socket是否已销毁
  if (stream.socket?.destroyed) {
    return false
  }

  // 检查流是否已结束写入
  if (stream.writableEnded) {
    return false
  }

  return true
}

// 暂停上游直到下游排空；下游断开时恢复读取，保留 drain-for-usage。
export const createStreamBackpressure = (source, destination) => {
  let pending = null
  let release = null

  const waitForDrain = () => {
    if (pending) {
      return pending
    }
    if (!isStreamWritable(destination)) {
      return Promise.resolve(false)
    }
    if (source.destroyed || source.closed) {
      return Promise.resolve(true)
    }
    source.pause()
    const promise = new Promise((resolve) => {
      const clientGone = () => finish(false)
      const finish = (writable = true) => {
        destination.removeListener('drain', finish)
        destination.removeListener('close', clientGone)
        destination.removeListener('error', clientGone)
        destination.removeListener('finish', clientGone)
        source.removeListener('error', finish)
        source.removeListener('close', finish)
        pending = null
        release = null
        source.resume()
        resolve(Boolean(writable) && isStreamWritable(destination))
      }
      release = finish
      destination.once('drain', finish)
      destination.once('close', clientGone)
      destination.once('error', clientGone)
      destination.once('finish', clientGone)
      source.once('error', finish)
      source.once('close', finish)
    })
    pending = promise
    if (!isStreamWritable(destination) || destination.writableNeedDrain === false) {
      release()
    }
    return promise
  }

  return { waitForDrain, dispose: () => release?.() }
}

// 阶段二 SSE 保活心跳：仅在已收到上游 2xx 且提交 HTTP 200 响应头后启动，绝不干扰首字前换号或错误状态码返回。
// 每次收到真实输出调用 touch() 重置计时；流结束或连接断开自动停止。
export const createSseKeepalive = (res, intervalMs = 15000) => {
  if (!res || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return { touch: () => {}, stop: () => {} }
  }
  let stopped = false
  let timer = null

  const stop = () => {
    if (stopped) {
      return
    }
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    res.removeListener?.('close', stop)
    res.removeListener?.('finish', stop)
    res.removeListener?.('error', stop)
  }

  const schedule = () => {
    if (stopped) {
      return
    }
    if (timer) {
      clearTimeout(timer)
    }
    timer = setTimeout(() => {
      timer = null
      if (stopped || !isStreamWritable(res) || !res.headersSent) {
        stop()
        return
      }
      try {
        res.write(': keep-alive\n\n')
      } catch {
        stop()
        return
      }
      schedule()
    }, intervalMs)
    timer.unref?.()
  }

  res.once?.('close', stop)
  res.once?.('finish', stop)
  res.once?.('error', stop)
  schedule()

  return {
    touch: () => {
      if (!stopped) {
        schedule()
      }
    },
    stop,
  }
}
