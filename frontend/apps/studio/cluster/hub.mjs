// The main server's side of the links to joined servers.
//
// Two listeners, on purpose:
//   LINK port      reached from the internet through the gateway. It does one thing: accept
//                  a link from a server that proves it holds a key.
//   CONTROL port   reached by Studio only, inside the Docker network, with a token.
//
// This service has no access to Docker and none to the database. It holds the master
// secret and the server list in its volume (state.mjs).

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import net from 'node:net'

import { keepFeed } from './feeds.mjs'
import {
  JOIN_PREFIX,
  join2,
  LINK_PROTOCOL,
  linkPing,
  linkRequest,
  linkTunnel,
  NODE_PREFIX,
  requestsOver,
  secureAsHub,
} from './link.mjs'
import { isOlder } from './replace.mjs'
import { tunnelTarget } from './roles.mjs'
import { ClusterState, StateError } from './state.mjs'
import { acceptWebSocket, MAX_MESSAGE_BYTES } from './ws.mjs'

const VERSION = /^\d+\.\d+\.\d+$/
const POLL_MS = 10000
/** Links being opened that have not proven a key yet. More than this is not our servers. */
const MAX_UNPROVEN = 64
const UNPROVEN_MESSAGE_BYTES = 65536
const UPDATE_RETRY_MS = 60 * 60 * 1000
/** The swap waits 15 seconds for the new agent to stay up; after this it has not worked. */
const UPDATE_SETTLE_MS = 90 * 1000

/**
 * What Studio shows this service to be allowed in: random, made here on first start and
 * kept in a small volume that Studio mounts read-only. It is not worked out from the JWT
 * secret or the dashboard password, both of which other parts of the stack can learn.
 */
