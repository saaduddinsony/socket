import { constants, createWriteStream, type Dirent } from 'node:fs'
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'

import { pipeTool, startPgTool } from './pg-tools'
import { currentStack } from './project-stack'
import { executeQuery } from './query'

// Everything here is about the database of the current request's project: the default
// one, or the own database of a project that has a stack. Projects of the old kind are
// schemas of the default database, so they share its backups.

/** The refs Socket gives to projects with a stack of their own. Nothing else names a folder. */
const PROJECT_REF_PATTERN = /^[a-z][a-z0-9]{3,39}$/
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** Always leave this much of the disk to the database. */
const MIN_FREE_BYTES = 1024 ** 3
const BACKUP_NAME = /^socket-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-(scheduled|manual)\.dump$/
const LAST_ERROR_FILE = 'last-error.json'

export type BackupKind = 'scheduled' | 'manual'
export type BackupFile = {
  name: string
  kind: BackupKind
  createdAt: string
  sizeBytes: number
}
export type BackupStatus = {
  enabled: boolean
  running: boolean
  intervalHours: number
  retentionDays: number
  lastError: { message: string; at: string } | null
  backups: BackupFile[]
}

export class BackupUnavailableError extends Error {}

function getNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value)
  return value && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** The folder that holds every backup: the default project's files, and `projects/<ref>/`. */
const getBaseDir = () => process.env.SOCKET_BACKUP_DIR

/** Where the backups of one project with a stack of its own are kept. */
export function projectBackupDir(ref: string) {
  const base = getBaseDir()
  if (!base || !PROJECT_REF_PATTERN.test(ref)) return undefined
  return path.join(base, 'projects', ref)
}

/** The folder of the current project's backups. */
const getBackupDir = () => {
  const stack = currentStack()
  return stack.kind === 'default' ? getBaseDir() : projectBackupDir(stack.ref)
}
/** One backup at a time per project. */
const runningKey = () => (currentStack().kind === 'default' ? 'default' : currentStack().ref)
/** 0 turns scheduled backups off. */
const getIntervalHours = () => getNumber(process.env.SOCKET_BACKUP_INTERVAL_HOURS, 24)
const getRetentionDays = () => Math.max(1, getNumber(process.env.SOCKET_BACKUP_RETENTION_DAYS, 7))

/** The route handlers and the scheduler are separate bundles, so share through globalThis. */
const shared = globalThis as unknown as { __socketBackupsRunning?: Set<string> }
const running = () => (shared.__socketBackupsRunning ??= new Set<string>())

