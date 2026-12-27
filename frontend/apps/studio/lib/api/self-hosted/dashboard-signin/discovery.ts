// OpenID Connect discovery for company sign-in, through the same guard as everything else that
// reaches out: only a public https address, resolved to public addresses and pinned, with one
// deadline and a size cap. The issuer the provider returns must match the one that was asked,
// so a provider cannot point the server at someone else's endpoints.

import { checkPublicHttpsUrl, fetchPublicJson, type PublicJsonOptions } from '../oauth/safe-fetch'
import { SettingsError } from '../project-settings'
import type { OrgClaim } from './store'

export type Discovered = {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksUri: string
  orgClaim?: OrgClaim
}

const trimSlash = (value: string) => value.replace(/\/+$/, '')

/**
 * A provider anyone can sign up at: a domain rule for it must also name the organization, so
 * that "anyone at acme.com" cannot be claimed by a stranger who signed up at the same provider.
 * A provider with an org of its own in the issuer (an Okta org, an Auth0 tenant, one Microsoft
 * tenant, a self-hosted server) needs none, so this returns undefined for those.
 */
export function orgClaimFor(issuerUrl: URL): OrgClaim | undefined {
  const host = issuerUrl.hostname.toLowerCase()
  if (host === 'accounts.google.com') return 'hd'
  if (host === 'login.microsoftonline.com') {
    const tenant = issuerUrl.pathname.split('/').filter(Boolean)[0]?.toLowerCase()
    if (tenant === 'common' || tenant === 'organizations' || tenant === 'consumers') return 'tid'
  }
  return undefined
}

function endpoint(config: Record<string, unknown>, key: string): string {
  const value = config[key]
  if (typeof value !== 'string') {
    throw new SettingsError(`The provider's configuration has no ${key}.`)
  }
  // Each endpoint must itself be a public https address
  return checkPublicHttpsUrl(value).toString()
}

export async function discover(
  issuer: string,
  options: PublicJsonOptions = {}
): Promise<Discovered> {
  let issuerUrl: URL
  try {
    issuerUrl = checkPublicHttpsUrl(issuer)
  } catch {
    throw new SettingsError('The issuer must be a full https address, like https://accounts.google.com.')
  }
  const asked = trimSlash(issuerUrl.toString())
  const wellKnown = `${asked}/.well-known/openid-configuration`

  let config: Record<string, unknown>
  try {
    config = (await fetchPublicJson(wellKnown, { maxBytes: 128 * 1024, ...options })) as Record<
      string,
      unknown
    >
  } catch {
    throw new SettingsError('The provider could not be reached at that issuer. Check the address.', 502)
  }

  // OIDC requires the issuer the provider names to be exactly the one that was asked.
  if (typeof config.issuer !== 'string' || trimSlash(config.issuer) !== asked) {
    throw new SettingsError('The provider named a different issuer than the one given.')
  }

  return {
    issuer: asked,
    authorizationEndpoint: endpoint(config, 'authorization_endpoint'),
    tokenEndpoint: endpoint(config, 'token_endpoint'),
    jwksUri: endpoint(config, 'jwks_uri'),
    orgClaim: orgClaimFor(issuerUrl),
  }
}
