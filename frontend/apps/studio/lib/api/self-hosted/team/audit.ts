/**
 * The record of who did what in the dashboard. Entries are collected in memory and written
 * together every two seconds, so that recording never slows a request down.
 */
import { ensureMetadataSchema } from '../metadata'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery } from '../query'

export const AUDIT_RETENTION_DAYS = 365

export type AuditEntry = {
  occurredAt?: Date
  actorId?: string | null
  actorEmail?: string | null
  actorRole?: string | null
  /** A short name such as `sign_in`, `member.invite` or `request` */
  action: string
  method?: string | null
  path?: string | null
  status?: number | null
  organizationId?: number | null
  projectRef?: string | null
  ip?: string | null
  detail?: Record<string, unknown>
}

const shared = globalThis as unknown as {
  __socketAuditQueue?: AuditEntry[]
  __socketAuditTimer?: NodeJS.Timeout
}
const queue = (shared.__socketAuditQueue ??= [])

const FLUSH_MS = 2_000
const MAX_QUEUE = 5_000

const clip = (value: string | null | undefined, max: number) =>
  value == null ? null : value.slice(0, max)

export async function flushAudit(): Promise<void> {
  if (queue.length === 0) return
  const entries = queue.splice(0, queue.length)
  const rows = entries.map((entry) => ({
    occurred_at: (entry.occurredAt ?? new Date()).toISOString(),
    actor_id: clip(entry.actorId, 100),
    actor_email: clip(entry.actorEmail, 254),
    actor_role: clip(entry.actorRole, 40),
    action: clip(entry.action, 100),
    method: clip(entry.method, 10),
    path: clip(entry.path, 500),
    status: entry.status ?? null,
    organization_id: entry.organizationId ?? null,
    project_ref: clip(entry.projectRef, 100),
    ip: clip(entry.ip, 100),
    detail: entry.detail ?? {},
  }))
  try {
    await ensureMetadataSchema()
    const { error } = await runWithDefaultStack(() =>
      executeQuery({
        query: `
          INSERT INTO _socket_metadata.dashboard_audit_log
            (occurred_at, actor_id, actor_email, actor_role, action, method, path, status,
             organization_id, project_ref, ip, detail)
          SELECT occurred_at, actor_id, actor_email, actor_role, action, method, path, status,
                 -- An entry belongs to the organization it names, to that of its project, or
                 -- to the one in its address, so that each organization sees its own log
                 coalesce(
                   row.organization_id,
                   (SELECT p.organization_id FROM _socket_metadata.projects p WHERE p.ref = row.project_ref),
                   (SELECT o.id FROM _socket_metadata.organizations o
                    WHERE o.slug = substring(row.path from '^/api/platform/organizations/([^/]+)')),
                   CASE WHEN substring(row.path from '^/api/platform/organizations/([^/]+)')
                             IN ('default-org-slug', 'default') THEN 1 END
                 ),
                 project_ref, ip, coalesce(detail, '{}'::jsonb)
          FROM jsonb_to_recordset($1::jsonb) AS row(
            occurred_at timestamptz, actor_id text, actor_email text, actor_role text,
            action text, method text, path text, status integer, organization_id integer,
            project_ref text, ip text, detail jsonb)
        `,
        parameters: [JSON.stringify(rows)],
      })
    )
    if (error) throw error
  } catch (error) {
    // Keep them for the next try, unless the database has been away for a long time
    if (queue.length + entries.length <= MAX_QUEUE) queue.unshift(...entries)
    console.error('Could not write the audit log, will try again:', error)
  }
}

/** Adds an entry. Never throws and never waits. */
export function recordAudit(entry: AuditEntry): void {
  queue.push({ ...entry, occurredAt: entry.occurredAt ?? new Date() })
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE)
  if (!shared.__socketAuditTimer) {
    shared.__socketAuditTimer = setTimeout(() => {
      shared.__socketAuditTimer = undefined
      void flushAudit()
    }, FLUSH_MS)
    shared.__socketAuditTimer.unref?.()
  }
}

