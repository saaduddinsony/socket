/**
 * Which server a project runs on and which others this Socket has: what the project home
 * shows. The numbers come from the servers themselves (cluster.ts).
 */
import { MAIN_SERVER_ID, type ClusterServer } from './cluster'
import { UNKNOWN_REGION_CODE } from './server-location'

/** One pin on the globe. The first of a list is the server the project's database is on. */
export type PlacedServer = {
  id: string
  name: string
  /** [longitude, latitude], or null while nobody said where it is */
  coordinates: [number, number] | null
  /** The server its link leads to. Left out while there is no link. */
  joinedTo?: string
  /** Round trip over that link, measured */
  delayMs?: number | null
}

/**
 * Every link leads to the main server: a request for a project elsewhere goes through it,
 * and so does the data of a read copy. So that is where the lines go, also for a copy.
 */
export function placeServers(
  servers: ClusterServer[],
  home: string,
  copies: { server: string }[] = []
): PlacedServer[] {
  const isHere = (server: ClusterServer) => server.role === 'main' || !!server.joinedAt
  const own = servers.find((server) => server.id === home)
  const others = servers.filter((server) => server.id !== home && isHere(server))
  // The globe asks for the place of the first server it can show. Without one for the
  // project's own server, another server's pin must not be taken for it.
  const shown = own && !own.coordinates ? [own] : own ? [own, ...others] : others

  return shown.map((server) => {
    const place = server.location || (server.role === 'joined' ? server.name : '')
    const name = place || (server.coordinates ? 'Main server' : '')
    const hasCopy = copies.some((copy) => copy.server === server.id)
    return {
      id: server.id,
      name: name && hasCopy ? `${name} (read copy)` : name,
      coordinates: server.coordinates
        ? [server.coordinates.longitude, server.coordinates.latitude]
        : null,
      ...(server.role === 'joined' && server.state === 'connected'
        ? { joinedTo: MAIN_SERVER_ID, delayMs: server.delayMs }
        : {}),
    }
  })
}

/** What a joined server measured, as the main server's own numbers are written. */
export function describeJoinedServer(server: ClusterServer) {
  const { health } = server
  const used = (part: { total: number | null; available: number | null } | undefined) => {
    const total = part?.total ?? 0
    const freeBytes = part?.available ?? 0
    const usedBytes = Math.max(0, total - freeBytes)
    return {
      totalBytes: total,
      usedBytes,
      freeBytes,
      usedPercent: total > 0 ? Math.round((usedBytes / total) * 1000) / 10 : 0,
      totalFormatted: formatBytes(total),
      usedFormatted: formatBytes(usedBytes),
      freeFormatted: formatBytes(freeBytes),
    }
  }
  const arch = health?.arch ?? ''
  return {
    host: {
      hostname: health?.hostname ?? server.name,
      platform: health?.os ?? 'Linux',
      release: health?.kernel ?? '',
      arch,
      uptimeSeconds: health?.uptimeSeconds ?? 0,
      uptimeFormatted: formatUptime(health?.uptimeSeconds ?? 0),
      nodeVersion: '',
      serverTime: health?.at ?? '',
      deploymentType: 'Joined server',
      region: server.location || server.name,
      regionCode: UNKNOWN_REGION_CODE,
      coordinates: server.coordinates
        ? ([server.coordinates.longitude, server.coordinates.latitude] as [number, number])
        : null,
      locationConfigured: !!server.location,
      locationSource: server.location ? ('dashboard' as const) : ('none' as const),
    },
    cpu: {
      cores: health?.cpu.cores ?? 0,
      model: arch === 'arm64' ? 'ARM' : arch === 'x64' ? 'Intel/AMD' : arch,
      speedMhz: 0,
      usagePercent: health?.cpu.usagePercent ?? 0,
      loadAverage: health?.cpu.load1 === null || !health ? [] : [Math.round(health.cpu.load1 * 100) / 100],
    },
    memory: { ...used(health?.memory), rawFreeBytes: 0, buffersBytes: 0, cachedBytes: 0 },
    disk: { ...used(health?.disk), mount: '/', filesystem: 'Docker data' },
  }
}

const ROLES: Record<string, { name: string; role: string; category: string; port: number }> = {
  db: { name: 'PostgreSQL Database', role: "The project's database", category: 'Data Storage', port: 5432 },
  auth: { name: 'GoTrue Auth', role: 'Identity & Authentication', category: 'Security & Identity', port: 9999 },
  rest: { name: 'PostgREST API', role: 'Instant RESTful Engine', category: 'API Layer', port: 3000 },
  storage: { name: 'Storage Engine', role: 'Object Storage', category: 'Object Storage', port: 5000 },
  meta: { name: 'Postgres Meta', role: 'Database Management API', category: 'Management Plane', port: 8080 },
}

/** A project's containers on a joined server, as that server reports them. */
export function describeServices(
  containers: Record<string, { state: string; health?: string | null } | null>,
  delayMs: number | null
) {
  return Object.entries(ROLES).flatMap(([key, service]) => {
    if (!(key in containers)) return []
    const container = containers[key]
    const healthy =
      container?.state === 'running' && (!container.health || ['healthy', 'none'].includes(container.health))
    return [
      {
        ...service,
        description: service.role,
        status: healthy ? ('healthy' as const) : ('unhealthy' as const),
        latencyMs: healthy ? Math.max(1, Math.round(delayMs ?? 1)) : 0,
        errorMessage: healthy ? undefined : `Its container is ${container?.state ?? 'missing'}`,
      },
    ]
  })
}

export function formatBytes(bytes: number, decimals = 2) {
  if (!bytes || bytes <= 0) return '0 B'
  const k = 1024
  const dm = decimals < 0 ? 0 : decimals
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`
}

export function formatUptime(seconds: number) {
  const d = Math.floor(seconds / (3600 * 24))
  const h = Math.floor((seconds % (3600 * 24)) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const parts = []
  if (d > 0) parts.push(`${d}d`)
  if (h > 0 || d > 0) parts.push(`${h}h`)
  parts.push(`${m}m`)
  return parts.join(' ')
}
