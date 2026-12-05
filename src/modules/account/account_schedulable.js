import { badRequest } from '../../common/http_result.js'
import { parseObjectBody } from '../../common/parse_body.js'

export const readSchedulableTarget = (body) => {
  const { schedulable } = parseObjectBody(body ?? {}, '账户调度状态')
  if (schedulable !== undefined && typeof schedulable !== 'boolean') {
    throw badRequest('schedulable 必须为布尔值')
  }
  return schedulable
}

export const resolveSchedulableTarget = (current, requested) => {
  if (requested !== undefined && typeof requested !== 'boolean') {
    throw badRequest('schedulable 必须为布尔值')
  }
  return requested ?? !current
}
