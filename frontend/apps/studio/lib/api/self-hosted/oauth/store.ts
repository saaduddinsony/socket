// Where connections between apps and projects are kept: `_socket_metadata.app_connections`
// and three helper tables. Nothing secret is stored readable: codes and tokens are kept as
// SHA-256 hashes, and they are long random strings, so a hash cannot be turned back.

import crypto from 'node:crypto'

import { ensureMetadataSchema } from '../metadata'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from '../query'
import { databaseMark, recordIsGenuine, signRecord, timeField } from '../server-keys'
import { SERVER_LOGIN_ID } from '../team/roles'
import type { ClientKind, OAuthClient } from './clients'
import type { Scope } from './urls'

// Socket's own tables live in the default database, whatever project a request is about
function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

/** How long each thing lasts. Short, because a connection reaches a database. */
export const CODE_SECONDS = 60
export const ACCESS_TOKEN_SECONDS = 60 * 60
/** A connection that is not used for this long ends by itself */
export const IDLE_DAYS = 30
/** A refresh token seen twice within this time is a retry, later it is a stolen copy */
export const REFRESH_RETRY_SECONDS = 60
export const MAX_REGISTERED_CLIENTS = 500

// The database the tables were prepared in, see `databaseMark`
let readyFor: string | null = null

export async function ensureOAuthSchema(): Promise<void> {
  const mark = databaseMark()
  if (readyFor === mark) return
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `
      -- Apps that registered themselves (dynamic client registration)
      CREATE TABLE IF NOT EXISTS _socket_metadata.app_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris TEXT[] NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- One row per app that someone let into a project
      CREATE TABLE IF NOT EXISTS _socket_metadata.app_connections (
        id BIGSERIAL PRIMARY KEY,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        client_kind TEXT NOT NULL,
        client_host TEXT,
        redirect_uri TEXT NOT NULL,
        project_ref TEXT NOT NULL,
        scopes TEXT[] NOT NULL,
        approved_by TEXT NOT NULL,
        approver_label TEXT,
        approver_stamp TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        activated_at TIMESTAMPTZ,
        last_used_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS _socket_metadata.app_connection_codes (
        code_hash TEXT PRIMARY KEY,
        connection_id BIGINT NOT NULL REFERENCES _socket_metadata.app_connections(id) ON DELETE CASCADE,
        code_challenge TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS _socket_metadata.app_connection_tokens (
        token_hash TEXT PRIMARY KEY,
        connection_id BIGINT NOT NULL REFERENCES _socket_metadata.app_connections(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS app_connection_tokens_connection_idx
        ON _socket_metadata.app_connection_tokens (connection_id);

      -- What a row allows is signed by Studio, see server-keys.ts
      ALTER TABLE _socket_metadata.app_connections ADD COLUMN IF NOT EXISTS signature TEXT;
      -- Who connected the app: the login id, the address it had then, and a second signature over
      -- the connection's id, the app and project, and the maker. Kept apart from the signature above
      -- (the approver there is the shared dashboard login, not the person), so existing rows stay valid.
      ALTER TABLE _socket_metadata.app_connections ADD COLUMN IF NOT EXISTS created_by TEXT;
      ALTER TABLE _socket_metadata.app_connections ADD COLUMN IF NOT EXISTS created_by_email TEXT;
      ALTER TABLE _socket_metadata.app_connections ADD COLUMN IF NOT EXISTS maker_signature TEXT;
      ALTER TABLE _socket_metadata.app_connection_codes ADD COLUMN IF NOT EXISTS signature TEXT;
      ALTER TABLE _socket_metadata.app_connection_tokens ADD COLUMN IF NOT EXISTS signature TEXT;

      -- Only Studio reads and writes these
      REVOKE ALL ON _socket_metadata.app_clients, _socket_metadata.app_connections,
        _socket_metadata.app_connection_codes, _socket_metadata.app_connection_tokens
        FROM postgres, service_role, anon, authenticated;
      REVOKE ALL ON SEQUENCE _socket_metadata.app_connections_id_seq FROM postgres, service_role;
    `,
  })
  if (error) throw new Error(`Could not prepare the tables for connected apps: ${error.message}`)
  readyFor = mark
}

