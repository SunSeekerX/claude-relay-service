import crypto from 'node:crypto'
import http from 'node:http'
import { connectWebSocketUpstream } from '../src/common/gateway_ws_upstream.js'
import {
  acceptWebSocketEndpoint,
  encodeWsClientClose,
  encodeWsClientPong,
  encodeWsFrame,
} from '../src/common/gateway_ws_endpoint.js'
import { proxyWebSocketUpgrade } from '../src/common/gateway_websocket_upgrade_proxy.js'
import { createWsFrameSniffer } from '../src/common/gateway_ws_frame_sniffer.js'

let server
let sockets
const listen = async (handler) => {
  sockets = new Set()
  server = http.createServer()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}/v1/responses?fixture=1`
}
afterEach(async () => {
  sockets?.forEach((socket) => socket.destroy())
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
})

describe('native WebSocket upstream wire', () => {
  it('rewrites first-packet and fragmented failures without changing billing, ping or binary frames', async () => {
    const raw = []
    const initial = JSON.stringify({ type: 'error', message: 'private channel' })
    const failure = JSON.stringify({
      type: 'error',
      code: 'invalid_image',
      message: 'Invalid image https://private.invalid',
    })
    const delta = '{ "type":"response.output_text.delta", "delta":"中文" }'
    const ping = encodeWsFrame(9, 'beat')
    const binary = encodeWsFrame(2, Buffer.from([0xff, 0, 1]))
    const targetUrl = await listen((req, socket) => {
      const accept = crypto
        .createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nX-Request-Id: req_1\r\n\r\n`,
          ),
          encodeWsFrame(1, initial),
          encodeWsFrame(1, failure.slice(0, 13), { fin: false }),
          ping,
        ]),
      )
      socket.once('data', () =>
        socket.write(Buffer.concat([encodeWsFrame(0, failure.slice(13)), binary, encodeWsFrame(1, delta)])),
      )
    })
    const relay = http.createServer()
    relay.on('upgrade', (req, socket, head) =>
      proxyWebSocketUpgrade(req, socket, head, {
        targetUrl,
        onUpstreamTextMessage: (text) => raw.push(text),
      }),
    )
    await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve))
    let client
    try {
      client = await connectWebSocketUpstream({
        targetUrl: `http://127.0.0.1:${relay.address().port}/v1/realtime`,
        headers: {},
      })
      const textFrames = []
      const otherFrames = []
      await new Promise((resolve, reject) => {
        const sniffer = createWsFrameSniffer({
          onTextMessage: (text) => {
            textFrames.push(text)
            if (text === delta) {
              resolve()
            }
          },
          onNonTextFrame: (frame) => otherFrames.push(frame),
          onParseError: reject,
        })
        client.socket.on('data', sniffer.push)
        client.socket.on('error', reject)
        sniffer.push(client.head)
        client.socket.write(encodeWsClientPong('beat'))
      })
      expect(raw).toEqual([initial, failure, delta])
      expect(otherFrames).toEqual([ping, binary])
      expect(JSON.parse(textFrames[0])).toMatchObject({ code: 'upstream_error', request_id: 'req_1' })
      expect(JSON.parse(textFrames[1])).toMatchObject({
        code: 'invalid_image',
        message: expect.stringContaining('图片输入无效 / '),
      })
      expect(textFrames.join('')).not.toContain('private')
      expect(textFrames[2]).toBe(delta)
    } finally {
      client?.socket.destroy()
      await new Promise((resolve) => relay.close(resolve))
    }
  })

  it.each([true, false])('records which peer closed the upgrade tunnel, client first %s', async (clientFirst) => {
    let peer
    let finish
    const closed = new Promise((resolve) => {
      finish = resolve
    })
    const targetUrl = await listen((req, socket, head) => {
      peer = acceptWebSocketEndpoint(req, socket, head)
    })
    const relay = http.createServer()
    relay.on('upgrade', (req, socket, head) => {
      proxyWebSocketUpgrade(req, socket, head, {
        targetUrl,
        onClose: (_err, disconnected) => finish(disconnected),
        onClientToUpstreamText: (text) => text,
        onUpstreamTextMessage: () => {},
        validateClientFrames: true,
      })
    })
    await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve))
    let client
    try {
      client = await connectWebSocketUpstream({
        targetUrl: `http://127.0.0.1:${relay.address().port}/v1/responses`,
        headers: {},
      })
      client.socket.on('data', () => {})
      if (clientFirst) {
        client.socket.write(encodeWsClientClose(Buffer.from([3, 232])))
      } else {
        peer.destroy()
      }
      expect(await closed).toBe(clientFirst)
    } finally {
      client?.socket.destroy()
      peer?.destroy()
      await new Promise((resolve) => relay.close(resolve))
    }
  })
  it('keeps the official path and first upgrade packet and strips compression negotiation', async () => {
    let received
    const targetUrl = await listen((req, socket) => {
      received = req
      const accept = crypto
        .createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
          ),
          encodeWsFrame(0x1, '{"type":"response.created","response":{"id":"first"}}')
        ])
      )
    })
    const connection = await connectWebSocketUpstream({
      targetUrl,
      headers: { authorization: 'Bearer fixture', 'sec-websocket-extensions': 'permessage-deflate' }
    })
    expect(received.url).toBe('/v1/responses?fixture=1')
    expect(received.headers['sec-websocket-extensions']).toBeUndefined()
    expect(received.headers.authorization).toBe('Bearer fixture')
    const messages = []
    createWsFrameSniffer({ onTextMessage: (text) => messages.push(JSON.parse(text)) }).push(
      connection.head
    )
    expect(messages[0].response.id).toBe('first')
    connection.socket.destroy()
  })

  it('rejects a malformed upstream handshake', async () => {
    const targetUrl = await listen((_req, socket) =>
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: invalid\r\n\r\n'
      )
    )
    await expect(connectWebSocketUpstream({ targetUrl, headers: {} })).rejects.toThrow(
      'Invalid upstream WebSocket handshake'
    )
  })

  it('cancels an unfinished handshake when the client disconnects', async () => {
    let sawUpgrade
    const started = new Promise((resolve) => {
      sawUpgrade = resolve
    })
    const targetUrl = await listen(() => sawUpgrade())
    const controller = new AbortController()
    const connection = connectWebSocketUpstream({
      targetUrl,
      headers: {},
      signal: controller.signal
    })
    await started
    controller.abort()
    await expect(connection).rejects.toMatchObject({ name: 'AbortError' })
  })
})
