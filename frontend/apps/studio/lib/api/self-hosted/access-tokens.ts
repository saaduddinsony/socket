// Access tokens for the Supabase CLI, the management API and AI tools over MCP.
//
// A token says which projects it may reach and what it may do there. Only its SHA-256 hash is
// stored: the token itself is shown once, when it is created, and deleting its row revokes it.
//
// New tokens look like `sbp_<40 hex>`, the only shape the Supabase CLI accepts. Tokens made
// before this file existed look like `skt_<64 hex>`, carry no list of permissions, and keep
// the full access they were created with.

import crypto from 'node:crypto'

import { ensureMetadataSchema } from './metadata'
import { runWithDefaultStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import { recordIsGenuine, signRecord, timeField } from './server-keys'
import { SERVER_LOGIN_ID } from './team/roles'

// Socket's own tables live in the default database, whatever project a request is about
function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

/**
 * What a token may do. The names follow Supabase's scoped tokens, so its documentation and
 * the CLI's "permission needed" hints read the same on Socket.
 */
export const ACCESS_TOKEN_PERMISSIONS = [
  // See the project: name, status, addresses, the publishable (anon) key
  'projects_read',
  // Read the schema and the data: generated types, read-only SQL, migration history, MCP
  'database_read',
  // Change the schema and the data: SQL, migrations, a login for `supabase db push`
  'database_write',
  // Read the service role key, which passes every row level security policy
  'api_keys_read',
  // Create, rename and delete projects
  'projects_write',
  // Read and change the settings of Auth, the Data API and storage
  'settings_write',
  // Create, rename and delete API keys, and turn a project's first keys on or off
  'api_keys_write',
] as const

export type AccessTokenPermission = (typeof ACCESS_TOKEN_PERMISSIONS)[number]

/**
 * What the dashboard offers when a token is created. Read only is the default.
 *
 * `manage` is for tools that set a server up, such as Terraform. It runs no SQL. The three
 * others are what they were before it existed, so no token made earlier gained anything.
 */
export const ACCESS_TOKEN_LEVELS = {
  read: ['projects_read', 'database_read'],
  write: ['projects_read', 'database_read', 'database_write'],
  full: ['projects_read', 'database_read', 'database_write', 'api_keys_read'],
  manage: ['projects_read', 'api_keys_read', 'projects_write', 'settings_write', 'api_keys_write'],
} as const satisfies Record<string, readonly AccessTokenPermission[]>

export type AccessTokenLevel = keyof typeof ACCESS_TOKEN_LEVELS

export const isAccessTokenLevel = (value: unknown): value is AccessTokenLevel =>
  typeof value === 'string' && Object.hasOwn(ACCESS_TOKEN_LEVELS, value)

export const isAccessTokenPermission = (value: unknown): value is AccessTokenPermission =>
  typeof value === 'string' && (ACCESS_TOKEN_PERMISSIONS as readonly string[]).includes(value)

/** The level a list of permissions amounts to, for showing it in one word. */
export function levelOfPermissions(
  permissions: readonly string[] | null | undefined
): AccessTokenLevel {
  if (!permissions) return 'full'
  if (ACCESS_TOKEN_LEVELS.manage.some((name) => /_write$/.test(name) && permissions.includes(name)))
    return 'manage'
  if (permissions.includes('api_keys_read')) return 'full'
  if (permissions.includes('database_write')) return 'write'
  return 'read'
}

/** What a request that showed a valid token is allowed. */
export type AccessTokenGrant = {
  id: number
  name: string
  /** null: every project, including ones created later */
  projectRefs: string[] | null
  permissions: AccessTokenPermission[]
}

export type AccessTokenRow = {
  id: number
  name: string
  token_alias: string
  created_at: string
  last_used_at?: string | null
  expires_at?: string | null
  scope?: string | null
  project_refs?: string[] | null
  permissions?: string[] | null
}

const NEW_TOKEN = /^sbp_[a-f0-9]{40}$/
const OLD_TOKEN = /^skt_[a-f0-9]{64}$/

/** Whether a string has the shape of a token at all. Anything else is not worth a query. */
export const looksLikeAccessToken = (token: string) =>
  NEW_TOKEN.test(token) || OLD_TOKEN.test(token)

export const hashAccessToken = (token: string) =>
  crypto.createHash('sha256').update(token).digest('hex')

export function generateAccessToken() {
  const token = `sbp_${crypto.randomBytes(20).toString('hex')}`
  return { token, alias: `${token.slice(0, 8)}...${token.slice(-4)}`, hash: hashAccessToken(token) }
}

export class InvalidAccessTokenRequestError extends Error {}

const PROJECT_REF = /^[a-z0-9][a-z0-9_-]{0,62}$/

type SignedToken = {
  token_hash: string
  scope?: string | null
  project_refs?: string[] | null
  permissions?: string[] | null
  expires_at?: string | null
}

/** Everything that decides what a token may do. A row that says something else is no token. */
const signedFields = (row: SignedToken) => [
  row.token_hash,
  row.scope ?? null,
  row.project_refs ?? null,
  row.permissions ?? null,
  timeField(row.expires_at),
]
export const signAccessToken = (row: SignedToken) => signRecord('access-token', signedFields(row))

/** The maker of a token: the login id, and the address that login had when the token was made. */
export type TokenMaker = { id: string; email: string }

/**
 * A second signature, separate from the one that authenticates the token, attesting who made it. It
 * covers the token's own id and its rights as well as the maker, so a maker line cannot be lifted
 * from one token onto another. It is kept apart from the token's own signature so that adding it
 * leaves every existing token — and a stepped-back Socket that checks only that first signature —
 * working unchanged.
 */
const makerSignedFields = (
  row: { id: number | string } & SignedToken,
  createdBy: string,
  createdByEmail: string | null
) => [String(row.id), ...signedFields(row), createdBy, createdByEmail ?? null]
export const signTokenMaker = (
  row: { id: number | string } & SignedToken,
  createdBy: string,
  createdByEmail: string | null
) => signRecord('access-token-maker', makerSignedFields(row, createdBy, createdByEmail))

/** What a token's stored maker amounts to, for the list and the revoke dialog. */
export type TokenMakerState =
  | { state: 'known'; id: string; email: string | null; sharedLogin: boolean }
  | { state: 'unknown' }
  | { state: 'changed' }

type MakerRow = {
  id: number | string
  created_by?: string | null
  created_by_email?: string | null
  maker_signature?: string | null
} & SignedToken

/**
 * Reads who made a token from its signed maker line. `unknown` when nothing was recorded (a token
 * from before this existed); `changed` when a maker is stored but its signature does not match the
 * token's id and rights, which means the row was altered in the database. Neither is blamed on a
 * person, but both are shown.
 */
export function tokenMakerOf(row: MakerRow): TokenMakerState {
  if (!row.created_by && !row.maker_signature) return { state: 'unknown' }
  if (
    row.created_by &&
    recordIsGenuine(
      row.maker_signature ?? null,
      'access-token-maker',
      makerSignedFields(row, row.created_by, row.created_by_email ?? null)
    )
  ) {
    return {
      state: 'known',
      id: row.created_by,
      email: row.created_by_email ?? null,
      sharedLogin: row.created_by === SERVER_LOGIN_ID,
    }
  }
  return { state: 'changed' }
}

/** Checks what the create form sent and returns what is stored. */
export function normalizeAccessTokenRequest(input: {
  name?: unknown
  access?: unknown
  permissions?: unknown
  project_refs?: unknown
  expires_at?: unknown
}) {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) throw new InvalidAccessTokenRequestError('Token name is required')
  if (name.length > 120) throw new InvalidAccessTokenRequestError('Token name is too long')

  let permissions: AccessTokenPermission[]
  if (input.permissions !== undefined && input.permissions !== null) {
    if (!Array.isArray(input.permissions) || !input.permissions.every(isAccessTokenPermission)) {
      throw new InvalidAccessTokenRequestError(
        `permissions must be a list of: ${ACCESS_TOKEN_PERMISSIONS.join(', ')}`
      )
    }
    permissions = ACCESS_TOKEN_PERMISSIONS.filter((name) =>
      (input.permissions as string[]).includes(name)
    )
  } else if (input.access === undefined || input.access === null) {
    // Nothing said: the least a token is useful with
    permissions = [...ACCESS_TOKEN_LEVELS.read]
  } else if (isAccessTokenLevel(input.access)) {
    permissions = [...ACCESS_TOKEN_LEVELS[input.access]]
  } else {
    throw new InvalidAccessTokenRequestError('access must be one of: read, write, full, manage')
  }
  // A token that cannot see its project can do nothing with it
  if (!permissions.includes('projects_read')) permissions.unshift('projects_read')

  let projectRefs: string[] | null = null
  if (input.project_refs !== undefined && input.project_refs !== null) {
    if (
      !Array.isArray(input.project_refs) ||
      input.project_refs.length === 0 ||
      !input.project_refs.every((ref) => typeof ref === 'string' && PROJECT_REF.test(ref))
    ) {
      throw new InvalidAccessTokenRequestError(
        'project_refs must be a list of project IDs, or left out for every project'
      )
    }
    projectRefs = [...new Set(input.project_refs as string[])]
  }

  let expiresAt: string | null = null
  if (input.expires_at !== undefined && input.expires_at !== null && input.expires_at !== '') {
    const date = new Date(String(input.expires_at))
    if (Number.isNaN(date.getTime())) {
      throw new InvalidAccessTokenRequestError('expires_at is not a date')
    }
    if (date.getTime() <= Date.now()) {
      throw new InvalidAccessTokenRequestError('expires_at is in the past')
    }
    expiresAt = date.toISOString()
  }

  return { name, permissions, projectRefs, expiresAt }
}

