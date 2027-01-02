/**
 * Joined servers: Studio's side.
 *
 * The cluster service (apps/studio/cluster/hub.mjs) holds the links, the keys and the
 * server list. Studio asks it over the internal network and adds this server, the main
 * one, to the list with its own readings. Nothing about joined servers is in the database.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'

import { readServerLocation, type ServerLocation } from './server-location'

export type ServerHealth = {
  version: string
  hostname: string | null
  os: string | null
  kernel: string | null
  arch: string
  docker: string | null
  containersRunning: number | null
  cpu: { cores: number | null; usagePercent: number | null; load1: number | null }
  memory: { total: number | null; available: number | null }
  disk: { total: number | null; available: number | null }
  uptimeSeconds: number | null
  at: string
}

export type ServerState = 'connected' | 'waiting' | 'token-expired' | 'out-of-contact'

export type ClusterServer = {
  id: string
  name: string
  role: 'main' | 'joined'
  location: string
  coordinates: { latitude: number; longitude: number } | null
  state: ServerState
  joinExpiresAt: string | null
  createdAt: string | null
  joinedAt: string | null
  lastSeenAt: string | null
  connectedSince: string | null
  /** Round trip from the main server over the link, measured, in milliseconds */
  delayMs: number | null
  health: ServerHealth | null
  update: { version: string; state: 'started' | 'failed'; error: string | null } | null
  /** The projects whose containers run on this server. The default project is not listed. */
  projects?: { ref: string; name: string; status: string }[]
  /** The read copies on this server: of which project, by its ID in addresses and its name */
  copies?: { id: string; ref: string; name: string }[]
}

export type ServerList = {
  /** False when this install has no cluster service: joining is not possible */
  available: boolean
  unavailableReason: string | null
  version: string | null
  /** The address a new server is told to call, and whether it only works on this machine */
  hubAddress: string
  hubAddressIsLocal: boolean
  servers: ClusterServer[]
}

export type JoinInstructions = { server: ClusterServer; command: string; expiresAt: string }

export class ClusterError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

export const MAIN_SERVER_ID = 'main'

/**
 * The token the cluster service made for Studio, read from the volume both mount
 * (Studio read-only). Null while that service has not started for the first time.
 */
export function clusterControlToken(file = process.env.SOCKET_CLUSTER_TOKEN_FILE): string | null {
  if (!file) return null
  try {
    const token = fs.readFileSync(file, 'utf8').trim()
    return /^[a-f0-9]{64}$/.test(token) ? token : null
  } catch {
    return null
  }
}

export const clusterConfigured = () => !!process.env.SOCKET_CLUSTER_URL

/**
 * What the relay of one project may open the byte door with: that project on that server
 * and nothing else. The same value as relayToken() in cluster/hub.mjs.
 */
export function relayToken(control: string, serverId: string, ref: string) {
  return crypto.createHmac('sha256', control).update(`relay|${serverId}|${ref}`).digest('hex')
}

