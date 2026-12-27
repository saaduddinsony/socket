// Copying a project: a second one with the same data, under an ID and keys of its own.
//
// The data travels as a backup: one is made of the project now, and filled into a new project.
// The project that is copied keeps running and is only read. What belongs to one project alone
// stays behind: its address, its keys, its domain, its webhooks and its backups. So does
// everything that would do the same work twice, which is why scheduled jobs start switched off.
//
// How far a copy is lives in the database, so the page can be closed and opened again.

import crypto from 'node:crypto'

import { copyAuthConfig } from './auth-config'
import {
  copyBackupInto,
  createBackup,
  deleteBackup,
  getBackupStatus,
  postgresMajorOf,
  whenFree,
} from './backups'
import { foreignSchemas } from './branching/branches'
import { copyFunctions } from './functions/store'
import {
  copyServiceSecrets,
  createSocketProject,
  discardUnfinishedProject,
  ensureMetadataSchema,
  getProjectStack,
  getSocketProjectByRef,
  publicProjectId,
  setSocketProjectServices,
  waitForProjectStack,
  type SocketProject,
} from './metadata'
import { getProjectSetting, setProjectSetting } from './project-settings'
import { hasOwnStack, runWithDefaultStack, runWithProjectStack } from './project-stack'
import { executeQuery, type QueryOptions } from './query'
import { databaseMark } from './server-keys'
import { getStorageLocation } from './storage-place'

export type CopyStep = 'project' | 'backup' | 'data' | 'settings'

export type ProjectCopy = {
  id: string
  sourceRef: string
  /** The internal ID of the new project */
  targetRef: string
  /** The ID of the new project in the dashboard's address */
  targetId: string
  name: string
  state: 'running' | 'done' | 'failed'
  step: CopyStep
  /** How far the step is, when it says so. 0 to 100. */
  percent: number | null
  /** What did not come along although it should have, in words for a person */
  notes: string[]
  error: string | null
  startedAt: string
  finishedAt: string | null
}

export class ProjectCopyError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
    this.name = 'ProjectCopyError'
  }
}

type CopyRow = {
  id: string
  source_ref: string
  target_ref: string
  name: string
  state: ProjectCopy['state']
  step: CopyStep
  notes: string[] | null
  error: string | null
  started_at: string
  finished_at: string | null
}

/** Route handlers and the scheduler are separate bundles, so share through globalThis. */
const shared = globalThis as unknown as {
  __socketProjectCopies?: Set<string>
  __socketProjectCopiesReady?: { mark: string; done: Promise<void> }
}
const running = () => (shared.__socketProjectCopies ??= new Set<string>())

// Socket's own tables are in the default database, whatever project a request is about
async function query<T = unknown>(options: QueryOptions): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>(options))
  if (error) throw error
  return data ?? []
}

function ensureCopiesTable(): Promise<void> {
  const mark = databaseMark()
  if (shared.__socketProjectCopiesReady?.mark === mark)
    return shared.__socketProjectCopiesReady.done
  const done = (async () => {
    await ensureMetadataSchema()
    await query({
      query: `
        CREATE TABLE IF NOT EXISTS _socket_metadata.project_copies (
          id UUID PRIMARY KEY,
          source_ref TEXT NOT NULL,
          target_ref TEXT NOT NULL,
          name TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'running',
          step TEXT NOT NULL DEFAULT 'project',
          notes JSONB,
          error TEXT,
          started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          finished_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS project_copies_source
          ON _socket_metadata.project_copies (source_ref, started_at DESC);
        REVOKE ALL ON _socket_metadata.project_copies
          FROM postgres, service_role, anon, authenticated;
      `,
    })
  })()
  shared.__socketProjectCopiesReady = { mark, done }
  done.catch(() => {
    if (shared.__socketProjectCopiesReady?.done === done) {
      shared.__socketProjectCopiesReady = undefined
    }
  })
  shared.__socketProjectCopiesReady = { mark, done }
  return done
}

const update = (
  id: string,
  change: { step?: CopyStep; state?: ProjectCopy['state']; error?: string; notes?: string[] }
) =>
  query({
    query: `
      UPDATE _socket_metadata.project_copies
      SET step = COALESCE($2, step), state = COALESCE($3, state), error = COALESCE($4, error),
          notes = COALESCE($5::jsonb, notes), updated_at = now(),
          finished_at = CASE WHEN $3 IN ('done', 'failed') THEN now() ELSE finished_at END
      WHERE id = $1::uuid`,
    parameters: [
      id,
      change.step ?? null,
      change.state ?? null,
      change.error?.slice(0, 2000) ?? null,
      change.notes ? JSON.stringify(change.notes) : null,
    ],
  })

/** Jobs of the backup worker that replace the data */
const REPLACES = ['restore', 'undo', 'postgres-move', 'postgres-undo']

const BRANCH = 'This is a branch. Copy the project it belongs to.'

