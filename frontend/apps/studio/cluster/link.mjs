// The protected link between the main server and a joined server.
//
// Layers, from the outside in:
//   1. A WebSocket through the main server's gateway (ws.mjs). Not trusted.
//   2. TLS with a pre-shared key that only these two servers hold. Each side proves it
//      knows the key, and a fresh key exchange on every connection means recorded
//      traffic stays unreadable even if the key leaks later.
//   3. HTTP/2 with the roles turned around: the joined server dialled out, but the
//      main server is the one that sends requests.
//
// All of it is Node's own TLS and HTTP/2. Nothing here implements cryptography.

import crypto from 'node:crypto'
import http2 from 'node:http2'
import { Duplex } from 'node:stream'
import tls from 'node:tls'

import { closeWithPeer } from './ws.mjs'

export const LINK_PROTOCOL = 1
/** Elliptic-curve key exchange (forward secrecy), key proven by both sides, authenticated cipher. */
export const LINK_CIPHERS = 'ECDHE-PSK-CHACHA20-POLY1305'
const TLS_VERSION = 'TLSv1.2'
const HANDSHAKE_MS = 10000

export const JOIN_PREFIX = 'join:'
export const NODE_PREFIX = 'node:'
export const SERVER_ID = /^srv_[a-f0-9]{12}$/
const TOKEN = /^sjt1\.(srv_[a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/

export function newServerId() {
  return `srv_${crypto.randomBytes(6).toString('hex')}`
}

/** Keys are never stored: both kinds are worked out from the master secret when needed. */
export function deriveKey(master, purpose, serverId, counter) {
  return crypto
    .createHmac('sha256', master)
    .update(`socket-cluster|${purpose}|${serverId}|${counter}`)
    .digest()
}

export function formatJoinToken(serverId, key) {
  return `sjt1.${serverId}.${key.toString('base64url')}`
}

/** @returns {{serverId: string, key: Buffer}} */
export function parseJoinToken(token) {
  const match = TOKEN.exec(String(token || '').trim())
  if (!match)
    throw new Error('This is not a Socket join token. Copy the whole command from the dashboard.')
  return { serverId: match[1], key: Buffer.from(match[2], 'base64url') }
}

function waitSecure(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => socket.destroy(new Error('The link was not secured in time')),
      HANDSHAKE_MS
    )
    const done = (error) => {
      clearTimeout(timer)
      socket.off('error', done)
      socket.off('close', onClose)
      if (error) reject(error)
      else resolve()
    }
    const onClose = () => done(new Error('The link closed before it was secured'))
    socket.once(event, () => done())
    socket.once('error', done)
    socket.once('close', onClose)
  })
}

/**
 * Main server side. `lookup(identity)` returns the key for that identity, or null.
 * Resolves once the other side has proven it holds the key.
 * @returns {Promise<{socket: tls.TLSSocket, identity: string}>}
 */
export async function secureAsHub(stream, lookup) {
  let identity = null
  const socket = new tls.TLSSocket(stream, {
    isServer: true,
    ciphers: LINK_CIPHERS,
    minVersion: TLS_VERSION,
    maxVersion: TLS_VERSION,
    pskCallback: (_socket, claimed) => {
      const key = lookup(claimed)
      if (!key) return null
      identity = claimed
      return key
    },
  })
  socket.on('error', () => {})
  try {
    await waitSecure(socket, 'secure')
  } catch (error) {
    socket.destroy()
    stream.destroy()
    throw error
  }
  if (!identity || socket.getCipher()?.name !== LINK_CIPHERS) {
    socket.destroy()
    throw new Error('The link was not secured with a server key')
  }
  return { socket, identity }
}

/** Joined server side. */
export async function secureAsNode(stream, identity, key) {
  const socket = tls.connect({
    socket: stream,
    ciphers: LINK_CIPHERS,
    minVersion: TLS_VERSION,
    maxVersion: TLS_VERSION,
    // There are no certificates on this link: knowing the key is the proof.
    checkServerIdentity: () => undefined,
    pskCallback: () => ({ psk: key, identity }),
  })
  socket.on('error', () => {})
  try {
    await waitSecure(socket, 'secureConnect')
  } catch (error) {
    socket.destroy()
    stream.destroy()
    throw error
  }
  if (socket.getCipher()?.name !== LINK_CIPHERS) {
    socket.destroy()
    throw new Error('The link was not secured with a server key')
  }
  return socket
}

/**
 * The secured link as an ordinary stream. Node's HTTP/2 stalls when it is handed a TLS
 * socket that itself runs over a stream written in JavaScript, as ours does (over the
 * WebSocket); through this it reads and writes the decrypted bytes the usual way.
 */
export function plainStream(socket) {
  const stream = new Duplex({
    read() {
      socket.resume()
    },
    write(chunk, _encoding, callback) {
      socket.write(chunk, callback)
    },
    final(callback) {
      socket.end(callback)
    },
    destroy(error, callback) {
      socket.destroy()
      callback(error)
    },
  })
  socket.on('data', (chunk) => {
    if (!stream.push(chunk)) socket.pause()
  })
  socket.on('end', () => stream.push(null))
  socket.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  closeWithPeer(stream)
  return stream
}

/**
 * How much may be on its way at once, per connection and for the whole link. HTTP/2 starts
 * with 64 KB, which over a distance of 200 ms is 300 KB a second, whatever the line can do.
 */
const STREAM_WINDOW = 4 * 1024 * 1024
const LINK_WINDOW = 16 * 1024 * 1024

