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
  /** Where to read the address when the provider keeps it out of the ID token (Okta and others). */
  userinfoEndpoint?: string
  orgClaim?: OrgClaim
}

const trimSlash = (value: string) => value.replace(/\/+$/, '')

/**
 * A company that runs its own provider (for example Keycloak) may put it on a private name
 * inside the network. The server's owner names that one exact host in an environment variable;
 * it is never a dashboard setting, and with it unset the guard refuses private names as before.
 */
export function allowedProviderHost(): string | undefined {
  const host = process.env.SOCKET_COMPANY_SIGN_IN_ALLOWED_HOST?.trim().toLowerCase()
  return host || undefined
}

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

function endpoint(config: Record<string, unknown>, key: string, allowHost?: string): string {
  const value = config[key]
  if (typeof value !== 'string') {
    throw new SettingsError(`The provider's configuration has no ${key}.`)
  }
  // Each endpoint must itself be a public https address (or the owner's one named host)
  return checkPublicHttpsUrl(value, allowHost).toString()
}

export async function discover(
  issuer: string,
  options: PublicJsonOptions = {}
): Promise<Discovered> {
  // The owner's one named host, applied to the issuer, the discovery document and every endpoint.
  const allowHost = options.allowHost ?? allowedProviderHost()
  // The owner may paste either the issuer or the full discovery URL; accept both by dropping a
  // trailing well-known path before the issuer is checked and the document asked for.
  const issuerText = issuer.trim().replace(/\/\.well-known\/openid-configuration\/?$/, '')
  let issuerUrl: URL
  try {
    issuerUrl = checkPublicHttpsUrl(issuerText, allowHost)
  } catch {
    throw new SettingsError('The issuer must be a full https address, like https://accounts.google.com.')
  }
  const asked = trimSlash(issuerUrl.toString())
  const wellKnown = `${asked}/.well-known/openid-configuration`

  let config: Record<string, unknown>
  try {
    config = (await fetchPublicJson(wellKnown, {
      maxBytes: 128 * 1024,
      ...options,
      allowHost,
    })) as Record<string, unknown>
  } catch {
    throw new SettingsError('The provider could not be reached at that issuer. Check the address.', 502)
  }

  // OIDC requires the issuer the provider names to be exactly the one that was asked.
  if (typeof config.issuer !== 'string' || trimSlash(config.issuer) !== asked) {
    throw new SettingsError('The provider named a different issuer than the one given.')
  }

  return {
    // Keep the issuer exactly as the provider publishes it, because the token's `iss` must equal it
    // byte for byte (OIDC). Some providers (Auth0) publish it with a trailing slash; trimming it here
    // would make every `iss` check fail. Only the well-known URL above is built without the slash.
    issuer: config.issuer,
    authorizationEndpoint: endpoint(config, 'authorization_endpoint', allowHost),
    tokenEndpoint: endpoint(config, 'token_endpoint', allowHost),
    jwksUri: endpoint(config, 'jwks_uri', allowHost),
    userinfoEndpoint:
      typeof config.userinfo_endpoint === 'string'
        ? checkPublicHttpsUrl(config.userinfo_endpoint, allowHost).toString()
        : undefined,
    orgClaim: orgClaimFor(issuerUrl),
  }
}
