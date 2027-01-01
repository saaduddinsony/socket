import { ensureMetadataSchema } from './metadata'
import { executeQuery } from './query'
import { readServerLocation, UNKNOWN_REGION_CODE, type ServerLocation } from './server-location'
import { detectServerLocation, type DetectedLocation } from './server-location-detect'

/**
 * A server location set in the dashboard. It is kept in _socket_metadata.server_locations
 * and wins over SOCKET_SERVER_LOCATION and SOCKET_SERVER_COORDINATES, which stay as the
 * fallback for installs that set them. The row for this server has the id "main".
 */
export const MAIN_SERVER_ID = 'main'
const MAX_NAME_LENGTH = 80

export interface LocationInput {
  name: string
  latitude: number
  longitude: number
}

export type ResolvedServerLocation = ServerLocation & {
  /**
   * Where the answer came from. 'detected' is the hosting company's own region,
   * 'approximate' is the country worked out from the server's address. Both are found
   * without being told, and a place set by hand ('dashboard', 'environment') wins.
   */
  source: 'dashboard' | 'environment' | 'detected' | 'approximate' | 'none'
  /** For a found place, what it was found from, e.g. "Oracle Cloud ap-singapore-1". */
  detectedVia?: string
}

export interface ResolveOptions {
  /** The server's own public host name, for the address lookup. Leave out to skip detection. */
  hostname?: string
  detect?: (hostname: string) => Promise<DetectedLocation | null>
}

/** Checks what the dashboard sent. Returns the cleaned value, or a sentence saying what is wrong. */
export function parseLocationInput(body: unknown): LocationInput | string {
  const input = (body ?? {}) as Record<string, unknown>
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) return 'Give the location a name'
  if (name.length > MAX_NAME_LENGTH) return `Keep the name under ${MAX_NAME_LENGTH} characters`
  const latitude = typeof input.latitude === 'number' ? input.latitude : NaN
  const longitude = typeof input.longitude === 'number' ? input.longitude : NaN
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)
    return 'Latitude must be a number between -90 and 90'
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
    return 'Longitude must be a number between -180 and 180'
  return {
    name,
    latitude: Math.round(latitude * 10000) / 10000,
    longitude: Math.round(longitude * 10000) / 10000,
  }
}

/** The same shape the environment settings give, from a stored place. */
export function locationFromInput(input: LocationInput): ServerLocation {
  const [first, ...rest] = input.name.split(',').map((part) => part.trim())
  return {
    configured: true,
    region: input.name,
    regionCode: UNKNOWN_REGION_CODE,
    city: first || null,
    country: rest.length > 0 ? rest[rest.length - 1] || null : null,
    coordinates: [input.longitude, input.latitude],
  }
}

export async function getStoredServerLocation(
  serverId: string = MAIN_SERVER_ID
): Promise<LocationInput | null> {
  await ensureMetadataSchema()
  // Socket's own metadata schema (_socket_metadata) is closed to the read-only group, so this fixed
  // internal read runs on the ordinary connection. Its result (a server's name and coordinates) holds
  // no secret.
  const { data } = await executeQuery<{ name: string; latitude: number; longitude: number }>({
    query: `SELECT name, latitude, longitude FROM _socket_metadata.server_locations WHERE server_id = $1 LIMIT 1`,
    parameters: [serverId],
  })
  const row = data?.[0]
  if (!row) return null
  const parsed = parseLocationInput({
    name: row.name,
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
  })
  return typeof parsed === 'string' ? null : parsed
}

export async function saveServerLocation(
  input: LocationInput,
  serverId: string = MAIN_SERVER_ID
): Promise<void> {
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `
      INSERT INTO _socket_metadata.server_locations (server_id, name, latitude, longitude, updated_at)
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (server_id) DO UPDATE
      SET name = EXCLUDED.name, latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, updated_at = NOW()
    `,
    parameters: [serverId, input.name, input.latitude, input.longitude],
  })
  if (error) throw error
}

export async function clearServerLocation(serverId: string = MAIN_SERVER_ID): Promise<void> {
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.server_locations WHERE server_id = $1`,
    parameters: [serverId],
  })
  if (error) throw error
}

/**
 * Where this server is: what was set in the dashboard, else the environment settings,
 * else nothing. A database that cannot be asked is not a reason to lose the page, so
 * the environment answer is used then.
 */
export async function resolveServerLocation(
  env: Record<string, string | undefined> = process.env,
  { hostname, detect = detectServerLocation }: ResolveOptions = {}
): Promise<ResolvedServerLocation> {
  try {
    const stored = await getStoredServerLocation()
    if (stored) return { ...locationFromInput(stored), source: 'dashboard' }
  } catch {
    // fall through to the environment
  }
  const fromEnvironment = readServerLocation(env)
  if (fromEnvironment.configured || fromEnvironment.coordinates) {
    return { ...fromEnvironment, source: 'environment' }
  }
  if (hostname !== undefined && !/^(off|false|0|no)$/i.test((env.SOCKET_SERVER_LOCATION_DETECT ?? '').trim())) {
    const found = await detect(hostname).catch(() => null)
    if (found) {
      const [first, ...rest] = found.name.split(',').map((part) => part.trim())
      return {
        configured: true,
        region: found.name,
        regionCode: UNKNOWN_REGION_CODE,
        city: found.accuracy === 'region' ? first || null : null,
        country: found.accuracy === 'country' ? found.name : rest[rest.length - 1] || null,
        coordinates:
          found.latitude !== null && found.longitude !== null
            ? [found.longitude, found.latitude]
            : null,
        source: found.accuracy === 'region' ? 'detected' : 'approximate',
        detectedVia: found.via,
      }
    }
  }
  return { ...fromEnvironment, source: 'none' }
}