/** A listed token with who made it worked out. The token hash and signatures never leave the server. */
export type ListedAccessToken = AccessTokenRow & { maker: TokenMakerState }

export async function listAccessTokens(
  opts: { orThrow?: boolean } = {}
): Promise<ListedAccessToken[]> {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<
    AccessTokenRow & {
      token_hash: string
      maker_signature: string | null
      created_by: string | null
      created_by_email: string | null
    }
  >({
    query: `SELECT id, name, token_alias, created_at, last_used_at, expires_at, scope, project_refs, permissions,
                   created_by, created_by_email, token_hash, maker_signature
            FROM _socket_metadata.personal_access_tokens ORDER BY id DESC`,
  })
  if (error || !data) {
    // The caller decides whether an unreadable list is empty or a failure. The revoke review needs
    // it to fail, so "nothing left behind" is never shown when the database could not be read.
    if (opts.orThrow) throw new Error('Could not read access tokens')
    return []
  }
  // Work out the maker server-side and drop the hash and the signature, which never go to the client.
  return data.map((row) => {
    const maker = tokenMakerOf(row)
    const { token_hash: _hash, maker_signature: _sig, created_by: _by, created_by_email: _em, ...pub } = row
    return { ...pub, maker }
  })
}

export async function createAccessToken(
  input: Parameters<typeof normalizeAccessTokenRequest>[0],
  maker?: TokenMaker
): Promise<AccessTokenRow & { token: string }> {
  const { name, permissions, projectRefs, expiresAt } = normalizeAccessTokenRequest(input)
  await ensureMetadataSchema()

  const { token, alias, hash } = generateAccessToken()
  const { data, error } = await executeQuery<AccessTokenRow>({
    query: `
      INSERT INTO _socket_metadata.personal_access_tokens
        (name, token_alias, token_hash, scope, expires_at, project_refs, permissions, signature, created_by, created_by_email)
      VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8, $9, $10)
      RETURNING id, name, token_alias, created_at, expires_at, scope, project_refs, permissions, created_by, created_by_email
    `,
    parameters: [
      name,
      alias,
      hash,
      // Readers from before permissions existed only accept 'all', so a limited token
      // must never carry it
      'limited',
      expiresAt,
      projectRefs,
      permissions,
      signAccessToken({
        token_hash: hash,
        scope: 'limited',
        project_refs: projectRefs,
        permissions,
        expires_at: expiresAt,
      }),
      maker?.id ?? null,
      maker?.email ?? null,
    ],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to create access token')
  }
  const row = data[0]
  // The maker signature needs the row's id, so it is written once the insert has assigned one. A
  // failure here leaves the token usable but its maker unrecorded (it reads as "unknown"), which is
  // safe; the token's own signature is already in place.
  if (maker) {
    const makerSignature = signTokenMaker(
      { id: row.id, token_hash: hash, scope: 'limited', project_refs: projectRefs, permissions, expires_at: expiresAt },
      maker.id,
      maker.email ?? null
    )
    await executeQuery({
      query: `UPDATE _socket_metadata.personal_access_tokens SET maker_signature = $1 WHERE id = $2`,
      parameters: [makerSignature, row.id],
    })
  }
  return { ...row, token }
}

/** Revokes a token: from the next request on it allows nothing. */
export async function deleteAccessToken(id: number | string): Promise<boolean> {
  const numericId = Number(id)
  if (!Number.isInteger(numericId)) throw new InvalidAccessTokenRequestError('Unknown token')
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<{ id: number }>({
    query: `DELETE FROM _socket_metadata.personal_access_tokens WHERE id = $1 RETURNING id`,
    parameters: [numericId],
  })
  if (error) throw new Error(error.message || 'Failed to delete token')
  return !!data && data.length > 0
}

/**
 * Checks a token and returns what it allows, or null. Records when it was used.
 * A token that is malformed, deleted or expired allows nothing.
 */
export async function verifyAccessToken(
  token: string | null | undefined
): Promise<AccessTokenGrant | null> {
  if (!token || !looksLikeAccessToken(token)) return null
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<
    AccessTokenRow & { token_hash: string; signature: string | null }
  >({
    query: `
      UPDATE _socket_metadata.personal_access_tokens
      SET last_used_at = NOW()
      WHERE token_hash = $1 AND (expires_at IS NULL OR expires_at > NOW())
      RETURNING id, name, scope, project_refs, permissions, expires_at, token_hash, signature
    `,
    parameters: [hashAccessToken(token)],
  })
  if (error || !data || data.length === 0) return null

  const row = data[0]
  if (!recordIsGenuine(row.signature, 'access-token', signedFields(row))) return null
  if (!row.permissions) {
    // From before permissions existed. Those tokens were only ever accepted with scope 'all'.
    if ((row.scope ?? 'all') !== 'all') return null
    return {
      id: row.id,
      name: row.name,
      projectRefs: null,
      permissions: [...ACCESS_TOKEN_LEVELS.full],
    }
  }

  return {
    id: row.id,
    name: row.name,
    projectRefs: row.project_refs?.length ? row.project_refs : null,
    permissions: row.permissions.filter(isAccessTokenPermission),
  }
}

export const grantCoversProject = (grant: AccessTokenGrant, ref: string) =>
  grant.projectRefs === null || grant.projectRefs.includes(ref)

export const grantAllows = (
  grant: AccessTokenGrant,
  permission: AccessTokenPermission,
  ref?: string
) => grant.permissions.includes(permission) && (ref === undefined || grantCoversProject(grant, ref))

/** The token of a request: `Authorization: Bearer <token>`, or the `apikey` header. */
export function bearerToken(headers: {
  authorization?: string | string[]
  apikey?: string | string[]
  'x-api-key'?: string | string[]
}): string | undefined {
  const authorization = Array.isArray(headers.authorization)
    ? headers.authorization[0]
    : headers.authorization
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1].trim()
  if (bearer) return bearer
  // Some tools can only send a key in a header of their own choosing
  for (const name of ['apikey', 'x-api-key'] as const) {
    const value = headers[name]
    const key = (Array.isArray(value) ? value[0] : value)?.trim()
    if (key) return key
  }
  return undefined
}
