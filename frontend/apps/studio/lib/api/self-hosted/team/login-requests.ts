/**
 * What `reset-dashboard-login.sh` asks for. The script runs on the server itself and leaves a
 * request in the backups folder, which nothing but Studio and the server can write to. Studio
 * carries it out, because only Studio can sign the changed login.
 */
import fs from 'node:fs'
import path from 'node:path'

import { runWithDefaultStack } from '../project-stack'
import { executeQuery } from '../query'
import { retireRecords } from '../server-keys'
import { recordAudit } from './audit'
import { invalidateDirectory } from './directory-cache'
import { accountIsGenuine, type AccountRecord, signAccount } from './records'
import { SERVER_LOGIN_ID } from './roles'

const FILE = /^login-request-[A-Za-z0-9-]+\.json$/
const ACTIONS = { 'two-step-off': 'two_step.reset', 'sign-out': 'sessions.end' } as const

type Request = { action: keyof typeof ACTIONS; login: string }
type Row = AccountRecord & { is_server_login: boolean }

function readRequest(file: string): Request | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Object.hasOwn(ACTIONS, value?.action) && typeof value.login === 'string' ? value : null
  } catch {
    return null
  }
}

async function query<T>(text: string, parameters?: unknown[]): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<T>({ query: text, parameters })
  )
  if (error) throw error
  return data ?? []
}

const isMeant = (row: Row, { login }: Request) => {
  if (login === 'everyone') return true
  if (row.id === SERVER_LOGIN_ID) return login === 'server'
  const name = login.trim().toLowerCase()
  return row.email.toLowerCase() === name || row.username?.toLowerCase() === name
}

async function carryOut(request: Request) {
  // Its row can be made again: what it may do does not come from the table
  if (request.login === 'server') {
    await query(
      `INSERT INTO _socket_metadata.dashboard_users (gotrue_id, email, username)
       VALUES ($1, 'admin@socket.dev', 'admin') ON CONFLICT DO NOTHING`,
      [SERVER_LOGIN_ID]
    )
  }
  const rows = await query<Row>(
    `SELECT gotrue_id AS id, email, username, password_hash, is_server_login, totp_secret,
            totp_enabled_at, signature,
            (extract(epoch from sessions_valid_from) * 1000)::bigint::text AS sessions_valid_from_ms
     FROM _socket_metadata.dashboard_users`
  )
  for (const row of rows.filter((item) => isMeant(item, request))) {
    const isServer = row.id === SERVER_LOGIN_ID
    // The server login has no password in the table, so this makes a damaged row right again.
    // Somebody else's row that Socket did not write must not become valid this way.
    if (!accountIsGenuine(row) && !(isServer && request.action === 'two-step-off')) {
      console.error(`${row.email} was not changed: the row was not written by Socket. Invite them again`)
      continue
    }
    const off = request.action === 'two-step-off'
    const next = {
      ...row,
      password_hash: isServer ? null : row.password_hash,
      totp_secret: off ? null : row.totp_secret,
      totp_enabled_at: off ? null : row.totp_enabled_at,
      sessions_valid_from_ms: Date.now(),
    }
    await query(
      `UPDATE _socket_metadata.dashboard_users
       SET password_hash = $2, sessions_valid_from = to_timestamp($3::double precision / 1000),
           signature = $4, is_server_login = $5
           ${off ? ", totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, recovery_codes = '[]'::jsonb" : ''}
       WHERE gotrue_id = $1`,
      [row.id, next.password_hash, next.sessions_valid_from_ms, signAccount(next), isServer]
    )
    retireRecords([row.signature])
    recordAudit({
      actorEmail: 'server (reset-dashboard-login.sh)',
      actorRole: 'Server',
      action: ACTIONS[request.action],
      detail: { target: isServer ? 'server login' : row.email },
    })
  }
  invalidateDirectory()
}

let working: Promise<void> | undefined

/** Carries out what is waiting. Costs one look into a folder when nothing is. */
export function applyLoginRequests(): Promise<void> {
  working ??= (async () => {
    const folder = process.env.SOCKET_BACKUP_DIR
    if (!folder || !fs.existsSync(folder)) return
    for (const name of fs.readdirSync(folder).filter((item) => FILE.test(item))) {
      const file = path.join(folder, name)
      const request = readRequest(file)
      if (request) await carryOut(request)
      fs.rmSync(file, { force: true })
    }
  })().finally(() => {
    working = undefined
  })
  return working
}
