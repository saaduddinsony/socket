// The Issues list: the problems the health checks found, open and ended.
//
// A problem is one row from the minute it is first seen to the minute it is over. While
// it lasts the row is only updated, so there is one alert when it begins and one when it
// ends, however long it lasts.

import { runWithDefaultStack } from './project-stack'
import { databaseMark } from './server-keys'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import type { CheckName, Finding, Severity } from './health-checks'

// Socket's own tables are in the default database, whichever project is asked about
function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export type IssueRow = {
  id: string
  key: string
  check_name: CheckName
  severity: Severity
  title: string
  detail: string
  project_ref: string | null
  link: string | null
  opened_at: string
  last_seen_at: string
  ended_at: string | null
  misses: number
  open_alert: string | null
  end_alert: string | null
  alert_tries: number
}

export type Issue = {
  id: string
  check: CheckName
  severity: Severity
  title: string
  detail: string
  projectRef: string | null
  link: string | null
  openedAt: string
  endedAt: string | null
  /** 'sent', what went wrong, or null when no alert was tried */
  openAlert: string | null
  endAlert: string | null
}

/** A problem must be gone for this many checks in a row before it counts as over */
export const MISSES_TO_END = 2
const KEEP_ENDED_DAYS = 30

// The database the table was prepared in, see `databaseMark`
let readyFor: string | null = null

