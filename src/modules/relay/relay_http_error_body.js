const MAX_ERROR_BODY_BYTES = 64 * 1024

// Axios error bodies may be streams; bound collection and release the failed connection.
export const readHttpErrorBody = async (response, { signal, timeoutMs }) => {
  const stream = response?.data
  if (!stream || typeof stream.on !== 'function' || typeof stream.pipe !== 'function') {
    return
  }
  if (signal?.aborted) {
    stream.destroy()
    signal.throwIfAborted()
  }
  const chunks = []
  let bytes = 0
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      stream.off('data', onData)
      stream.off('end', finish)
      stream.off('close', finish)
      stream.off('error', finish)
      stream.destroy()
      resolve()
    }
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const remaining = MAX_ERROR_BODY_BYTES - bytes
      chunks.push(buffer.subarray(0, remaining))
      bytes += Math.min(buffer.length, remaining)
      if (bytes === MAX_ERROR_BODY_BYTES) {
        finish()
      }
    }
    const timer = setTimeout(finish, Math.max(1, Math.min(timeoutMs, 5000)))
    signal?.addEventListener('abort', finish, { once: true })
    stream.on('data', onData)
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
    if (stream.destroyed || stream.readableEnded) {
      finish()
    }
  })
  signal?.throwIfAborted()
  response.data = Buffer.concat(chunks).toString('utf8')
}
