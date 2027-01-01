// Tying the company sign-in together: the authorize request that starts it, the token exchange
// that follows the code back, and the rule that turns a verified email into a dashboard role.
//
// The signature, issuer, audience and nonce of the ID token are checked in verify.ts; the one
// thing decided here is whether the address may have the role a domain rule grants. For a
// provider anyone can sign up at (Google, Microsoft across tenants), the email domain alone is
// not proof the address belongs to the company, so the rule must also name the organization and
// the provider's own organization claim (Google's hd, Microsoft's tid) must match it exactly.
// Without that, a stranger who signed up at the same provider with a look-alike address could
// claim a role. A provider with an organization of its own in the issuer (an Okta org, an Auth0
// tenant, a single Microsoft tenant, a self-hosted Keycloak) is already that boundary, so the
// email domain is enough there.

import { fetchPublicJson, fetchPublicJsonPost } from '../oauth/safe-fetch'
import { ROLE, type Role } from '../team/roles'
import { allowedProviderHost } from './discovery'
import type { DomainRule, Provider } from './store'
import type { IdTokenClaims } from './verify'

export const CALLBACK_PATH = '/api/self-hosted/company-sign-in/callback'
/** The cookie that carries one sign-in's state between the start and the callback. */
export const REQUEST_COOKIE = 'socket_company_sign_in'
/** Scoped to the company-sign-in paths and lax, so it survives the redirect back from the provider. */
const REQUEST_COOKIE_PATH = '/api/self-hosted/company-sign-in'