export async function ensureIssuesTable() {
  const mark = databaseMark()
  if (readyFor === mark) return
  const { error } = await executeQuery({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.issues (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        key text NOT NULL,
        check_name text NOT NULL,
        severity text NOT NULL,
        title text NOT NULL,
        detail text NOT NULL DEFAULT '',
        project_ref text,
        link text,
        opened_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        ended_at timestamptz,
        misses integer NOT NULL DEFAULT 0,
        open_alert text,
        end_alert text,
        alert_tries integer NOT NULL DEFAULT 0
      );
      -- One open row per problem
      CREATE UNIQUE INDEX IF NOT EXISTS issues_open_key_idx
        ON _socket_metadata.issues (key) WHERE ended_at IS NULL;
      CREATE INDEX IF NOT EXISTS issues_ended_at_idx ON _socket_metadata.issues (ended_at);
      REVOKE ALL ON _socket_metadata.issues FROM PUBLIC, anon, authenticated;`,
  })
  if (error) throw error
  readyFor = mark
}

export function resetIssuesTableForTests() {
  readyFor = null
}

export function toIssue(row: IssueRow): Issue {
  return {
    id: row.id,
    check: row.check_name,
    severity: row.severity,
    title: row.title,
    detail: row.detail,
    projectRef: row.project_ref,
    link: row.link,
    openedAt: row.opened_at,
    endedAt: row.ended_at,
    openAlert: row.open_alert,
    endAlert: row.end_alert,
  }
}

export type IssueChanges = {
  open: Finding[]
  update: { id: string; finding: Finding }[]
  miss: string[]
  end: string[]
}

/**
 * Compares what the checks found with the open rows. A check that could not run this
 * time ends nothing: not knowing is not the same as being fine.
 */
export function planIssueChanges(
  openRows: Pick<IssueRow, 'id' | 'key' | 'check_name' | 'misses'>[],
  findings: Finding[],
  ran: CheckName[]
): IssueChanges {
  const found = new Map(findings.map((finding) => [finding.key, finding]))
  const changes: IssueChanges = { open: [], update: [], miss: [], end: [] }
  const openKeys = new Set<string>()
  for (const row of openRows) {
    openKeys.add(row.key)
    const finding = found.get(row.key)
    if (finding) changes.update.push({ id: row.id, finding })
    else if (!ran.includes(row.check_name)) continue
    else if (row.misses + 1 >= MISSES_TO_END) changes.end.push(row.id)
    else changes.miss.push(row.id)
  }
  for (const finding of findings) if (!openKeys.has(finding.key)) changes.open.push(finding)
  return changes
}

export async function listOpenRows(): Promise<IssueRow[]> {
  await ensureIssuesTable()
  const { data, error } = await executeQuery<IssueRow>({
    query: `SELECT * FROM _socket_metadata.issues WHERE ended_at IS NULL ORDER BY opened_at`,
  })
  if (error) throw error
  return data ?? []
}

/** Writes what the checks found. Returns nothing: alerts read the table afterwards. */
export async function recordFindings(findings: Finding[], ran: CheckName[]) {
  const changes = planIssueChanges(await listOpenRows(), findings, ran)
  for (const finding of changes.open) {
    const { error } = await executeQuery({
      query: `
        INSERT INTO _socket_metadata.issues (key, check_name, severity, title, detail, project_ref, link)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (key) WHERE ended_at IS NULL DO NOTHING`,
      parameters: [
        finding.key,
        finding.check,
        finding.severity,
        finding.title,
        finding.detail,
        finding.projectRef,
        finding.link,
      ],
    })
    if (error) throw error
  }
  for (const { id, finding } of changes.update) {
    // The numbers in the title move while the problem lasts ("91% full", "93% full")
    const { error } = await executeQuery({
      query: `
        UPDATE _socket_metadata.issues
        SET last_seen_at = now(), misses = 0, severity = $2, title = $3, detail = $4, link = $5
        WHERE id = $1::uuid`,
      parameters: [id, finding.severity, finding.title, finding.detail, finding.link],
    })
    if (error) throw error
  }
  if (changes.miss.length) {
    const { error } = await executeQuery({
      query: `UPDATE _socket_metadata.issues SET misses = misses + 1 WHERE id = ANY($1::uuid[])`,
      parameters: [`{${changes.miss.join(',')}}`],
    })
    if (error) throw error
  }
  if (changes.end.length) {
    const { error } = await executeQuery({
      query: `UPDATE _socket_metadata.issues SET ended_at = now() WHERE id = ANY($1::uuid[])`,
      parameters: [`{${changes.end.join(',')}}`],
    })
    if (error) throw error
  }
  await executeQuery({
    query: `DELETE FROM _socket_metadata.issues WHERE ended_at < now() - interval '${KEEP_ENDED_DAYS} days'`,
  })
  return changes
}

/** Open problems, and those that ended in the last days. Server-wide ones and this project's. */
export async function listIssues(projectRef: string, endedDays = 7): Promise<Issue[]> {
  await ensureIssuesTable()
  const days = Math.min(Math.max(Math.floor(endedDays), 0), KEEP_ENDED_DAYS)
  const { data, error } = await executeQuery<IssueRow>({
    // The default project is the server itself, so it sees every project's problems
    query: `
      SELECT * FROM _socket_metadata.issues
      WHERE (project_ref IS NULL OR project_ref = $1 OR $1 = 'default')
        AND (ended_at IS NULL OR ended_at > now() - make_interval(days => $2))
      ORDER BY (ended_at IS NULL) DESC,
               CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
               opened_at DESC
      LIMIT 500`,
    parameters: [projectRef, days],
  })
  if (error) throw error
  return (data ?? []).map(toIssue)
}

/** Rows that still owe an alert: opened and not told, or ended after having been told. */
export async function listRowsOwingAlerts(maxTries: number): Promise<IssueRow[]> {
  await ensureIssuesTable()
  const { data, error } = await executeQuery<IssueRow>({
    query: `
      SELECT * FROM _socket_metadata.issues
      WHERE alert_tries < $1
        AND ((ended_at IS NULL AND open_alert IS DISTINCT FROM 'sent')
          OR (ended_at IS NOT NULL AND open_alert = 'sent' AND end_alert IS DISTINCT FROM 'sent'
              AND ended_at > now() - interval '1 day'))
      ORDER BY opened_at
      LIMIT 50`,
    parameters: [maxTries],
  })
  if (error) throw error
  return data ?? []
}

export async function markAlert(id: string, which: 'open' | 'end', result: string) {
  const column = which === 'open' ? 'open_alert' : 'end_alert'
  const { error } = await executeQuery({
    // A new kind of alert starts counting its tries again
    query: `
      UPDATE _socket_metadata.issues
      SET ${column} = $2, alert_tries = CASE WHEN $2 = 'sent' THEN 0 ELSE alert_tries + 1 END
      WHERE id = $1::uuid`,
    parameters: [id, result.slice(0, 500)],
  })
  if (error) throw error
}
