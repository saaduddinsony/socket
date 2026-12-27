// What happened to a project's users: sign-ins, new accounts, changed passwords and the like.
// The Auth service writes it into auth.audit_log_entries of the project's own database.

import { executeProjectSql } from './project-role'
import { SettingsError } from './project-settings'

export type AuditLogEntry = {
  id: string
  at: string
  /** The Auth service's own word, such as `login` or `user_signedup` */
  action: string
  actorId: string | null
  /** Email address, phone number or name, whatever the service knew */
  actor: string | null
  /** Who or what it was done to, when that is someone else */
  about: string | null
  provider: string | null
  ip: string | null
  payload: unknown
}

export type AuditLogFilter = {
  action?: string
  /** Leaves these out. A page of apps that are open all day is mostly renewed sign-ins. */
  withoutRefreshes?: boolean
  search?: string
  /** The entry the page before ended with */
  before?: { at: string; id: string }
}

const PAGE = 50
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export const REFRESH_ACTIONS = ['token_refreshed', 'token_revoked']

const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`

export function parseAuditLogFilter(query: Record<string, unknown>): AuditLogFilter {
  const filter: AuditLogFilter = {}
  if (query.action !== undefined && query.action !== '') {
    if (typeof query.action !== 'string' || !/^[a-z_]{1,64}$/.test(query.action)) {
      throw new SettingsError('This is not an action of the Auth service')
    }
    filter.action = query.action
  }
  filter.withoutRefreshes = query.refreshes === 'hide' && !filter.action
  if (typeof query.search === 'string' && query.search.trim()) {
    filter.search = query.search.trim().slice(0, 200)
  }
  if (query.before_at !== undefined || query.before_id !== undefined) {
    const [at, id] = [String(query.before_at), String(query.before_id)]
    if (!UUID.test(id) || Number.isNaN(Date.parse(at))) throw new SettingsError('Not a page')
    filter.before = { at, id }
  }
  return filter
}

export function auditLogSql({ action, withoutRefreshes, search, before }: AuditLogFilter) {
  const parameters: unknown[] = []
  const add = (value: unknown) => `$${parameters.push(value)}`
  const where = ['e.created_at IS NOT NULL']
  if (action) where.push(`e.payload ->> 'action' = ${add(action)}`)
  if (withoutRefreshes) {
    where.push(`coalesce(e.payload ->> 'action', '') <> ALL (${add(REFRESH_ACTIONS)}::text[])`)
  }
  if (search) {
    const text = add(like(search))
    where.push(`(e.payload ->> 'actor_username' ILIKE ${text}
      OR e.payload ->> 'actor_name' ILIKE ${text}
      OR e.payload -> 'traits' ->> 'user_email' ILIKE ${text}
      OR e.payload -> 'traits' ->> 'user_phone' ILIKE ${text}
      OR to_jsonb(e) ->> 'ip_address' ILIKE ${text}
      OR e.payload ->> 'actor_id' = ${add(search)})`)
  }
  if (before) {
    where.push(`(e.created_at, e.id) < (${add(before.at)}::timestamptz, ${add(before.id)}::uuid)`)
  }
  // to_jsonb: an older table has no column ip_address. The time as text keeps its microseconds.
  const query = `
    SELECT e.id,
      to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
      coalesce(e.payload ->> 'action', '') AS action,
      nullif(e.payload ->> 'actor_id', '00000000-0000-0000-0000-000000000000') AS "actorId",
      coalesce(nullif(e.payload ->> 'actor_username', ''), nullif(e.payload ->> 'actor_name', '')) AS actor,
      coalesce(
        nullif(e.payload -> 'traits' ->> 'user_email', ''),
        nullif(e.payload -> 'traits' ->> 'user_phone', '')
      ) AS about,
      e.payload -> 'traits' ->> 'provider' AS provider,
      nullif(to_jsonb(e) ->> 'ip_address', '') AS ip,
      e.payload AS payload
    FROM auth.audit_log_entries e
    WHERE ${where.join('\n      AND ')}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${PAGE + 1}`
  return { query, parameters }
}

export async function getAuditLog(filter: AuditLogFilter) {
  const { data, error } = await executeProjectSql<AuditLogEntry>(auditLogSql(filter))
  if (error) throw error
  const rows = data ?? []
  const entries = rows.slice(0, PAGE).map((row) => ({
    ...row,
    // Only worth a mention when it is someone else
    about: row.about === row.actor ? null : row.about,
  }))
  return { entries, more: rows.length > PAGE }
}