/** The Set-Cookie line that stores the signed request state (10 minutes). */
export function requestCookie(value: string, secure: boolean): string {
  return [
    `${REQUEST_COOKIE}=${value}`,
    `Path=${REQUEST_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=600',
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

/** The Set-Cookie line that clears the request state, used once the callback has read it. */
export function clearRequestCookie(secure: boolean): string {
  return [
    `${REQUEST_COOKIE}=`,
    `Path=${REQUEST_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

/** The scopes asked for: an ID token, the address, and the name to show. */
const SCOPE = 'openid email profile'

export class CompanySignInError extends Error {}

const ROLE_OF: Record<DomainRule['role'], Role> = {
  read_only: ROLE.READ_ONLY,
  developer: ROLE.DEVELOPER,
}

/** The address of this server's callback, where the provider sends the browser back. */
export function callbackUrl(origin: string): string {
  return `${origin.replace(/\/+$/, '')}${CALLBACK_PATH}`
}

/** The authorize request that starts a sign-in, with PKCE, state and nonce. */
export function buildAuthorizeUrl(
  provider: Provider,
  params: { redirectUri: string; state: string; nonce: string; challenge: string }
): string {
  const url = new URL(provider.authorizationEndpoint)
  const query = url.searchParams
  query.set('response_type', 'code')
  query.set('client_id', provider.clientId)
  query.set('redirect_uri', params.redirectUri)
  query.set('scope', SCOPE)
  query.set('state', params.state)
  query.set('nonce', params.nonce)
  query.set('code_challenge', params.challenge)
  query.set('code_challenge_method', 'S256')
  return url.toString()
}

/** What the token exchange gives back: the ID token, and the access token when the provider sent one. */
export type TokenResponse = { idToken: string; accessToken?: string }

/**
 * Exchanges the code for the provider's tokens and returns the ID token (and the access token, when
 * the provider sent one, so the address can be read from userinfo if the ID token left it out),
 * through the same guard as every other outbound call. The client authenticates with HTTP Basic, as
 * providers expect; nothing read here is logged.
 */
export async function exchangeCode(
  provider: Provider,
  params: { code: string; verifier: string; redirectUri: string }
): Promise<TokenResponse> {
  const basic = Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString('base64')
  let answer: unknown
  try {
    answer = await fetchPublicJsonPost(
      provider.tokenEndpoint,
      {
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: params.redirectUri,
        code_verifier: params.verifier,
      },
      {
        maxBytes: 64 * 1024,
        allowHost: allowedProviderHost(),
        headers: { authorization: `Basic ${basic}` },
      }
    )
  } catch {
    throw new CompanySignInError('The provider did not answer the token request.')
  }
  const idToken = (answer as { id_token?: unknown })?.id_token
  if (typeof idToken !== 'string' || !idToken) {
    throw new CompanySignInError('The provider returned no ID token.')
  }
  const accessToken = (answer as { access_token?: unknown })?.access_token
  return { idToken, accessToken: typeof accessToken === 'string' ? accessToken : undefined }
}

/** The one field userinfo is read for, with the subject that must match the ID token's. */
export type UserInfo = { sub: string; email?: string; emailVerified: boolean }

/**
 * Reads the provider's userinfo endpoint with the access token, for when the ID token carried no
 * address (Okta and others leave it out when an access token is issued). The answer is trusted only
 * for the person the ID token already named: its `sub` must match, and the address counts as
 * verified only when userinfo says so itself. Goes through the same address guard as every other
 * outbound call; nothing read here is logged.
 */
export async function fetchUserInfo(
  provider: Pick<Provider, 'userinfoEndpoint'>,
  accessToken: string
): Promise<UserInfo | null> {
  if (!provider.userinfoEndpoint) return null
  let answer: unknown
  try {
    answer = await fetchPublicJson(provider.userinfoEndpoint, {
      maxBytes: 64 * 1024,
      allowHost: allowedProviderHost(),
      headers: { authorization: `Bearer ${accessToken}` },
    })
  } catch {
    throw new CompanySignInError('The provider did not answer the userinfo request.')
  }
  const claims = (answer ?? {}) as Record<string, unknown>
  if (typeof claims.sub !== 'string' || !claims.sub) return null
  return {
    sub: claims.sub,
    email: typeof claims.email === 'string' ? claims.email.toLowerCase() : undefined,
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
  }
}

/**
 * The claims to resolve a role from, after reading userinfo where the ID token left the address out.
 * Userinfo is consulted only when the ID token has no email and the provider published a userinfo
 * endpoint; its answer is accepted only when its `sub` matches the ID token's, and the address is
 * then as verified as userinfo itself marks it.
 */
export async function claimsWithAddress(
  idClaims: IdTokenClaims,
  provider: Pick<Provider, 'userinfoEndpoint'>,
  accessToken: string | undefined
): Promise<IdTokenClaims> {
  if (idClaims.email || !provider.userinfoEndpoint || !accessToken) return idClaims
  const info = await fetchUserInfo(provider, accessToken)
  if (!info || info.sub !== idClaims.sub || !info.email) return idClaims
  return { ...idClaims, email: info.email, emailVerified: info.emailVerified }
}

const orgMatches = (claimValue: string | undefined, ruleOrg: string) =>
  typeof claimValue === 'string' && claimValue.toLowerCase() === ruleOrg.toLowerCase()

/**
 * The dashboard role a verified ID token's claims earn, or throws when the address earns none.
 * The address must be present and marked verified by the provider; its domain must have a rule;
 * and when the provider is one anyone can sign up at, the provider's organization claim must
 * match the organization the rule names.
 */
export function resolveRoleForEmail(
  claims: IdTokenClaims,
  config: { provider: Pick<Provider, 'orgClaim'>; domainRules: DomainRule[] }
): { email: string; role: Role } {
  const email = claims.email
  if (!email) throw new CompanySignInError('The provider sent no email address.')
  if (!claims.emailVerified) {
    throw new CompanySignInError('The provider has not verified this email address.')
  }
  const at = email.lastIndexOf('@')
  const domain = at >= 0 ? email.slice(at + 1).toLowerCase() : ''
  if (!domain) throw new CompanySignInError('The email address has no domain.')

  const rule = config.domainRules.find((candidate) => candidate.domain === domain)
  if (!rule) throw new CompanySignInError('No company sign-in rule grants this address a role.')

  const orgClaim = config.provider.orgClaim
  if (orgClaim) {
    // A provider anyone can sign up at: the rule must name the organization, and the provider's
    // own claim for it must match. The rule always carries org here (config enforces it), but a
    // missing claim on the token must still be refused.
    if (!rule.org || !orgMatches(claims[orgClaim], rule.org)) {
      throw new CompanySignInError('This address is not in the organization the rule requires.')
    }
  }

  return { email: email.toLowerCase(), role: ROLE_OF[rule.role] }
}
