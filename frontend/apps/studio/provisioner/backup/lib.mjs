// Rules shared by the backup job and its tests. Pure functions: no Docker, no network, no disk.

import crypto from 'node:crypto'

export const BACKUP_NAME =
  /^socket-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-(scheduled|manual)\.dump$/
export const PROJECT_REF = /^[a-z][a-z0-9]{3,39}$/
const DAY = 24 * 60 * 60 * 1000

export function parseBackupName(name) {
  const match = BACKUP_NAME.exec(String(name))
  if (!match) return null
  const [, year, month, day, hour, minute, second, kind] = match
  return { kind, createdAt: `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z` }
}

export function assertBackupName(name) {
  if (!parseBackupName(name)) throw new Error('This is not the name of a Socket backup')
  return String(name)
}

export function toBackupName(date, kind) {
  const stamp = date.toISOString().replace(/[-:]|\.\d{3}/g, '')
  return `socket-${stamp}-${kind}.dump`
}

/** `default`, or the ID of a project with a stack of its own. */
export function assertRef(ref) {
  if (ref !== 'default' && !PROJECT_REF.test(String(ref)))
    throw new Error('This is not a project ID')
  return String(ref)
}

/** The files that make up one backup, from the name of its database part. */
export function backupParts(name) {
  const base = assertBackupName(name).slice(0, -'.dump'.length)
  return { dump: name, manifest: `${base}.json`, files: `${base}.files` }
}

/** Where a project's backups are, under the folder that holds every backup. */
export function backupDirOf(ref) {
  return assertRef(ref) === 'default' ? '' : `projects/${ref}`
}

/** The folder of a project in the off-server storage. */
export function offsiteScope(ref) {
  return assertRef(ref) === 'default' ? 'default' : `projects/${ref}`
}

/** Under which name an uploaded file is kept off the server. It gives nothing of the file's own name away. */
export function offsiteFileKey(scope, relativePath) {
  return `${scope}/files/${crypto.createHash('sha256').update(relativePath).digest('hex')}`
}

/**
 * Scheduled backups past their retention, oldest first. Backups a person made are kept
 * until a person removes them, and the newest backup is never up for deletion.
 * @param {{name: string, kind: string, createdAt: string}[]} backups
 */
export function expiredBackups(backups, retentionDays, now) {
  const newestFirst = [...backups].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return newestFirst
    .slice(1)
    .filter(
      (backup) =>
        backup.kind === 'scheduled' &&
        now.getTime() - new Date(backup.createdAt).getTime() > retentionDays * DAY
    )
    .reverse()
}

export function numberSetting(value, fallback, { min = 0 } = {}) {
  const parsed = Number(value)
  return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed >= min
    ? parsed
    : fallback
}

/** A database name made of another, a word and the time. It stays inside PostgreSQL's 63 bytes. */
export function sideDatabaseName(database, word, date) {
  const stamp = date
    .toISOString()
    .replace(/[-:]|\.\d{3}/g, '')
    .replace('T', '_')
    .replace('Z', '')
  return `${String(database).slice(0, 30)}_${word}_${stamp}`
}

/** A name for use inside double quotes in SQL. */
export function ident(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) throw new Error('Not a name')
  return `"${name.replace(/"/g, '""')}"`
}

export function literal(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * The lines of `pg_restore --list` that a restore into a fresh database must leave out.
 * pg_graphql makes graphql_public.graphql() itself, through an event trigger that a restore
 * adds last, and a fresh database has a public schema already.
 */
export function filterToc(toc) {
  const skip =
    / (ACL|FUNCTION) graphql_public FUNCTION graphql\(| (ACL|FUNCTION) graphql_public graphql\(| SCHEMA - public /
  const lines = toc.split('\n')
  return {
    toc: lines.filter((line) => !skip.test(line)).join('\n'),
    hasGraphql: lines.some((line) => / EXTENSION - pg_graphql /.test(line)),
    entries: lines.filter((line) => line && !line.startsWith(';')).length,
  }
}

/** Statements that only a newer server or tool understands. They are dropped from a restore. */
export const UNKNOWN_TO_OLDER_SERVERS = /^(SET transaction_timeout = |\\(un)?restrict )/

/** What changes in the list of steps when a step moves on. */
export function advance(steps, key, change) {
  return steps.map((step) => (step.key === key ? { ...step, ...change } : step))
}

/** A job whose container died stops saying that it runs. */
export function jobIsAlive(job, now, staleAfterMs = 90_000) {
  return (
    !!job &&
    job.state === 'running' &&
    now.getTime() - new Date(job.updatedAt || job.startedAt).getTime() < staleAfterMs
  )
}
