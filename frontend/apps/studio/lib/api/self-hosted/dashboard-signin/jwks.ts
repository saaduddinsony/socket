// Fetching a company provider's signing keys (its JWKS).
//
// The keys are read over the same guard as discovery: a public https address (or the one host
// the server's owner named), resolved to a public address and pinned. They are cached for a
// short while so a burst of sign-ins does not hammer the provider, and the cache can be passed
// by to fetch fresh keys when a token names a key id the cache does not hold (keys do rotate).

import { fetchPublicJson } from '../oauth/safe-fetch'
import { SettingsError } from '../project-settings'
import { allowedProviderHost } from './discovery'
import type { Jwk } from './verify'

const TTL_MS = 5 * 60 * 1000
const cache = new Map<string, { at: number; keys: Jwk[] }>()

function parseKeys(value: unknown): Jwk[] {
  const keys = (value as { keys?: unknown })?.keys
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new SettingsError("The provider's key set is empty or malformed.", 502)
  }
  return keys.filter((key): key is Jwk => !!key && typeof key === 'object')
}

/**
 * The provider's keys. Served from the short cache unless `fresh` is set, which is used when a
 * token names a key id that the cached set does not hold.
 */
export async function providerJwks(
  jwksUri: string,
  { fresh = false }: { fresh?: boolean } = {}
): Promise<Jwk[]> {
  const hit = cache.get(jwksUri)
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.keys

  let answer: unknown
  try {
    answer = await fetchPublicJson(jwksUri, {
      maxBytes: 64 * 1024,
      allowHost: allowedProviderHost(),
    })
  } catch {
    throw new SettingsError("The provider's keys could not be fetched.", 502)
  }
  const keys = parseKeys(answer)
  cache.set(jwksUri, { at: Date.now(), keys })
  return keys
}

/** For tests: empties the key cache. */
export function clearJwksCache(): void {
  cache.clear()
}
