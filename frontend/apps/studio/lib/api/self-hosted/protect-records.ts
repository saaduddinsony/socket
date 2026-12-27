// Seals and signs the records that an older version, or an older backup, left in the database.
//
// Runs once after an update and after a restore. Until it is done, records in the old form are
// accepted, see `recordsAreProtected` in server-keys.ts. It waits while an update is under way:
// if that update fails, the version before it comes back and has to be able to read them.

import { renameSavedAuthSettings } from './auth-config'
import {
  ensureMetadataSchema,
  hashComputeToken,
  hashInvitationToken,
  invitationPurpose,
  mysqlPurpose,
  PROJECT_SECRETS,
  projectSecretPurpose,
  signComputeNode,
  signComputeTask,
  storageGatewayPurpose,
} from './metadata'
import { signAccessToken } from './access-tokens'
import { apiKeyPurpose, ensureApiKeysTable } from './api-keys'
import { ensureOAuthSchema, signAppToken, signCode, signConnection } from './oauth/store'
import { openSecret, sealSecret, signProjectSetting } from './project-settings'
import { callProvisioner, provisionerConfigured, runWithDefaultStack } from './project-stack'
import { executeQuery } from './query'
import {
  currentDatabaseMark,
  hasServerKey,
  isRestoredDatabase,
  isSealedRecord,
  markRecordsProtected,
  RECORDS_LEVEL,
  recordsAreProtected,
  retireRecords,
  sealRecord,
} from './server-keys'
import { s3KeyPurpose } from './storage-config'
import { invalidateDirectory } from './team/directory-cache'
import {
  type AccountRecord,
  isRestoredServerLogin,
  type MemberRecord,
  type ProjectPlace,
  projectPlaceIsGenuine,
  signAccount,
  signMember,
  signProjectPlace,
} from './team/records'
import { SERVER_LOGIN_ID } from './team/roles'

async function run<T = any>(query: string, parameters?: unknown[]): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>({ query, parameters }))
  if (error) throw error
  return data ?? []
}

/** Changes a column of some rows, each only if it still holds what was read. */
async function change(
  table: string,
  key: string,
  column: string,
  rows: { key: unknown; from: string | null; to: string | null }[]
) {
  const changed = rows.filter((row) => row.to !== null && row.to !== row.from)
  if (!changed.length) return
  await run(
    `UPDATE _socket_metadata.${table} t SET ${column} = v.to_value
     FROM jsonb_to_recordset($1::jsonb) AS v(row_key TEXT, from_value TEXT, to_value TEXT)
     WHERE t.${key}::text = v.row_key AND t.${column}::text IS NOT DISTINCT FROM v.from_value`,
    [
      JSON.stringify(
        changed.map((row) => ({
          row_key: String(row.key),
          from_value: row.from,
          to_value: row.to,
        }))
      ),
    ]
  )
}

const seal = (value: string | null, purpose: string) =>
  value && !isSealedRecord(value) ? (sealRecord(value, purpose) ?? null) : null

async function updateIsUnderWay() {
  if (!provisionerConfigured()) return false
  const job = await callProvisioner<{ state?: string }>('GET', '/update')
  return job.state === 'running'
}

