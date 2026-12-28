// Clearing a project's Cloudflare cache from the dashboard.
//
// The API token is one of the project's secrets: it is kept in Studio's own volume with the
// other integration keys (see secrets.ts), never in a table, an access token's reach or a
// database backup, and it is never sent to the browser or written to a log. Only Cloudflare's
// own API is ever asked, at a fixed address; the zone is a 32-character hex id, so nothing the
// person types can change the host or the path.

import { SettingsError } from '../project-settings'
import { type CloudflareSecrets, getIntegrationSecrets, setIntegrationSecrets } from './secrets'

const API = 'https://api.cloudflare.com/client/v4'
const ZONE = /^[0-9a-f]{32}$/

/** What the page may see: whether a token is saved and which zone, never the token itself. */
export type CloudflareConnection = {
  configured: boolean
  zone: string | null
  savedAt: string | null
  purgedAt: string | null
}

export function cloudflareConnection(ref: string): CloudflareConnection {
  const saved = getIntegrationSecrets(ref, 'cloudflare')
  return {
    configured: !!saved,
    zone: saved?.zone ?? null,
    savedAt: saved?.savedAt ?? null,
    purgedAt: saved?.purgedAt ?? null,
  }
}

type CloudflareReply = { success?: boolean; errors?: Array<{ message?: string }> }

/** One call to Cloudflare's own API. The token is a header and is never logged or returned. */
async function callCloudflare(
  token: string,
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown } = { method: 'GET' }
): Promise<CloudflareReply> {
  let response: Response
  try {
    response = await fetch(`${API}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(15000),
    })
  } catch {
    throw new SettingsError('Cloudflare could not be reached. Try again in a moment.', 502)
  }
  let reply: CloudflareReply = {}
  try {
    reply = (await response.json()) as CloudflareReply
  } catch {
    // keep the empty reply; the status still tells us whether it worked
  }
  if (response.status === 401 || response.status === 403) {
    throw new SettingsError(
      'Cloudflare refused the token. Give a token with the "Cache Purge" permission on this zone.',
      400
    )
  }
  if (!response.ok || reply.success === false) {
    const why = reply.errors?.map((error) => error.message).filter(Boolean)[0]
    throw new SettingsError(why ? `Cloudflare: ${why}` : 'Cloudflare refused the request.', 400)
  }
  return reply
}

/** Saves the token and zone after checking the token can reach the zone. */
export async function connectCloudflare(
  ref: string,
  input: { zone?: unknown; token?: unknown }
): Promise<CloudflareConnection> {
  const zone = typeof input.zone === 'string' ? input.zone.trim().toLowerCase() : ''
  const token = typeof input.token === 'string' ? input.token.trim() : ''
  if (!ZONE.test(zone)) {
    throw new SettingsError('The zone id should be the 32-character id from the zone\u2019s overview.')
  }
  if (token.length < 8) {
    throw new SettingsError('Enter a Cloudflare API token.')
  }
  // Checks the token reaches the zone, so a wrong one is caught now, not at the first purge.
  await callCloudflare(token, `/zones/${zone}`)
  const secrets: CloudflareSecrets = { zone, token, savedAt: new Date().toISOString() }
  setIntegrationSecrets(ref, 'cloudflare', secrets)
  return cloudflareConnection(ref)
}

export function removeCloudflare(ref: string): CloudflareConnection {
  setIntegrationSecrets(ref, 'cloudflare', undefined)
  return cloudflareConnection(ref)
}

/** Clears the whole cache of the saved zone. */
export async function purgeCloudflare(ref: string): Promise<CloudflareConnection> {
  const saved = getIntegrationSecrets(ref, 'cloudflare')
  if (!saved) {
    throw new SettingsError('Connect Cloudflare before clearing its cache.')
  }
  await callCloudflare(saved.token, `/zones/${saved.zone}/purge_cache`, {
    method: 'POST',
    body: { purge_everything: true },
  })
  setIntegrationSecrets(ref, 'cloudflare', { ...saved, purgedAt: new Date().toISOString() })
  return cloudflareConnection(ref)
}