const KEY_VIEW_QUIET_MS = 10 * 60 * 1000
const keyViews = ((globalThis as any).__socketKeyViews ??= new Map<string, number>()) as Map<
  string,
  number
>

/** Reading these shows a project's secret keys or database password */
const KEY_ROUTES =
  /^\/api\/(platform\/(projects\/[^/]+\/(api-keys|connection|settings|signing-keys\/newest)|props\/project\/[^/]+\/api|organizations\/[^/]+\/projects\/[^/]+\/connection)|v1\/projects\/[^/]+\/api-keys)$/

/**
 * True when a request reads a project's keys and that was not recorded lately. The dashboard
 * reads them on many pages, so one entry per person and project every ten minutes is kept.
 */
export function isKeyViewToRecord(
  method: string,
  pathname: string,
  actorId: string,
  now = Date.now()
): boolean {
  if (method.toUpperCase() !== 'GET' || !KEY_ROUTES.test(pathname)) return false
  const ref = /\/projects?\/([^/]+)/.exec(pathname.replace('/props/project/', '/project/'))?.[1]
  const key = `${actorId}:${ref}`
  const last = keyViews.get(key)
  if (last !== undefined && now - last < KEY_VIEW_QUIET_MS) return false
  if (keyViews.size > 10_000) keyViews.clear()
  keyViews.set(key, now)
  return true
}

/** For tests. */
export function pendingAuditEntries(): AuditEntry[] {
  keyViews.clear()
  return queue
}

export async function pruneAuditLog(): Promise<void> {
  await ensureMetadataSchema()
  await runWithDefaultStack(() =>
    executeQuery({
      query: `DELETE FROM _socket_metadata.dashboard_audit_log
              WHERE occurred_at < NOW() - INTERVAL '${AUDIT_RETENTION_DAYS} days'`,
    })
  )
}

/** Requests that change nothing worth recording, or that are recorded by their own route. */
const NOT_RECORDED = [
  /^\/api\/platform\/telemetry\//,
  /^\/api\/platform\/pg-meta\/[^/]+\/query$/, // recorded by the route, which sees the SQL
  /^\/api\/platform\/storage\/[^/]+\/buckets\/[^/]+\/objects\/(list|sign|sign-multi|download|public-url)$/,
  /^\/api\/platform\/projects\/[^/]+\/api-keys\/temporary$/,
  /^\/api\/platform\/projects\/[^/]+\/signing-keys$/, // recorded by the route, with the step
  // A change that Project Copilot proposed is recorded by the route, with its SQL
  /^\/api\/platform\/project-api\/[^/]+\/project-copilot\/(sessions|changes)(\/|$)/,
  /^\/api\/ai\//,
  /^\/api\/self-hosted\/sign-(in|out)$/, // recorded by the routes, with the outcome
  // Members, invitations, passwords and two-step sign-in: recorded by the routes, by name
  /^\/api\/platform\/organizations\/[^/]+\/members(\/|$)/,
  /^\/api\/self-hosted\/(password|two-step)$/,
]

/**
 * Requests the dashboard sends by itself to draw a page, although they are not GETs. A refusal
 * of one of these is not written down: a read-only member opening a page would fill the log.
 */
const ASKED_BY_PAGES = [
  /^\/api\/platform\/pg-meta\/[^/]+\/query$/,
  /^\/api\/platform\/storage\/[^/]+\/buckets\/[^/]+\/objects\/(list|sign|sign-multi|download|public-url)$/,
  /^\/api\/platform\/projects\/[^/]+\/api-keys\/temporary$/,
  /^\/api\/platform\/telemetry\//,
  /^\/api\/ai\//,
]

/** Whether a refused request goes into the audit log. */
export function isRecordedRefusal(method: string, pathname: string): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return false
  if (!pathname.startsWith('/api/')) return false
  return !ASKED_BY_PAGES.some((route) => route.test(pathname))
}

