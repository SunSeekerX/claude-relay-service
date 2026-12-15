const FIRST_STAGES = [
  'bodyReadMs',
  'bodyParseMs',
  'preAuthWaitMs',
  'authenticationMs',
  'preScheduleWaitMs',
  'schedulingMs',
  'localPreparationMs',
  'upstreamHeadersMs',
  'firstContentWaitMs',
]
const DURATION_FIELDS = [...FIRST_STAGES, 'upstreamResponseMs', 'afterBodyFirstTokenMs', 'unattributedFirstMs']

const stateFor = (req) => {
  if (!req) {
    return null
  }
  req._crsTimings ??= { started: {}, durations: {}, upstreamAttempts: null }
  return req._crsTimings
}

// Express 的 verify 收到的是完整的解压后字节，此时还未执行 JSON / 表单解析。
export const markBodyReceived = (req) => {
  if (Number.isFinite(req.requestStartedAt)) {
    const state = stateFor(req)
    state.bodyReceivedAt = Date.now()
    state.durations.bodyReadMs = Math.max(0, state.bodyReceivedAt - req.requestStartedAt)
  }
}

export const markBodyReady = (req) => {
  if (!Number.isFinite(req.requestStartedAt)) {
    return
  }
  const state = stateFor(req)
  state.bodyReadyAt = Date.now()
  if (state.bodyReceivedAt !== undefined) {
    state.durations.bodyParseMs = Math.max(0, state.bodyReadyAt - state.bodyReceivedAt)
  }
}

export const startRequestTiming = (req, stage) => {
  const state = stateFor(req)
  if (state) {
    const now = Date.now()
    state.started[stage] = now
    if (stage === 'authentication' && state.bodyReadyAt !== undefined) {
      state.durations.preAuthWaitMs ??= Math.max(0, now - state.bodyReadyAt)
    }
    if (stage === 'scheduling' && state.authenticationFinishedAt !== undefined && !state.upstreamAttempts) {
      state.durations.preScheduleWaitMs ??= Math.max(0, now - state.authenticationFinishedAt)
    }
  }
}

export const finishRequestTiming = (req, stage) => {
  const state = req?._crsTimings
  const start = state?.started[stage]
  if (start === undefined) {
    return
  }
  const now = Date.now()
  state.durations[`${stage}Ms`] = (state.durations[`${stage}Ms`] ?? 0) + Math.max(0, now - start)
  state[`${stage}FinishedAt`] = now
  delete state.started[stage]
}

export const trackRequestTiming = async (req, stage, operation) => {
  startRequestTiming(req, stage)
  try {
    return await operation()
  } finally {
    finishRequestTiming(req, stage)
  }
}

export const startUpstreamTiming = (req) => {
  const state = stateFor(req)
  if (!state) {
    return
  }
  const now = Date.now()
  const preparedAt = state.schedulingFinishedAt ?? state.authenticationFinishedAt
  if (!state.upstreamAttempts && preparedAt !== undefined) {
    state.durations.localPreparationMs = Math.max(0, now - preparedAt)
  }
  state.upstreamStartedAt = now
  state.upstreamHeadersAt = null
  state.upstreamHeadersMs = null
  state.upstreamResponseMs = null
  state.upstreamAttempts = (state.upstreamAttempts ?? 0) + 1
}

export const finishUpstreamTiming = (req, { headersOnly = true } = {}) => {
  const state = req?._crsTimings
  if (state?.upstreamStartedAt === undefined) {
    return
  }
  const now = Date.now()
  const duration = Math.max(0, now - state.upstreamStartedAt)
  if (headersOnly) {
    state.upstreamHeadersAt = now
    state.upstreamHeadersMs = duration
  } else {
    state.upstreamResponseMs = duration
  }
}

export const timedUpstreamRequest = async (req, operation) => {
  startUpstreamTiming(req)
  const response = await operation()
  finishUpstreamTiming(req, { headersOnly: typeof response?.data?.pipe === 'function' })
  return response
}

export const normalizeRequestTimings = (value, firstTokenMs = null) => {
  if (!value || typeof value !== 'object') {
    return null
  }
  const timings = Object.fromEntries(
    DURATION_FIELDS.map((field) => [
      field,
      typeof value[field] === 'number' && Number.isFinite(value[field]) && value[field] >= 0 ? value[field] : null,
    ]),
  )
  timings.upstreamAttempts =
    Number.isSafeInteger(value.upstreamAttempts) && value.upstreamAttempts >= 0 ? value.upstreamAttempts : null
  if (Number.isFinite(firstTokenMs) && firstTokenMs >= 0) {
    // 整包响应和解析后首字均与分段重叠。重试、未埋点的间隙只进未归因。
    const measured = FIRST_STAGES.reduce((sum, field) => sum + (timings[field] ?? 0), 0)
    timings.unattributedFirstMs = Math.max(0, firstTokenMs - measured)
  }
  return timings
}

export const getRequestTimings = (req) => {
  const state = req?._crsTimings
  if (!state) {
    return null
  }
  const firstAt = req.firstTokenAt
  const firstTokenMs =
    Number.isFinite(firstAt) && Number.isFinite(req.requestStartedAt)
      ? firstAt - req.requestStartedAt
      : req.firstTokenMs
  return normalizeRequestTimings(
    {
      ...state.durations,
      afterBodyFirstTokenMs:
        Number.isFinite(firstAt) && Number.isFinite(state.bodyReadyAt) && firstAt >= state.bodyReadyAt
          ? firstAt - state.bodyReadyAt
          : null,
      upstreamHeadersMs: state.upstreamHeadersMs,
      upstreamResponseMs: state.upstreamResponseMs,
      firstContentWaitMs:
        state.upstreamHeadersAt !== null &&
        state.upstreamHeadersAt !== undefined &&
        req.firstTokenAt !== null &&
        req.firstTokenAt !== undefined &&
        req.firstTokenAt >= state.upstreamHeadersAt
          ? Math.max(0, req.firstTokenAt - state.upstreamHeadersAt)
          : null,
      upstreamAttempts: state.upstreamAttempts,
    },
    firstTokenMs,
  )
}
