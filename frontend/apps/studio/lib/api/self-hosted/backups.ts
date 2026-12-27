import crypto from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import { access, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  callProvisioner,
  currentStack,
  type ProjectStack,
  provisionerConfigured,
  runWithProjectStack,
} from './project-stack'
import { executeQuery } from './query'

// Everything here is about the data of the current request's project: the default
// one, or a project that has a stack of its own. Projects of the old kind are schemas
// of the default database, so they share its backups.
//
// The work itself (reading the database and the uploaded files, the off-server copy,
// a restore) is done by the backup worker, a container the project helper starts with
// that project's volumes: see provisioner/backup/job.mjs. It writes what it does into
// the backup folder, which Studio shares. So this module starts jobs and reads files.

/** The refs Socket gives to projects with a stack of their own. Nothing else names a folder. */
const PROJECT_REF_PATTERN = /^[a-z][a-z0-9]{3,39}$/
const HOUR = 60 * 60 * 1000
const BACKUP_NAME =
  /^socket-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-(scheduled|manual|moment)\.dump$/
const LAST_ERROR_FILE = 'last-error.json'
/** A worker that wrote nothing for this long has died. The same rule as provisioner/backup/lib.mjs. */
const JOB_STALE_AFTER = 90_000
const KEY_PREFIX = 'sbk1_'