/** Why this project cannot be copied now, or null when it can. */
export async function copyProblem(project: SocketProject): Promise<string | null> {
  if (project.branch_of) return BRANCH
  if (project.ref !== 'default' && !hasOwnStack(project)) {
    return 'This project is of the older kind that shares the default database, and it cannot be copied. A new project has a database of its own.'
  }
  if (project.status !== 'ACTIVE_HEALTHY') {
    return project.status === 'INACTIVE' || project.status === 'PAUSING'
      ? 'This project is paused. Resume it, then copy it.'
      : 'This project is not running yet. Copy it once it is.'
  }
  if (project.ref === 'default' || (await getProjectSetting(project.ref, 'storage_place'))) {
    const files = await runWithProjectStack(await getProjectStack(project.ref), getStorageLocation)
    if (files.available && files.job.state === 'running') {
      return 'The files of this project are being moved. Copy the project when that has finished.'
    }
    if (files.available && files.s3) {
      return 'The files of this project are in an S3 bucket, and a copy could not bring them along. Move them back to this server under Storage, Settings, then copy the project.'
    }
  }
  const backups = await runWithProjectStack(await getProjectStack(project.ref), getBackupStatus)
  if (!backups.enabled) {
    return 'Copying needs the backups of this server, and they are not set up. Update docker-compose.yml to the current version and restart Socket.'
  }
  // A backup only reads, and the copy waits for it: a new project gets its first one by itself
  // within a minute, which is easily the minute in which somebody copies it.
  const { job } = backups
  if (backups.running && job?.state === 'running' && REPLACES.includes(job.type)) {
    return 'A restore of this project is running. Copy the project when it has finished.'
  }
  return null
}

/**
 * Starts a copy. Answers as soon as the new project is being made; `getProjectCopy` shows the
 * rest.
 */
export async function startProjectCopy({
  ref,
  name,
  organizationSlug,
}: {
  ref: string
  name: string
  organizationSlug?: string
}): Promise<ProjectCopy> {
  await ensureCopiesTable()
  const wanted = name.trim()
  if (!wanted) throw new ProjectCopyError('The new project needs a name')
  if (wanted.length > 100) throw new ProjectCopyError('The name can have at most 100 characters')
  const source = await getSocketProjectByRef(ref)
  if (!source) throw new ProjectCopyError('This project does not exist.', 404)
  if (running().has(ref) || (await latest(ref))?.state === 'running') {
    throw new ProjectCopyError('A copy of this project is already being made.', 409)
  }
  // Taken before the first wait, so that two clicks do not make two projects
  running().add(ref)
  let id: string
  let target: SocketProject
  try {
    const problem = await copyProblem(source)
    if (problem) throw new ProjectCopyError(problem, 409)
    target = await createSocketProject({
      name: wanted,
      postgres: await postgresMajorOf(ref),
      ...(organizationSlug ? { organizationSlug } : { organizationId: source.organization_id }),
    })
    id = crypto.randomUUID()
    await query({
      query: `
        INSERT INTO _socket_metadata.project_copies (id, source_ref, target_ref, name)
        VALUES ($1::uuid, $2, $3, $4)`,
      parameters: [id, ref, target.ref, wanted],
    }).catch(async (error) => {
      await discardUnfinishedProject(target.ref).catch(() => {})
      throw error
    })
  } catch (error) {
    running().delete(ref)
    throw error
  }

  void runCopy(id, source, target)
    .catch((error) => console.error(`The copy of project ${ref} failed:`, error))
    .finally(() => running().delete(ref))
  return (await getProjectCopy(ref))!
}

async function runCopy(id: string, source: SocketProject, target: SocketProject) {
  // Shows that someone is still at work. See failAbandonedCopies.
  const beat = setInterval(() => void update(id, {}).catch(() => {}), 30_000)
  beat.unref()
  let backup: string | null = null
  let filled = false
  try {
    await waitForProjectStack(target.ref)
    const from = await getProjectStack(source.ref)
    const to = await getProjectStack(target.ref)

    await update(id, { step: 'backup' })
    // Only a step of the copy: it does not go to the off-server storage, and is removed below
    backup = (
      await runWithProjectStack(from, () =>
        whenFree(() => createBackup('manual', { offsite: false }))
      )
    ).name

    // Before the data, which ends with a restart of the Auth service
    copyAuthConfig(from, to)

    await update(id, { step: 'data' })
    // The default database also holds the projects and branches of the older kind. A project
    // of its own has nothing of the server in it, so its AI tables come along.
    const left = source.ref === 'default' ? await foreignSchemas('default') : []
    const name = backup
    await runWithProjectStack(from, () => copyBackupInto(target.ref, name, left))
    filled = true

    await update(id, { step: 'settings' })
    const notes = await copySettings(source, target)
    await update(id, { state: 'done', notes })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The project could not be copied'
    // Without the data there is nothing in the new project worth keeping
    if (!filled) {
      await discardUnfinishedProject(target.ref).catch((problem) =>
        console.error(`Could not remove the unfinished copy ${target.ref}:`, problem)
      )
    }
    await update(id, { state: 'failed', error: message })
    throw error
  } finally {
    clearInterval(beat)
    if (backup) {
      const name = backup
      await getProjectStack(source.ref)
        .then((stack) => runWithProjectStack(stack, () => whenFree(() => deleteBackup(name))))
        .catch((error) => console.error('Could not remove the backup a copy was made of:', error))
    }
  }
}

