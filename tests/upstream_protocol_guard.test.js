import { parseHttpErrorBody } from '../src/modules/relay/relay_http_error_body.js'
import { isNonProtocolUpstreamBody } from '../src/modules/relay/relay_upstream_protocol_guard.js'

describe('isNonProtocolUpstreamBody', () => {
  test('2xx never non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 200,
        contentType: 'text/plain',
        bodyText: 'upstream unavailable',
      }),
    ).toBe(false)
  })

  test('text/plain 5xx non-json is non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 502,
        contentType: 'text/plain',
        bodyText: 'upstream unavailable',
      }),
    ).toBe(true)
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 503,
        contentType: 'text/plain',
        bodyText: 'custom gateway error page',
      }),
    ).toBe(true)
  })

  test('json error body is protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 429,
        contentType: 'application/json',
        bodyText: '{"error":{"type":"rate_limit"}}',
      }),
    ).toBe(false)
  })

  test('marked json but plain body is non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 502,
        contentType: 'application/json',
        bodyText: 'Bad Gateway',
      }),
    ).toBe(true)
  })

  test('html is non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 502,
        contentType: 'text/html',
        bodyText: '<!doctype html><html>',
      }),
    ).toBe(true)
  })

  test('empty body 5xx without content-type is non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 502,
        contentType: '',
        bodyText: '',
      }),
    ).toBe(true)
  })

  test('empty body 4xx without content-type is not auto non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 404,
        contentType: '',
        bodyText: '',
      }),
    ).toBe(false)
  })

  test('SSE JSON error frame without content-type or with text/plain is protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 400,
        contentType: '',
        bodyText: 'event: error\ndata: {"error":{"code":"context_length_exceeded","param":"input"}}\n\n',
      }),
    ).toBe(false)
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 400,
        contentType: 'text/plain; charset=utf-8',
        bodyText: 'data:{"error":{"message":"invalid input"}}\n\n',
      }),
    ).toBe(false)
  })

  test('plain text masquerading with event/data prefix but non-JSON payload remains non-protocol', () => {
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 502,
        contentType: '',
        bodyText: 'event: gateway_error\ndata: upstream unavailable\n\n',
      }),
    ).toBe(true)
    expect(
      isNonProtocolUpstreamBody({
        statusCode: 502,
        contentType: 'application/json',
        bodyText: 'event: gateway_error\ndata: upstream unavailable\n\n',
      }),
    ).toBe(true)
  })

  test('accepts SSE JSON errors with CR-only endings, >800-byte comment prefixes, or mismatched application/json header', () => {
    const payload = '{"error":{"code":"context_length_exceeded","param":"input","message":"too long"}}'
    const cases = [
      {
        label: 'CR-only SSE without content-type',
        contentType: '',
        bodyText: `event: error\rdata: ${payload}\r\r`,
      },
      {
        label: 'SSE comment prefix longer than 800 bytes',
        contentType: 'text/plain',
        bodyText: `:${'keep-alive '.repeat(90)}\nevent: error\ndata: ${payload}\n\n`,
      },
      {
        label: 'application/json header with SSE error body',
        contentType: 'application/json; charset=utf-8',
        bodyText: `event: error\ndata: ${payload}\n\n`,
      },
    ]

    for (const item of cases) {
      expect(
        isNonProtocolUpstreamBody({
          statusCode: 400,
          contentType: item.contentType,
          bodyText: item.bodyText,
        }),
      ).toBe(false)
      const parsed = parseHttpErrorBody(item.bodyText, item.contentType)
      expect(parsed.parseError).toBeNull()
      expect(parsed.data).toMatchObject({
        error: { code: 'context_length_exceeded', param: 'input' },
      })
    }
  })
})
