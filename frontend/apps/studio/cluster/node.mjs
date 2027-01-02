// The agent on a joined server.
//
// It dials out to the main server, proves who it is, and then answers a short fixed list
// of requests: report this machine's health, move to another Socket version, and run the
// containers of projects and read copies (projects.mjs checks each one). It never runs text
// it is sent as a command, and it publishes no port. Read copies on this server reach it on
// the project network, see feeds.mjs.
//
//   node apps/studio/cluster/node.mjs                      run (joins first if it has not)
//   node apps/studio/cluster/node.mjs replace <name> <image>   the update helper, see replace.mjs
//
// Settings: SOCKET_HUB (the main server's address), SOCKET_JOIN_TOKEN (from the dashboard,
// needed once), SOCKET_NODE_DATA (where its key is kept, default /data).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createFeeds, FEED_PORT } from './feeds.mjs'
import { createHostReader } from './host.mjs'
import {
  JOIN_PREFIX,
  NODE_PREFIX,
  parseJoinToken,
  secureAsNode,
  SERVER_ID,
  serveOver,
} from './link.mjs'
import { createProjects } from './projects.mjs'
import { replaceContainer, startReplacement } from './replace.mjs'
import { connectWebSocket } from './ws.mjs'

export const LINK_PATH = '/socket-link/v1'
/** The main server asks for the health every 10 seconds; this long without a request means the link is dead. */
const SILENCE_MS = 45000