export function ownToken(file) {
  try {
    const saved = fs.readFileSync(file, 'utf8').trim()
    if (/^[a-f0-9]{64}$/.test(saved)) return saved
  } catch {
    // Not made yet
  }
  const token = crypto.randomBytes(32).toString('hex')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(`${file}.tmp`, token, { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
  return token
}

const text = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null)
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/**
 * What a joined server says about itself, cut down to the fields the dashboard shows and
 * to their types. A broken or hostile server cannot hand the dashboard anything else.
 */
export function cleanStatus(body) {
  const from = body && typeof body === 'object' ? body : {}
  const pair = (value) => ({ total: number(value?.total), available: number(value?.available) })
  return {
    protocol: number(from.protocol),
    version: typeof from.version === 'string' && VERSION.test(from.version) ? from.version : '',
    hostname: text(from.hostname, 100),
    os: text(from.os, 100),
    kernel: text(from.kernel, 100),
    arch: text(from.arch, 20),
    docker: text(from.docker, 40),
    containersRunning: number(from.containersRunning),
    cpu: {
      cores: number(from.cpu?.cores),
      usagePercent: number(from.cpu?.usagePercent),
      load1: number(from.cpu?.load1),
    },
    memory: pair(from.memory),
    disk: pair(from.disk),
    uptimeSeconds: number(from.uptimeSeconds),
    at: text(from.at, 40),
  }
}

/** What one relay container may use the byte door with: one project on one server. */
export function relayToken(control, serverId, ref) {
  return crypto.createHmac('sha256', control).update(`relay|${serverId}|${ref}`).digest('hex')
}

function sameToken(given, expected) {
  const a = Buffer.from(String(given))
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** The database of a project as this server reaches it: itself, or the stand-in for it. */
const projectDatabase = (ref) => ({ host: `socket-${ref}-db`, port: 5432 })

export function createHub({
  state,
  database = projectDatabase,
  version = process.env.SOCKET_VERSION || '',
  pollMs = POLL_MS,
  log = (message) => console.log(`${new Date().toISOString()} ${message}`),
}) {
  /** @type {Map<string, {session: any, socket: any, status: any, delayMs: number|null, since: string, failures: number}>} */
  const live = new Map()
  /** @type {Map<string, {version: string, at: number, error: string|null, state: 'started'|'failed'}>} */
  const updates = new Map()
  let unproven = 0

  function drop(id) {
    const entry = live.get(id)
    if (!entry) return
    live.delete(id)
    clearInterval(entry.timer)
    stopFeeds(entry)
    entry.session.destroy()
    entry.socket.destroy()
  }

  function stopFeeds(entry) {
    for (const feed of entry.feeds.values()) feed.stop()
    entry.feeds.clear()
  }

  /**
   * Every read copy on a connected server has a connection waiting there, and no other
   * copy does. The first project's database holds Socket's own records, so it is never
   * sent to another server, whatever is asked for here.
   */
  function syncFeeds(id) {
    const entry = live.get(id)
    if (!entry) return
    const wanted = new Map(
      state
        .listCopies()
        .filter((copy) => copy.server === id && copy.feed && !copy.lost && copy.ref !== 'default')
        .map((copy) => [copy.id, copy])
    )
    for (const [copy, feed] of entry.feeds) {
      if (wanted.has(copy)) continue
      feed.stop()
      entry.feeds.delete(copy)
    }
    for (const [copy, { ref }] of wanted) {
      if (entry.feeds.has(copy)) continue
      entry.feeds.set(copy, keepFeed({ session: entry.session, copy, ref, target: database, log }))
    }
  }

  async function poll(id) {
    const entry = live.get(id)
    if (!entry) return
    try {
      const [answer, delayMs] = await Promise.all([
        linkRequest(entry.session, 'GET', '/status', undefined, { maxBytes: 16384 }),
        linkPing(entry.session),
      ])
      if (answer.status !== 200) throw new Error(`status ${answer.status}`)
      entry.status = cleanStatus(answer.body)
      entry.delayMs = delayMs
      entry.failures = 0
      state.seen(id)
      void followVersion(id)
    } catch {
      entry.failures += 1
      if (entry.failures >= 2 && live.get(id) === entry) {
        log(`${id} stopped answering, closing its link`)
        drop(id)
        state.save()
      }
    }
  }

  /** A joined server runs the same version as the main server. */
  async function followVersion(id) {
    const entry = live.get(id)
    const theirs = entry?.status?.version
    // A server that is ahead stays there: it would refuse to go back, and rightly
    if (!entry || !VERSION.test(version) || !theirs || theirs === version || isOlder(version, theirs)) {
      if (theirs === version) updates.delete(id)
      return
    }
    const last = updates.get(id)
    if (last && last.version === version && Date.now() - last.at < UPDATE_RETRY_MS) {
      // It took the request, and is still on its old version well after the swap would be over
      if (last.state === 'started' && Date.now() - last.at > UPDATE_SETTLE_MS) {
        last.state = 'failed'
        last.error = `Version ${version} did not stay up on that server, so it went back to ${theirs}. Run "docker logs socket-node-update" there to see why.`
        log(`${id} went back to ${theirs}`)
      }
      return
    }
    updates.set(id, { version, at: Date.now(), error: null, state: 'started' })
    try {
      const answer = await linkRequest(entry.session, 'POST', '/update', { version }, { timeoutMs: 600000 })
      if (answer.status >= 400) throw new Error(answer.body?.error || `status ${answer.status}`)
      log(`${id} is moving from ${theirs} to ${version}`)
    } catch (error) {
      updates.set(id, { version, at: Date.now(), error: error.message, state: 'failed' })
      log(`${id} could not move to ${version}: ${error.message}`)
    }
  }

  /** Servers whose join is being finished: a token is good for one of them at a time. */
  const joining = new Set()

  async function finishJoin(id, socket) {
    if (joining.has(id)) return socket.destroy()
    joining.add(id)
    try {
      await finishJoinOnce(id, socket)
    } finally {
      joining.delete(id)
    }
  }

  async function finishJoinOnce(id, socket) {
    const server = state.get(id)
    // The token is used up only once the server has said it saved its key. A connection
    // that breaks before that leaves the token good for another try.
    const key = state.nextLinkKey(id)
    const session = requestsOver(socket)
    try {
      const answer = await linkRequest(session, 'POST', '/joined', {
        serverId: id,
        name: server.name,
        key: key.toString('base64url'),
        protocol: LINK_PROTOCOL,
      })
      if (answer.status !== 200) throw new Error(`the server answered ${answer.status}`)
      state.claim(id)
      log(`${server.name} (${id}) joined`)
    } catch (error) {
      log(`${server.name} (${id}) did not take its key, its token still works: ${error.message}`)
    } finally {
      session.close()
      setTimeout(() => socket.destroy(), 1000)
    }
  }

  function adopt(id, socket) {
    drop(id)
    const session = requestsOver(socket)
    const entry = {
      session,
      socket,
      status: null,
      delayMs: null,
      since: new Date().toISOString(),
      failures: 0,
      timer: null,
      feeds: new Map(),
    }
    live.set(id, entry)
    entry.timer = setInterval(() => poll(id), pollMs)
    const gone = () => {
      if (live.get(id) !== entry) return
      live.delete(id)
      clearInterval(entry.timer)
      stopFeeds(entry)
      state.save()
      log(`${id} lost its link`)
    }
    socket.on('close', gone)
    session.on('close', gone)
    void poll(id)
    syncFeeds(id)
    log(`${id} linked`)
  }

  async function onUpgrade(request, socket, head) {
    // First of all: a caller that is turned away can break off too
    socket.on('error', () => {})
    const path = String(request.url || '').split('?')[0]
    if (path !== '/link' || unproven >= MAX_UNPROVEN) {
      socket.end(
        `HTTP/1.1 ${path !== '/link' ? '404 Not Found' : '503 Service Unavailable'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
      )
      return
    }
    // Until a key is proven, a message is no larger than a TLS record needs
    const stream = acceptWebSocket(request, socket, head, { maxBytes: UNPROVEN_MESSAGE_BYTES })
    if (!stream) return
    stream.on('error', () => {})
    unproven += 1
    let counted = true
    const settle = () => {
      if (counted) unproven -= 1
      counted = false
    }
    try {
      const { socket: secured, identity } = await secureAsHub(stream, (claimed) => {
        if (claimed.startsWith(JOIN_PREFIX)) return state.joinKey(claimed.slice(JOIN_PREFIX.length))
        if (claimed.startsWith(NODE_PREFIX)) return state.linkKey(claimed.slice(NODE_PREFIX.length))
        return null
      })
      settle()
      stream.allowBytes(MAX_MESSAGE_BYTES)
      if (identity.startsWith(JOIN_PREFIX)) await finishJoin(identity.slice(JOIN_PREFIX.length), secured)
      else adopt(identity.slice(NODE_PREFIX.length), secured)
    } catch {
      settle()
      stream.destroy()
    }
  }

  function describe(server) {
    const entry = live.get(server.id)
    const update = updates.get(server.id)
    const waiting = server.state === 'waiting'
    return {
      id: server.id,
      name: server.name,
      location: server.location,
      coordinates: server.coordinates,
      state: waiting
        ? Date.parse(server.joinExpiresAt) < Date.now()
          ? 'token-expired'
          : 'waiting'
        : entry
          ? 'connected'
          : 'out-of-contact',
      joinExpiresAt: waiting ? server.joinExpiresAt : null,
      createdAt: server.createdAt,
      joinedAt: server.joinedAt,
      lastSeenAt: server.lastSeenAt,
      connectedSince: entry?.since ?? null,
      delayMs: entry?.delayMs ?? null,
      health: entry?.status ?? null,
      update:
        update && entry?.status?.version !== version
          ? { version: update.version, state: update.state, error: update.error }
          : null,
    }
  }

  /** The list of read copies. Studio makes and removes them; this service keeps their data flowing. */
  function controlCopies(method, parts, body, query) {
    if (parts.length === 1 && method === 'GET')
      return [200, { copies: state.listCopies(), leftovers: state.leftovers }]
    if (parts.length === 2 && method === 'POST') {
      const copy = state.putCopy(parts[1], body || {})
      if (copy.server !== 'main') syncFeeds(copy.server)
      return [200, copy]
    }
    if (parts.length === 2 && method === 'DELETE') {
      const copy = state.removeCopy(parts[1], { leftover: query?.get('leftover') === 'true' })
      if (copy && copy.server !== 'main') syncFeeds(copy.server)
      return [200, { id: parts[1], removed: !!copy }]
    }
    throw new StateError(404, 'Not found')
  }

  async function control(method, parts, body, query) {
    if (parts[0] === 'copies') return controlCopies(method, parts, body, query)
    if (parts[0] !== 'servers') throw new StateError(404, 'Not found')
    if (parts.length === 1) {
      if (method === 'GET')
        return [200, { version, protocol: LINK_PROTOCOL, servers: state.list().map(describe) }]
      if (method === 'POST') {
        const { server, token, expiresAt } = state.add(body || {})
        return [201, { server: describe(server), token, expiresAt }]
      }
    }
    const id = parts[1]
    if (parts.length === 2) {
      if (method === 'GET') return [200, describe(state.get(id))]
      if (method === 'PATCH') return [200, describe(state.update(id, body || {}))]
      if (method === 'DELETE') {
        const server = state.remove(id)
        drop(id)
        updates.delete(id)
        log(`${server.name} (${id}) was removed`)
        return [200, { id, removed: true }]
      }
    }
    if (parts[2] === 'projects') return forwardProjects(id, method, parts.slice(2), body, query)
    if (parts.length === 3 && parts[2] === 'token' && method === 'POST') {
      const { server, token, expiresAt } = state.renew(id)
      drop(id)
      // It may come back as another container: what was tried before no longer counts
      updates.delete(id)
      return [200, { server: describe(server), token, expiresAt }]
    }
    throw new StateError(404, 'Not found')
  }

  /**
   * Project requests go to the joined server as they are. It checks every one itself
   * (projects.mjs): this service is not what keeps a joined server safe.
   */
  async function forwardProjects(id, method, parts, body, query) {
    state.get(id)
    const entry = live.get(id)
    if (!entry) throw new StateError(503, 'That server is not connected right now')
    try {
      const answer = await linkRequest(entry.session, method, `/${parts.join('/')}${query?.size ? `?${query}` : ''}`, body, {
        // Starting a database can take minutes
        timeoutMs: 300000,
        maxBytes: 1024 * 1024,
      })
      return [answer.status, answer.body]
    } catch (error) {
      throw new StateError(502, error.message)
    }
  }

  /**
   * The byte door: a relay container on the main server stands in for a project that runs
   * on a joined server. It sends one line, "<server id> <ref> <role> <token>", and from
   * then on the connection is that project's service. The token is made for one project
   * on one server, so a relay cannot reach another project.
   */
  let waitingTunnels = 0

  function onTunnel(client, token) {
    let head = Buffer.alloc(0)
    const refuse = (message) => client.end(`ERR ${message}\n`)
    client.on('error', () => {})
    // Callers that have not shown a token yet are few and short-lived
    if (waitingTunnels >= 64) return client.destroy()
    waitingTunnels += 1
    let waiting = true
    const proven = () => {
      if (waiting) waitingTunnels -= 1
      waiting = false
    }
    client.once('close', proven)
    const timer = setTimeout(() => client.destroy(), 10000)
    const onData = async (chunk) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf(10)
      if (end < 0) {
        if (head.length > 512) client.destroy()
        return
      }
      client.off('data', onData)
      client.pause()
      clearTimeout(timer)
      const [id, ref, role, given] = head.subarray(0, end).toString('utf8').trim().split(' ')
      const rest = head.subarray(end + 1)
      try {
        // Nothing is said to a caller without the token
        if (!sameToken(String(given), relayToken(token, String(id), String(ref)))) return client.destroy()
        proven()
        tunnelTarget(`${ref}/${role}`)
        const entry = live.get(id)
        if (!entry) return refuse('That server is not connected right now')
        const stream = await linkTunnel(entry.session, `${ref}/${role}`)
        if (client.destroyed) return stream.destroy()
        client.write('OK\n')
        if (rest.length) stream.write(rest)
        join2(client, stream)
        client.resume()
      } catch (error) {
        refuse(error.message)
      }
    }
    client.on('data', onData)
  }

  function readJson(request) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      request.on('data', (chunk) => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) reject(new StateError(413, 'Too large'))
        else chunks.push(chunk)
      })
      request.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve(text ? JSON.parse(text) : undefined)
        } catch {
          reject(new StateError(400, 'The request is not JSON'))
        }
      })
      request.on('error', reject)
    })
  }

  function start({ linkPort, controlPort, tunnelPort, token, host = '0.0.0.0' }) {
    const json = (response, status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(body))
    }

    // Anything on the link port that is not a link gets no information at all
    const linkServer = http.createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/health') return json(response, 200, { ok: true })
      json(response, 404, { error: 'Not found' })
    })
    linkServer.on('upgrade', onUpgrade)
    linkServer.headersTimeout = 10000
    linkServer.listen(linkPort, host)

    const controlServer = http.createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/health') return json(response, 200, { ok: true })
      const given = String(request.headers.authorization || '').replace(/^Bearer /, '')
      if (!sameToken(given, token)) return json(response, 401, { error: 'Unauthorized' })
      try {
        const url = new URL(request.url, 'http://cluster')
        const body = ['POST', 'PATCH'].includes(request.method) ? await readJson(request) : undefined
        const [status, answer] = await control(
          request.method,
          url.pathname.split('/').filter(Boolean),
          body,
          url.searchParams
        )
        json(response, status, answer)
      } catch (error) {
        const message = error.message
        json(response, error instanceof StateError ? error.status : 500, { error: message, message })
      }
    })
    // A link is not accepted here: Studio's side never upgrades
    controlServer.on('upgrade', (_request, socket) => socket.destroy())
    controlServer.listen(controlPort, host)

    const tunnelServer = net.createServer((client) => onTunnel(client, token))
    if (tunnelPort !== undefined) tunnelServer.listen(tunnelPort, host)

    const saver = setInterval(() => {
      if (live.size) state.save()
    }, 60000)

    return {
      linkServer,
      controlServer,
      tunnelServer,
      close() {
        if (tunnelServer.listening) tunnelServer.close()
        clearInterval(saver)
        for (const id of [...live.keys()]) drop(id)
        linkServer.close()
        controlServer.close()
      },
    }
  }

  return { start, describe, live, control, pollNow: poll }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const state = new ClusterState(process.env.SOCKET_CLUSTER_DATA || '/app/cluster-data')
  const hub = createHub({ state })
  const linkPort = Number(process.env.SOCKET_CLUSTER_LINK_PORT || 3003)
  const controlPort = Number(process.env.SOCKET_CLUSTER_CONTROL_PORT || 3004)
  const tunnelPort = Number(process.env.SOCKET_CLUSTER_TUNNEL_PORT || 3005)
  const running = hub.start({
    linkPort,
    controlPort,
    tunnelPort,
    token: ownToken(process.env.SOCKET_CLUSTER_TOKEN_FILE || '/app/cluster-token/token'),
  })
  process.on('SIGTERM', () => {
    running.close()
    process.exit(0)
  })
  console.log(`Socket cluster service: links on ${linkPort}, control on ${controlPort}`)
}
