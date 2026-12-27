import type { ClusterServer, ServerHealth } from '@/data/servers/servers-query'

/**
 * Places a server is likely to be, with where they are on the map. Typing one of these
 * as the location puts the pin there, so nobody has to look up coordinates.
 * [name, latitude, longitude]
 */
export const KNOWN_PLACES: [string, number, number][] = [
  ['Amsterdam, Netherlands', 52.37, 4.9],
  ['Ashburn, United States', 39.04, -77.49],
  ['Atlanta, United States', 33.75, -84.39],
  ['Bangalore, India', 12.97, 77.59],
  ['Bangkok, Thailand', 13.76, 100.5],
  ['Cape Town, South Africa', -33.92, 18.42],
  ['Chennai, India', 13.08, 80.27],
  ['Chicago, United States', 41.88, -87.63],
  ['Dallas, United States', 32.78, -96.8],
  ['Delhi, India', 28.61, 77.21],
  ['Dhaka, Bangladesh', 23.81, 90.41],
  ['Dubai, United Arab Emirates', 25.2, 55.27],
  ['Dublin, Ireland', 53.35, -6.26],
  ['Falkenstein, Germany', 50.48, 12.37],
  ['Frankfurt, Germany', 50.11, 8.68],
  ['Helsinki, Finland', 60.17, 24.94],
  ['Hong Kong', 22.32, 114.17],
  ['Hyderabad, India', 17.39, 78.49],
  ['Istanbul, Turkey', 41.01, 28.98],
  ['Jakarta, Indonesia', -6.21, 106.85],
  ['Jeddah, Saudi Arabia', 21.49, 39.19],
  ['Johannesburg, South Africa', -26.2, 28.05],
  ['Karachi, Pakistan', 24.86, 67.0],
  ['Kuala Lumpur, Malaysia', 3.14, 101.69],
  ['Lagos, Nigeria', 6.52, 3.38],
  ['London, United Kingdom', 51.51, -0.13],
  ['Los Angeles, United States', 34.05, -118.24],
  ['Madrid, Spain', 40.42, -3.7],
  ['Melbourne, Australia', -37.81, 144.96],
  ['Mexico City, Mexico', 19.43, -99.13],
  ['Miami, United States', 25.76, -80.19],
  ['Milan, Italy', 45.46, 9.19],
  ['Montreal, Canada', 45.5, -73.57],
  ['Mumbai, India', 19.08, 72.88],
  ['Nairobi, Kenya', -1.29, 36.82],
  ['New York, United States', 40.71, -74.01],
  ['Nuremberg, Germany', 49.45, 11.08],
  ['Osaka, Japan', 34.69, 135.5],
  ['Paris, France', 48.86, 2.35],
  ['Phoenix, United States', 33.45, -112.07],
  ['Riyadh, Saudi Arabia', 24.71, 46.68],
  ['San Francisco, United States', 37.77, -122.42],
  ['San Jose, United States', 37.34, -121.89],
  ['Santiago, Chile', -33.45, -70.67],
  ['Sao Paulo, Brazil', -23.55, -46.63],
  ['Seattle, United States', 47.61, -122.33],
  ['Seoul, South Korea', 37.57, 126.98],
  ['Singapore', 1.35, 103.82],
  ['Stockholm, Sweden', 59.33, 18.07],
  ['Sydney, Australia', -33.87, 151.21],
  ['Tel Aviv, Israel', 32.09, 34.78],
  ['Tokyo, Japan', 35.68, 139.69],
  ['Toronto, Canada', 43.65, -79.38],
  ['Warsaw, Poland', 52.23, 21.01],
  ['Zurich, Switzerland', 47.37, 8.54],
]

/** "latitude,longitude" for a known place, by its full name or its city alone. */
export function coordinatesFor(location: string): string | null {
  const wanted = location.trim().toLowerCase()
  if (!wanted) return null
  const match = KNOWN_PLACES.find(([name]) => {
    const lower = name.toLowerCase()
    return lower === wanted || lower.split(',')[0] === wanted
  })
  return match ? `${match[1]},${match[2]}` : null
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'Unknown'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`
}

/** Share in use, 0 to 100, or null when either number is missing. */
export function usedPercent(total: number | null | undefined, available: number | null | undefined) {
  if (!total || available === null || available === undefined) return null
  return Math.min(100, Math.max(0, Math.round(((total - available) / total) * 100)))
}

export function formatDelay(delayMs: number | null): string | null {
  if (delayMs === null) return null
  return delayMs < 10 ? `${Math.round(delayMs * 10) / 10} ms` : `${Math.round(delayMs)} ms`
}

export function formatAgo(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (!Number.isFinite(seconds)) return null
  if (seconds < 60) return 'less than a minute ago'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.round(hours / 24)
  return `${days} days ago`
}

export function minutesLeft(iso: string | null, now = Date.now()): number {
  if (!iso) return 0
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 60000))
}

export type ServerBadge = { label: string; tone: 'good' | 'waiting' | 'bad' }

/** One line that says what state a server is in, and what the person can expect. */
export function describeState(server: ClusterServer, now = Date.now()): ServerBadge & { detail: string | null } {
  switch (server.state) {
    case 'connected':
      return { label: 'Connected', tone: 'good', detail: null }
    case 'waiting':
      return {
        label: 'Waiting to join',
        tone: 'waiting',
        detail: `Its command works for ${minutesLeft(server.joinExpiresAt, now)} more minutes.`,
      }
    case 'token-expired':
      return {
        label: 'Never joined',
        tone: 'bad',
        detail: 'Its command ran out. Get a new one, or remove the server.',
      }
    default: {
      const seen = formatAgo(server.lastSeenAt, now)
      return {
        label: 'Out of contact',
        tone: 'bad',
        detail: seen
          ? `Last heard from ${seen}. It reconnects by itself when it can reach this server.`
          : 'It joined but has not been heard from since. It reconnects by itself when it can reach this server.',
      }
    }
  }
}

/** "Ubuntu 24.04 · ARM · 4 cores · 8 GB" from what the server measured. */
export function describeMachine(health: ServerHealth | null): string {
  if (!health) return ''
  const arch =
    health.arch === 'arm64' ? 'ARM' : health.arch === 'x64' ? 'Intel/AMD' : health.arch
  const parts = [
    health.os,
    arch,
    health.cpu.cores ? `${health.cpu.cores} core${health.cpu.cores === 1 ? '' : 's'}` : null,
    health.memory.total ? `${formatBytes(health.memory.total)} memory` : null,
  ]
  return parts.filter(Boolean).join(' · ')
}

/** A server on another version than the main one, in words, or null when they match. */
export function describeVersion(server: ClusterServer, mainVersion: string | null): string | null {
  const theirs = server.health?.version
  if (server.role === 'main' || !mainVersion || !theirs || theirs === mainVersion) return null
  if (server.update?.state === 'failed') {
    return `Runs version ${theirs} and could not move to ${mainVersion}: ${server.update.error ?? 'unknown reason'}`
  }
  return `Runs version ${theirs}, moving to ${mainVersion}`
}
