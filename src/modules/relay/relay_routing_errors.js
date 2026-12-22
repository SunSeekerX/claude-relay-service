import { buildGatewayClientError } from '../../common/client_error_builder.js'
import { getRequestRouteFormat } from './relay_routing_contract.js'

export const routeErrorBody = (req, status, message, code = 'relay_route_error') => {
  const format = getRequestRouteFormat(req)
  const protocol = format === 'claude-messages' ? 'anthropic' : format === 'gemini-generate' ? 'gemini' : null
  const type = status === 403 ? 'permission_error' : status < 500 ? 'invalid_request_error' : 'api_error'
  return buildGatewayClientError({
    req,
    protocol,
    statusCode: status,
    type,
    code,
    message,
  }).body
}