async function sealAll() {
  const projects = await run(
    `SELECT id, ref, ${PROJECT_SECRETS.join(', ')} FROM _socket_metadata.projects WHERE ref <> 'default'`
  )
  for (const column of PROJECT_SECRETS) {
    await change(
      'projects',
      'id',
      column,
      projects.map((row) => ({
        key: row.id,
        from: row[column],
        to: seal(row[column], projectSecretPurpose(row.ref, column)),
      }))
    )
  }
  // Keys that very old versions made up for the default project. It uses the ones in .env.
  await run(
    `UPDATE _socket_metadata.projects SET jwt_secret = NULL, anon_key = NULL, service_role_key = NULL
     WHERE ref = 'default' AND coalesce(jwt_secret, anon_key, service_role_key) IS NOT NULL`
  )

  const mysql = await run(`SELECT * FROM _socket_metadata.remote_mysql_servers`)
  await change(
    'remote_mysql_servers',
    'id',
    'password',
    mysql.map((row) => ({
      key: row.id,
      from: row.password,
      to: seal(row.password, mysqlPurpose(row)),
    }))
  )

  const gateways = await run(`SELECT * FROM _socket_metadata.remote_storage_gateways`)
  await change(
    'remote_storage_gateways',
    'id',
    'secret_key',
    gateways.map((row) => ({
      key: row.id,
      from: row.secret_key,
      to: seal(row.secret_key, storageGatewayPurpose(row)),
    }))
  )

  const invitations = await run(
    `SELECT * FROM _socket_metadata.organization_invitations WHERE token_hash IS NULL`
  )
  for (const row of invitations.filter((item) => !isSealedRecord(item.token))) {
    await run(
      `UPDATE _socket_metadata.organization_invitations SET token = $2, token_hash = $3 WHERE id = $1`,
      [row.id, seal(row.token, invitationPurpose(row)), hashInvitationToken(row.token)]
    )
  }

  const nodes = await run(
    `SELECT id, project_ref, auth_token FROM _socket_metadata.compute_nodes WHERE signature IS NULL`
  )
  for (const row of nodes) {
    const token = row.auth_token.startsWith('sha256:')
      ? row.auth_token
      : hashComputeToken(row.auth_token)
    await run(
      `UPDATE _socket_metadata.compute_nodes SET auth_token = $2, signature = $3 WHERE id = $1`,
      [row.id, token, signComputeNode({ project_ref: row.project_ref, auth_token: token })]
    )
  }

  const keys = await run(`SELECT id, project_ref, type, key_sealed FROM _socket_metadata.api_keys`)
  await change(
    'api_keys',
    'id',
    'key_sealed',
    keys.map((row) => {
      const key = isSealedRecord(row.key_sealed)
        ? undefined
        : openSecret(row.key_sealed, apiKeyPurpose(row))
      return {
        key: row.id,
        from: row.key_sealed,
        to: key ? sealSecret(key, apiKeyPurpose(row)) : null,
      }
    })
  )
}

/** Adds signatures to rows that have none. A wrong one is never replaced. */
async function signAll() {
  const settings = await run(
    `SELECT project_ref, key, value, updated_at::text AS updated_at
     FROM _socket_metadata.project_settings WHERE signature IS NULL`
  )
  for (const row of settings) {
    let value = row.value
    if (row.key === 'storage_s3' && value?.secret_key && !isSealedRecord(value.secret_key)) {
      const secret = openSecret(value.secret_key, s3KeyPurpose(row.project_ref))
      if (secret) value = { ...value, secret_key: sealSecret(secret, s3KeyPurpose(row.project_ref)) }
    }
    await run(
      `UPDATE _socket_metadata.project_settings SET value = $3::jsonb, signature = $4
       WHERE project_ref = $1 AND key = $2 AND updated_at::text = $5 AND signature IS NULL`,
      [
        row.project_ref,
        row.key,
        JSON.stringify(value),
        signProjectSetting({ ...row, value }),
        row.updated_at,
      ]
    )
  }

  const sign = async (table: string, key: string, signature: (row: any) => string | null) => {
    const rows = await run(`SELECT * FROM _socket_metadata.${table} WHERE signature IS NULL`)
    await change(
      table,
      key,
      'signature',
      rows.map((row) => ({ key: row[key], from: null, to: signature(row) }))
    )
  }
  await sign('personal_access_tokens', 'id', signAccessToken)
  await sign('compute_tasks', 'id', signComputeTask)
  await sign('app_connections', 'id', signConnection)
  await sign('app_connection_codes', 'code_hash', signCode)
  await sign('app_connection_tokens', 'token_hash', signAppToken)
}