export async function callCluster<T = unknown>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  { timeoutMs = 10000 }: { timeoutMs?: number } = {}
): Promise<T> {
  const url = process.env.SOCKET_CLUSTER_URL
  if (!url || !process.env.SOCKET_CLUSTER_TOKEN_FILE) {
    throw new ClusterError(
      503,
      'This server cannot take joined servers yet. Update Socket to the current release, which adds the service for it.'
    )
  }
  const token = clusterControlToken()
  if (!token) throw new ClusterError(503, 'The service that links servers is not running.')
  let response: Response
  try {
    response = await fetch(`${url.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new ClusterError(503, 'The service that links servers is not running.')
  }
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ClusterError(
      response.status,
      result?.error || `The service that links servers answered ${response.status}`
    )
  }
  return result as T
}

// ---------------------------------------------------------------------------
// The address a new server calls
// ---------------------------------------------------------------------------

const LOCAL_HOSTS = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[?::1\]?|kong|default-kong)$/i

/** Checks an address typed in the dashboard and returns it without a trailing slash. */
export function cleanHubAddress(value: unknown): string {
  let url: URL
  try {
    url = new URL(String(value ?? '').trim())
  } catch {
    throw new ClusterError(400, 'Write the address of this server as https://your-domain.')
  }
  const plain =
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^[A-Za-z0-9._~:/\[\]-]*$/.test(url.host + url.pathname)
  if (!plain) {
    throw new ClusterError(400, 'Write the address of this server as https://your-domain.')
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

export function isLocalAddress(address: string): boolean {
  try {
    return LOCAL_HOSTS.test(new URL(address).hostname)
  } catch {
    return true
  }
}

export function defaultHubAddress(env: Record<string, string | undefined> = process.env): string {
  try {
    return cleanHubAddress(env.SUPABASE_PUBLIC_URL)
  } catch {
    return ''
  }
}

const IMAGE = /^[a-z0-9][a-z0-9._/:-]*$/i
const TOKEN = /^sjt1\.srv_[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$/
export const NODE_CONTAINER = 'socket-node'

/** Same as in provisioner/networks.mjs: whether projects get networks of their own. */
const ownNetworks = () => /^own$/i.test((process.env.SOCKET_PROJECT_NETWORKS ?? '').trim())

/**
 * The one command a new server runs. The container gets Docker's socket, because from
 * the next step on it starts project stacks, and it updates itself. Everything else is
 * taken away: no extra privileges, a read-only filesystem, no published port.
 */
export function joinCommand({
  hub,
  token,
  image,
  again = false,
  separate = false,
}: {
  hub: string
  token: string
  image: string
  /** The server ran this before: its old container has to go first */
  again?: boolean
  /** Each project on that server gets a network of its own, as on this one */
  separate?: boolean
}): string {
  if (!TOKEN.test(token)) throw new ClusterError(500, 'The join token has an unexpected form.')
  if (!IMAGE.test(image)) throw new ClusterError(500, 'SOCKET_NODE_IMAGE is not an image name.')
  const run = [
    'docker run -d',
    `--name ${NODE_CONTAINER}`,
    '--restart unless-stopped',
    // The image's health check asks for the dashboard, which this container does not run
    '--no-healthcheck',
    '--user root --read-only --tmpfs /tmp',
    '--cap-drop ALL --security-opt no-new-privileges',
    `-v ${NODE_CONTAINER}:/data`,
    '-v /var/run/docker.sock:/var/run/docker.sock',
    `-e SOCKET_HUB='${cleanHubAddress(hub)}'`,
    `-e SOCKET_JOIN_TOKEN=${token}`,
    ...(separate ? ['-e SOCKET_PROJECT_NETWORKS=own'] : []),
    image,
    'node apps/studio/cluster/node.mjs',
  ].join(' ')
  return again ? `docker rm -f ${NODE_CONTAINER} 2>/dev/null; ${run}` : run
}

export function nodeImage(env: Record<string, string | undefined> = process.env): string {
  const image = env.SOCKET_NODE_IMAGE ?? ''
  if (!IMAGE.test(image)) {
    throw new ClusterError(
      503,
      'This server does not know which image a joined server runs (SOCKET_NODE_IMAGE). Update docker-compose.yml to the current release.'
    )
  }
  return image
}

// ---------------------------------------------------------------------------
// This server's own readings
// ---------------------------------------------------------------------------

type CpuTimes = { idle: number; total: number }
let lastCpu: CpuTimes | null = null

function cpuTimes(): CpuTimes {
  let idle = 0
  let total = 0
  for (const cpu of os.cpus()) {
    for (const value of Object.values(cpu.times)) total += value
    idle += cpu.times.idle
  }
  return { idle, total }
}

function readMainHealth(): ServerHealth {
  const now = cpuTimes()
  const totalDelta = lastCpu ? now.total - lastCpu.total : 0
  const usagePercent =
    lastCpu && totalDelta > 0
      ? Math.round(((totalDelta - (now.idle - lastCpu.idle)) / totalDelta) * 1000) / 10
      : null
  lastCpu = now

  let memory = { total: os.totalmem() as number | null, available: os.freemem() as number | null }
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8')
    const read = (name: string) => {
      const match = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)
      return match ? Number(match[1]) * 1024 : null
    }
    if (read('MemTotal') !== null && read('MemAvailable') !== null) {
      memory = { total: read('MemTotal'), available: read('MemAvailable') }
    }
  } catch {
    // Not Linux: keep what Node reports
  }

  let disk: ServerHealth['disk'] = { total: null, available: null }
  try {
    const stats = fs.statfsSync('/')
    disk = { total: stats.blocks * stats.bsize, available: stats.bavail * stats.bsize }
  } catch {
    // Left empty
  }

  return {
    version: process.env.SOCKET_VERSION ?? '',
    hostname: null,
    os: null,
    kernel: os.release(),
    arch: process.arch,
    docker: null,
    containersRunning: null,
    cpu: {
      cores: os.cpus().length || null,
      usagePercent: usagePercent === null ? null : Math.min(100, Math.max(0, usagePercent)),
      load1: os.loadavg()[0],
    },
    memory,
    disk,
    uptimeSeconds: Math.round(os.uptime()),
    at: new Date().toISOString(),
  }
}

export function mainServer(
  env: Record<string, string | undefined> = process.env,
  location: ServerLocation = readServerLocation(env)
): ClusterServer {
  return {
    id: MAIN_SERVER_ID,
    name: 'Main server',
    role: 'main',
    location: location.configured ? location.region : '',
    coordinates: location.coordinates
      ? { latitude: location.coordinates[1], longitude: location.coordinates[0] }
      : null,
    state: 'connected',
    joinExpiresAt: null,
    createdAt: null,
    joinedAt: null,
    lastSeenAt: null,
    connectedSince: null,
    delayMs: null,
    health: readMainHealth(),
    update: null,
  }
}

// ---------------------------------------------------------------------------
// What the API routes do
// ---------------------------------------------------------------------------

const joined = (server: Omit<ClusterServer, 'role'>): ClusterServer => ({ ...server, role: 'joined' })

/** Where the main server is: set on the globe, in its .env file, or found. As the globe has it. */
async function mainLocation(): Promise<ServerLocation> {
  try {
    const { resolveServerLocation } = await import('./server-location-store')
    const { PROJECT_ENDPOINT } = await import('@/lib/constants/api')
    return await resolveServerLocation(process.env, { hostname: PROJECT_ENDPOINT })
  } catch {
    return readServerLocation(process.env)
  }
}

export async function listServers(): Promise<ServerList> {
  const main = mainServer(process.env, await mainLocation())
  const hubAddress = defaultHubAddress()
  const base = {
    version: process.env.SOCKET_VERSION || null,
    hubAddress,
    hubAddressIsLocal: !hubAddress || isLocalAddress(hubAddress),
  }
  try {
    const answer = await callCluster<{ servers: Omit<ClusterServer, 'role'>[] }>('GET', '/servers')
    return {
      ...base,
      available: true,
      unavailableReason: null,
      servers: [main, ...answer.servers.map(joined)],
    }
  } catch (error) {
    // This server is still shown: its readings do not depend on the cluster service
    return {
      ...base,
      available: false,
      unavailableReason: error instanceof Error ? error.message : 'Unknown error',
      servers: [main],
    }
  }
}

type Issued = { server: Omit<ClusterServer, 'role'>; token: string; expiresAt: string }

export async function addServer(input: {
  name?: unknown
  location?: unknown
  coordinates?: unknown
  hub?: unknown
}): Promise<JoinInstructions> {
  // Fail on a bad address or image before a server is added to the list
  const hub = cleanHubAddress(input.hub ?? defaultHubAddress())
  const image = nodeImage()
  const issued = await callCluster<Issued>('POST', '/servers', {
    name: input.name,
    location: input.location,
    coordinates: input.coordinates,
  })
  return {
    server: joined(issued.server),
    command: joinCommand({ hub, token: issued.token, image, separate: ownNetworks() }),
    expiresAt: issued.expiresAt,
  }
}

export async function reconnectServer(id: string, input: { hub?: unknown }): Promise<JoinInstructions> {
  const hub = cleanHubAddress(input.hub ?? defaultHubAddress())
  const image = nodeImage()
  const issued = await callCluster<Issued>('POST', `/servers/${encodeURIComponent(id)}/token`)
  return {
    server: joined(issued.server),
    command: joinCommand({ hub, token: issued.token, image, again: true, separate: ownNetworks() }),
    expiresAt: issued.expiresAt,
  }
}

export async function updateServer(
  id: string,
  changes: { name?: unknown; location?: unknown; coordinates?: unknown }
): Promise<ClusterServer> {
  const server = await callCluster<Omit<ClusterServer, 'role'>>(
    'PATCH',
    `/servers/${encodeURIComponent(id)}`,
    changes
  )
  return joined(server)
}

export async function removeServer(id: string): Promise<void> {
  await callCluster('DELETE', `/servers/${encodeURIComponent(id)}`)
}
