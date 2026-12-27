/**
 * Read copies of a project's database: Studio's side.
 *
 * A copy is a second PostgreSQL that follows a project's database (streaming replication)
 * and refuses writes, with a Data API in front of it. It runs on this server or on a joined
 * one. Which copies exist is kept by the cluster service (cluster/state.mjs), not in a
 * database: SQL cannot send a database somewhere, and a restore cannot bring back an old list.
 *
 * What a copy may cost the database it follows is limited here. The database keeps the
 * changes a copy has not fetched yet. When that passes the limit, the copy is given up and
 * the space is free again; the copy is then made anew. PostgreSQL's own limit
 * (max_slot_wal_keep_size) holds as well, also while this dashboard does not run.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'

import {
  callCluster,
  clusterControlToken,
  ClusterError,
  defaultHubAddress,
  MAIN_SERVER_ID,
  type ClusterServer,
} from './cluster'
import {
  callProvisioner,
  defaultStack,
  hasOwnStack,
  type ProjectStack,
  remoteServerOf,
  runWithProjectStack,
  stackOfProject,
} from './project-stack'
import { executeQuery } from './query'
import { type Signing, signingForHelper } from './signing/state'
import { readSigning } from './signing/store'

export type CopyRecord = {
  id: string
  /** The project it is a copy of */
  ref: string
  /** Where it runs: `main` or a joined server */
  server: string
  /** Whether its data travels over the link between the servers */
  feed: boolean
  createdAt: string
  copiedAt: string | null
  /** Why it stopped following and has to be made anew, or null */
  lost: string | null
}

export type CopyState = 'copying' | 'following' | 'unreachable' | 'lost' | 'paused'

export type ReadCopy = {
  id: string
  state: CopyState
  server: { id: string; name: string; location: string; state: ClusterServer['state'] }
  createdAt: string
  copiedAt: string | null
  /**
   * How far it is behind its database, measured when this was asked. `atMostMs` is an upper
   * bound: everything written longer ago than that is in the copy. Null: it did not answer.
   */
  delay: { upToDate: boolean; atMostMs: number | null; bytes: number; at: string } | null
  /** While the database is being copied for the first time */
  copying: { doneBytes: number; totalBytes: number | null } | null
  /** What the database keeps for this copy at the moment */
  heldBytes: number | null
  problem: string | null
  apiUrl: string
  database: { host: string; port: number; name: string }
}

export type CopyList = {
  available: boolean
  unavailableReason: string | null
  /** The most the database keeps for one copy before that copy is given up */
  limitBytes: number
  maxCopies: number
  /** Where a copy could go. `reason` says why a server cannot take one. */
  servers: { id: string; name: string; location: string; delayMs: number | null; reason: string | null }[]
  databaseBytes: number | null
  copies: ReadCopy[]
}

const MB = 1024 * 1024
const GB = 1024 * MB
export const MAX_COPIES = 2
/** PostgreSQL's own limit, for when nobody is looking. Socket's database image has the same. */
const HARD_LIMIT_MB = 4096
/** With less than this free next to the database, a copy that is behind is given up early. */
const LOW_DISK = 2 * GB
const REMAKE_AFTER = 6 * 60 * 60 * 1000
const CHECK_IMAGES_EVERY = 60 * 60 * 1000
const SWEEP_EVERY = 10 * 60 * 1000

export function copyLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const text = String(env.SOCKET_COPY_KEEP_MB ?? '').trim()
  const value = /^\d{1,6}$/.test(text) ? Number(text) : 1024
  return Math.min(HARD_LIMIT_MB, Math.max(64, value)) * MB
}

export const newCopyId = () =>
  `copy${Array.from(crypto.randomBytes(16), (byte) => String.fromCharCode(97 + (byte % 26))).join('')}`

/** Places kept for copies, also of ones that are not on the list any more. */
const SLOTS_OF_COPIES = `SELECT slot_name FROM pg_catalog.pg_replication_slots WHERE slot_name LIKE 'socket\\_copy\\_copy%'`

/** The replication slot of a copy. Same as in cluster/feeds.mjs. */
export const copySlot = (id: string) => {
  if (!/^copy[a-z]{16}$/.test(id)) throw new ClusterError(400, 'Not a read copy')
  return `socket_copy_${id}`
}

