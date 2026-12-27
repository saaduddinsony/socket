import { currentStack, stackEnv } from './project-stack'
import { executeQuery } from './query'
import { keyList } from './signing/state'
import { readSigning } from './signing/store'
import { THIRD_PARTY_AUTH_SETUP } from './third-party-auth.sql'

/**
 * Third-party auth: a project accepts the sign-in tokens of another provider (Clerk,
 * Firebase, Auth0, Amazon Cognito, WorkOS or any OpenID Connect issuer) on its data API.
 *
 * The provider's public keys are kept in the project's own database and handed to the
 * data API next to the project's own secret. A function that runs before every request
 * accepts such a token only from a listed issuer, and always as a signed-in user. See
 * third-party-auth.sql.ts.
 *
 * Storage and Realtime check tokens by themselves and do not accept these yet.
 */
export type ThirdPartyIssuer = {
  id: string
  type: string
  oidc_issuer_url: string
  jwks_url: string
  resolved_jwks: { keys: PublicKey[] }
  resolved_at: string
  inserted_at: string
  updated_at: string
}

type PublicKey = Record<string, string>

/** A problem with the request that its sender can solve. The message is shown as is. */
export class ThirdPartyAuthError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_ANSWER_LENGTH = 256 * 1024
const MAX_KEYS = 20
const MAX_ISSUERS = 10
/** Providers change their keys; Firebase does every few days and announces them hours ahead. */
const REFRESH_AFTER_MS = 60 * 60 * 1000

/** The public parts of a signing key. Anything else a provider sends is left out. */
const PUBLIC_MEMBERS: Record<string, string[]> = {
  RSA: ['n', 'e'],
  EC: ['crv', 'x', 'y'],
  OKP: ['crv', 'x'],
}

const COLUMNS = `id, type, issuer as oidc_issuer_url, jwks_url, jwks as resolved_jwks,
  resolved_at, inserted_at, updated_at`

/** Hands the keys of every provider to the data API, next to the project's own secret. */
async function apply() {
  const signing = readSigning(currentStack().ref)
  if (!signing) return run(`select _socket_auth.apply($1)`, [stackEnv().AUTH_JWT_SECRET ?? ''])
  // A database that has the providers from before may not have this function yet
  await run(THIRD_PARTY_AUTH_SETUP)
  return run(`select _socket_auth.apply_keys($1::jsonb)`, [JSON.stringify(keyList(signing))])
}

/** After the project's own signing keys changed. Does nothing for a project without providers. */
export async function applyOwnKeys(): Promise<void> {
  if ((await listThirdPartyIssuers()).length > 0) await apply()
}

const trimSlash = (value: string) => value.replace(/\/+$/, '')

function parseAddress(value: unknown, what: string): URL {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ThirdPartyAuthError(`Enter ${what}`)
  }
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new ThirdPartyAuthError(`${value} is not an address. It must start with https://`)
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new ThirdPartyAuthError(
      `${what[0].toUpperCase()}${what.slice(1)} must start with https://`
    )
  }
  if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost')) {
    throw new ThirdPartyAuthError('The provider must be reachable from the internet')
  }
  return url
}

async function fetchJson(url: string, what: string): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    })
  } catch {
    throw new ThirdPartyAuthError(
      `Could not reach ${url} to read ${what}. Check the address, and that this server can reach the internet.`,
      502
    )
  }
  if (!response.ok) {
    throw new ThirdPartyAuthError(
      `${url} answered ${response.status} instead of ${what}. Check the address.`,
      502
    )
  }
  const text = await response.text()
  if (text.length > MAX_ANSWER_LENGTH) {
    throw new ThirdPartyAuthError(`${url} sent far more than ${what}`, 502)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ThirdPartyAuthError(`${url} did not answer with ${what}`, 502)
  }
}

/** Keeps the signing keys of a key set, reduced to their public parts. */
export function publicSigningKeys(jwks: unknown): PublicKey[] {
  const keys = (jwks as { keys?: unknown })?.keys
  if (!Array.isArray(keys)) return []
  const result: PublicKey[] = []
  for (const key of keys) {
    const members = PUBLIC_MEMBERS[key?.kty]
    if (!members || (key.use !== undefined && key.use !== 'sig')) continue
    if (members.some((member) => typeof key[member] !== 'string' || !key[member])) continue
    const kept: PublicKey = { kty: key.kty }
    for (const member of [...members, 'kid', 'alg']) {
      if (typeof key[member] === 'string') kept[member] = key[member]
    }
    // A symmetric algorithm on a public key would let its holder sign tokens
    if (kept.alg?.startsWith('HS')) continue
    kept.use = 'sig'
    result.push(kept)
  }
  return result.slice(0, MAX_KEYS)
}

async function fetchKeys(jwksUrl: string): Promise<PublicKey[]> {
  const keys = publicSigningKeys(await fetchJson(jwksUrl, 'the signing keys'))
  if (keys.length === 0) {
    throw new ThirdPartyAuthError(`${jwksUrl} lists no public signing key that can be used`, 502)
  }
  return keys
}

