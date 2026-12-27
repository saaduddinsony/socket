// Starts and stops pipelines, and protects the disk of the server.
//
// Postgres keeps every change until a pipeline has taken it. A pipeline that is paused or
// cannot reach its destination would fill the disk, so each has a limit. Past it, the
// changes are let go and the pipeline says that it has to start over.

import { statfs } from 'node:fs/promises'

import { getProjectStack, isProjectStackPaused } from '../metadata'
import { runWithDefaultStack, runWithProjectStack, type ProjectStack } from '../project-stack'
import { executeQuery } from '../query'
import { describeError, PipelineRunner } from './runner'
import { SLOT_NAME_PATTERN, slotName } from './source'
import { configOf, getRow, listRows, updateRow, type PipelineRow } from './store'

const MB = 1024 * 1024
/** With less free disk than this, a waiting pipeline is given up before its own limit */
const LOW_DISK_BYTES = 1024 * MB
const LOW_DISK_LEAST_BYTES = 64 * MB

type Shared = {
  runners: Map<string, PipelineRunner>
  /** One sync at a time; a request during one runs it once more */
  syncing?: Promise<void>
  again?: boolean
  waiting: Map<string, number>
  /** Being changed right now, so not to be started */
  held: Set<string>
}
// Studio's API routes and its scheduler are bundled apart and share only this
const globals = globalThis as unknown as { __socketPipelines?: Shared }
const shared = (): Shared =>
  (globals.__socketPipelines ??= { runners: new Map(), waiting: new Map(), held: new Set() })

export const runnerOf = (id: string) => shared().runners.get(id)
export const waitingBytesOf = (id: string) =>
  runnerOf(id)?.waitingBytes ?? shared().waiting.get(id) ?? null

type SlotRow = { slot_name: string; bytes: string | null; elsewhere: boolean }

async function query<T>(stack: ProjectStack, text: string, parameters: unknown[] = []) {
  const { data, error } = await runWithProjectStack(stack, () =>
    executeQuery<T>({ query: text, parameters })
  )
  if (error) throw error
  return data ?? []
}

const readSlots = (stack: ProjectStack) =>
  query<SlotRow>(
    stack,
    `SELECT slot_name, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint::text AS bytes,
            database <> current_database() AS elsewhere
     FROM pg_replication_slots WHERE slot_name ~ $1`,
    [SLOT_NAME_PATTERN]
  )