async function isWritable(dir: string) {
  try {
    await access(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function parseBackupName(name: string): Pick<BackupFile, 'kind' | 'createdAt'> | null {
  const match = BACKUP_NAME.exec(name)
  if (!match) return null
  const [, year, month, day, hour, minute, second, kind] = match
  return {
    kind: kind as BackupKind,
    createdAt: `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`,
  }
}

export function toBackupName(date: Date, kind: BackupKind) {
  const stamp = date.toISOString().replace(/[-:]|\.\d{3}/g, '')
  return `socket-${stamp}-${kind}.dump`
}

/**
 * Scheduled backups past their retention, oldest first. Manual ones are kept
 * until someone removes them, and the newest backup is never up for deletion.
 */
export function getExpiredBackups(backups: BackupFile[], retentionDays: number, now: Date) {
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

export async function listBackups(): Promise<BackupFile[]> {
  const dir = getBackupDir()
  if (!dir) return []

  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const backups: BackupFile[] = []
  for (const entry of entries) {
    const parsed = entry.isFile() ? parseBackupName(entry.name) : null
    if (!parsed) continue
    const { size } = await stat(path.join(dir, entry.name))
    backups.push({ name: entry.name, sizeBytes: size, ...parsed })
  }
  return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function getBackupStatus(): Promise<BackupStatus> {
  const dir = getBackupDir()
  // A project's own folder is made by its first backup, so the base folder decides
  const base = getBaseDir()
  const enabled = !!dir && !!base && (await isWritable(base))

  let lastError: BackupStatus['lastError'] = null
  if (enabled) {
    try {
      lastError = JSON.parse(await readFile(path.join(dir, LAST_ERROR_FILE), 'utf8'))
    } catch {
      // No file means the last backup worked
    }
  }

  return {
    enabled,
    running: running().has(runningKey()),
    intervalHours: getIntervalHours(),
    retentionDays: getRetentionDays(),
    lastError,
    backups: await listBackups(),
  }
}

/** Path of an existing backup, or null. Only names this module writes are accepted. */
export async function getBackupPath(name: string): Promise<string | null> {
  const dir = getBackupDir()
  if (!dir || !parseBackupName(name)) return null
  const backupPath = path.join(dir, name)
  return stat(backupPath).then(
    () => backupPath,
    () => null
  )
}

async function assertEnoughDiskSpace(dir: string) {
  const { data, error } = await executeQuery<{ size: string }>({
    query: 'select pg_database_size(current_database())::text as size',
  })
  if (error) throw error

  // A compressed dump is smaller than the database, so this errs on the safe side
  const needed = Number(data[0].size) + MIN_FREE_BYTES
  const { bavail, bsize } = await statfs(dir)
  if (bavail * bsize < needed) {
    const toGb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1)
    throw new Error(
      `Not enough disk space for a backup: ${toGb(bavail * bsize)} GB free, ${toGb(needed)} GB needed.`
    )
  }
}

/** Backs up the whole database, checks that the archive can be read, then keeps it. */
export async function createBackup(kind: BackupKind): Promise<BackupFile> {
  const dir = getBackupDir()
  const base = getBaseDir()
  if (!dir || !base || !(await isWritable(base))) {
    throw new BackupUnavailableError(
      'Backups need the backups volume from the current docker-compose.yml. Update it and restart Socket.'
    )
  }
  const key = runningKey()
  if (running().has(key)) {
    throw new BackupUnavailableError('A backup is already running.')
  }
  running().add(key)

  const now = new Date()
  const name = toBackupName(now, kind)
  const backupPath = path.join(dir, name)
  const partialPath = `${backupPath}.partial`

  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    // Left behind if Studio was stopped during a backup
    for (const file of await readdir(dir)) {
      if (file.endsWith('.dump.partial')) await rm(path.join(dir, file), { force: true })
    }

    await assertEnoughDiskSpace(dir)
    await pipeTool(
      startPgTool('pg_dump', ['--format=custom']),
      createWriteStream(partialPath, { mode: 0o600 })
    )
    const check = startPgTool('pg_restore', ['--list', partialPath])
    check.process.stdout?.resume()
    await check.done

    await rename(partialPath, backupPath)
    await rm(path.join(dir, LAST_ERROR_FILE), { force: true })

    for (const expired of getExpiredBackups(await listBackups(), getRetentionDays(), now)) {
      await rm(path.join(dir, expired.name), { force: true })
    }

    const { size } = await stat(backupPath)
    return {
      name,
      kind,
      createdAt: parseBackupName(name)!.createdAt,
      sizeBytes: size,
    }
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => {})
    const message = error instanceof Error ? error.message : 'Backup failed'
    await writeFile(
      path.join(dir, LAST_ERROR_FILE),
      JSON.stringify({ message, at: now.toISOString() })
    ).catch(() => {})
    throw error
  } finally {
    running().delete(key)
  }
}

/** Runs a scheduled backup if the newest backup is older than the interval. */
export async function runBackupIfDue(now = new Date()) {
  const { enabled, running, intervalHours, backups } = await getBackupStatus()
  if (!enabled || running || intervalHours === 0) return

  const newest = backups[0]
  if (newest && now.getTime() - new Date(newest.createdAt).getTime() < intervalHours * HOUR) return

  await createBackup('scheduled')
}

/** Removes the backups of a project whose data is being removed for good. */
export async function removeProjectBackups(ref: string) {
  const dir = projectBackupDir(ref)
  if (dir) await rm(dir, { recursive: true, force: true })
}