export const hashSecret = (value: string) => crypto.createHash('sha256').update(value).digest('hex')

// The Supabase CLI and the management API only accept `sbp_<40 hex>`, so a token from a
// sign-in can never be mistaken for an access token there
export const ACCESS_TOKEN_SHAPE = /^sbp_oauth_[a-f0-9]{40}$/
export const REFRESH_TOKEN_SHAPE = /^sbr_[a-f0-9]{64}$/
const CODE_SHAPE = /^[A-Za-z0-9_-]{43}$/

export const newCode = () => crypto.randomBytes(32).toString('base64url')
const newAccessToken = () => `sbp_oauth_${crypto.randomBytes(20).toString('hex')}`
const newRefreshToken = () => `sbr_${crypto.randomBytes(32).toString('hex')}`

export type ConnectionRow = {
  id: number | string
  client_id: string
  client_name: string
  client_kind: ClientKind
  client_host: string | null
  redirect_uri: string
  project_ref: string
  scopes: string[]
  approved_by: string
  approver_label: string | null
  approver_stamp: string
  created_at: string
  activated_at: string | null
  last_used_at: string | null
  revoked_at: string | null
  /** When the connection ends if it is not used again */
  expires_at?: string | null
}

type SignedConnection = Pick<
  ConnectionRow,
  'id' | 'client_id' | 'redirect_uri' | 'project_ref' | 'scopes' | 'approved_by' | 'approver_stamp'
>

const connectionFields = (row: SignedConnection) => [
  String(row.id),
  row.client_id,
  row.redirect_uri,
  row.project_ref,
  row.scopes,
  row.approved_by,
  row.approver_stamp,
]
export const signConnection = (row: SignedConnection) =>
  signRecord('app-connection', connectionFields(row))

/** Who connected an app: the login id, and the address that login had when it was connected. */
export type ConnectionMaker = { id: string; email: string }

/**
 * A second signature, separate from the connection's own, attesting who connected the app. It
 * covers the connection's id, the app, the project and the scopes as well as the maker, so a maker
 * line cannot be lifted onto another connection. Kept apart so existing connections stay valid: the
 * connection's own signature records only the shared dashboard login as approver, not the person.
 */
const connectionMakerFields = (
  row: { id: number | string; client_id: string; project_ref: string; scopes: string[] },
  createdBy: string,
  createdByEmail: string | null
) => [String(row.id), row.client_id, row.project_ref, row.scopes, createdBy, createdByEmail ?? null]
export const signConnectionMaker = (
  row: { id: number | string; client_id: string; project_ref: string; scopes: string[] },
  createdBy: string,
  createdByEmail: string | null
) => signRecord('app-connection-maker', connectionMakerFields(row, createdBy, createdByEmail))

/** What a connection's stored maker amounts to, for the list and the revoke dialog. */
export type ConnectionMakerState =
  | { state: 'known'; id: string; email: string | null; sharedLogin: boolean }
  | { state: 'unknown' }
  | { state: 'changed' }

type ConnectionMakerRow = {
  id: number | string
  client_id: string
  project_ref: string
  scopes: string[]
  created_by?: string | null
  created_by_email?: string | null
  maker_signature?: string | null
}

