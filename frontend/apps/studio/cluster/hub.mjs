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
import http from 'node:http'

import {
  JOIN_PREFIX,
  LINK_PROTOCOL,
  linkPing,
  linkRequest,
  NODE_PREFIX,
  requestsOver,
  secureAsHub,
} from './link.mjs'
import { ClusterState, StateError } from './state.mjs'
import { acceptWebSocket } from './ws.mjs'

const VERSION = /^\d+\.\d+\.\d+$/
const POLL_MS = 10000
/** Links being opened that have not proven a key yet. More than this is not our servers. */
const MAX_UNPROVEN = 64
const UPDATE_RETRY_MS = 60 * 60 * 1000
/** The swap waits 15 seconds for the new agent to stay up; after this it has not worked. */
const UPDATE_SETTLE_MS = 90 * 1000

/** What Studio shows this service to be allowed in. Not derivable from the database alone. */
export function controlToken(jwtSecret, dashboardPassword = '') {
  return crypto
    .createHash('sha256')
    .update(`socket-cluster-control:${jwtSecret}:${dashboardPassword}`)
    .digest('hex')
}

function sameToken(given, expected) {
  const a = Buffer.from(String(given))
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export function createHub({
  state,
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
    entry.session.destroy()
    entry.socket.destroy()
  }

  async function poll(id) {
    const entry = live.get(id)
    if (!entry) return
    try {
      const [answer, delayMs] = await Promise.all([
        linkRequest(entry.session, 'GET', '/status'),
        linkPing(entry.session),
      ])
      if (answer.status !== 200) throw new Error(`status ${answer.status}`)
      entry.status = answer.body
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
    if (!entry || !VERSION.test(version) || !theirs || theirs === version) {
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

  async function finishJoin(id, socket) {
    const server = state.get(id)
    const key = state.claim(id)
    const session = requestsOver(socket)
    try {
      const answer = await linkRequest(session, 'POST', '/joined', {
        serverId: id,
        name: server.name,
        key: key.toString('base64url'),
        protocol: LINK_PROTOCOL,
      })
      if (answer.status !== 200) throw new Error(`the server answered ${answer.status}`)
      log(`${server.name} (${id}) joined`)
    } catch (error) {
      log(`${server.name} (${id}) used its token but did not take its key: ${error.message}`)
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
    }
    live.set(id, entry)
    entry.timer = setInterval(() => poll(id), pollMs)
    const gone = () => {
      if (live.get(id) !== entry) return
      live.delete(id)
      clearInterval(entry.timer)
      state.save()
      log(`${id} lost its link`)
    }
    socket.on('close', gone)
    session.on('close', gone)
    void poll(id)
    log(`${id} linked`)
  }

  async function onUpgrade(request, socket, head) {
    const path = String(request.url || '').split('?')[0]
    if (path !== '/link' || unproven >= MAX_UNPROVEN) {
      socket.end(
        `HTTP/1.1 ${path !== '/link' ? '404 Not Found' : '503 Service Unavailable'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
      )
      return
    }
    socket.on('error', () => {})
    const stream = acceptWebSocket(request, socket, head)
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

  async function control(method, parts, body) {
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
    if (parts.length === 3 && parts[2] === 'token' && method === 'POST') {
      const { server, token, expiresAt } = state.renew(id)
      drop(id)
      // It may come back as another container: what was tried before no longer counts
      updates.delete(id)
      return [200, { server: describe(server), token, expiresAt }]
    }
    throw new StateError(404, 'Not found')
  }

  function readJson(request) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      request.on('data', (chunk) => {
        size += chunk.length
        if (size > 65536) reject(new StateError(413, 'Too large'))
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

  function start({ linkPort, controlPort, token, host = '0.0.0.0' }) {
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
        const [status, answer] = await control(request.method, url.pathname.split('/').filter(Boolean), body)
        json(response, status, answer)
      } catch (error) {
        const message = error.message
        json(response, error instanceof StateError ? error.status : 500, { error: message, message })
      }
    })
    // A link is not accepted here: Studio's side never upgrades
    controlServer.on('upgrade', (_request, socket) => socket.destroy())
    controlServer.listen(controlPort, host)

    const saver = setInterval(() => {
      if (live.size) state.save()
    }, 60000)

    return {
      linkServer,
      controlServer,
      close() {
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
  const jwtSecret = process.env.JWT_SECRET
  if (!jwtSecret) throw new Error('JWT_SECRET is not set')
  const state = new ClusterState(process.env.SOCKET_CLUSTER_DATA || '/app/cluster-data')
  const hub = createHub({ state })
  const linkPort = Number(process.env.SOCKET_CLUSTER_LINK_PORT || 3003)
  const controlPort = Number(process.env.SOCKET_CLUSTER_CONTROL_PORT || 3004)
  const running = hub.start({
    linkPort,
    controlPort,
    token: controlToken(jwtSecret, process.env.DASHBOARD_PASSWORD || ''),
  })
  process.on('SIGTERM', () => {
    running.close()
    process.exit(0)
  })
  console.log(`Socket cluster service: links on ${linkPort}, control on ${controlPort}`)
}