const dropSlots = (stack: ProjectStack, names: string[]) =>
  query(
    stack,
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots
     WHERE slot_name = ANY ($1::text[]) AND NOT active`,
    [names]
  )

export function isOverLimit(bytes: number, limitMb: number, freeBytes: number | null) {
  if (bytes > limitMb * MB) return true
  return freeBytes !== null && freeBytes < LOW_DISK_BYTES && bytes > LOW_DISK_LEAST_BYTES
}

/** Studio's own files are on the same disk as the databases on a one-server install */
async function freeDiskBytes() {
  try {
    const { bavail, bsize } = await statfs('/')
    return bavail * bsize
  } catch {
    return null
  }
}

/**
 * The stack of a project. 'gone': the project was deleted. 'paused': its database is stopped.
 * Throws when that cannot be told right now.
 */
export async function stackOf(ref: string): Promise<ProjectStack | 'gone' | 'paused'> {
  if (ref === 'default') return getProjectStack(ref)
  // Asked here and not left to `getProjectStack`: that one falls back to the default project
  // when the question fails, and a pipeline must never read another project's tables
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<{ own: boolean; removed: boolean }>({
      query: `SELECT coalesce(stack_kind, '') = 'stack' AS own, removed_at IS NOT NULL AS removed
              FROM _socket_metadata.projects WHERE ref = $1`,
      parameters: [ref],
    })
  )
  if (error) throw error
  const [project] = data ?? []
  if (!project || project.removed) return 'gone'
  const stack = await getProjectStack(ref)
  if (project.own !== (stack.kind === 'stack')) {
    throw new Error('The database of this project is not known right now')
  }
  return isProjectStackPaused(ref) ? 'paused' : stack
}

async function stopRunner(id: string) {
  const { runners } = shared()
  const runner = runners.get(id)
  if (!runner) return
  await runner.stop()
  if (runners.get(id) === runner) runners.delete(id)
}

/** Brings what runs in line with what is wanted. Called on every change and by the scheduler. */
export async function syncPipelines(): Promise<void> {
  const state = shared()
  if (state.syncing) {
    state.again = true
    return state.syncing
  }
  state.syncing = (async () => {
    do {
      state.again = false
      await syncOnce()
    } while (state.again)
  })().finally(() => {
    state.syncing = undefined
  })
  return state.syncing
}

async function syncOnce() {
  const { runners, waiting } = shared()
  const rows = await listRows()
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const id of [...runners.keys()]) if (!byId.has(id)) await stopRunner(id)

  // Several projects can share the default stack
  const gone = new Set<string>()
  const stacks = new Map<string, { stack: ProjectStack; rows: PipelineRow[] }>()
  for (const row of rows) {
    const stack = await stackOf(row.project_ref).catch(() => null)
    if (stack === 'gone') gone.add(row.id)
    if (!stack || typeof stack === 'string') {
      await stopRunner(row.id)
      continue
    }
    const entry = stacks.get(stack.ref) ?? { stack, rows: [] }
    entry.rows.push(row)
    stacks.set(stack.ref, entry)
  }
  if (!stacks.has('default')) {
    const stack = await stackOf('default').catch(() => null)
    if (stack && typeof stack !== 'string') stacks.set('default', { stack, rows: [] })
  }

  waiting.clear()
  const freeBytes = await freeDiskBytes()
  for (const { stack, rows: own } of stacks.values()) {
    try {
      await guardDisk(stack, own, gone, freeBytes, waiting)
    } catch (error) {
      console.error(`Could not check the pipelines of project ${stack.ref}:`, describeError(error))
    }
    for (const row of own) await startOrStop(row, stack)
  }
}

async function guardDisk(
  stack: ProjectStack,
  rows: PipelineRow[],
  /** Pipelines of deleted projects */
  gone: Set<string>,
  freeBytes: number | null,
  waiting: Map<string, number>
) {
  const { held } = shared()
  const slots = await readSlots(stack)
  const bySlot = new Map(rows.map((row) => [slotName(row.id), row]))
  // Left from a pipeline that is not in the list any more, for example after the default
  // project was restored from an older backup. Nobody would ever empty it.
  let orphans = slots.map(({ slot_name }) => slot_name).filter((name) => !bySlot.has(name))
  if (orphans.length > 0) {
    // Asked again, in case one was made since the list was read
    const kept = (await listRows()).filter(({ id }) => !gone.has(id))
    const known = new Set(kept.map(({ id }) => slotName(id)))
    orphans = orphans.filter((name) => !known.has(name))
  }
  if (orphans.length > 0) {
    console.warn('Letting go of changes kept for pipelines that are gone:', orphans.join(', '))
    await dropSlots(stack, orphans)
  }

  for (const slot of slots) {
    const row = bySlot.get(slot.slot_name)
    if (!row) continue
    const bytes = Number(slot.bytes ?? 0)
    waiting.set(row.id, bytes)
    // A pipeline that ended (after a restore, say) may have left its old slot behind
    const isLeftover = row.phase === 'ended'
    const isOver = isOverLimit(bytes, row.max_wal_mb, freeBytes)
    if (!isLeftover && !slot.elsewhere && !isOver) continue
    // It may have been started over since the list was read
    if (held.has(row.id) || (await getRow(row.id))?.phase !== row.phase) continue
    await stopRunner(row.id)
    if (!isLeftover) {
      let why = 'The disk of the server was almost full. Changes were let go to protect it'
      if (bytes > row.max_wal_mb * MB) {
        why = `More than ${row.max_wal_mb} MB of changes were waiting, which is the limit of this pipeline. They were let go to protect the server`
      }
      // The slot belongs to the database that was replaced
      if (slot.elsewhere) why = 'The database was restored from a backup'
      row.phase = 'ended'
      row.message = `${why}. Start this pipeline over to copy its tables again`
      await updateRow(row.id, { phase: 'ended', message: row.message })
    }
    await dropSlots(stack, [slot.slot_name])
    waiting.delete(row.id)
  }
}

/** What a runner writes down: never the settings or the password */
const saveRow = (id: string, { secrets: _, ...changes }: Partial<PipelineRow>) =>
  updateRow(id, changes)

async function startOrStop({ id }: PipelineRow, stack: ProjectStack) {
  const { runners, held } = shared()
  // As it is now, and not as it was when the list was read
  const row = await getRow(id)
  if (!row || held.has(id)) return
  if (!row.enabled || row.phase === 'ended') return stopRunner(row.id)
  if (runners.has(row.id)) return
  const config = configOf(row)
  if (!config) {
    const message =
      'The password of the destination was kept with another key (PG_META_CRYPTO_KEY). Enter it again'
    if (row.message !== message) await updateRow(row.id, { message })
    return
  }
  const next = new PipelineRunner({ row, config, stack, store: { save: saveRow } })
  runners.set(row.id, next)
  next.start()
}

/** Stops a pipeline so that something about it can be changed, then brings it in line again. */
export async function withStoppedPipeline<T>(id: string, change: () => Promise<T>): Promise<T> {
  const { held } = shared()
  if (held.has(id)) throw new Error('This pipeline is being changed already. Try again in a moment')
  held.add(id)
  try {
    await stopRunner(id)
    return await change()
  } finally {
    held.delete(id)
    syncPipelines().catch((error) => console.error('Could not start the pipelines:', error))
  }
}

export async function removeFromDatabase(row: PipelineRow) {
  await stopRunner(row.id)
  const stack = await stackOf(row.project_ref)
  if (stack === 'gone') return
  if (stack === 'paused') {
    throw new Error('This project is paused. Start it first, so that its database can be tidied up')
  }
  await dropSlots(stack, [slotName(row.id)])
  await query(stack, `DROP PUBLICATION IF EXISTS "${slotName(row.id)}"`)
}

/** Lets go of the kept changes and forgets what was copied, so that the next start is a first one. */
export async function resetPipeline(row: PipelineRow) {
  await removeFromDatabase(row)
  await updateRow(row.id, {
    phase: 'new',
    message: null,
    start_lsn: null,
    copied: {},
    enabled: true,
  })
}