/** What PostgreSQL stores for a password, so that the password itself is never sent to it. */
export function scramVerifier(password: string, salt = crypto.randomBytes(16), iterations = 4096) {
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const hmac = (text: string) => crypto.createHmac('sha256', salted).update(text).digest()
  const storedKey = crypto.createHash('sha256').update(hmac('Client Key')).digest('base64')
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey}:${hmac('Server Key').toString('base64')}`
}

// ---------------------------------------------------------------------------
// SQL on the database that is copied
// ---------------------------------------------------------------------------

/**
 * The login copies use. The database image has it and reserves it: a project's own `postgres`
 * user can neither change its password nor become a member of it. With a login of our own it
 * could, and would then read every file of the database, Socket's own records included.
 */
export const REPLICATION_LOGIN = 'supabase_replication_admin'

/**
 * Its password, the same for every copy of a project. Worked out again when it is needed, so
 * it is stored nowhere but in the copies themselves.
 */
export const copyPassword = (control: string, ref: string) =>
  crypto.createHmac('sha256', control).update(`read copies|${ref}`).digest('hex').slice(0, 48)

/**
 * Lets copies in: that one login, only for replication, only from the networks the database
 * is on. The rule is in a file of the container, which a new container does not have: this
 * runs again every minute and does nothing when all is in place.
 */
export const LET_COPIES_IN = `
  DO $socket$
  BEGIN
    IF NOT EXISTS (
      SELECT FROM pg_catalog.pg_hba_file_rules
      WHERE 'replication' = ANY (database) AND '${REPLICATION_LOGIN}' = ANY (user_name) AND error IS NULL
    ) THEN
      EXECUTE format(
        'COPY (SELECT unnest(ARRAY['''', ''host replication ${REPLICATION_LOGIN} samenet scram-sha-256''])) TO PROGRAM %L',
        'cat >> ' || quote_literal(current_setting('hba_file'))
      );
      PERFORM pg_catalog.pg_reload_conf();
    END IF;
  END
  $socket$;
`

/** Makes the place a copy reads from, and sets the password. */
export const addPlace = (slot: string, verifier: string) => `
  DO $socket$
  BEGIN
    IF current_setting('wal_level') = 'minimal' THEN
      RAISE EXCEPTION 'This database does not record its changes in a way a copy could follow (wal_level is minimal).';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}')
      AND (SELECT count(*) FROM pg_catalog.pg_replication_slots) >= current_setting('max_replication_slots')::int
    THEN
      RAISE EXCEPTION 'This database has no place left for a copy: Realtime, pipelines and copies use all % (max_replication_slots).', current_setting('max_replication_slots');
    END IF;
    IF strpos(coalesce(current_setting('supautils.reserved_roles', true), ''), '${REPLICATION_LOGIN}') = 0 THEN
      RAISE EXCEPTION 'This database does not protect the login a copy would use, so no copy of it is made.';
    END IF;
    ALTER ROLE ${REPLICATION_LOGIN} WITH LOGIN REPLICATION PASSWORD '${verifier}';
    IF EXISTS (SELECT FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}' AND wal_status = 'lost') THEN
      PERFORM pg_catalog.pg_drop_replication_slot('${slot}');
    END IF;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}') THEN
      PERFORM pg_catalog.pg_create_physical_replication_slot('${slot}');
    END IF;
  END
  $socket$;
`

/**
 * Ends a copy's connection and frees what is kept for it. A copy asks again after some
 * seconds, so its place is gone by then. With the last place goes the password.
 */
export const dropPlace = (slot: string) => `
  DO $socket$
  BEGIN
    FOR attempt IN 1..50 LOOP
      PERFORM pg_catalog.pg_terminate_backend(active_pid)
      FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}' AND active_pid IS NOT NULL;
      BEGIN
        PERFORM pg_catalog.pg_drop_replication_slot(slot_name)
        FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}';
        EXIT;
      EXCEPTION WHEN object_in_use THEN
        IF attempt = 50 THEN RAISE; END IF;
        PERFORM pg_catalog.pg_sleep(0.1);
      END;
    END LOOP;
    IF NOT EXISTS (${SLOTS_OF_COPIES}) THEN
      ALTER ROLE ${REPLICATION_LOGIN} PASSWORD NULL;
    END IF;
  END
  $socket$;
`

type SourceRow = {
  lsn: string
  now_ms: string | number
  database_bytes: string | number
  keep_mb: string | number
  slot_name: string | null
  wal_status: string | null
  connected: boolean | null
  held_bytes: string | number | null
  backup_done: string | number | null
  backup_total: string | number | null
}

export const LOOK_AT_SOURCE = `
  SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn,
         (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms,
         (SELECT sum(pg_catalog.pg_database_size(oid))::bigint FROM pg_catalog.pg_database) AS database_bytes,
         (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'max_slot_wal_keep_size') AS keep_mb,
         s.slot_name, s.wal_status, r.pid IS NOT NULL AS connected,
         pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), s.restart_lsn)::bigint AS held_bytes,
         b.backup_streamed AS backup_done, b.backup_total
  FROM (SELECT 1) one
  LEFT JOIN pg_catalog.pg_replication_slots s ON s.slot_name LIKE 'socket\\_copy\\_copy%'
  LEFT JOIN pg_catalog.pg_stat_replication r ON r.pid = s.active_pid
  LEFT JOIN LATERAL (
    SELECT p.backup_streamed, p.backup_total
    FROM pg_catalog.pg_stat_progress_basebackup p JOIN pg_catalog.pg_stat_activity a ON a.pid = p.pid
    WHERE a.usename = s.slot_name LIMIT 1
  ) b ON true
`

type CopyRow = {
  follows: boolean
  behind_bytes: string | number | null
  replayed_ms: string | number | null
  tables: string | null
}

const CATALOGS = ['class', 'attribute', 'proc', 'constraint', 'type', 'namespace', 'rewrite', 'description', 'db_role_setting']

export const lookAtCopy = (lsn: string) => {
  if (!/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(lsn)) throw new Error('Not a position in the change log')
  return `
  SELECT pg_catalog.pg_is_in_recovery() AS follows,
         greatest(0, pg_catalog.pg_wal_lsn_diff('${lsn}', pg_catalog.pg_last_wal_replay_lsn()))::bigint AS behind_bytes,
         (extract(epoch FROM pg_catalog.pg_last_xact_replay_timestamp()) * 1000)::bigint AS replayed_ms,
         -- Changes when a table, function or permission does: then the Data API reads them again
         (SELECT md5(string_agg(mark, ',')) FROM (
           ${CATALOGS.map((name) => `SELECT count(*) || ':' || coalesce(max(xmin::text::bigint), 0) AS mark FROM pg_catalog.pg_${name}`).join('\n           UNION ALL ')}
         ) marks) AS tables`
}

// ---------------------------------------------------------------------------
// How far a copy is behind
// ---------------------------------------------------------------------------

/** Positions of a database's change log and when it was there, newest last. */
type Sample = { at: number; lsn: bigint }

export const lsnValue = (lsn: string) => {
  const [high, low] = lsn.split('/')
  return (BigInt(`0x${high}`) << BigInt(32)) + BigInt(`0x${low}`)
}

/**
 * The most a copy can be behind, in time. Two facts bound it, both by the database's own
 * clock: the last change the copy has was written at `replayedMs`, and at the time of a
 * sample the database was not further than the copy is now. The smaller one is still true.
 */
export function atMostBehind({
  nowMs,
  lsn,
  behindBytes,
  replayedMs,
  samples,
}: {
  nowMs: number
  lsn: string
  behindBytes: number
  replayedMs: number | null
  samples: Sample[]
}): number | null {
  if (behindBytes <= 0) return 0
  const reached = lsnValue(lsn) - BigInt(behindBytes)
  const passed = samples.filter((sample) => sample.lsn <= reached).at(-1)
  const bounds = [replayedMs, passed?.at ?? null]
    .filter((value): value is number => value !== null)
    .map((value) => Math.max(0, nowMs - value))
  return bounds.length ? Math.min(...bounds) : null
}

// ---------------------------------------------------------------------------
// Talking to the services
// ---------------------------------------------------------------------------

const shared = globalThis as unknown as {
  __socketCopies?: {
    records: CopyRecord[] | null
    samples: Map<string, Sample[]>
    tables: Map<string, string>
    /** When it was last checked that a copy runs what its database runs */
    checkedAt: Map<string, number>
    remadeAt: Map<string, number>
    busy: Set<string>
    syncing: boolean
    /** When every project was last looked at for places nobody uses any more */
    sweptAt: number
  }
}

const memory = () =>
  (shared.__socketCopies ??= {
    records: null,
    samples: new Map(),
    tables: new Map(),
    checkedAt: new Map(),
    remadeAt: new Map(),
    busy: new Set(),
    syncing: false,
    sweptAt: 0,
  })

type Leftover = { id: string; server: string }

async function readList(): Promise<{ copies: CopyRecord[]; leftovers: Leftover[] }> {
  const list = await callCluster<{ copies: CopyRecord[]; leftovers: Leftover[] }>('GET', '/copies')
  memory().records = list.copies
  return list
}

async function writeRecord(id: string, changes: Partial<CopyRecord>): Promise<CopyRecord> {
  const record = await callCluster<CopyRecord>('POST', `/copies/${id}`, changes)
  const known = memory().records ?? []
  memory().records = [...known.filter((copy) => copy.id !== id), record]
  return record
}

async function forgetRecord(id: string, leftover: boolean) {
  await callCluster('DELETE', `/copies/${id}${leftover ? '?leftover=true' : ''}`)
  memory().records = (memory().records ?? []).filter((copy) => copy.id !== id)
}

/**
 * The copies the gateway has an address for. While the cluster service does not answer, the
 * ones known last: a restart of it must not take their addresses away.
 */
export async function copiesForGateway(): Promise<{ ref: string; of: string }[]> {
  if (!process.env.SOCKET_CLUSTER_URL) return []
  const copies = await readList()
    .then((list) => list.copies)
    .catch(() => memory().records ?? [])
  return copies.filter((copy) => !copy.lost).map((copy) => ({ ref: copy.id, of: copy.ref }))
}

/** Every copy, for the page that lists the servers. */
export const allCopies = async () => (await readList()).copies

/** Whoever runs a copy's containers: the helper here, or the joined server it is on. */
function atCopy<T = any>(
  copy: Pick<CopyRecord, 'id' | 'server'>,
  method: 'GET' | 'POST' | 'DELETE',
  action = '',
  body?: unknown
): Promise<T> {
  if (copy.server === MAIN_SERVER_ID)
    return callProvisioner<T>(method, `/copies/${copy.id}${action}`, body)
  return callCluster<T>(method, `/servers/${copy.server}/projects/${copy.id}${action}`, body, {
    timeoutMs: 60_000,
  })
}

/**
 * Tells the Data API of every read copy of a project which keys to accept. A copy that cannot
 * be reached now must not keep the old ones for good, so that is an error.
 */
export async function giveCopiesKeys(stack: ProjectStack, signing: Signing): Promise<void> {
  if (!process.env.SOCKET_CLUSTER_URL) return
  for (const copy of (await readList()).copies) {
    if (copy.ref !== stack.ref || copy.lost) continue
    await atCopy(copy, 'POST', '/signing', {
      signing: signingForHelper(signing),
      jwtSecret: stack.jwtSecret,
    })
  }
}

async function sql<T>(query: string): Promise<T[]> {
  const { data, error } = await executeQuery<T>({ query })
  if (error) throw error
  return data ?? []
}

const freePlace = (slot: string) => sql(dropPlace(slot))

const copyStack = (stack: ProjectStack, id: string): ProjectStack => ({
  ...stack,
  postgresHost: `socket-${id}-db`,
  postgresPort: 5432,
})

const number = (value: string | number | null | undefined) =>
  value === null || value === undefined ? null : Number(value)

type Source = {
  lsn: string
  nowMs: number
  databaseBytes: number
  slots: Map<string, SourceRow>
}

/** Looks at the current project's database, and remembers where its change log was. */
async function lookAtSource(ref: string): Promise<Source> {
  const rows = await sql<SourceRow>(LOOK_AT_SOURCE)
  const [first] = rows
  const samples = memory().samples.get(ref) ?? []
  const nowMs = Number(first.now_ms)
  samples.push({ at: nowMs, lsn: lsnValue(first.lsn) })
  // A few hours, one a minute. Older ones only say less.
  memory().samples.set(ref, samples.slice(-300))
  return {
    lsn: first.lsn,
    nowMs,
    databaseBytes: Number(first.database_bytes),
    slots: new Map(rows.flatMap((row) => (row.slot_name ? [[row.slot_name, row] as const] : []))),
  }
}

/** Studio's own checks give up faster than PostgreSQL does. */
const within = <T>(ms: number, work: Promise<T>): Promise<T> =>
  Promise.race([
    work,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('No answer in time')), ms).unref()
    ),
  ])

async function measure(copy: CopyRecord, stack: ProjectStack, source: Source) {
  const [row] = await within(
    8000,
    runWithProjectStack(copyStack(stack, copy.id), () => sql<CopyRow>(lookAtCopy(source.lsn)))
  )
  const bytes = number(row.behind_bytes) ?? 0
  return {
    tables: row.tables,
    delay: {
      upToDate: bytes === 0,
      atMostMs: atMostBehind({
        nowMs: source.nowMs,
        lsn: source.lsn,
        behindBytes: bytes,
        replayedMs: number(row.replayed_ms),
        samples: memory().samples.get(copy.ref) ?? [],
      }),
      bytes,
      at: new Date().toISOString(),
    },
  }
}

// ---------------------------------------------------------------------------
// The project and the servers
// ---------------------------------------------------------------------------

type Project = {
  ref: string
  name: string
  status: string
  removed_at?: string | null
  server_id?: string | null
}

type Target = { project: Project; stack: ProjectStack }

const metadata = () => import('./metadata')

async function findProject(ref: string): Promise<Target | null> {
  const { getSocketProjectByRef } = await metadata()
  const project = await getSocketProjectByRef(ref)
  if (!project || project.removed_at) return null
  if (ref !== 'default' && !hasOwnStack(project)) return null
  return { project, stack: ref === 'default' ? defaultStack() : stackOfProject(project) }
}

const isPaused = (project: Project) => ['INACTIVE', 'PAUSING'].includes(project.status)

/** Free space where a project's database is, or null when it is not known. */
function freeDisk(server: string, servers: ClusterServer[]): number | null {
  if (server !== MAIN_SERVER_ID)
    return servers.find((item) => item.id === server)?.health?.disk.available ?? null
  try {
    const stats = fs.statfsSync('/')
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

async function listServers() {
  const cluster = await import('./cluster')
  return (await cluster.listServers()).servers
}

/** Why a server cannot take a copy of this project, or null. */
export function refusal({
  ref,
  server,
  copies,
  databaseBytes,
  free,
}: {
  ref: string
  server: Pick<ClusterServer, 'id' | 'name' | 'state'>
  copies: Pick<CopyRecord, 'server'>[]
  databaseBytes: number | null
  free: number | null
}): string | null {
  if (ref === 'default' && server.id !== MAIN_SERVER_ID) {
    return "The first project's database also holds Socket's own records, so a copy of it stays on the main server."
  }
  if (server.state !== 'connected') return `${server.name} is not connected right now.`
  if (copies.some((copy) => copy.server === server.id)) return 'It already has a copy of this project.'
  // The copy itself, what is written while it is made, and some room to live in
  if (free !== null && databaseBytes !== null && free < databaseBytes * 1.2 + 2 * GB) {
    return `Not enough free disk space: the copy needs about ${toGb(databaseBytes * 1.2 + 2 * GB)} GB and ${toGb(free)} GB are free.`
  }
  return null
}

const toGb = (bytes: number) => (bytes / GB).toFixed(1)

// ---------------------------------------------------------------------------
// What the dashboard asks for
// ---------------------------------------------------------------------------

export async function listCopies(ref: string): Promise<CopyList> {
  const base = {
    limitBytes: copyLimitBytes(),
    maxCopies: MAX_COPIES,
    servers: [],
    databaseBytes: null,
    copies: [],
  }
  let records: CopyRecord[]
  try {
    records = (await readList()).copies.filter((copy) => copy.ref === ref)
  } catch (error) {
    return { ...base, available: false, unavailableReason: (error as Error).message }
  }
  const target = await findProject(ref)
  if (!target) {
    return {
      ...base,
      available: false,
      unavailableReason:
        'This project shares its database with the first project, so it has none of its own to copy.',
    }
  }
  const servers = await listServers()
  const paused = isPaused(target.project)
  const source = paused
    ? null
    : await runWithProjectStack(target.stack, () => within(8000, lookAtSource(ref))).catch(() => null)
  const copies = await Promise.all(
    records.map((copy) => describeCopy(copy, target, source, servers, paused))
  )
  return {
    ...base,
    available: true,
    unavailableReason: null,
    databaseBytes: source?.databaseBytes ?? null,
    servers: servers.map((server) => ({
      id: server.id,
      name: server.name,
      location: server.location,
      delayMs: server.delayMs,
      reason: refusal({
        ref,
        server,
        copies: records,
        databaseBytes: source?.databaseBytes ?? null,
        free: freeDisk(server.id, servers),
      }),
    })),
    copies,
  }
}

async function describeCopy(
  copy: CopyRecord,
  { stack }: Target,
  source: Source | null,
  servers: ClusterServer[],
  paused: boolean
): Promise<ReadCopy> {
  const server = servers.find((item) => item.id === copy.server)
  const slot = source?.slots.get(copySlot(copy.id))
  const result: ReadCopy = {
    id: copy.id,
    state: 'following',
    server: {
      id: copy.server,
      name: server?.name ?? 'A server that was removed',
      location: server?.location ?? '',
      state: server?.state ?? 'out-of-contact',
    },
    createdAt: copy.createdAt,
    copiedAt: copy.copiedAt,
    delay: null,
    copying: null,
    heldBytes: number(slot?.held_bytes),
    problem: null,
    apiUrl: `${defaultHubAddress() || defaultStack().publicUrl}/projects/${copy.id}`,
    database: { host: `socket-${copy.id}-db`, port: 5432, name: stack.postgresDatabase },
  }
  if (paused) return { ...result, state: 'paused' }
  if (copy.lost) return { ...result, state: 'lost', problem: copy.lost }
  if (source) {
    try {
      const { delay } = await measure(copy, stack, source)
      return { ...result, delay }
    } catch {
      // Not answering: still being copied, or something is wrong
    }
  }
  if (server?.state !== 'connected') {
    return { ...result, state: 'unreachable', problem: `${result.server.name} is out of contact.` }
  }
  if (slot?.backup_done !== null && slot?.backup_done !== undefined) {
    return {
      ...result,
      state: 'copying',
      copying: { doneBytes: Number(slot.backup_done), totalBytes: number(slot.backup_total) },
    }
  }
  const status = await atCopy<{
    containers: Record<string, { state: string } | null>
    job: { state: string; step: string; error?: string } | null
    lastLine?: string | null
  }>(copy, 'GET').catch(() => null)
  const problem = status?.job?.error ?? whatWentWrong(status?.lastLine) ?? null
  if (!copy.copiedAt) {
    // Downloading its image, or between two tries
    return {
      ...result,
      state: status?.job?.state === 'failed' ? 'unreachable' : 'copying',
      copying: { doneBytes: 0, totalBytes: null },
      problem: status?.job?.state === 'running' ? null : problem,
    }
  }
  return { ...result, state: 'unreachable', problem: problem ?? 'The copy does not answer.' }
}

/** The reason in the last thing a copy's database said, without the time and the process. */
export function whatWentWrong(line: string | null | undefined): string | null {
  const reason = /\b(?:FATAL|ERROR|error):\s+(.+)$/.exec(line ?? '')?.[1]
  return !reason || /is (shutting down|starting up)/.test(reason) ? null : `It says: ${reason}`
}

/** Makes sure that only one thing is done to a copy, or for a project, at a time. */
async function alone<T>(key: string, work: () => Promise<T>): Promise<T> {
  const { busy } = memory()
  if (busy.has(key)) throw new ClusterError(409, 'This is already being worked on. Try again in a moment.')
  busy.add(key)
  try {
    return await work()
  } finally {
    busy.delete(key)
  }
}

export async function createCopy(ref: string, serverId: string): Promise<{ id: string }> {
  return alone(`project:${ref}`, async () => {
    const target = await findProject(ref)
    if (!target) {
      throw new ClusterError(409, 'This project shares its database with the first project, so it has none of its own to copy.')
    }
    if (target.project.status !== 'ACTIVE_HEALTHY') {
      throw new ClusterError(409, 'The project has to run and be healthy before its database can be copied.')
    }
    const copies = (await readList()).copies.filter((copy) => copy.ref === ref)
    if (copies.length >= MAX_COPIES) {
      throw new ClusterError(409, `A project can have ${MAX_COPIES} read copies. Remove one first.`)
    }
    const servers = await listServers()
    const server = servers.find((item) => item.id === serverId)
    if (!server) throw new ClusterError(404, 'There is no such server.')
    const source = await runWithProjectStack(target.stack, () => lookAtSource(ref))
    const reason = refusal({
      ref,
      server,
      copies,
      databaseBytes: source.databaseBytes,
      free: freeDisk(server.id, servers),
    })
    if (reason) throw new ClusterError(409, reason)

    const home = remoteServerOf(target.project) ?? MAIN_SERVER_ID
    const id = newCopyId()
    const copy = await writeRecord(id, {
      ref,
      server: serverId,
      // Next to its database it asks that directly; on the main server the project's usual
      // name leads there, also when the project itself is on a joined server
      feed: serverId !== MAIN_SERVER_ID && serverId !== home,
      createdAt: new Date().toISOString(),
      copiedAt: null,
      lost: null,
    })
    try {
      await startCopy(copy, target)
    } catch (error) {
      await deleteCopy(copy, target).catch(() => {})
      throw error
    }
    return { id }
  })
}

/** Prepares the database, then starts the copy's containers. Used for the first time and again. */
async function startCopy(copy: CopyRecord, { project, stack }: Target) {
  const control = clusterControlToken()
  if (!control) throw new ClusterError(503, 'The service that links servers is not running.')
  const password = copyPassword(control, copy.ref)
  await runWithProjectStack(stack, async () => {
    await keepLimit()
    await sql(LET_COPIES_IN)
    await sql(addPlace(copySlot(copy.id), scramVerifier(password)))
  })

  const request = await copyRequest(copy, { project, stack }, password)
  if (copy.server === MAIN_SERVER_ID) {
    await callProvisioner('POST', '/copies', request)
    return
  }
  const plan = await callProvisioner('POST', '/copies/plan', request)
  await callCluster('POST', `/servers/${copy.server}/projects`, plan, { timeoutMs: 60_000 })
  const { ensureRelay } = await metadata()
  await ensureRelay(copy.id, copy.server)
}

/** What the helper needs to know to work out a copy's containers. */
async function copyRequest(copy: CopyRecord, { project, stack }: Target, password: string) {
  const home = remoteServerOf(project)
  // A copy runs exactly the PostgreSQL its database runs. The helper knows it for a project
  // here; a joined server has to be asked.
  const dbImage = home
    ? (await callCluster<{ image: string | null }>('GET', `/servers/${home}/projects/${project.ref}`)).image
    : undefined
  return {
    id: copy.id,
    ref: copy.ref,
    nextToIt: !copy.feed,
    dbImage,
    secrets: {
      password,
      jwtSecret: stack.jwtSecret,
      ...(copy.ref === 'default' ? {} : { dbPassword: stack.postgresPassword }),
    },
    signing: signingForHelper(readSigning(copy.ref)),
  }
}

type Plan = { containers: { role: string; body: { Image: string } }[] }

/**
 * An update can give the database or the Data API another image. A copy cannot follow a
 * PostgreSQL of another version, so it is then made anew with the new ones.
 */
async function runsOldImages(copy: CopyRecord, target: Target): Promise<boolean> {
  const { checkedAt } = memory()
  if (Date.now() - (checkedAt.get(copy.id) ?? 0) < CHECK_IMAGES_EVERY) return false
  const [plan, status] = await Promise.all([
    copyRequest(copy, target, 'only-to-compare-images').then((request) =>
      callProvisioner<Plan>('POST', '/copies/images', request)
    ),
    atCopy<{ containers: Record<string, { image?: string | null } | null> }>(copy, 'GET'),
  ])
  checkedAt.set(copy.id, Date.now())
  return plan.containers.some(({ role, body }) => {
    const running = status.containers[role]?.image
    return !!running && running !== body.Image
  })
}

/** Lowers PostgreSQL's own limit when it has none, for when this dashboard does not run. */
async function keepLimit() {
  const [{ keep }] = await sql<{ keep: string | number }>(
    `SELECT setting::bigint AS keep FROM pg_catalog.pg_settings WHERE name = 'max_slot_wal_keep_size'`
  )
  if (Number(keep) >= 0 && Number(keep) <= HARD_LIMIT_MB) return
  await sql(`ALTER SYSTEM SET max_slot_wal_keep_size = '${HARD_LIMIT_MB}MB'`)
  await sql('SELECT pg_catalog.pg_reload_conf()')
}

async function deleteCopy(copy: CopyRecord, target: Target | null) {
  if (target && !isPaused(target.project)) {
    // When this fails, `freeForgottenPlaces` does it within ten minutes
    await runWithProjectStack(target.stack, () =>
      freePlace(copySlot(copy.id))
    ).catch((error) => console.error(`The place of copy ${copy.id} is freed later:`, error.message))
  }
  const removed = await atCopy(copy, 'DELETE', '?data=delete').then(
    () => true,
    () => false
  )
  if (!removed && copy.server === MAIN_SERVER_ID) {
    throw new ClusterError(503, 'The copy could not be removed right now. Try again in a moment.')
  }
  // A server that is out of contact deletes it when it is back
  await forgetRecord(copy.id, !removed)
  if (copy.server !== MAIN_SERVER_ID) await callProvisioner('DELETE', `/relays/${copy.id}`).catch(() => {})
  memory().tables.delete(copy.id)
}

async function copyOf(ref: string, id: string) {
  const copy = (await readList()).copies.find((item) => item.id === id && item.ref === ref)
  if (!copy) throw new ClusterError(404, 'There is no such read copy.')
  return copy
}

export async function removeCopy(ref: string, id: string) {
  return alone(id, async () => deleteCopy(await copyOf(ref, id), await findProject(ref)))
}

/** Throws the copy's data away and copies the database again. Its ID and address stay. */
export async function remakeCopy(ref: string, id: string) {
  return alone(id, async () => {
    const copy = await copyOf(ref, id)
    const target = await findProject(ref)
    if (!target || target.project.status !== 'ACTIVE_HEALTHY') {
      throw new ClusterError(409, 'The project has to run and be healthy before its database can be copied.')
    }
    await restartFromScratch(copy, target)
  })
}

async function restartFromScratch(copy: CopyRecord, target: Target) {
  memory().remadeAt.set(copy.id, Date.now())
  await atCopy(copy, 'DELETE', '?data=delete')
  await runWithProjectStack(target.stack, () => freePlace(copySlot(copy.id)))
  const fresh = await writeRecord(copy.id, { copiedAt: null, lost: null })
  await startCopy(fresh, target)
}

// ---------------------------------------------------------------------------
// Along with the project
// ---------------------------------------------------------------------------

/** A paused project's copies stop with it: they would only wait. */
export async function setCopiesRunning(ref: string, running: boolean) {
  if (!process.env.SOCKET_CLUSTER_URL) return
  const { copies } = await readList()
  for (const copy of copies.filter((item) => item.ref === ref && !item.lost)) {
    await atCopy(copy, 'POST', running ? '/start' : '/stop').catch((error) =>
      console.error(`Copy ${copy.id} could not be ${running ? 'started' : 'stopped'}:`, error.message)
    )
  }
}

/** A deleted project keeps its own data for a week. A copy holds nothing that is not there. */
export async function removeCopiesOf(ref: string) {
  if (!process.env.SOCKET_CLUSTER_URL) return
  const { copies } = await readList()
  for (const copy of copies.filter((item) => item.ref === ref)) {
    await deleteCopy(copy, null).catch((error) =>
      console.error(`Copy ${copy.id} is removed later:`, error.message)
    )
  }
}

// ---------------------------------------------------------------------------
// Every minute
// ---------------------------------------------------------------------------

/** Why a copy has to be given up now, so that what is kept for it does not fill the disk. */
export function whyGiveUp({
  slot,
  heldBytes,
  limitBytes,
  free,
}: {
  slot: { wal_status: string | null } | undefined
  heldBytes: number | null
  limitBytes: number
  free: number | null
}): string | null {
  if (!slot) return 'The database no longer keeps the changes this copy needs.'
  if (slot.wal_status === 'lost') {
    return 'It was behind by more than the database may keep for a copy.'
  }
  const held = heldBytes ?? 0
  if (held > limitBytes) {
    return `It was behind by more than ${Math.round(limitBytes / MB)} MB of changes, the most the database keeps for a copy.`
  }
  if (free !== null && free < LOW_DISK && held > 64 * MB) {
    return `The disk next to the database is nearly full (${toGb(free)} GB free), so the ${Math.round(held / MB)} MB of changes kept for this copy were let go.`
  }
  return null
}

export async function syncCopies(): Promise<void> {
  const state = memory()
  if (!process.env.SOCKET_CLUSTER_URL || state.syncing) return
  state.syncing = true
  try {
    const { copies, leftovers } = await readList()
    const servers = copies.length || leftovers.length ? await listServers() : []

    for (const leftover of leftovers) {
      if (servers.find((server) => server.id === leftover.server)?.state !== 'connected') continue
      await atCopy(leftover, 'DELETE', '?data=delete')
        .then(() => forgetRecord(leftover.id, false))
        .catch(() => {})
    }

    for (const ref of new Set(copies.map((copy) => copy.ref))) {
      await syncProject(ref, copies.filter((copy) => copy.ref === ref), servers).catch((error) =>
        console.error(`Could not look after the read copies of project ${ref}:`, error.message)
      )
    }
    if (Date.now() - state.sweptAt > SWEEP_EVERY) {
      state.sweptAt = Date.now()
      await freeForgottenPlaces()
    }
  } finally {
    state.syncing = false
  }
}

/**
 * A place that belongs to no copy on the list would keep changes for nobody: from a copy that
 * was removed while its project was paused, or while its database did not answer.
 */
async function freeForgottenPlaces() {
  const { getSocketProjects } = await metadata()
  const projects = (await getSocketProjects()).filter(
    (project) => project.ref === 'default' || (hasOwnStack(project) && !isPaused(project))
  )
  for (const project of projects) {
    const stack = project.ref === 'default' ? defaultStack() : stackOfProject(project)
    await runWithProjectStack(stack, async () => {
      const slots = await within(8000, sql<{ slot_name: string }>(SLOTS_OF_COPIES))
      if (!slots.length) return
      const known = new Set((await readList()).copies.map((copy) => copySlot(copy.id)))
      for (const { slot_name } of slots) {
        if (!known.has(slot_name)) await freePlace(slot_name)
      }
    }).catch((error) =>
      console.error(`Could not look for forgotten read copies of ${project.ref}:`, error.message)
    )
  }
}

async function syncProject(ref: string, copies: CopyRecord[], servers: ClusterServer[]) {
  const target = await findProject(ref)
  if (!target) {
    // A project that cannot be read right now is not a deleted one
    const { getSocketProjectByRef } = await metadata()
    const known = await getSocketProjectByRef(ref, { includeRemoved: true })
    if (!known || known.removed_at) for (const copy of copies) await deleteCopy(copy, null)
    return
  }
  if (isPaused(target.project)) return
  const { stack, project } = target
  const home = remoteServerOf(project) ?? MAIN_SERVER_ID

  await runWithProjectStack(stack, async () => {
    await sql(LET_COPIES_IN)
    const source = await lookAtSource(ref)
    const free = freeDisk(home, servers)

    // Places of copies that are not on the list any more keep changes for nobody
    const known = new Set((memory().records ?? copies).map((copy) => copySlot(copy.id)))
    for (const slot of source.slots.keys()) {
      if (!known.has(slot)) await freePlace(slot)
    }

    for (const copy of copies) {
      if (memory().busy.has(copy.id) || memory().busy.has(`project:${ref}`)) continue
      const connected = servers.find((server) => server.id === copy.server)?.state === 'connected'
      if (copy.lost) {
        const last = memory().remadeAt.get(copy.id) ?? 0
        if (connected && project.status === 'ACTIVE_HEALTHY' && Date.now() - last > REMAKE_AFTER) {
          await alone(copy.id, () => restartFromScratch(copy, target))
        }
        continue
      }
      if (connected && copy.copiedAt && project.status === 'ACTIVE_HEALTHY') {
        if (await runsOldImages(copy, target).catch(() => false)) {
          console.log(`Read copy ${copy.id} is made anew: an update changed what it has to run`)
          await alone(copy.id, () => restartFromScratch(copy, target))
          continue
        }
      }
      const slot = source.slots.get(copySlot(copy.id))
      const reason = whyGiveUp({
        slot,
        heldBytes: number(slot?.held_bytes),
        limitBytes: copyLimitBytes(),
        free,
      })
      if (reason) {
        // The list first: from then on nobody is sent to it, and it gets no more data
        await writeRecord(copy.id, { lost: reason })
        await freePlace(copySlot(copy.id))
        // Old data must not keep answering as if it were today's
        await atCopy(copy, 'POST', '/stop').catch(() => {})
        console.error(`Read copy ${copy.id} of project ${ref} was given up: ${reason}`)
        continue
      }
      if (!connected) continue
      if (copy.server !== MAIN_SERVER_ID) {
        const { ensureRelay } = await metadata()
        await ensureRelay(copy.id, copy.server)
      }
      const measured = await measure(copy, stack, source).catch(() => null)
      if (!measured) continue
      if (!copy.copiedAt) await writeRecord(copy.id, { copiedAt: new Date().toISOString() })
      if (measured.tables && measured.tables !== memory().tables.get(copy.id)) {
        await atCopy(copy, 'POST', '/reload')
        memory().tables.set(copy.id, measured.tables)
      }
    }
  })
}

export function forgetCopiesForTests() {
  delete shared.__socketCopies
}