export function linkAddress(hub) {
  const url = new URL(String(hub).trim())
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error('SOCKET_HUB must start with http:// or https://')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${LINK_PATH}`
}

export function readIdentity(dataDir) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'identity.json'), 'utf8'))
    const key = Buffer.from(String(saved.key), 'base64url')
    if (!SERVER_ID.test(saved.serverId) || key.length !== 32) return null
    return { serverId: saved.serverId, key, hub: saved.hub, name: saved.name }
  } catch {
    return null
  }
}

export function writeIdentity(dataDir, identity) {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, 'identity.json')
  const temporary = `${file}.tmp`
  fs.writeFileSync(
    temporary,
    JSON.stringify({ ...identity, key: identity.key.toString('base64url') }) + '\n',
    { mode: 0o600 }
  )
  fs.renameSync(temporary, file)
}

/** A join token is for joining once. One that names the server we already are is spent. */
export function needsJoin(identity, token) {
  if (!identity) return true
  return Boolean(token) && token.serverId !== identity.serverId
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function openLink(hub, identity, key) {
  let stream
  try {
    stream = await connectWebSocket(linkAddress(hub))
  } catch (error) {
    throw Object.assign(new Error(`The main server cannot be reached: ${error.message}`), {
      stage: 'reach',
    })
  }
  try {
    return await secureAsNode(stream, identity, key)
  } catch (error) {
    throw Object.assign(new Error(error.message), { stage: 'key' })
  }
}

/**
 * Joins with a token: the main server sends this server its own key over a link that
 * only the holder of the token can open.
 */
export async function join({ hub, token, dataDir }) {
  const socket = await openLink(hub, JOIN_PREFIX + token.serverId, token.key)
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('The main server opened the link but did not finish the join'))
    }, 20000)
    serveOver(socket, async ({ method, path: requestPath, body }) => {
      if (method !== 'POST' || requestPath !== '/joined') return [404, { error: 'Not found' }]
      const key = Buffer.from(String(body?.key ?? ''), 'base64url')
      if (body?.serverId !== token.serverId || key.length !== 32)
        return [400, { error: 'Bad join answer' }]
      const identity = { serverId: body.serverId, key, hub, name: String(body.name ?? '') }
      writeIdentity(dataDir, identity)
      done = true
      clearTimeout(timer)
      setTimeout(() => socket.destroy(), 200)
      resolve(identity)
      return [200, { saved: true }]
    })
    socket.on('close', () => {
      clearTimeout(timer)
      if (!done) reject(new Error('The link closed before the join finished'))
    })
  })
}

/** Serves the main server's requests on one link, until the link ends. */
export function serve(socket, { readHost, update, projects, feeds }) {
  return new Promise((resolve) => {
    let lastRequest = Date.now()
    const watchdog = setInterval(() => {
      if (Date.now() - lastRequest > SILENCE_MS) socket.destroy()
    }, 5000)
    serveOver(socket, async ({ method, path: requestPath, body }) => {
      lastRequest = Date.now()
      if (method === 'GET' && requestPath === '/status') return [200, await readHost()]
      if (method === 'POST' && requestPath === '/update') return [202, await update(body?.version)]
      // Projects: every request is checked in projects.mjs before Docker hears of it
      if (projects && requestPath.startsWith('/projects')) return projects.handle(method, requestPath, body)
      return [404, { error: 'Not found' }]
    }, projects ? { maxBytes: 4 * 1024 * 1024, tunnel: projects.connect, feed: feeds?.offer } : undefined)
    socket.on('close', () => {
      clearInterval(watchdog)
      resolve()
    })
  })
}

export async function runAgent({
  hub = process.env.SOCKET_HUB,
  joinToken = process.env.SOCKET_JOIN_TOKEN,
  dataDir = process.env.SOCKET_NODE_DATA || '/data',
  log = (message) => console.log(`${new Date().toISOString()} ${message}`),
  signal,
  projects: givenProjects,
  feedPort = Number(process.env.SOCKET_FEED_PORT || FEED_PORT),
} = {}) {
  const { docker, dockerRaw, inspectContainer } = await import('../provisioner/docker.mjs')
  const version = process.env.SOCKET_VERSION || ''
  const readHost = createHostReader({ dataDir, docker, version })
  const update = (wanted) =>
    startReplacement({
      docker,
      dockerRaw,
      inspectContainer,
      self: process.env.SOCKET_NODE_CONTAINER || os.hostname(),
      version: wanted,
      current: version,
    })

  const self = process.env.SOCKET_NODE_CONTAINER || os.hostname()
  const projects = givenProjects ?? createProjects({ docker, dockerRaw, inspectContainer, self, log })
  const moveAll = () => projects.moveAll?.().catch((error) => log(`networks of projects: ${error.message}`))
  void moveAll()
  if (projects.separate) {
    const again = setInterval(moveAll, 60_000)
    again.unref()
    signal?.addEventListener('abort', () => clearInterval(again), { once: true })
  }
  // Read copies on this server ask here for their data
  const feeds = createFeeds({ log })
  feeds.listen(feedPort)
  signal?.addEventListener('abort', () => feeds.close(), { once: true })

  let identity = readIdentity(dataDir)
  const token = joinToken ? parseJoinToken(joinToken) : null
  hub = hub || identity?.hub
  if (!hub) throw new Error('SOCKET_HUB is not set. Copy the whole command from the dashboard.')
  linkAddress(hub)
  if (!identity && !token)
    throw new Error('SOCKET_JOIN_TOKEN is not set. Copy the whole command from the dashboard.')

  let wait = 1000
  let refusals = 0
  let tryToken = false
  let tokenTried = false
  while (!signal?.aborted) {
    const started = Date.now()
    try {
      if (needsJoin(identity, token) || tryToken) {
        // A token is tried once for a server that already has a key: "Connect again"
        tryToken = false
        tokenTried = true
        log(`joining ${new URL(hub).host}`)
        identity = await join({ hub, token, dataDir })
        log(`joined as ${identity.name || identity.serverId}`)
      }
      const socket = await openLink(hub, NODE_PREFIX + identity.serverId, identity.key)
      log(`linked to ${new URL(hub).host}`)
      signal?.addEventListener('abort', () => socket.destroy(), { once: true })
      refusals = 0
      await serve(socket, { readHost, update, projects, feeds })
      log('the link closed, connecting again')
    } catch (error) {
      refusals = error.stage === 'key' ? refusals + 1 : 0
      if (refusals >= 2) {
        // Once can be a connection that broke at the wrong moment. Twice is an answer.
        log(
          needsJoin(identity, token)
            ? 'The main server did not accept the join token. A token works once and for 30 minutes: make a new one in the dashboard (Servers) and run its command.'
            : 'The main server did not accept this server. It was removed there, or the main server lost its keys. To connect it again, choose "Connect again" for this server in the dashboard.'
        )
        if (identity && token && !tokenTried) {
          // The key no longer works, and we were started with a token: use it
          tryToken = true
          refusals = 0
          wait = 1000
        } else {
          // Nothing changes by trying quickly
          wait = Math.max(wait, 30000)
        }
      } else {
        log(error.stage === 'key' ? 'The link closed while it was being secured, trying again' : error.message)
      }
    }
    // A link that held for a while starts the waiting over
    if (Date.now() - started > 30000) wait = 1000
    const pause = wait * (0.75 + Math.random() * 0.5)
    await Promise.race([
      sleep(pause),
      new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true })),
    ])
    wait = Math.min(wait * 2, 60000)
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  if (process.argv[2] === 'replace') {
    const { docker, inspectContainer } = await import('../provisioner/docker.mjs')
    replaceContainer({ docker, inspectContainer, name: process.argv[3], image: process.argv[4] }).catch(
      (error) => {
        console.error(error.message)
        process.exit(1)
      }
    )
  } else {
    process.on('SIGTERM', () => process.exit(0))
    runAgent().catch((error) => {
      console.error(error.message)
      // Stay up for a while so that `docker logs` shows the message instead of a restart loop
      setTimeout(() => process.exit(1), 60000)
    })
  }
}