/** `moment` is the copy that going back to a minute made of that minute. */
export type BackupKind = 'scheduled' | 'manual' | 'moment'
export type BackupFile = {
  name: string
  kind: BackupKind
  createdAt: string
  /** Size of the database part. 0 for a backup that is only in the off-server storage. */
  sizeBytes: number
  /** On this server */
  local: boolean
  /** In the off-server storage */
  offsite: boolean
  /** Why the off-server copy of a backup on this server is missing, when it failed */
  offsiteError: string | null
  /** Uploaded files in this backup. Null for a backup made before files were part of one. */
  files: { count: number; bytes: number } | null
  /** The major version of Postgres it was made of. Null when only the off-server copy knows. */
  postgres: number | null
  /** The files were in an S3 bucket, so the backup does not hold them */
  filesOutside: boolean
}
export type BackupJobStep = {
  key: string
  label: string
  state: 'waiting' | 'running' | 'done' | 'skipped' | 'failed'
  done?: number
  total?: number
  unit?: 'tables' | 'files' | 'bytes' | 'objects' | 'backups'
  bytes?: number
  /** How far the step is when the count alone would mislead */
  percent?: number
  note?: string
}
export type BackupJob = {
  id: string
  type: 'backup' | 'restore' | 'undo' | 'pitr-on' | 'postgres-move' | 'postgres-undo'
  state: 'running' | 'done' | 'failed'
  backup: string | null
  /** Set on a restore to a chosen minute */
  moment?: string
  /** Set on a move between Postgres versions: the one it goes to */
  postgres?: number
  startedAt: string
  finishedAt: string | null
  error: string | null
  steps: BackupJobStep[]
}
export type RestoreRecord = {
  at: string
  backup: string
  state: 'restored' | 'undone' | 'kept'
  /** Until when the data from before the restore is kept */
  undoUntil: string
  canUndo: boolean
  /** Set after a restore of a backup that another server made */
  otherServer: { keysDiffer: boolean } | null
}
export type OffsiteStatus = {
  configured: boolean
  enabled: boolean
  endpoint: string | null
  bucket: string | null
  region: string | null
  prefix: string | null
  accessKeyId: string | null
  keyId: string | null
  retentionDays: number
}
/** Going back to any minute: every change is saved, within a size limit. */
export type PitrStatus = {
  enabled: boolean
  /** The earliest moment the project can go back to. Null while there is none. */
  from: string | null
  archiveBytes: number
  maxBytes: number
  days: number
  /** When the space for saved changes ran out, if it did */
  gapAt: string | null
  error: string | null
  checkedAt: string | null
}
export type BackupStatus = {
  enabled: boolean
  running: boolean
  job: BackupJob | null
  intervalHours: number
  retentionDays: number
  undoDays: number
  lastError: { message: string; at: string } | null
  backups: BackupFile[]
  restore: RestoreRecord | null
  /** A restore of one of this project's backups into a new project that is under way */
  newProject: {
    ref: string
    name: string
    state: 'creating' | 'restoring' | 'done' | 'failed'
    error?: string
  } | null
  offsite: OffsiteStatus
  pitr: PitrStatus
  /**
   * Set for a project on a joined server. Its backups are made and kept here, on the main
   * server. They can be restored into a new project, not in place, and it cannot go back to
   * any minute.
   */
  onJoinedServer: boolean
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

const isOnJoinedServer = () => currentStack().kind !== 'default' && !!currentStack().serverId
export const currentRef = () => (currentStack().kind === 'default' ? 'default' : currentStack().ref)
/** The folder of the current project's backups. */
export const getBackupDir = () => {
  const stack = currentStack()
  return stack.kind === 'default' ? getBaseDir() : projectBackupDir(stack.ref)
}
/** 0 turns scheduled backups off. */
const getIntervalHours = () => getNumber(process.env.SOCKET_BACKUP_INTERVAL_HOURS, 24)
const getRetentionDays = () => Math.max(1, getNumber(process.env.SOCKET_BACKUP_RETENTION_DAYS, 7))
const getOffsiteRetentionDays = () =>
  Math.max(1, getNumber(process.env.SOCKET_BACKUP_OFFSITE_RETENTION_DAYS, 30))
const getUndoDays = () => Math.max(1, getNumber(process.env.SOCKET_RESTORE_UNDO_DAYS, 3))
const getPitrDays = () => Math.max(1, getNumber(process.env.SOCKET_PITR_DAYS, 7))
const getPitrMaxGb = () => Math.max(0.1, getNumber(process.env.SOCKET_PITR_MAX_GB, 10))

/** The route handlers and the scheduler are separate bundles, so share through globalThis. */
const shared = globalThis as unknown as {
  __socketBackupsStarting?: Set<string>
  __socketNewProjectRestores?: Map<string, NonNullable<BackupStatus['newProject']>>
}
const starting = () => (shared.__socketBackupsStarting ??= new Set<string>())
const newProjectRestores = () => (shared.__socketNewProjectRestores ??= new Map())

export function resetBackupsForTests() {
  starting().clear()
  newProjectRestores().clear()
}

async function isWritable(dir: string) {
  try {
    await access(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return null
  }
}

async function writeJson(file: string, value: unknown) {
  await writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

type Manifest = {
  database?: { postgres?: number }
  files?: {
    included: boolean
    outside?: boolean
    count?: number
    bytes?: number
  }
  offsite?: { state: 'done' | 'failed'; error?: string } | null
}
type OffsiteIndex = { backups: { name: string; sizeBytes: number }[] }

/** Backups on this server and in the off-server storage, newest first. */
export async function listBackups(): Promise<BackupFile[]> {
  const dir = getBackupDir()
  if (!dir) return []

  let entries: Dirent[] = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    // A project's folder is made by its first backup
  }

  const backups = new Map<string, BackupFile>()
  for (const entry of entries) {
    const parsed = entry.isFile() ? parseBackupName(entry.name) : null
    if (!parsed) continue
    const { size } = await stat(path.join(dir, entry.name))
    const manifest = await readJson<Manifest>(
      path.join(dir, entry.name.replace(/\.dump$/, '.json'))
    )
    backups.set(entry.name, {
      name: entry.name,
      sizeBytes: size,
      local: true,
      offsite: manifest?.offsite?.state === 'done',
      offsiteError: manifest?.offsite?.state === 'failed' ? (manifest.offsite.error ?? null) : null,
      files: manifest?.files?.included
        ? { count: manifest.files.count ?? 0, bytes: manifest.files.bytes ?? 0 }
        : null,
      // Backups from before Socket ran two versions do not say, and are all of 15
      postgres: manifest?.database?.postgres ?? 15,
      filesOutside: manifest?.files?.outside === true,
      ...parsed,
    })
  }

  // What the worker last saw in the off-server storage
  const index = await readJson<OffsiteIndex>(path.join(dir, 'offsite-index.json'))
  for (const remote of index?.backups ?? []) {
    const parsed = parseBackupName(remote.name)
    if (!parsed) continue
    const local = backups.get(remote.name)
    if (local) local.offsite = true
    else {
      backups.set(remote.name, {
        name: remote.name,
        sizeBytes: 0,
        local: false,
        offsite: true,
        offsiteError: null,
        files: null,
        postgres: null,
        filesOutside: false,
        ...parsed,
      })
    }
  }
  return [...backups.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

type JobFile = BackupJob & { updatedAt?: string }

export async function readJob(dir: string): Promise<{ job: BackupJob | null; running: boolean }> {
  const file = await readJson<JobFile>(path.join(dir, 'job.json'))
  if (!file) return { job: null, running: false }
  const { updatedAt, ...job } = file
  const alive =
    job.state === 'running' &&
    Date.now() - new Date(updatedAt || job.startedAt).getTime() < JOB_STALE_AFTER
  if (job.state === 'running' && !alive) {
    return {
      job: {
        ...job,
        state: 'failed',
        error:
          'The backup worker stopped before it was done. Nothing was changed by the part that did not finish.',
      },
      running: false,
    }
  }
  return { job, running: alive }
}

type RestoreFile = {
  at: string
  backup: string
  database: string
  before: string | null
  state: 'restored' | 'undone' | 'kept'
  undoUntil: string
  otherServer: {
    keysDiffer: boolean
    jwtSecret: string | null
    anonKey: string | null
    serviceKey: string | null
  } | null
}

type OffsiteFile = {
  enabled: boolean
  storage: {
    endpoint: string
    bucket: string
    region: string
    prefix: string
    accessKeyId: string
    secretAccessKey: string
  }
  key: string
}

const offsiteFile = () => path.join(getBaseDir() ?? '', 'offsite.json')

function backupKeyId(key: string) {
  const bytes = Buffer.from(key.slice(KEY_PREFIX.length), 'base64url')
  return crypto
    .createHash('sha256')
    .update('socket-backup-key-id:')
    .update(bytes)
    .digest('hex')
    .slice(0, 12)
}

export async function getOffsiteStatus(): Promise<OffsiteStatus> {
  const saved = getBaseDir() ? await readJson<OffsiteFile>(offsiteFile()) : null
  return {
    configured: !!saved?.storage,
    enabled: !!saved?.enabled,
    endpoint: saved?.storage?.endpoint ?? null,
    bucket: saved?.storage?.bucket ?? null,
    region: saved?.storage?.region ?? null,
    prefix: saved?.storage?.prefix ?? null,
    accessKeyId: saved?.storage?.accessKeyId ?? null,
    keyId: saved?.key ? backupKeyId(saved.key) : null,
    retentionDays: getOffsiteRetentionDays(),
  }
}

export async function getBackupStatus(): Promise<BackupStatus> {
  const dir = getBackupDir()
  // A project's own folder is made by its first backup, so the base folder decides
  const base = getBaseDir()
  const enabled = !!dir && !!base && (await isWritable(base)) && provisionerConfigured()

  let lastError: BackupStatus['lastError'] = null
  let job: BackupStatus['job'] = null
  let running = false
  let restore: BackupStatus['restore'] = null
  if (dir && enabled) {
    lastError = await readJson(path.join(dir, LAST_ERROR_FILE))
    ;({ job, running } = await readJob(dir))
    const record = await readJson<RestoreFile>(path.join(dir, 'restore.json'))
    if (record) {
      restore = {
        at: record.at,
        backup: record.backup,
        state: record.state,
        undoUntil: record.undoUntil,
        canUndo: record.state === 'restored' && !!record.before,
        otherServer: record.otherServer ? { keysDiffer: record.otherServer.keysDiffer } : null,
      }
    }
  }

  const saved =
    dir && enabled ? await readJson<Partial<PitrStatus>>(path.join(dir, 'pitr.json')) : null
  const pitr: PitrStatus = {
    enabled: !!saved?.enabled,
    from: (saved?.enabled && !saved.gapAt && saved.from) || null,
    archiveBytes: saved?.archiveBytes ?? 0,
    maxBytes: saved?.maxBytes ?? getPitrMaxGb() * 1024 ** 3,
    days: saved?.days ?? getPitrDays(),
    gapAt: saved?.gapAt ?? null,
    error: saved?.error ?? null,
    checkedAt: saved?.checkedAt ?? null,
  }

  return {
    enabled,
    running: running || starting().has(currentRef()),
    job,
    intervalHours: getIntervalHours(),
    retentionDays: getRetentionDays(),
    undoDays: getUndoDays(),
    lastError,
    backups: await listBackups(),
    restore,
    newProject: newProjectRestores().get(currentRef()) ?? null,
    offsite: await getOffsiteStatus(),
    pitr,
    onJoinedServer: isOnJoinedServer(),
  }
}

/** Path of an existing backup on this server, or null. Only names this module knows are accepted. */
export async function getBackupPath(name: string): Promise<string | null> {
  const dir = getBackupDir()
  if (!dir || !parseBackupName(name)) return null
  const backupPath = path.join(dir, name)
  return stat(backupPath).then(
    () => backupPath,
    () => null
  )
}

function assertOnThisServer(what: string) {
  if (isOnJoinedServer()) throw new BackupUnavailableError(what)
}
const NOT_IN_PLACE =
  'A project on a joined server cannot be restored in place. Restore the backup into a new project.'

/** The project helper (provisioner/server.mjs) refuses a second job in the same words. */
const BUSY = 'A backup or restore of this project is already running.'

export function assertAvailable(status: BackupStatus) {
  if (!status.enabled) {
    throw new BackupUnavailableError(
      'Backups need the backups volume and the provisioner service from the current docker-compose.yml. Update it and restart Socket.'
    )
  }
  if (status.running) {
    throw new BackupUnavailableError(BUSY)
  }
}

type JobRequest =
  | { type: 'backup'; kind: BackupKind; offsite?: false }
  | { type: 'delete'; backup: string }
  | { type: 'restore'; backup: string; source: 'local' | 'offsite' }
  | {
      type: 'restore'
      ref: string
      fromRef: string
      backup: string
      source: 'local'
      copy: true
      dropSchemas: string[]
    }
  | { type: 'undo' }
  | { type: 'restore'; moment: string }
  | { type: 'pitr-on' }
  | { type: 'pitr-off' }
  | { type: 'pitr-tick' }
  | { type: 'postgres-check' | 'postgres-move'; postgres: number }
  | { type: 'postgres-undo' | 'postgres-cleanup' }
  | { type: 'offsite-test' }
  | { type: 'offsite-list' }

/**
 * What the worker needs to reach a project on a joined server, whose containers the helper
 * cannot look at. Empty for a project on this server.
 */
function remoteSecrets(stack: ProjectStack = currentStack()) {
  if (stack.kind === 'default' || !stack.serverId) return {}
  return {
    remote: {
      [stack.ref]: {
        dbPassword: stack.postgresPassword,
        jwtSecret: stack.jwtSecret,
        anonKey: stack.anonKey,
        serviceRoleKey: stack.serviceKey,
      },
    },
  }
}

/** Asks the helper to start the worker. Answers once it runs. */
export async function startJob(request: JobRequest) {
  const ref = ('ref' in request && request.ref) || currentRef()
  starting().add(ref)
  try {
    await callProvisioner('POST', '/backup-jobs', {
      ...request,
      ref,
      ...remoteSecrets(),
    })
  } catch (error) {
    starting().delete(ref)
    throw error
  }
  // The worker writes its status within a second of starting
  setTimeout(() => starting().delete(ref), 3000).unref()
}

/** Waits until this project's worker has ended, and returns how. */
export async function waitForWorker(ref: string, seconds: number) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const state = await callProvisioner<{
      running: boolean
      exitCode: number | null
      error?: string
    }>('GET', `/backup-jobs/${ref}`)
    if (!state.running) {
      starting().delete(ref)
      return state
    }
    if (Date.now() > deadline) throw new Error('The backup worker did not finish in time')
    await sleep(1000)
  }
}

/**
 * For work with several steps: waits while another job of the project runs and then starts.
 * A project that was just made is given its first scheduled backup within a minute, which is
 * often when a copy or a restore wants to fill it.
 */
export async function whenFree<T>(start: () => Promise<T>, minutes = 60): Promise<T> {
  const deadline = Date.now() + minutes * 60 * 1000
  for (;;) {
    try {
      return await start()
    } catch (error) {
      const busy = error instanceof Error && error.message === BUSY
      if (!busy || Date.now() > deadline) throw error
    }
    await sleep(1000)
  }
}

/** Starts a backup of everything: database, uploaded files and, when set up, the off-server copy. */
export async function startBackup(kind: BackupKind, { offsite = true } = {}) {
  assertAvailable(await getBackupStatus())
  await startJob({
    type: 'backup',
    kind,
    ...(offsite ? {} : { offsite: false }),
  })
}

/** Makes a backup and waits for it. The updater uses this before it changes anything. */
export async function createBackup(
  kind: BackupKind,
  options: { offsite?: boolean } = {}
): Promise<BackupFile> {
  const dir = getBackupDir()
  const ref = currentRef()
  const since = Date.now()
  await startBackup(kind, options)
  const end = await waitForWorker(ref, 6 * 60 * 60)
  const { job } = await readJob(dir!)
  const made =
    job?.type === 'backup' && new Date(job.startedAt).getTime() >= since - 5000 ? job : null
  const backup = made?.backup
    ? (await listBackups()).find((item) => item.name === made.backup && item.local)
    : undefined
  if (!backup) throw new Error(made?.error || end.error || 'The backup failed')
  return backup
}

/** Runs a scheduled backup if the newest backup on this server is older than the interval. */
export async function runBackupIfDue(now = new Date(), { wait = false } = {}) {
  const { enabled, running, intervalHours, backups } = await getBackupStatus()
  if (!enabled || running || intervalHours === 0) return

  // The copy of a chosen minute is not a backup of today
  const newest = backups.find((backup) => backup.local && backup.kind !== 'moment')
  if (newest && now.getTime() - new Date(newest.createdAt).getTime() < intervalHours * HOUR) return

  await startBackup('scheduled')
  // One project after the other, so that a small server reads one database at a time
  if (wait) await waitForWorker(currentRef(), 6 * 60 * 60)
}

/** Removes one backup, here and in the off-server storage. */
export async function deleteBackup(name: string) {
  if (!parseBackupName(name)) throw new Error('This is not the name of a backup')
  const status = await getBackupStatus()
  assertAvailable(status)
  if (!status.backups.some((backup) => backup.name === name)) throw new Error('Backup not found')
  await startJob({ type: 'delete', backup: name })
  const end = await waitForWorker(currentRef(), 600)
  if (end.exitCode !== 0) throw new Error(end.error || 'The backup could not be removed')
}

/**
 * Puts a backup in place of this project's current data. The current data is kept
 * next to it, so that `undoRestore` can switch back.
 */
export async function restoreBackup(name: string) {
  assertOnThisServer(NOT_IN_PLACE)
  const status = await getBackupStatus()
  assertAvailable(status)
  const backup = status.backups.find((item) => item.name === name)
  if (!backup) throw new Error('Backup not found')
  await startJob({
    type: 'restore',
    backup: name,
    source: backup.local ? 'local' : 'offsite',
  })
}

export async function undoRestore() {
  const status = await getBackupStatus()
  assertAvailable(status)
  if (!status.restore?.canUndo) {
    throw new Error('There is no restore to undo: the data from before it is no longer kept.')
  }
  await startJob({ type: 'undo' })
}

// ---------------------------------------------------------------------------
// Going back to any minute
// ---------------------------------------------------------------------------

const PITR_TICK = 10 * 60 * 1000

/** A moment a person chose, checked against what the project can go back to. */
function assertMoment(value: unknown, status: BackupStatus) {
  const date = new Date(String(value ?? ''))
  if (typeof value !== 'string' || Number.isNaN(date.getTime())) {
    throw new Error('This is not a point in time')
  }
  date.setUTCMilliseconds(0)
  if (!status.pitr.enabled) {
    throw new Error('This project does not save its changes, so it cannot go back to a minute.')
  }
  if (!status.pitr.from) {
    throw new Error(status.pitr.error || 'There is no minute to go back to yet.')
  }
  if (date.getTime() < new Date(status.pitr.from).getTime()) {
    throw new Error('That minute is before the earliest one this project can go back to.')
  }
  if (date.getTime() > Date.now()) throw new Error('This point in time has not come yet')
  return date.toISOString()
}

/**
 * Starts saving every change of this project. The database restarts once, which takes its
 * API offline for some seconds, and a first full copy is made.
 */
export async function enablePitr() {
  assertOnThisServer('Going back to any minute works for projects on the main server only.')
  assertAvailable(await getBackupStatus())
  await startJob({ type: 'pitr-on' })
}

/** Stops saving changes and removes what was saved. Backups are not touched. */
export async function disablePitr() {
  assertAvailable(await getBackupStatus())
  await startJob({ type: 'pitr-off' })
  const end = await waitForWorker(currentRef(), 300)
  if (end.exitCode !== 0) throw new Error(end.error || 'Saving changes could not be turned off')
}

/**
 * Puts this project back to how it was at a chosen moment. The moment is rebuilt as a
 * backup first, then restored like one: the current data is kept and the step can be undone.
 */
export async function restoreToMoment(moment: unknown) {
  assertOnThisServer(NOT_IN_PLACE)
  const status = await getBackupStatus()
  assertAvailable(status)
  await startJob({ type: 'restore', moment: assertMoment(moment, status) })
}

/** Called by the scheduler: looks after the saved changes of this project every ten minutes. */
export async function runPitrTickIfDue(now = new Date(), { wait = false } = {}) {
  const { enabled, running, pitr } = await getBackupStatus()
  if (!enabled || running || !pitr.enabled) return
  if (pitr.checkedAt && now.getTime() - new Date(pitr.checkedAt).getTime() < PITR_TICK) return
  await startJob({ type: 'pitr-tick' })
  if (wait) await waitForWorker(currentRef(), 6 * 60 * 60)
}

/** Removes the data kept from before the last restore. After this the restore cannot be undone. */
export async function dropSafetyCopy() {
  const dir = getBackupDir()
  if (!dir) return false
  const file = path.join(dir, 'restore.json')
  const record = await readJson<RestoreFile>(file)
  if (!record?.before || record.state !== 'restored') return false
  if (!/^[A-Za-z0-9_]{1,63}$/.test(record.before) || record.before === record.database) return false
  const { error } = await executeQuery({
    query: `drop database if exists "${record.before}" with (force)`,
  })
  if (error) throw error
  await writeJson(file, { ...record, state: 'kept', before: null })
  return true
}

/** Called by the scheduler: the data from before a restore is kept for a few days, not for ever. */
export async function dropSafetyCopyIfDue(now = new Date()) {
  const dir = getBackupDir()
  if (!dir) return
  const record = await readJson<RestoreFile>(path.join(dir, 'restore.json'))
  if (!record?.before || record.state !== 'restored') return
  if (now.getTime() < new Date(record.undoUntil).getTime()) return
  const { running } = await readJob(dir)
  if (!running) await dropSafetyCopy()
}

/** The keys of the server a restored backup came from, for the person who moves apps over. */
export async function getOtherServerKeys() {
  const dir = getBackupDir()
  const record = dir ? await readJson<RestoreFile>(path.join(dir, 'restore.json')) : null
  if (!record?.otherServer?.keysDiffer) return null
  const { jwtSecret, anonKey, serviceKey } = record.otherServer
  return { jwtSecret, anonKey, serviceKey }
}

/** The major version of Postgres a project runs, or undefined when it cannot be told. */
export async function postgresMajorOf(ref: string): Promise<number | undefined> {
  const state = await callProvisioner<{ major: number | null }>('GET', `/postgres/${ref}`).catch(
    () => null
  )
  if (state?.major) return state.major
  // The helper knows the containers of this server. On a joined server the database says it.
  const { getProjectStack } = await import('./metadata')
  const stack = await getProjectStack(ref).catch(() => null)
  if (!stack?.serverId) return undefined
  const { data } = await runWithProjectStack(stack, () =>
    executeQuery<{ major: number }>({
      query: `SELECT current_setting('server_version_num')::int / 10000 AS major`,
    })
  )
  return data?.[0]?.major
}

/**
 * Restores a backup of this project into a new project with a stack of its own.
 * Answers at once: making a project takes a minute or two, and the Backups page shows
 * how far it is. `createProject` makes the project and resolves when its services answer.
 */
export async function restoreToNewProject(
  what: string | { moment: unknown },
  projectName: string,
  createProject: (name: string, postgres?: number) => Promise<{ ref: string }>
) {
  const status = await getBackupStatus()
  if (!status.enabled) assertAvailable(status)
  const moment = typeof what === 'string' ? null : assertMoment(what.moment, status)
  const backup =
    typeof what === 'string' ? status.backups.find((item) => item.name === what) : undefined
  if (!moment && !backup) throw new Error('Backup not found')
  const fromRef = currentRef()
  const remote = remoteSecrets()
  const current = newProjectRestores().get(fromRef)
  if (current && current.state !== 'failed') {
    throw new BackupUnavailableError('A restore into a new project is already under way.')
  }

  const entry: NonNullable<BackupStatus['newProject']> = {
    ref: '',
    name: projectName,
    state: 'creating',
  }
  newProjectRestores().set(fromRef, entry)
  const forget = (after: number) =>
    setTimeout(() => {
      if (newProjectRestores().get(fromRef) === entry) newProjectRestores().delete(fromRef)
    }, after).unref()

  void (async () => {
    try {
      // The version the data is from, so that everything in it works as it did. A backup that
      // does not say goes into the newest one, which reads them all.
      const postgres = moment ? await postgresMajorOf(fromRef) : (backup!.postgres ?? undefined)
      const project = await createProject(projectName, postgres)
      entry.ref = project.ref
      entry.state = 'restoring'
      await whenFree(() =>
        callProvisioner('POST', '/backup-jobs', {
          type: 'restore',
          ref: project.ref,
          fromRef,
          ...remote,
          ...(moment
            ? { moment }
            : {
                backup: backup!.name,
                source: backup!.local ? 'local' : 'offsite',
              }),
        })
      )
      const end = await waitForWorker(project.ref, 6 * 60 * 60)
      if (end.exitCode !== 0)
        throw new Error(end.error || 'The restore into the new project failed')
      entry.state = 'done'
      forget(10 * 60 * 1000)
    } catch (error) {
      entry.state = 'failed'
      entry.error = error instanceof Error ? error.message : 'The new project could not be made'
      forget(60 * 60 * 1000)
    }
  })()
}

// ---------------------------------------------------------------------------
// The off-server storage. One for the server: every project's backups go there,
// each project in a folder of its own.
// ---------------------------------------------------------------------------

/**
 * Fills a new project with a backup of the current one, and with what a backup alone does not
 * carry between projects: its roles and the key of its Vault. Waits until that is done.
 */
export async function copyBackupInto(target: string, backup: string, dropSchemas: string[]) {
  await whenFree(() =>
    startJob({
      type: 'restore',
      ref: target,
      fromRef: currentRef(),
      backup,
      source: 'local',
      copy: true,
      dropSchemas,
    })
  )
  const end = await waitForWorker(target, 6 * 60 * 60)
  if (end.exitCode !== 0) throw new Error(end.error || 'The data could not be copied')
}

export type OffsiteInput = {
  endpoint: string
  bucket: string
  region?: string
  prefix?: string
  accessKeyId: string
  /** Left out to keep the saved one */
  secretAccessKey?: string
  /** The key of another server, to read its backups. Left out, a saved key stays or a new one is made. */
  backupKey?: string
}

function assertBackupKey(key: string) {
  const bytes = key.startsWith(KEY_PREFIX)
    ? Buffer.from(key.slice(KEY_PREFIX.length), 'base64url')
    : Buffer.alloc(0)
  if (bytes.length !== 32 || KEY_PREFIX + bytes.toString('base64url') !== key) {
    throw new Error(
      'This is not a Socket backup key. A key starts with "sbk1_" and has 48 characters.'
    )
  }
  return key
}

async function runOffsiteJob(type: 'offsite-test' | 'offsite-list') {
  await callProvisioner('POST', '/backup-jobs', {
    type,
    ref: currentRef(),
    ...remoteSecrets(),
  })
  return waitForWorker(currentRef(), 120)
}

/**
 * Saves the off-server storage and turns it on once a test file went there and came
 * back. Returns the backup key when this call made a new one: it is shown once.
 */
export async function saveOffsite(input: OffsiteInput): Promise<{ newKey: string | null }> {
  const base = getBaseDir()
  if (!base || !(await isWritable(base))) {
    throw new BackupUnavailableError('Backups are not set up on this server.')
  }
  const saved = await readJson<OffsiteFile>(offsiteFile())
  const text = (value: unknown) => String(value ?? '').trim()
  const secretAccessKey = text(input.secretAccessKey) || saved?.storage?.secretAccessKey || ''
  if (!secretAccessKey) throw new Error('The secret access key is missing')

  const givenKey = text(input.backupKey)
  const key = givenKey ? assertBackupKey(givenKey) : saved?.key
  const newKey = key ? null : KEY_PREFIX + crypto.randomBytes(32).toString('base64url')
  const next: OffsiteFile = {
    enabled: false,
    storage: {
      endpoint: text(input.endpoint),
      bucket: text(input.bucket),
      region: text(input.region) || 'us-east-1',
      prefix: text(input.prefix),
      accessKeyId: text(input.accessKeyId),
      secretAccessKey,
    },
    key: key ?? newKey!,
  }
  await writeJson(offsiteFile(), next)

  // The worker checks the fields, writes a file, reads it back and removes it
  const end = await runOffsiteJob('offsite-test')
  if (end.exitCode !== 0) {
    // What worked before keeps working
    if (saved) await writeJson(offsiteFile(), saved)
    else await rm(offsiteFile(), { force: true })
    throw new Error(end.error || 'The off-server storage could not be reached')
  }
  await writeJson(offsiteFile(), { ...next, enabled: true })
  await runOffsiteJob('offsite-list').catch(() => {})
  return { newKey }
}

/** Stops copying backups off the server. What is there stays there. */
export async function disableOffsite() {
  const saved = await readJson<OffsiteFile>(offsiteFile())
  if (saved) await writeJson(offsiteFile(), { ...saved, enabled: false })
}

/** The backup key, for the person who has to write it down. */
export async function revealBackupKey() {
  return (await readJson<OffsiteFile>(offsiteFile()))?.key ?? null
}

/** Reads again which backups the off-server storage holds for this project. */
export async function refreshOffsiteBackups() {
  const { enabled } = await getOffsiteStatus()
  if (!enabled) return
  const end = await runOffsiteJob('offsite-list')
  if (end.exitCode !== 0) throw new Error(end.error || 'The off-server storage could not be read')
}

/** Removes the backups of a project whose data is being removed for good. */
export async function removeProjectBackups(ref: string) {
  const dir = projectBackupDir(ref)
  if (dir) await rm(dir, { recursive: true, force: true })
}
