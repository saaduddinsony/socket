// How a read copy on a joined server gets its data.
//
// A joined server opens no port and cannot call the main server's network, so the copy
// there asks its own agent (port FEED_PORT on the project network), and the main server
// keeps one connection per copy waiting at that agent. When the copy calls, the waiting
// connection is used, and the main server is the one that decides where it leads: to the
// database of the project the copy belongs to. A joined server never names a target.
//
// What passes is looked at on the main server's side (`replicationGuard`): only this
// one copy, only as physical replication, and only the few commands a copy needs.
// So a joined server that somebody took over gets the data it holds a copy of anyway, and
// no SQL on the main server.

import net from 'node:net'
import { Transform } from 'node:stream'

import { join2 } from './link.mjs'

export const FEED_PORT = 5433
/** The agent's name on the project network, for the copies there. */
export const FEED_HOST = 'socket-feed'
/** Where the main server's waiting streams arrive, see serveOver() in link.mjs */
const FEED_PATH = '/feeds/'
const COPY = /^[a-z][a-z0-9]{3,39}$/
const SLOT = 'socket_copy_'
/**
 * The database login copies use. The database image has it and reserves it: a project's own
 * `postgres` user can neither change its password nor become a member of it. With a login of
 * our own it could, and would then read every file of the database, Socket's records included.
 */
export const REPLICATION_LOGIN = 'supabase_replication_admin'
const MAX_STARTUP = 4096
const MAX_COMMAND = 4096
const PROTOCOL_3 = 196608

/** The replication slot of a copy, and the name its connections carry. */
export function copySlot(copy) {
  if (!COPY.test(String(copy))) throw new Error('Not a copy')
  return `${SLOT}${copy}`
}

/**
 * Reads PostgreSQL's first message. Null while it is not complete.
 * @returns {{params: Record<string, string>, length: number} | null}
 */
export function readStartup(buffer) {
  if (buffer.length < 8) return null
  const length = buffer.readUInt32BE(0)
  if (length < 9 || length > MAX_STARTUP) throw new Error('Not a PostgreSQL connection')
  if (buffer.readUInt32BE(4) !== PROTOCOL_3) throw new Error('Not a plain PostgreSQL connection')
  if (buffer.length < length) return null
  const parts = buffer.subarray(8, length).toString('utf8').split('\0')
  const params = {}
  for (let at = 0; at + 1 < parts.length && parts[at] !== ''; at += 2) params[parts[at]] = parts[at + 1]
  return { params, length }
}

/** The copy a connection says it is, or an error. */
export function copyOfStartup({ params }) {
  const name = String(params.application_name ?? '')
  const copy = name.startsWith(SLOT) ? name.slice(SLOT.length) : ''
  // "true" is physical replication. With "database" the same connection could run SQL.
  if (!COPY.test(copy) || params.user !== REPLICATION_LOGIN || params.replication !== 'true')
    throw new Error('Only a read copy may connect here')
  return copy
}

/** The commands a copy sends, with its own slot and no other. */
export function commandAllowed(text, slot) {
  const command = String(text).trim().replace(/;$/, '')
  if (/^IDENTIFY_SYSTEM$/i.test(command)) return true
  if (/^SHOW [a-z_]+$/i.test(command)) return true
  if (/^TIMELINE_HISTORY \d+$/i.test(command)) return true
  if (/^READ_REPLICATION_SLOT "?[a-z0-9_]+"?$/i.test(command))
    return new RegExp(`^READ_REPLICATION_SLOT "?${slot}"?$`, 'i').test(command)
  if (/^START_REPLICATION\b/i.test(command))
    return new RegExp(
      `^START_REPLICATION SLOT "?${slot}"?( PHYSICAL)? +[0-9A-F]+/[0-9A-F]+( TIMELINE \\d+)?$`,
      'i'
    ).test(command)
  // Its options only say what is sent and how. TARGET other than the client writes files there.
  if (/^BASE_BACKUP\b/i.test(command)) {
    const target = /\bTARGET\s+'([^']*)'/i.exec(command)
    return !/TARGET_DETAIL/i.test(command) && (!target || target[1] === 'client')
  }
  return false
}

/**
 * Passes what a copy sends to the main database and ends the connection at anything that
 * is not its own replication. Reads the message headers only; the data itself goes the
 * other way and is not touched.
 */
export function replicationGuard(copy) {
  const slot = copySlot(copy)
  let started = false
  let held = Buffer.alloc(0)
  /** Bytes of a message that may pass without being looked at */
  let passing = 0
  return new Transform({
    transform(chunk, _encoding, callback) {
      let data = held.length ? Buffer.concat([held, chunk]) : chunk
      held = Buffer.alloc(0)
      try {
        while (data.length) {
          if (passing > 0) {
            const part = data.subarray(0, passing)
            passing -= part.length
            this.push(part)
            data = data.subarray(part.length)
            continue
          }
          if (!started) {
            const startup = readStartup(data)
            if (!startup) break
            if (copyOfStartup(startup) !== copy) throw new Error('This connection is for another copy')
            started = true
            this.push(data.subarray(0, startup.length))
            data = data.subarray(startup.length)
            continue
          }
          if (data.length < 5) break
          const type = String.fromCharCode(data[0])
          const length = data.readUInt32BE(1)
          if (length < 4) throw new Error('Not a PostgreSQL message')
          if (type === 'Q') {
            if (length > MAX_COMMAND) throw new Error('This command is not one a copy sends')
            if (data.length < length + 1) break
            const text = data.subarray(5, length + 1).toString('utf8').replace(/\0+$/, '')
            if (!commandAllowed(text, slot)) throw new Error('This command is not one a copy sends')
          } else if (!'pdcfX'.includes(type)) {
            // p: password answers. d, c, f: how far the copy got. X: goodbye.
            throw new Error('This message is not one a copy sends')
          }
          passing = length + 1
        }
        if (data.length > MAX_STARTUP + MAX_COMMAND) throw new Error('Too much without an answer')
        held = Buffer.from(data)
        callback()
      } catch (error) {
        callback(error)
      }
    },
  })
}