/** The people of the dashboard, their roles, and which organization each project is in. */
async function signTeam() {
  const accounts = await run<AccountRecord & { recovery_codes: string[] }>(
    `SELECT gotrue_id AS id, email, username, password_hash, totp_secret, totp_enabled_at,
            (extract(epoch from sessions_valid_from) * 1000)::bigint::text AS sessions_valid_from_ms
     FROM _socket_metadata.dashboard_users WHERE signature IS NULL`
  )
  await change(
    'dashboard_users',
    'gotrue_id',
    'signature',
    accounts.map((row) => ({ key: row.id, from: null, to: signAccount(row) }))
  )
  const members = await run<MemberRecord & { id: number }>(
    `SELECT id, organization_id, gotrue_id, role_id FROM _socket_metadata.organization_members
     WHERE signature IS NULL`
  )
  await change(
    'organization_members',
    'id',
    'signature',
    members.map((row) => ({ key: row.id, from: null, to: signMember(row) }))
  )
  const places = await run<ProjectPlace>(
    `SELECT ref, organization_id, slug, previous_slugs, organization_signature
     FROM _socket_metadata.projects`
  )
  await change(
    'projects',
    'ref',
    'organization_signature',
    places
      // After a restore a project is where it was on the day of the backup, and that place may
      // have been left since. It is signed again: whoever restores a backup means that day.
      .filter(
        (row) =>
          !row.organization_signature ||
          (projectPlaceIsGenuine(row, { evenIfRetired: true }) && !projectPlaceIsGenuine(row))
      )
      .map((row) => ({
        key: row.ref,
        from: row.organization_signature ?? null,
        to: signProjectPlace(row),
      }))
  )
  // Links of versions without personal logins let nobody in, and say nothing about until when
  const old = await run<{ token: string }>(
    `DELETE FROM _socket_metadata.organization_invitations WHERE token_hash IS NULL OR invited_by IS NULL
     RETURNING token`
  )
  retireRecords(old.map((row) => row.token))
  invalidateDirectory()
}

/** Everybody who was signed in with it has to do so again, as after any change of a login. */
async function bringBackServerLogin() {
  const rows = await run<AccountRecord & { signature: string }>(
    `SELECT gotrue_id AS id, email, username, password_hash, totp_secret, totp_enabled_at, signature,
            (extract(epoch from sessions_valid_from) * 1000)::bigint::text AS sessions_valid_from_ms
     FROM _socket_metadata.dashboard_users WHERE gotrue_id = $1`,
    [SERVER_LOGIN_ID]
  )
  for (const row of rows.filter(isRestoredServerLogin)) {
    // Its password is the one in the server's settings, never one in the table
    const next = { ...row, password_hash: null, sessions_valid_from_ms: Date.now() }
    await run(
      `UPDATE _socket_metadata.dashboard_users
       SET password_hash = NULL, sessions_valid_from = to_timestamp($3::double precision / 1000),
           signature = $4
       WHERE gotrue_id = $1 AND signature = $2`,
      [row.id, row.signature, next.sessions_valid_from_ms, signAccount(next)]
    )
    console.log("The server's own login is back as it was on the day of the backup")
  }
  invalidateDirectory()
}

let authSettingsRenamed = false

/** Once per start of Studio, as soon as no update is under way */
export async function settleAuthSettingsIfDue(): Promise<void> {
  if (authSettingsRenamed || (await updateIsUnderWay())) return
  renameSavedAuthSettings()
  authSettingsRenamed = true
}

let running = false

export async function protectRecordsIfDue(): Promise<void> {
  if (running) return
  running = true
  try {
    await ensureMetadataSchema()
    if (!hasServerKey() || recordsAreProtected(RECORDS_LEVEL)) return
    if (await updateIsUnderWay()) return
    await ensureApiKeysTable()
    await ensureOAuthSchema()

    const mark = currentDatabaseMark()
    if (recordsAreProtected()) {
      // Everything older is done. Doing it again would sign what somebody put there since.
      if (!recordsAreProtected(2)) await signTeam()
      if (isRestoredDatabase(mark)) await bringBackServerLogin()
      markRecordsProtected(mark)
      return
    }
    await sealAll()
    await signAll()
    await signTeam()
    await bringBackServerLogin()
    // The old values are still in the table's file until it is written anew
    for (const table of [
      'projects',
      'remote_mysql_servers',
      'remote_storage_gateways',
      'organization_invitations',
      'compute_nodes',
      'api_keys',
      'project_settings',
    ]) {
      await run(`VACUUM FULL _socket_metadata.${table}`)
    }
    markRecordsProtected(mark)
    console.log("Socket's own records in the database are sealed and signed")
  } finally {
    running = false
  }
}
