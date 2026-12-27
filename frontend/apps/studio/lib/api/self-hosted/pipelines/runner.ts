// One running pipeline: copies the tables, then follows the changes, and starts again by
// itself after anything that goes wrong.

import type { Client } from 'pg'

import type { ProjectStack } from '../project-stack'
import type { Change } from './changes'
import { openClickHouse } from './destinations/clickhouse'
import { openHttp } from './destinations/http'
import { openPostgres } from './destinations/postgres'
import type { Destination } from './destinations/types'
import { formatLsn, parseLsn } from './pgoutput'
import {
  advanceSlot,
  ChangeReader,
  checkSlot,
  connectSource,
  copyTable,
  createSlot,
  describeRelation,
  dropSlot,
  ensurePublication,
  flushedLsn,
  readChanges,
  readTables,
  slotName,
  StreamLostError,
} from './source'
import type { PipelineRow } from './store'
import { tableKey, type DestinationConfig, type PipelineState } from '@/lib/pipelines/pipelines'

const POLL_MS = 1000
const SAVE_EVERY_MS = 30_000
const MAX_WAIT_MS = 60_000

export type RunnerStore = {
  save: (id: string, changes: Partial<PipelineRow>) => Promise<void>
}

export type RunnerOptions = {
  row: PipelineRow
  config: DestinationConfig
  stack: ProjectStack
  store: RunnerStore
  openDestination?: typeof openDestination
  pollMs?: number
}

export function openDestination(
  row: Pick<PipelineRow, 'id' | 'name' | 'project_ref'>,
  config: DestinationConfig,
  signal?: AbortSignal
): Promise<Destination> {
  switch (config.kind) {
    case 'postgres':
      return openPostgres(row.id, config, signal)
    case 'clickhouse':
      return openClickHouse(row.id, config, signal)
    case 'http':
      return Promise.resolve(
        openHttp({ id: row.id, name: row.name, project: row.project_ref }, config, { signal })
      )
  }
}

export class PipelineRunner {
  state: PipelineState = 'starting'
  message: string | null = null
  /**
   * When it last stopped getting further, in milliseconds; null while it does. A try that
   * hands over the same changes again and breaks off at the same place is no way further.
   */
  failingSince: number | null = null
  /** Bytes of changes the database keeps for this pipeline, as last seen */
  waitingBytes: number | null = null
  readonly row: PipelineRow

  private stopper = new AbortController()
  private finished: Promise<void> | undefined
  private savedAt = 0
  private isDirty = false
  /** Changes handed over since the last place that need not be sent again */
  private handedOver = 0
  /** The most of them that a failed try got to */
  private failedAfter = 0

  constructor(private options: RunnerOptions) {
    this.row = { ...options.row, copied: { ...options.row.copied } }
  }

  start() {
    this.finished ??= this.run()
  }

  /** Ends at once. What was under way is sent again when the pipeline goes on */
  async stop() {
    this.stopper.abort()
    await this.finished
  }

  private get signal() {
    return this.stopper.signal
  }

  private async run() {
    let failures = 0
    while (!this.signal.aborted) {
      try {
        await this.session()
        break
      } catch (error) {
        if (this.signal.aborted) break
        if (error instanceof StreamLostError) {
          this.state = 'ended'
          this.message = `${error.message}. Start this pipeline over to copy its tables again`
          await this.save({ phase: 'ended', message: this.message }).catch(() => {})
          return
        }
        // Further than at the last failure means this is a new problem
        failures = this.failingSince === null ? 1 : failures + 1
        this.state = 'retrying'
        this.message = describeError(error)
        this.failingSince ??= Date.now()
        this.failedAfter = Math.max(this.failedAfter, this.handedOver)
        await this.saveProgress(true).catch(() => {})
        await this.sleep(Math.min(MAX_WAIT_MS, 1000 * 2 ** Math.min(failures, 6)))
      }
    }
    await this.saveProgress(true).catch(() => {})
  }

  private async session() {
    const { row, options } = this
    if (this.state !== 'retrying') this.state = 'starting'
    this.handedOver = 0
    const source = await connectSource(options.stack, this.signal).catch((error) => {
      throw new Error(`The project's own database did not answer: ${error?.message ?? error}`)
    })
    let destination: Destination | undefined
    try {
      await this.lock(source)
      destination = await (options.openDestination ?? openDestination)(
        row,
        options.config,
        this.signal
      )
      await this.begin(source)
      await this.copy(source, destination)
      await this.follow(source, destination)
    } finally {
      await destination?.close().catch(() => {})
      await source.end().catch(() => {})
    }
  }