/** Main server side: an HTTP/2 client on a secured link. */
export function requestsOver(socket) {
  const session = http2.connect('http://joined-server', {
    createConnection: () => plainStream(socket),
    // Room for the connections to projects that share this link
    maxSessionMemory: 64,
    settings: { initialWindowSize: STREAM_WINDOW },
  })
  session.once('connect', () => session.setLocalWindowSize(LINK_WINDOW))
  session.on('error', () => {})
  return session
}

/** Sends one JSON request to the joined server and resolves with {status, body}. */
export function linkRequest(session, method, path, body, { timeoutMs = 8000, maxBytes = 262144 } = {}) {
  return new Promise((resolve, reject) => {
    if (session.closed || session.destroyed) return reject(new Error('The link is closed'))
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const request = session.request({
      ':method': method,
      ':path': path,
      ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
    })
    let status = 0
    let size = 0
    const chunks = []
    request.setTimeout(timeoutMs, () =>
      request.destroy(new Error(`The joined server did not answer in ${timeoutMs / 1000} seconds`))
    )
    request.on('response', (headers) => {
      status = Number(headers[':status'])
    })
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) request.destroy(new Error('The answer was too large'))
      else chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status, body: text ? JSON.parse(text) : null })
      } catch {
        reject(new Error('The joined server sent an answer that is not JSON'))
      }
    })
    request.on('error', reject)
    request.end(payload ?? undefined)
  })
}

const TUNNEL_PATH = '/tunnel/'
const FEED_PATH = '/feeds/'

/** Pipes two streams into each other and ends both when either ends. */
export function join2(a, b) {
  a.on('error', () => b.destroy())
  b.on('error', () => a.destroy())
  a.on('close', () => b.destroy())
  b.on('close', () => a.destroy())
  a.pipe(b)
  b.pipe(a)
}

/**
 * Opens a byte stream through the link to one service of one project on the joined server.
 * The joined server decides where `target` ("<ref>/<role>") leads; it is never an address.
 */
export function linkTunnel(session, target, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    if (session.closed || session.destroyed) return reject(new Error('The link is closed'))
    const stream = session.request({ ':method': 'POST', ':path': TUNNEL_PATH + target }, { endStream: false })
    const timer = setTimeout(
      () => stream.destroy(new Error('The joined server did not open the connection in time')),
      timeoutMs
    )
    stream.on('response', (headers) => {
      clearTimeout(timer)
      const status = Number(headers[':status'])
      if (status === 200) return resolve(stream)
      const chunks = []
      stream.on('data', (chunk) => chunks.push(chunk))
      stream.on('end', () => {
        let message = `The joined server answered ${status}`
        try {
          message = JSON.parse(Buffer.concat(chunks).toString('utf8')).error || message
        } catch {}
        reject(Object.assign(new Error(message), { status }))
      })
    })
    stream.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/** Round trip time over the link, in milliseconds. */
export function linkPing(session, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (session.closed || session.destroyed) return reject(new Error('The link is closed'))
    const timer = setTimeout(() => reject(new Error('No answer to the ping')), timeoutMs)
    const sent = session.ping((error, duration) => {
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(Math.round(duration * 10) / 10)
    })
    if (!sent) {
      clearTimeout(timer)
      reject(new Error('The link is closed'))
    }
  })
}

/**
 * Joined server side: answers the main server's requests on a secured link.
 * `handler({method, path, body})` returns [status, body]. Only JSON, only small bodies.
 */
export function serveOver(socket, handler, { maxBytes = 65536, tunnel, feed } = {}) {
  const server = http2.createServer({
    maxSessionMemory: tunnel ? 64 : 4,
    ...(tunnel ? { settings: { initialWindowSize: STREAM_WINDOW } } : {}),
  })
  if (tunnel) server.on('session', (session) => session.setLocalWindowSize(LINK_WINDOW))
  server.on('stream', (stream, headers) => {
    if (tunnel && headers[':method'] === 'POST' && String(headers[':path']).startsWith(TUNNEL_PATH)) {
      stream.on('error', () => {})
      Promise.resolve()
        .then(() => tunnel(String(headers[':path']).slice(TUNNEL_PATH.length)))
        .then((target) => {
          if (stream.destroyed) return target.destroy()
          stream.respond({ ':status': 200 })
          join2(stream, target)
        })
        .catch((error) => {
          if (stream.destroyed) return
          stream.respond({ ':status': error.status || 502, 'content-type': 'application/json' })
          stream.end(JSON.stringify({ error: error.message }))
        })
      return
    }
    // A stream kept waiting for a read copy on this server, see feeds.mjs
    if (feed && headers[':method'] === 'POST' && String(headers[':path']).startsWith(FEED_PATH)) {
      stream.on('error', () => {})
      try {
        feed(String(headers[':path']).slice(FEED_PATH.length), stream)
      } catch (error) {
        stream.respond({ ':status': error.status || 400 })
        stream.end()
      }
      return
    }
    const chunks = []
    let size = 0
    const send = (status, body) => {
      if (stream.destroyed || stream.headersSent) return
      stream.respond({ ':status': status, 'content-type': 'application/json' })
      stream.end(JSON.stringify(body ?? null))
    }
    stream.on('error', () => {})
    stream.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        send(413, { error: 'Too large' })
        stream.close()
      } else chunks.push(chunk)
    })
    stream.on('end', async () => {
      if (size > maxBytes) return
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const [status, body] = await handler({
          method: String(headers[':method']),
          path: String(headers[':path']),
          body: text ? JSON.parse(text) : undefined,
        })
        send(status, body)
      } catch (error) {
        send(error.status || 400, { error: error.message })
      }
    })
  })
  server.on('sessionError', () => {})
  server.emit('connection', plainStream(socket))
  return server
}
