// A small WebSocket, enough to carry one stream of bytes between two Socket servers.
//
// The link between servers travels as a WebSocket because every gateway, reverse proxy and
// CDN passes one on the address the apps already use. Nothing here is trusted: the bytes
// carry a TLS connection of their own (link.mjs), which is what protects the link.
//
// Plain Node, no dependencies. Binary messages only, no extensions, no compression.

import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { Duplex } from 'node:stream'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** TLS records are at most 16 KB, so a larger message is never a peer of ours. */
export const MAX_MESSAGE_BYTES = 1024 * 1024

const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

export function acceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(key + GUID)
    .digest('base64')
}

export function encodeFrame(opcode, payload, mask) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  if (!mask) return Buffer.concat([header, payload])

  const key = crypto.randomBytes(4)
  header[1] |= 0x80
  const masked = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i++) masked[i] = payload[i] ^ key[i & 3]
  return Buffer.concat([header, key, masked])
}

/**
 * Reads frames out of the bytes that arrive. `onFrame(opcode, payload)` is called for each
 * complete frame; an error is thrown for anything a peer of ours would never send.
 */
export class FrameParser {
  constructor({ expectMasked, maxBytes = MAX_MESSAGE_BYTES }) {
    this.expectMasked = expectMasked
    this.maxBytes = maxBytes
    this.buffer = Buffer.alloc(0)
  }

  push(chunk, onFrame) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    for (;;) {
      if (this.buffer.length < 2) return
      const first = this.buffer[0]
      const second = this.buffer[1]
      if (first & 0x70) throw new Error('WebSocket extensions are not supported')
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      if (masked !== this.expectMasked) throw new Error('WebSocket frame with the wrong masking')

      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) return
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(this.maxBytes)) throw new Error('WebSocket message too large')
        length = Number(big)
        offset = 10
      }
      if (length > this.maxBytes) throw new Error('WebSocket message too large')
      if (opcode >= 0x8 && (length > 125 || !(first & 0x80)))
        throw new Error('Bad WebSocket control frame')

      const total = offset + (masked ? 4 : 0) + length
      if (this.buffer.length < total) return

      let payload = this.buffer.subarray(total - length, total)
      if (masked) {
        const key = this.buffer.subarray(offset, offset + 4)
        const clear = Buffer.allocUnsafe(length)
        for (let i = 0; i < length; i++) clear[i] = payload[i] ^ key[i & 3]
        payload = clear
      } else {
        payload = Buffer.from(payload)
      }
      this.buffer = this.buffer.subarray(total)
      onFrame(opcode, payload)
    }
  }
}

/**
 * Closes a stream as a whole once the other side has ended it and everything has been read.
 * Left half open, Node's TLS and HTTP/2 can still write once more after the end.
 */
export function closeWithPeer(stream) {
  stream.on('end', () => stream.destroy())
}

/**
 * Turns an upgraded socket into a stream of the bytes inside the binary messages.
 * `client` says which side we are: a client masks what it sends and a server does not.
 */
export function webSocketStream(socket, { client, head, maxBytes = MAX_MESSAGE_BYTES }) {
  const parser = new FrameParser({ expectMasked: !client, maxBytes })
  let closed = false

  const send = (opcode, payload) => {
    if (socket.destroyed || socket.writableEnded) return false
    return socket.write(encodeFrame(opcode, payload, client))
  }

  const stream = new Duplex({
    read() {
      socket.resume()
    },
    write(chunk, _encoding, callback) {
      if (socket.destroyed) return callback(new Error('The connection is closed'))
      if (send(OP_BINARY, chunk)) callback()
      else socket.once('drain', callback)
    },
    final(callback) {
      if (!closed) {
        closed = true
        send(OP_CLOSE, Buffer.alloc(0))
      }
      socket.end()
      callback()
    },
    destroy(error, callback) {
      socket.destroy()
      callback(error)
    },
  })

  const onData = (chunk) => {
    try {
      parser.push(chunk, (opcode, payload) => {
        if (opcode === OP_BINARY || opcode === OP_CONTINUATION) {
          if (payload.length && !stream.push(payload)) socket.pause()
        } else if (opcode === OP_PING) {
          send(OP_PONG, payload)
        } else if (opcode === OP_CLOSE) {
          if (!closed) {
            closed = true
            send(OP_CLOSE, Buffer.alloc(0))
          }
          stream.push(null)
          socket.end()
        } else if (opcode === OP_TEXT) {
          throw new Error('Text messages are not part of the link')
        } else if (opcode !== OP_PONG) {
          throw new Error('Unknown WebSocket frame')
        }
      })
    } catch (error) {
      stream.destroy(error)
    }
  }

  socket.on('data', onData)
  socket.on('end', () => stream.push(null))
  socket.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  socket.on('error', (error) => stream.destroy(error))
  closeWithPeer(stream)
  if (head && head.length) onData(head)
  /** Raises the largest message accepted, once the other side has proven who it is. */
  stream.allowBytes = (bytes) => {
    parser.maxBytes = bytes
  }
  return stream
}

/**
 * Server side: answers the upgrade request and returns the byte stream. Returns null,
 * after refusing, when the request is not a WebSocket request.
 */
export function acceptWebSocket(request, socket, head, { maxBytes } = {}) {
  const key = request.headers['sec-websocket-key']
  const wanted =
    request.method === 'GET' &&
    String(request.headers.upgrade || '').toLowerCase() === 'websocket' &&
    request.headers['sec-websocket-version'] === '13' &&
    typeof key === 'string' &&
    /^[A-Za-z0-9+/]{22}==$/.test(key)
  if (!wanted) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return null
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  )
  socket.setNoDelay(true)
  return webSocketStream(socket, { client: false, head, maxBytes })
}

/** Client side: connects to an http(s) or ws(s) address and resolves with the byte stream. */
export function connectWebSocket(address, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(address)
    const secure = url.protocol === 'https:' || url.protocol === 'wss:'
    const key = crypto.randomBytes(16).toString('base64')
    const request = (secure ? https : http).request({
      host: url.hostname,
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      servername: secure ? url.hostname : undefined,
      headers: {
        Host: url.host,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    })
    const timer = setTimeout(
      () => request.destroy(new Error(`No answer from ${url.host} in ${timeoutMs / 1000} seconds`)),
      timeoutMs
    )
    request.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    request.on('response', (response) => {
      clearTimeout(timer)
      response.resume()
      request.destroy()
      reject(
        Object.assign(new Error(`${url.host} answered ${response.statusCode} instead of opening the link`), {
          status: response.statusCode,
        })
      )
    })
    request.on('upgrade', (response, socket, head) => {
      clearTimeout(timer)
      if (response.headers['sec-websocket-accept'] !== acceptKey(key)) {
        socket.destroy()
        return reject(new Error(`${url.host} did not answer as a WebSocket server`))
      }
      socket.setNoDelay(true)
      resolve(webSocketStream(socket, { client: true, head }))
    })
    request.end()
  })
}