export function connectionMakerOf(row: ConnectionMakerRow): ConnectionMakerState {
  if (!row.created_by && !row.maker_signature) return { state: 'unknown' }
  if (
    row.created_by &&
    recordIsGenuine(
      row.maker_signature ?? null,
      'app-connection-maker',
      connectionMakerFields(row, row.created_by, row.created_by_email ?? null)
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

type SignedCode = {
  code_hash: string
  connection_id: number | string
  code_challenge: string
  expires_at: string
}
const codeFields = (row: SignedCode) => [
  row.code_hash,
  String(row.connection_id),
  row.code_challenge,
  timeField(row.expires_at),
]
export const signCode = (row: SignedCode) => signRecord('app-connection-code', codeFields(row))

type SignedAppToken = {
  token_hash: string
  connection_id: number | string
  kind: string
  expires_at: string
}
const tokenFields = (row: SignedAppToken) => [
  row.token_hash,
  String(row.connection_id),
  row.kind,
  timeField(row.expires_at),
]
export const signAppToken = (row: SignedAppToken) =>
  signRecord('app-connection-token', tokenFields(row))

const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()

type Signed = { signature: string | null }
/** What a token or code leads to, when both it and its connection are as Studio wrote them. */
type TokenWithConnection = ConnectionRow &
  Signed & {
    held_hash: string
    held_connection_id: number | string
    held_kind: string
    held_expires_at: string
    held_signature: string | null
  }
const HELD_TOKEN = `t.token_hash AS held_hash, t.connection_id AS held_connection_id,
  t.kind AS held_kind, t.expires_at AS held_expires_at, t.signature AS held_signature`

function genuineConnection(row: TokenWithConnection): ConnectionRow | null {
  const { held_hash, held_connection_id, held_kind, held_expires_at, held_signature, ...rest } = row
  const { signature, ...connection } = rest
  const genuine =
    recordIsGenuine(signature, 'app-connection', connectionFields(connection)) &&
    recordIsGenuine(
      held_signature,
      'app-connection-token',
      tokenFields({
        token_hash: held_hash,
        connection_id: held_connection_id,
        kind: held_kind,
        expires_at: held_expires_at,
      })
    )
  return genuine ? connection : null
}

const CONNECTION_COLUMNS = `c.id, c.client_id, c.client_name, c.client_kind, c.client_host,
  c.redirect_uri, c.project_ref, c.scopes, c.approved_by, c.approver_label, c.approver_stamp,
  c.created_at, c.activated_at, c.last_used_at, c.revoked_at, c.signature`

/** Records an approval and returns the one-time code the app trades for tokens. */
export async function createConnectionWithCode(input: {
  client: OAuthClient
  redirectUri: string
  projectRef: string
  scopes: Scope[]
  approver: { id: string; label: string; stamp: string }
  codeChallenge: string
  maker?: ConnectionMaker
}): Promise<string> {
  await ensureOAuthSchema()
  const code = newCode()
  const next = await executeQuery<{ id: number | string }>({
    query: `SELECT nextval('_socket_metadata.app_connections_id_seq') AS id`,
  })
  const id = next.data?.[0]?.id
  if (id === undefined) throw new Error(next.error?.message || 'Could not record the approval')
  const expiresAt = inSeconds(CODE_SECONDS)
  const { error, data } = await executeQuery<{ connection_id: number }>({
    query: `
      WITH swept AS (
        -- Approvals whose code was never traded in, and codes long past
        DELETE FROM _socket_metadata.app_connections
        WHERE activated_at IS NULL AND created_at < NOW() - INTERVAL '10 minutes'
      ), connection AS (
        INSERT INTO _socket_metadata.app_connections
          (client_id, client_name, client_kind, client_host, redirect_uri, project_ref, scopes,
           approved_by, approver_label, approver_stamp, id, signature, created_by, created_by_email, maker_signature)
        VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $14, $15, $17, $18, $19)
        RETURNING id
      )
      INSERT INTO _socket_metadata.app_connection_codes
        (code_hash, connection_id, code_challenge, expires_at, signature)
      SELECT $11, id, $12, $13::timestamptz, $16 FROM connection
      RETURNING connection_id
    `,
    parameters: [
      input.client.id,
      input.client.name,
      input.client.kind,
      input.client.host,
      input.redirectUri,
      input.projectRef,
      input.scopes,
      input.approver.id,
      input.approver.label,
      input.approver.stamp,
      hashSecret(code),
      input.codeChallenge,
      expiresAt,
      id,
      signConnection({
        id,
        client_id: input.client.id,
        redirect_uri: input.redirectUri,
        project_ref: input.projectRef,
        scopes: input.scopes,
        approved_by: input.approver.id,
        approver_stamp: input.approver.stamp,
      }),
      signCode({
        code_hash: hashSecret(code),
        connection_id: id,
        code_challenge: input.codeChallenge,
        expires_at: expiresAt,
      }),
      input.maker?.id ?? null,
      input.maker?.email ?? null,
      input.maker
        ? signConnectionMaker(
            { id, client_id: input.client.id, project_ref: input.projectRef, scopes: input.scopes },
            input.maker.id,
            input.maker.email ?? null
          )
        : null,
    ],
  })
  if (error || !data?.length) throw new Error(error?.message || 'Could not record the approval')
  return code
}

export type RedeemedCode = { connection: ConnectionRow; codeChallenge: string }

/**
 * Uses up a code. A code works once: a second try with the same code means it leaked, and
 * ends the connection that was made with it.
 */
export async function redeemCode(code: string): Promise<RedeemedCode | null> {
  if (!CODE_SHAPE.test(code)) return null
  await ensureOAuthSchema()
  const hash = hashSecret(code)
  const { data, error } = await executeQuery<
    ConnectionRow &
      Signed & { code_challenge: string; code_expires_at: string; code_signature: string | null }
  >({
    query: `
      UPDATE _socket_metadata.app_connection_codes k SET used_at = NOW()
      FROM _socket_metadata.app_connections c
      WHERE k.code_hash = $1 AND k.used_at IS NULL AND k.expires_at > NOW()
        AND c.id = k.connection_id AND c.revoked_at IS NULL
      RETURNING ${CONNECTION_COLUMNS}, k.code_challenge, k.expires_at AS code_expires_at,
        k.signature AS code_signature
    `,
    parameters: [hash],
  })
  if (error) throw new Error(error.message)
  if (data?.length) {
    const { code_challenge, code_expires_at, code_signature, signature, ...connection } = data[0]
    const genuine =
      recordIsGenuine(signature, 'app-connection', connectionFields(connection)) &&
      recordIsGenuine(
        code_signature,
        'app-connection-code',
        codeFields({
          code_hash: hash,
          connection_id: connection.id,
          code_challenge,
          expires_at: code_expires_at,
        })
      )
    if (!genuine) return null
    return { connection, codeChallenge: code_challenge }
  }
  const seen = await executeQuery<{ connection_id: number }>({
    query: `SELECT connection_id FROM _socket_metadata.app_connection_codes
            WHERE code_hash = $1 AND used_at IS NOT NULL`,
    parameters: [hash],
  })
  if (seen.data?.length) await revokeConnection(seen.data[0].connection_id)
  return null
}

export type IssuedTokens = { accessToken: string; refreshToken: string; expiresIn: number }

/** Hands a connection a fresh pair of tokens. */
export async function issueTokens(connectionId: number | string): Promise<IssuedTokens> {
  const accessToken = newAccessToken()
  const refreshToken = newRefreshToken()
  const accessExpires = inSeconds(ACCESS_TOKEN_SECONDS)
  const refreshExpires = inSeconds(IDLE_DAYS * 24 * 60 * 60)
  const { error, data } = await executeQuery<{ id: number }>({
    query: `
      WITH swept AS (
        DELETE FROM _socket_metadata.app_connection_tokens
        WHERE connection_id = $1 AND expires_at < NOW() - INTERVAL '1 day'
      ), added AS (
        INSERT INTO _socket_metadata.app_connection_tokens (token_hash, connection_id, kind, expires_at, signature)
        VALUES ($2, $1, 'access', $4::timestamptz, $6),
               ($3, $1, 'refresh', $5::timestamptz, $7)
      )
      UPDATE _socket_metadata.app_connections
      SET activated_at = COALESCE(activated_at, NOW()), last_used_at = NOW()
      WHERE id = $1 AND revoked_at IS NULL
      RETURNING id
    `,
    parameters: [
      connectionId,
      hashSecret(accessToken),
      hashSecret(refreshToken),
      accessExpires,
      refreshExpires,
      signAppToken({
        token_hash: hashSecret(accessToken),
        connection_id: connectionId,
        kind: 'access',
        expires_at: accessExpires,
      }),
      signAppToken({
        token_hash: hashSecret(refreshToken),
        connection_id: connectionId,
        kind: 'refresh',
        expires_at: refreshExpires,
      }),
    ],
  })
  if (error || !data?.length) throw new Error(error?.message || 'Could not issue tokens')
  return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_SECONDS }
}

/**
 * Uses up a refresh token. Each one works once and is replaced by the next. One that comes
 * back after its replacement was handed out is a copy in someone else's hands (or the app
 * and a thief are now taking turns), so the whole connection ends. A quick second try is
 * treated as a network retry: it fails, but ends nothing.
 */
export async function redeemRefreshToken(token: string): Promise<ConnectionRow | null> {
  if (!REFRESH_TOKEN_SHAPE.test(token)) return null
  await ensureOAuthSchema()
  const hash = hashSecret(token)
  const { data, error } = await executeQuery<TokenWithConnection>({
    query: `
      UPDATE _socket_metadata.app_connection_tokens t SET used_at = NOW()
      FROM _socket_metadata.app_connections c
      WHERE t.token_hash = $1 AND t.kind = 'refresh' AND t.used_at IS NULL
        AND t.expires_at > NOW() AND c.id = t.connection_id AND c.revoked_at IS NULL
      RETURNING ${CONNECTION_COLUMNS}, ${HELD_TOKEN}
    `,
    parameters: [hash],
  })
  if (error) throw new Error(error.message)
  if (data?.length) return genuineConnection(data[0])
  const seen = await executeQuery<{ connection_id: number }>({
    query: `SELECT connection_id FROM _socket_metadata.app_connection_tokens
            WHERE token_hash = $1 AND kind = 'refresh' AND used_at IS NOT NULL
              AND used_at < NOW() - make_interval(secs => $2)`,
    parameters: [hash, REFRESH_RETRY_SECONDS],
  })
  if (seen.data?.length) await revokeConnection(seen.data[0].connection_id)
  return null
}

/** The connection an access token belongs to, when both are still good. Notes the use. */
export async function findConnectionByAccessToken(token: string): Promise<ConnectionRow | null> {
  if (!ACCESS_TOKEN_SHAPE.test(token)) return null
  await ensureOAuthSchema()
  const { data, error } = await executeQuery<TokenWithConnection>({
    query: `
      UPDATE _socket_metadata.app_connections c SET last_used_at = NOW()
      FROM _socket_metadata.app_connection_tokens t
      WHERE t.token_hash = $1 AND t.kind = 'access' AND t.expires_at > NOW()
        AND c.id = t.connection_id AND c.revoked_at IS NULL
      RETURNING ${CONNECTION_COLUMNS}, ${HELD_TOKEN}
    `,
    parameters: [hashSecret(token)],
  })
  if (error || !data?.length) return null
  return genuineConnection(data[0])
}

/** Ends a connection: its tokens stop working with the next request. */
export async function revokeConnection(id: number | string): Promise<boolean> {
  const numericId = Number(id)
  if (!Number.isInteger(numericId) || numericId < 1) return false
  await ensureOAuthSchema()
  const { data, error } = await executeQuery<{ id: number }>({
    query: `
      WITH gone AS (
        DELETE FROM _socket_metadata.app_connection_tokens WHERE connection_id = $1
      ), codes AS (
        DELETE FROM _socket_metadata.app_connection_codes WHERE connection_id = $1
      )
      UPDATE _socket_metadata.app_connections SET revoked_at = NOW()
      WHERE id = $1 AND revoked_at IS NULL
      RETURNING id
    `,
    parameters: [numericId],
  })
  if (error) throw new Error(error.message)
  return !!data?.length
}

/** Ends the connection a token belongs to. An app does this when it is disconnected. */
export async function revokeConnectionOfToken(token: string, clientId: string): Promise<void> {
  if (!ACCESS_TOKEN_SHAPE.test(token) && !REFRESH_TOKEN_SHAPE.test(token)) return
  await ensureOAuthSchema()
  const { data } = await executeQuery<{ connection_id: number }>({
    query: `SELECT t.connection_id FROM _socket_metadata.app_connection_tokens t
            JOIN _socket_metadata.app_connections c ON c.id = t.connection_id
            WHERE t.token_hash = $1 AND c.client_id = $2`,
    parameters: [hashSecret(token), clientId],
  })
  if (data?.length) await revokeConnection(data[0].connection_id)
}

/** The connections that work right now, newest first. */
/** A listed connection with who connected it worked out. Signatures never leave the server. */
export type ListedConnection = ConnectionRow & { maker: ConnectionMakerState }

export async function listConnections(): Promise<ListedConnection[]> {
  await ensureOAuthSchema()
  const { data, error } = await executeQuery<
    ConnectionRow & Signed & { created_by: string | null; created_by_email: string | null; maker_signature: string | null }
  >({
    query: `
      SELECT ${CONNECTION_COLUMNS}, c.created_by, c.created_by_email, c.maker_signature, live.expires_at
      FROM _socket_metadata.app_connections c
      JOIN LATERAL (
        SELECT max(t.expires_at) AS expires_at FROM _socket_metadata.app_connection_tokens t
        WHERE t.connection_id = c.id AND t.kind = 'refresh' AND t.used_at IS NULL
      ) live ON live.expires_at > NOW()
      WHERE c.revoked_at IS NULL AND c.activated_at IS NOT NULL
      ORDER BY c.id DESC
    `,
  })
  if (error) throw new Error(error.message)
  return (data ?? []).flatMap(({ signature, ...row }) => {
    if (!recordIsGenuine(signature, 'app-connection', connectionFields(row))) return []
    const maker = connectionMakerOf(row)
    const { maker_signature: _sig, created_by: _by, created_by_email: _em, ...rest } = row
    return [{ ...rest, maker }]
  })
}

export async function saveRegisteredClient(client: {
  id: string
  name: string
  redirectUris: string[]
}): Promise<boolean> {
  await ensureOAuthSchema()
  // Registering needs no login, so the table has a ceiling. Registrations that never led to
  // a connection are dropped after a day, and at the ceiling the oldest of them makes room
  // at once, so that a flood of made-up registrations cannot keep real apps out.
  const { data, error } = await executeQuery<{ client_id: string }>({
    query: `
      WITH unused AS (
        SELECT r.client_id, r.created_at,
               row_number() OVER (ORDER BY r.created_at DESC, r.client_id) AS position
        FROM _socket_metadata.app_clients r
        WHERE NOT EXISTS (
          SELECT 1 FROM _socket_metadata.app_connections c
          WHERE c.client_id = r.client_id AND c.revoked_at IS NULL
        )
      ),
      in_use AS (
        SELECT count(*) AS n FROM _socket_metadata.app_clients r
        WHERE r.client_id NOT IN (SELECT client_id FROM unused)
      ),
      swept AS (
        DELETE FROM _socket_metadata.app_clients r
        USING unused u, in_use
        WHERE r.client_id = u.client_id
          AND (u.created_at < NOW() - INTERVAL '1 day' OR (in_use.n < $4 AND in_use.n + u.position >= $4))
      )
      INSERT INTO _socket_metadata.app_clients (client_id, client_name, redirect_uris)
      SELECT $1, $2, $3::text[]
      FROM in_use WHERE in_use.n < $4
      RETURNING client_id
    `,
    parameters: [client.id, client.name, client.redirectUris, MAX_REGISTERED_CLIENTS],
  })
  if (error) throw new Error(error.message)
  return !!data?.length
}

export async function findRegisteredClient(clientId: string): Promise<OAuthClient | null> {
  await ensureOAuthSchema()
  const { data } = await executeQuery<{ client_name: string; redirect_uris: string[] }>({
    query: `SELECT client_name, redirect_uris FROM _socket_metadata.app_clients WHERE client_id = $1`,
    parameters: [clientId],
  })
  if (!data?.length) return null
  return {
    id: clientId,
    name: data[0].client_name,
    kind: 'registered',
    redirectUris: data[0].redirect_uris,
    host: null,
  }
}