/** Which provider an issuer belongs to. The dashboard shows its name and icon. */
export function issuerType(issuer: string): string {
  const host = new URL(issuer).hostname
  if (issuer.startsWith('https://securetoken.google.com/')) return 'firebase'
  if (host.endsWith('.amazonaws.com')) return 'awsCognito'
  if (host.endsWith('.auth0.com')) return 'auth0'
  if (host.endsWith('.clerk.accounts.dev') || host.startsWith('clerk.')) return 'clerk'
  if (host.endsWith('.workos.com') || host.endsWith('.authkit.app')) return 'workos'
  return 'custom'
}

/** Reads what the provider publishes about itself: its exact issuer name and where its keys are. */
async function discover(issuerUrl: URL): Promise<{ issuer: string; jwksUrl: string }> {
  const base = trimSlash(issuerUrl.toString())
  const document = (await fetchJson(
    `${base}/.well-known/openid-configuration`,
    "the provider's description"
  )) as { issuer?: unknown; jwks_uri?: unknown }
  if (typeof document?.issuer !== 'string' || trimSlash(document.issuer) !== base) {
    throw new ThirdPartyAuthError(
      `The provider at ${base} describes itself under another name, so its tokens would not match. Check the address.`
    )
  }
  const jwksUrl = parseAddress(document.jwks_uri, "the address of the provider's keys")
  // Tokens carry the name exactly as the provider writes it, with or without a final slash
  return { issuer: document.issuer, jwksUrl: jwksUrl.toString() }
}

async function run<T>(query: string, parameters?: unknown[]): Promise<T[]> {
  const { data, error } = await executeQuery<T>({ query, parameters })
  if (error) throw error
  return data ?? []
}

async function isInstalled() {
  const [row] = await run<{ installed: boolean }>(
    `select to_regclass('_socket_auth.third_party_issuers') is not null as installed`
  )
  return !!row?.installed
}

export async function listThirdPartyIssuers(): Promise<ThirdPartyIssuer[]> {
  if (!(await isInstalled())) return []
  return run<ThirdPartyIssuer>(
    `select ${COLUMNS} from _socket_auth.third_party_issuers order by inserted_at`
  )
}

export async function createThirdPartyIssuer(body: {
  oidc_issuer_url?: unknown
  jwks_url?: unknown
  custom_jwks?: unknown
}): Promise<ThirdPartyIssuer> {
  if (body.custom_jwks || (body.jwks_url && !body.oidc_issuer_url)) {
    throw new ThirdPartyAuthError(
      'Add a provider by its issuer address. Socket reads the keys from the provider, so they stay current when the provider changes them.'
    )
  }
  const { issuer, jwksUrl } = await discover(
    parseAddress(body.oidc_issuer_url, "the provider's issuer address")
  )
  const keys = await fetchKeys(jwksUrl)

  await run(THIRD_PARTY_AUTH_SETUP)
  const existing = await run<{ issuer: string }>(
    `select issuer from _socket_auth.third_party_issuers`
  )
  if (existing.some((row) => trimSlash(row.issuer) === trimSlash(issuer))) {
    throw new ThirdPartyAuthError('This provider is already added', 409)
  }
  if (existing.length >= MAX_ISSUERS) {
    throw new ThirdPartyAuthError(`A project accepts at most ${MAX_ISSUERS} providers`, 409)
  }

  const [created] = await run<ThirdPartyIssuer>(
    `insert into _socket_auth.third_party_issuers (type, issuer, jwks_url, jwks)
     values ($1, $2, $3, $4::jsonb) returning ${COLUMNS}`,
    [issuerType(issuer), issuer, jwksUrl, JSON.stringify({ keys })]
  )
  try {
    await apply()
  } catch (error) {
    // Without its keys in the data API the provider would be listed and not work
    await run(`delete from _socket_auth.third_party_issuers where id = $1`, [created.id])
    throw error
  }
  return created
}

export async function deleteThirdPartyIssuer(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !UUID.test(id)) {
    throw new ThirdPartyAuthError('That is not the id of a provider')
  }
  if (!(await isInstalled())) throw new ThirdPartyAuthError('This provider does not exist', 404)
  const removed = await run(
    `delete from _socket_auth.third_party_issuers where id = $1 returning id`,
    [id]
  )
  if (removed.length === 0) throw new ThirdPartyAuthError('This provider does not exist', 404)
  await apply()
}

/**
 * Reads the keys of every provider again and makes sure the data API has them. Also
 * repairs a database that was restored from a backup, which keeps the list of providers
 * and loses the setting that hands their keys to the data API.
 */
export async function refreshThirdPartyKeys(now = Date.now()): Promise<void> {
  const issuers = await listThirdPartyIssuers()
  if (issuers.length === 0) return
  for (const issuer of issuers) {
    if (now - new Date(issuer.resolved_at).getTime() < REFRESH_AFTER_MS) continue
    try {
      const keys = await fetchKeys(issuer.jwks_url)
      await run(
        `update _socket_auth.third_party_issuers
         set jwks = $2::jsonb, resolved_at = now(),
             updated_at = case when jwks = $2::jsonb then updated_at else now() end
         where id = $1`,
        [issuer.id, JSON.stringify({ keys })]
      )
    } catch (error) {
      // The keys from last time stay in use
      console.error(`Could not refresh the keys of ${issuer.oidc_issuer_url}:`, error)
    }
  }
  await apply()
}