/**
 * What Studio keeps about a project beside its database. The data is there by now, so a part
 * that does not work is told and does not undo the copy.
 */
async function copySettings(source: SocketProject, target: SocketProject): Promise<string[]> {
  const notes: string[] = []
  const part = async (note: string, run: () => Promise<unknown>) => {
    try {
      await run()
    } catch (error) {
      console.error(`Copy of ${source.ref} into ${target.ref}:`, error)
      notes.push(`${note} ${error instanceof Error ? error.message : ''}`.trim())
    }
  }

  await part('The settings of the Data API were not copied.', async () => {
    // Put to work by the scheduler within a minute (saved-settings.ts)
    const saved = await getProjectSetting(source.ref, 'postgrest')
    if (saved !== undefined) await setProjectSetting(target.ref, 'postgrest', saved)
  })

  await part('The upload size and the Realtime limits were not copied.', async () => {
    // Keys and the place of the files belong to the source alone
    for (const key of ['storage', 'realtime'] as const) {
      const saved = await getProjectSetting(source.ref, key)
      if (saved !== undefined) await setProjectSetting(target.ref, key, saved)
    }
  })

  await part('The server functions were not copied.', async () => {
    await copyFunctions(source.ref, target.ref)
  })

  if (hasOwnStack(source)) {
    await part('Not every service could be switched on in the copy.', async () => {
      // The AI service locks the keys of AI providers with a key of the project. Without it
      // the ones in the copied tables could not be read.
      await copyServiceSecrets(source.ref, target.ref)
      const now = (await getSocketProjectByRef(target.ref))?.services ?? {}
      const changes = Object.fromEntries(
        Object.entries(source.services ?? {}).filter(([name, on]) => (now[name] === true) !== on)
      )
      if (Object.keys(changes).length) await setSocketProjectServices(target.ref, changes)
    })
  }
  return notes
}

async function latest(ref: string): Promise<CopyRow | undefined> {
  await ensureCopiesTable()
  const [row] = await query<CopyRow>({
    query: `
      SELECT id, source_ref, target_ref, name, state, step, notes, error, started_at, finished_at
      FROM _socket_metadata.project_copies WHERE source_ref = $1
      ORDER BY started_at DESC LIMIT 1`,
    parameters: [ref],
  })
  return row
}

/** How far the worker is with the step that takes long, from the status it writes. */
async function percentOf(row: CopyRow): Promise<number | null> {
  if (row.state !== 'running' || (row.step !== 'backup' && row.step !== 'data')) return null
  try {
    const stack = await getProjectStack(row.step === 'backup' ? row.source_ref : row.target_ref)
    const { job } = await runWithProjectStack(stack, getBackupStatus)
    if (job?.state !== 'running') return null
    const step = job.steps.find((item) => item.state === 'running')
    if (!step) return null
    if (step.percent !== undefined) return step.percent
    return step.total ? Math.min(100, Math.floor(((step.done ?? 0) / step.total) * 100)) : null
  } catch {
    return null
  }
}

/** The newest copy that was made of a project, with how far it is. */
export async function getProjectCopy(ref: string): Promise<ProjectCopy | null> {
  const row = await latest(ref)
  if (!row) return null
  const target = await getSocketProjectByRef(row.target_ref)
  return {
    id: row.id,
    sourceRef: row.source_ref,
    targetRef: row.target_ref,
    targetId: target ? publicProjectId(target) : row.target_ref,
    name: target?.name ?? row.name,
    state: row.state,
    step: row.step,
    percent: await percentOf(row),
    notes: row.notes ?? [],
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

/**
 * Marks copies as failed that nobody works on any more, for example after a restart of
 * Studio. Called by the scheduler.
 */
export async function failAbandonedCopies(): Promise<void> {
  await ensureCopiesTable()
  const rows = await query<{ id: string; source_ref: string; name: string }>({
    query: `
      SELECT id, source_ref, name FROM _socket_metadata.project_copies
      WHERE state = 'running' AND updated_at < now() - INTERVAL '3 minutes'`,
  })
  for (const row of rows) {
    if (running().has(row.source_ref)) continue
    await update(row.id, {
      state: 'failed',
      error: `Socket was restarted while this copy was being made, so "${row.name}" may not have everything. Delete it and make the copy again.`,
    })
  }
}