export function isRecordedRequest(method: string, pathname: string): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return false
  if (!pathname.startsWith('/api/')) return false
  return !NOT_RECORDED.some((route) => route.test(pathname))
}

const VERBS: Record<string, string> = {
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
}

/** A short name for a request, such as `storage.delete` or `members.create`. */
export function actionName(method: string, pathname: string): string {
  const parts = pathname.split('/').filter(Boolean) // api, platform, <family>, <id>, ...
  const verb = VERBS[method.toUpperCase()] ?? method.toLowerCase()
  let family = parts[2] ?? 'dashboard'
  if (parts[1] === 'self-hosted') family = parts[2] ?? 'server'
  else if (parts[1] === 'v1') family = parts[4] ?? parts[2] ?? 'project'
  else if (parts[2] === 'organizations') family = parts[4] ?? 'organization'
  else if (parts[2] === 'projects') family = parts[4] ?? 'project'
  else if (parts[2] === 'profile') family = parts[3] ?? 'profile'
  if (/^(pause|restore)$/.test(family)) return `project.${family}`
  return `${family.replace(/[^a-z0-9-]/gi, '')}.${verb}`
}

/**
 * Whether SQL only reads. Used to keep the many queries the dashboard runs to draw its pages
 * out of the audit log. When in doubt the answer is no, and the statement is recorded.
 */
export function isReadOnlySql(sql: unknown): boolean {
  if (typeof sql !== 'string') return false
  const text = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
  const statements = text
    .split(';')
    .map((statement) => statement.trim().toLowerCase())
    .filter(Boolean)
  if (statements.length === 0) return true
  return statements.every((statement) => {
    if (/^(show|explain(?!\s+\(?\s*analy[sz]e)|values|table)\b/.test(statement)) return true
    if (
      /^(set\s+(local\s+)?(search_path|statement_timeout|role)|begin|commit|rollback|start\s+transaction)\b/.test(
        statement
      )
    ) {
      return true
    }
    if (!/^(select|with)\b/.test(statement)) return false
    return !/\b(insert\s+into|update\s+[^\s]+\s+set|delete\s+from|merge\s+into|into\s+(temp|temporary|unlogged)?\s*\w+\s+from|nextval|setval|pg_terminate_backend|pg_cancel_backend|lo_import|lo_export|dblink|copy)\b/.test(
      statement
    )
  })
}

export type AuditRow = {
  id: string
  occurred_at: string
  actor_id: string | null
  actor_email: string | null
  actor_role: string | null
  action: string
  method: string | null
  path: string | null
  status: number | null
  organization_id: number | null
  organization_slug: string | null
  project_ref: string | null
  ip: string | null
  detail: Record<string, unknown>
}

export async function listAudit(filter: {
  organizationId?: number
  /** Also entries that belong to no organization, such as sign-ins */
  withServerWide?: boolean
  actorId?: string
  from?: string
  to?: string
  limit?: number
}): Promise<AuditRow[]> {
  await flushAudit()
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<AuditRow>({
      query: `
        SELECT a.id::text, a.occurred_at, a.actor_id, a.actor_email, a.actor_role, a.action,
               a.method, a.path, a.status, a.organization_id, o.slug AS organization_slug,
               a.project_ref, a.ip, a.detail
        FROM _socket_metadata.dashboard_audit_log a
        LEFT JOIN _socket_metadata.organizations o ON o.id = a.organization_id
        WHERE ($1::int IS NULL OR a.organization_id = $1::int
               OR ($6::boolean AND a.organization_id IS NULL))
          AND ($2::text IS NULL OR a.actor_id = $2::text)
          AND a.occurred_at >= coalesce($3::timestamptz, NOW() - INTERVAL '1 day')
          AND a.occurred_at <= coalesce($4::timestamptz, NOW())
        ORDER BY a.occurred_at DESC, a.id DESC
        LIMIT $5::int
      `,
      parameters: [
        filter.organizationId ?? null,
        filter.actorId ?? null,
        filter.from ?? null,
        filter.to ?? null,
        Math.min(Math.max(filter.limit ?? 1000, 1), 5000),
        filter.withServerWide ?? false,
      ],
    })
  )
  if (error) throw error
  return data ?? []
}