/** Reads from a connection until its first message is whole, and puts everything back. */
export function awaitStartup(socket, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let held = Buffer.alloc(0)
    const finish = (error, startup) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.pause()
      if (error) return reject(error)
      socket.unshift(held)
      resolve(startup)
    }
    const timer = setTimeout(() => finish(new Error('Nothing was sent')), timeoutMs)
    const onClose = () => finish(new Error('The connection closed'))
    const onData = (chunk) => {
      held = Buffer.concat([held, chunk])
      try {
        const startup = readStartup(held)
        if (startup) finish(null, startup)
      } catch (error) {
        finish(error)
      }
    }
    socket.on('data', onData)
    socket.on('close', onClose)
  })
}

/**
 * The joined server's side: hands the connections of copies to the streams the main server
 * keeps waiting. Copies reach it by name on the project network; the port is not published.
 */
export function createFeeds({ log = () => {}, waitMs = 20000 } = {}) {
  /** @type {Map<string, import('node:stream').Duplex[]>} */
  const offered = new Map()
  /** @type {Map<string, ((stream: any) => void)[]>} */
  const wanted = new Map()
  const listOf = (map, copy) => map.get(copy) ?? map.set(copy, []).get(copy)
  const drop = (map, copy, item) => {
    const list = map.get(copy)
    const at = list ? list.indexOf(item) : -1
    if (at >= 0) list.splice(at, 1)
    if (list && !list.length) map.delete(copy)
    return at >= 0
  }

  /** The main server opened a stream for this copy and waits for it to be used. */
  function offer(copy, stream) {
    if (!COPY.test(String(copy))) throw Object.assign(new Error('Not a copy'), { status: 404 })
    const waiting = wanted.get(copy)?.[0]
    if (waiting) {
      drop(wanted, copy, waiting)
      return waiting(stream)
    }
    listOf(offered, copy).push(stream)
    stream.once('close', () => drop(offered, copy, stream))
  }

  function take(copy) {
    for (;;) {
      const stream = offered.get(copy)?.[0]
      if (!stream) break
      drop(offered, copy, stream)
      if (!stream.destroyed) return Promise.resolve(stream)
    }
    return new Promise((resolve, reject) => {
      const got = (stream) => {
        clearTimeout(timer)
        resolve(stream)
      }
      const timer = setTimeout(() => {
        drop(wanted, copy, got)
        reject(new Error('The main server is not connected'))
      }, waitMs)
      listOf(wanted, copy).push(got)
    })
  }

  let lastError = ''
  const server = net.createServer(async (socket) => {
    socket.on('error', () => {})
    socket.setNoDelay(true)
    try {
      const copy = copyOfStartup(await awaitStartup(socket))
      const stream = await take(copy)
      if (socket.destroyed) return stream.close?.()
      lastError = ''
      stream.respond({ ':status': 200 })
      join2(socket, stream)
      socket.resume()
    } catch (error) {
      if (error.message !== lastError) log(`a read copy could not be connected: ${error.message}`)
      lastError = error.message
      socket.destroy()
    }
  })
  server.on('error', (error) => log(`read copies cannot get their data here: ${error.message}`))

  return {
    offer,
    listen(port = FEED_PORT, host = '0.0.0.0') {
      server.listen(port, host)
      return server
    },
    close: () => server.close(),
  }
}

/**
 * The main server's side: keeps one stream per copy waiting at a joined server and, when a
 * copy uses it, connects it to that project's database.
 * @param {object} input
 * @param {() => any} input.session   the link's HTTP/2 session
 * @param {(ref: string) => {host: string, port: number}} input.target
 */
export function keepFeed({ session, copy, ref, target, log = () => {}, retryMs = 3000 }) {
  let stopped = false
  let waiting = null
  const active = new Set()

  function open() {
    if (stopped || session.closed || session.destroyed) return
    const stream = session.request({ ':method': 'POST', ':path': FEED_PATH + copy }, { endStream: false })
    waiting = stream
    let used = false
    stream.on('error', () => {})
    stream.on('response', (headers) => {
      if (Number(headers[':status']) !== 200) return stream.close()
      used = true
      // The next one waits already while this one is in use: a first copy needs two
      open()
      const { host, port } = target(ref)
      const upstream = net.connect(port, host)
      upstream.setNoDelay(true)
      const guard = replicationGuard(copy)
      active.add(stream)
      const end = () => {
        active.delete(stream)
        stream.destroy()
        upstream.destroy()
        guard.destroy()
      }
      guard.on('error', (error) => {
        log(`the connection of copy ${copy} was ended: ${error.message}`)
        end()
      })
      upstream.on('error', end)
      upstream.on('close', end)
      stream.on('close', end)
      stream.pipe(guard).pipe(upstream)
      upstream.pipe(stream)
    })
    stream.on('close', () => {
      if (used || stopped || waiting !== stream) return
      setTimeout(open, retryMs).unref()
    })
  }
  open()
  return {
    ref,
    stop() {
      stopped = true
      waiting?.destroy()
      for (const stream of active) stream.destroy()
    },
  }
}
