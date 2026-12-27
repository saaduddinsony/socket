import path from 'node:path'

import {
  assertAvailable,
  type BackupJob,
  currentRef,
  getBackupDir,
  getBackupStatus,
  readJob,
  readJson,
  startJob,
  waitForWorker,
} from './backups'
import { getSocketProjects } from './metadata'
import { callProvisioner, provisionerConfigured } from './project-stack'
import { NEWEST_POSTGRES } from '@/lib/postgres-versions'

// Which Postgres a project runs, and moving it to a newer one. The work is done by the backup
// worker (provisioner/backup/moves.mjs), which writes how far it is into the project's backup
// folder. Nothing here starts by itself: a check, a move, going back and removing the old copy
// each begin with a person pressing a button.

/** What the worker found when it looked whether a project can move. */
export type PostgresCheck = {
  at: string
  ok: boolean
  /** Why it cannot move, each a sentence */
  problems: string[]
  /** What will be different afterwards, each a sentence */
  notes: string[]
  major?: number
  target?: number
  databaseBytes?: number
  freeBytes?: number
  neededBytes?: number
  /** Whether the new version still has to be downloaded */
  imageHere?: boolean
  /** About how long the project does not answer */
  stopSeconds?: number
}

type MoveFile = {
  state: 'moving' | 'moved' | 'undoing' | 'undone' | 'failed'
  from: { major: number; data?: string }
  to: { major: number; data?: string }
  movedAt?: string
  undoneAt?: string
  oldRemovedAt?: string
  error?: string
  stuck?: boolean
  notes?: string[]
  backup?: string
  backupAtUndo?: string
  report?: { tables: number; rows: number; objects?: number; secrets?: number }
}

export type PostgresMove = Omit<MoveFile, 'from' | 'to'> & {
  from: number
  to: number
  /** The database that is not in use is still there */
  canUndo: boolean
  canRemoveCopy: boolean
  /** Default project only: projects made since the move, which its old database does not know */
  projectsSince: string[]
}

export type PostgresVersionStatus = {
  /** Null when the helper cannot tell */
  major: number | null
  newest: number
  /** Projects of the older kind use the default project's database and cannot move on their own */
  shared: boolean
  /** The first project, whose database also holds the dashboard's own records */
  isDefault: boolean
  /** Why nothing can be done here, when that is so */
  unavailable: string | null
  /** A backup, a restore or a move of this project is under way */
  busy: boolean
  /** The last move or going back, with its steps */
  job: BackupJob | null
  check: PostgresCheck | null
  move: PostgresMove | null
}

const inFolder = (file: string) => {
  const dir = getBackupDir()
  return dir ? path.join(dir, file) : null
}

async function readMove(ref: string): Promise<PostgresMove | null> {
  const file = inFolder('postgres.json')
  const record = file ? await readJson<MoveFile>(file) : null
  if (!record?.from?.major || !record.to?.major) return null
  let projectsSince: string[] = []
  if (ref === 'default' && record.state === 'moved' && !record.oldRemovedAt && record.movedAt) {
    const since = record.movedAt
    projectsSince = await getSocketProjects().then(
      (projects) =>
        projects
          .filter(
            (project) =>
              project.ref !== 'default' &&
              project.inserted_at &&
              new Date(project.inserted_at).toISOString() > since
          )
          .map((project) => project.name),
      () => []
    )
  }
  const { state, movedAt, undoneAt, oldRemovedAt, error, stuck, notes, backup, backupAtUndo } =
    record
  return {
    ...{ state, movedAt, undoneAt, oldRemovedAt, error, stuck, notes, backup, backupAtUndo },
    report: record.report,
    from: record.from.major,
    to: record.to.major,
    canUndo: record.state === 'moved' && !record.oldRemovedAt,
    canRemoveCopy: record.state === 'undone' || (record.state === 'moved' && !record.oldRemovedAt),
    projectsSince,
  }
}

/** The state of the project of the request. `ref` is the internal ID in its address. */
export async function getPostgresVersion(ref: string): Promise<PostgresVersionStatus> {
  const own = currentRef()
  const shared = ref !== 'default' && own === 'default'
  const nothing = {
    major: null,
    newest: NEWEST_POSTGRES,
    shared,
    isDefault: ref === 'default',
    busy: false,
    job: null,
    check: null,
    move: null,
  }
  const dir = getBackupDir()
  if (!provisionerConfigured() || !dir) {
    return {
      ...nothing,
      unavailable:
        'This needs the project helper and the backups volume from the current docker-compose.yml. Update it and restart Socket.',
    }
  }
  const [state, { job, running }] = await Promise.all([
    callProvisioner<{ major: number | null; running: boolean }>('GET', `/postgres/${own}`),
    readJob(dir),
  ])
  if (shared) return { ...nothing, major: state.major, unavailable: null }
  const isMove = job?.type === 'postgres-move' || job?.type === 'postgres-undo'
  return {
    ...nothing,
    major: state.major,
    unavailable:
      state.running || running ? null : 'This project is paused. Resume it to move its database.',
    busy: running,
    job: isMove ? job : null,
    check: await readJson<PostgresCheck>(path.join(dir, 'postgres-check.json')),
    move: await readMove(ref),
  }
}

/** Looks whether the project can move, and changes nothing. Answers when it is known. */
export async function checkPostgresMove(): Promise<PostgresCheck> {
  assertAvailable(await getBackupStatus())
  const file = inFolder('postgres-check.json')!
  const before = (await readJson<PostgresCheck>(file))?.at
  // A worker that finds a reason at once ends before the helper has answered. It wrote it down.
  const refused = await startJob({ type: 'postgres-check', postgres: NEWEST_POSTGRES }).then(
    () => null,
    (error: unknown) => error
  )
  if (!refused) await waitForWorker(currentRef(), 300)
  const check = await readJson<PostgresCheck>(file)
  if (!check || check.at === before) throw refused ?? new Error('The check did not finish')
  return check
}

export async function startPostgresMove() {
  assertAvailable(await getBackupStatus())
  await startJob({ type: 'postgres-move', postgres: NEWEST_POSTGRES })
}

/** Back to the database from before the move, as it was then. */
export async function undoPostgresMove() {
  assertAvailable(await getBackupStatus())
  await startJob({ type: 'postgres-undo' })
}

/** Removes the database that is not in use: the old one after a move, the new one after going back. */
export async function removePostgresCopy() {
  assertAvailable(await getBackupStatus())
  await startJob({ type: 'postgres-cleanup' })
  const end = await waitForWorker(currentRef(), 300)
  if (end.exitCode !== 0) throw new Error(end.error || 'The old database could not be removed')
}