const THINGS: Record<string, string> = {
  'access-tokens': 'an access token',
  auth: 'the sign-in settings of the project',
  backups: 'a backup',
  branches: 'a branch',
  database: 'the database',
  organization: 'the organization',
  'pg-meta': 'the database structure',
  profile: 'their profile',
  project: 'the project',
  'project-api': 'the AI service',
  projects: 'a project',
  storage: 'storage',
  updates: 'an update of Socket',
}

/** What an entry says in the list, in plain words. The short name stays in its details. */
export function auditLabel(action: string, detail: Record<string, unknown> = {}): string {
  const text = (key: string) => (typeof detail[key] === 'string' ? (detail[key] as string) : '')
  const member = text('member') || 'a member'
  const named: Record<string, string> = {
    sign_in: 'Signed in',
    'sign_in.failed': text('login')
      ? `Sign-in failed for "${text('login')}"`
      : detail.step === 'code'
        ? 'Sign-in failed: wrong code'
        : 'Sign-in failed',
    sign_out: 'Signed out',
    'member.invite': `Invited ${member}${text('role') ? ` as ${text('role')}` : ''}`,
    'member.invite_revoke': `Took back the invitation of ${member}`,
    'member.join': 'Joined the organization',
    'member.role': `Made ${member} ${text('role') || 'another role'}`,
    'member.remove': `Removed ${member}`,
    'member.leave': 'Left the organization',
    'member.reset_two_step': `Turned off two-step sign-in for ${member}`,
    'member.password_link': `Made a new-password link for ${member}`,
    'password.change': 'Changed their password',
    'password.reset_by_link': 'Set a new password with a link',
    'two_step.on': 'Turned on two-step sign-in',
    'two_step.off': 'Turned off two-step sign-in',
    'two_step.reset': `Two-step sign-in turned off on the server for ${text('target') || 'a login'}`,
    'sessions.end': `Signed out on the server: ${text('target') || 'a login'}`,
    'keys.view': 'Viewed the API keys',
    'sql.run': 'Ran SQL that changes something',
    'database.import': 'Imported a database file',
    'organization.create': 'Created an organization',
    'profile.update': 'Changed their profile',
    'project.pause': 'Paused the project',
    'project.restore': 'Resumed the project',
  }
  let label = named[action]
  if (!label) {
    const [thing, verb] = action.split('.')
    const verbs: Record<string, string> = {
      create: 'Added to',
      update: 'Changed',
      delete: 'Deleted from',
    }
    label = verbs[verb] ? `${verbs[verb]} ${THINGS[thing] ?? thing}` : action
  }
  return text('refused') ? `Refused: ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label
}

/** The shape the audit pages of the dashboard read. */
export function toAuditLog(row: AuditRow) {
  return {
    occurred_at: row.occurred_at,
    action: {
      name: auditLabel(row.action, row.detail),
      metadata: [
        {
          event: row.action,
          ...(row.method ? { method: row.method } : {}),
          ...(row.path ? { route: row.path } : {}),
          ...(row.status != null ? { status: row.status } : {}),
          ...row.detail,
        },
      ],
    },
    actor: {
      id: row.actor_id ?? '',
      type: row.actor_id ? 'user' : 'unknown',
      metadata: [
        {
          email: row.actor_email ?? undefined,
          ip: row.ip ?? undefined,
          role: row.actor_role ?? undefined,
        },
      ],
    },
    target: {
      description: row.path ?? row.action,
      metadata: {
        org_slug: row.organization_slug ?? undefined,
        project_ref: row.project_ref,
        ref: row.project_ref,
        slug: row.organization_slug,
      },
    },
  }
}