  /** During an update two Studios can run for a moment. Only one may work on a pipeline. */
  private async lock(source: Client) {
    // A moment of waiting: the connection of the one before may still be closing
    await source.query(`SET lock_timeout = '5s'`)
    try {
      await source.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [
        slotName(this.row.id),
      ])
    } catch (error) {
      if ((error as { code?: string }).code !== '55P03') throw error
      throw new Error('Another copy of Socket is still working on this pipeline')
    }
    await source.query('SET lock_timeout = 0')
  }

  /** The publication first, then the slot: the stream refuses a publication younger than itself */
  private async begin(source: Client) {
    const { row } = this
    if (row.phase === 'new') {
      // Left behind when Studio stopped between making the slot and writing that down
      await dropSlot(source, slotName(row.id))
      await ensurePublication(source, row.id, await this.tablesOrThrow(source))
      const lsn = await createSlot(source, row.id)
      await this.save({ phase: 'active', start_lsn: formatLsn(lsn), copied: {}, message: null })
      return
    }
    await checkSlot(source, row.id)
    await ensurePublication(source, row.id, await this.tablesOrThrow(source))
  }

  private async tablesOrThrow(source: Client) {
    const tables = await readTables(source, this.row.tables)
    if (tables.length === 0) throw new Error('None of the tables of this pipeline exist any more')
    const keyless = tables.find(({ key }) => key.length === 0)
    if (keyless) {
      throw new Error(
        `The table ${keyless.schema}.${keyless.name} has no primary key any more. Give it one, or take it out of this pipeline`
      )
    }
    return tables
  }

  private async copy(source: Client, destination: Destination) {
    const { row } = this
    const start = parseLsn(row.start_lsn!)
    for (const table of await this.tablesOrThrow(source)) {
      const key = tableKey(table)
      if (row.copied[key]?.done) {
        await destination.prepare(table)
        continue
      }
      if (row.copy_existing) {
        if (this.state !== 'retrying') this.state = 'copying'
        // Rows of an earlier, unfinished copy may be gone at the source by now
        await destination.reset(table)
        row.copied[key] = { rows: 0, done: false }
        await copyTable(source, table, start, async (changes) => {
          this.throwIfStopped()
          await destination.write(changes)
          this.succeeded('copying', changes.length)
          row.copied[key].rows += changes.length
          await this.saveProgress()
        })
      } else {
        await destination.prepare(table)
        row.copied[key] = { rows: 0, done: false }
      }
      row.copied[key].done = true
      this.gotFurther()
      this.isDirty = true
      await this.saveProgress(true)
    }
  }

  private async follow(source: Client, destination: Destination) {
    const { row } = this
    let done: bigint | null = null
    while (!this.signal.aborted) {
      const upTo = await flushedLsn(source)
      if (done === null || upTo > done) {
        // A new reader each time: every read describes its tables again
        const reader = new ChangeReader((relation) => describeRelation(source, relation))
        const reached = await readChanges(source, row.id, upTo, reader, async (changes) => {
          this.throwIfStopped()
          await this.send(destination, changes)
        })
        await advanceSlot(source, row.id, reached)
        done = reached
      }
      this.gotFurther()
      this.succeeded('running')
      await this.measure(source)
      await this.saveProgress()
      if (done >= upTo) await this.sleep(this.options.pollMs ?? POLL_MS)
    }
  }

  private async send(destination: Destination, changes: Change[]) {
    await destination.write(changes)
    this.succeeded('running', changes.length)
    this.row.changes_sent += changes.length
    const last = changes.at(-1)?.committedAt
    if (last) this.row.last_change_at = last.toISOString()
    this.isDirty = true
  }

  /** All up to here is done for good: the next try goes on from this place */
  private gotFurther() {
    this.failingSince = null
    this.failedAfter = 0
    this.handedOver = 0
  }

  private succeeded(state: 'copying' | 'running', changes = 0) {
    this.state = state
    this.handedOver += changes
    if (this.handedOver > this.failedAfter) this.failingSince = null
    if (this.message !== null) {
      this.message = null
      this.isDirty = true
    }
  }

  private async measure(source: Client) {
    const { rows } = await source.query<{ bytes: string | null }>(
      `SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS bytes
       FROM pg_replication_slots WHERE slot_name = $1`,
      [slotName(this.row.id)]
    )
    this.waitingBytes = rows[0]?.bytes ? Number(rows[0].bytes) : null
  }

  private throwIfStopped() {
    if (this.signal.aborted) throw new Error('Stopped')
  }

  private async save(changes: Partial<PipelineRow>) {
    Object.assign(this.row, changes)
    await this.options.store.save(this.row.id, changes)
  }

  /** Counters are for people to look at, so they are written down now and then, not each time */
  private async saveProgress(now = false) {
    const { message, copied, changes_sent, last_change_at } = this.row
    const isNews = message !== this.message
    if (!now && !isNews && (!this.isDirty || Date.now() - this.savedAt < SAVE_EVERY_MS)) return
    if (!isNews && !this.isDirty) return
    this.isDirty = false
    this.savedAt = Date.now()
    await this.save({ message: this.message, copied, changes_sent, last_change_at })
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      if (this.signal.aborted) return resolve()
      const done = () => {
        clearTimeout(timer)
        this.signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.signal.addEventListener('abort', done)
    })
  }
}

/** Errors of the network and of databases, in words that say what to look at */
export function describeError(error: unknown): string {
  const { code, message, detail } = (error ?? {}) as {
    code?: string
    message?: string
    detail?: string
  }
  switch (code) {
    case 'ECONNREFUSED':
      return 'The destination refused the connection. Check the address and the port'
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'The destination did not answer. Check the address, the port and its firewall'
    case 'ECONNRESET':
    case 'EPIPE':
      return 'The connection broke off'
    case '28P01':
    case '28000':
      return 'The destination did not accept the user name and password'
    case '3D000':
      return `The destination has no such database${message ? `: ${message}` : ''}`
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return 'The certificate of the destination could not be checked. Choose "Encrypted, certificate not checked" if you trust the network in between'
  }
  const text = message || String(error)
  return (detail ? `${text} (${detail})` : text).slice(0, 1000)
}
