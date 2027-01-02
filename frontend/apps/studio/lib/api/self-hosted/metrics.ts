import { readdir, readFile, statfs } from 'node:fs/promises'

import {
  API_SERVICES,
  METRIC_RANGES,
  type ApiService,
  type ApiServiceMetrics,
  type MetricPoint,
  type MetricRange,
  type Metrics,
} from './metrics.types'
import { runWithDefaultStack, runWithProjectStack, type ProjectStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'

// These numbers and files are about the default database, also on another project's pages
function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

const RETENTION_DAYS = 7
const SECTOR_BYTES = 512

/** Requests since Kong started. */
type ApiCounters = {
  requests: number
  clientErrors: number
  serverErrors: number
  latencyMsSum: number
  latencyCount: number
  bytesIn: number
  bytesOut: number
}

/**
 * One measurement. Counters only ever go up, and start again at 0 when whatever counts them
 * restarts, so what happened in a period is the difference between two samples.
 * A part that could not be read is left out rather than guessed.
 */
export type MetricSample = {
  cpu?: { user: number; system: number; iowait: number; idle: number }
  memory?: {
    total: number
    available: number
    free: number
    swapTotal: number
    swapFree: number
    committed: number
    commitLimit: number
  }
  disk?: { size: number; used: number }
  /** `busyMs` is kept per disk: what matters is the busiest one. */
  diskIo?: {
    readBytes: number
    writtenBytes: number
    busyMs: Record<string, number>
  }
  database?: {
    sizeBytes: number
    walBytes: number
    connections: number
    maxConnections: number
  }
  api?: Partial<Record<ApiService, ApiCounters>>
  /**
   * The same two parts for every running project with its own stack, by project ref.
   * The parts above it are about the server and the default project.
   */
  projects?: Record<string, Pick<MetricSample, 'database' | 'api'>>
}

export type StoredSample = { at: number; sample: MetricSample }

// ---------------------------------------------------------------------------
// Measuring
// ---------------------------------------------------------------------------

export function parseCpu(stat: string): MetricSample['cpu'] {
  const line = stat.split('\n').find((l) => l.startsWith('cpu '))
  if (!line) return undefined
  const [user, nice, system, idle, iowait, irq, softirq, steal] = line
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number)
  return {
    user: user + nice,
    system: system + (irq || 0) + (softirq || 0) + (steal || 0),
    iowait: iowait || 0,
    idle,
  }
}

export function parseMemory(meminfo: string): MetricSample['memory'] {
  const read = (key: string) =>
    Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? 0) * 1024

  const total = read('MemTotal')
  if (!total) return undefined
  return {
    total,
    available: read('MemAvailable'),
    free: read('MemFree'),
    swapTotal: read('SwapTotal'),
    swapFree: read('SwapFree'),
    committed: read('Committed_AS'),
    commitLimit: read('CommitLimit'),
  }
}

/** `disks` are whole disks. Their partitions are in the same file and would count twice. */
export function parseDiskIo(diskstats: string, disks: string[]): MetricSample['diskIo'] {
  const result = {
    readBytes: 0,
    writtenBytes: 0,
    busyMs: {} as Record<string, number>,
  }
  for (const line of diskstats.split('\n')) {
    const fields = line.trim().split(/\s+/)
    const name = fields[2]
    if (!disks.includes(name)) continue
    result.readBytes += Number(fields[5]) * SECTOR_BYTES
    result.writtenBytes += Number(fields[9]) * SECTOR_BYTES
    result.busyMs[name] = Number(fields[12])
  }
  return Object.keys(result.busyMs).length > 0 ? result : undefined
}

/** Kong services are named after the route, such as `auth-v1-admin` or `project-api-agents`. */
function toApiService(kongService: string): ApiService | undefined {
  if (kongService.startsWith('rest-')) return 'rest'
  if (kongService.startsWith('auth-')) return 'auth'
  if (kongService.startsWith('storage-')) return 'storage'
  if (kongService.startsWith('realtime-')) return 'realtime'
  if (kongService.startsWith('project-api-')) return 'ai'
  return undefined
}

type ApiSample = NonNullable<MetricSample['api']>

/** The routes of a project with its own stack are named `p-<ref>-<route>`, such as `p-<ref>-rest`. */
const PROJECT_SERVICE = /^p-([a-z0-9]+)-(.+)$/

/** Reads the text that Kong's prometheus plugin serves: the default project's requests. */
export function parseKongMetrics(text: string): ApiSample {
  return parseAllKongMetrics(text).api
}

/** The same text, split into the default project's requests and those of every other project. */
export function parseAllKongMetrics(text: string): {
  api: ApiSample
  projects: Record<string, ApiSample>
} {
  const api: ApiSample = {}
  const projects: Record<string, ApiSample> = {}

  for (const line of text.split('\n')) {
    const match = /^kong_(http_status|latency_sum|latency_count|bandwidth)\{(.*)\} (\S+)$/.exec(
      line
    )
    if (!match) continue
    const [, metric, labelText, rawValue] = match
    const labels = Object.fromEntries(
      [...labelText.matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value])
    )
    const ofProject = PROJECT_SERVICE.exec(labels.service ?? '')
    const route = ofProject ? ofProject[2] : (labels.service ?? '')
    const service = toApiService(
      ofProject ? (route === 'ai' || route.startsWith('ai-') ? 'project-api-' : `${route}-`) : route
    )
    const value = Number(rawValue)
    if (!service || !Number.isFinite(value)) continue
    const services = ofProject ? (projects[ofProject[1]] ??= {}) : api

    const counters = (services[service] ??= {
      requests: 0,
      clientErrors: 0,
      serverErrors: 0,
      latencyMsSum: 0,
      latencyCount: 0,
      bytesIn: 0,
      bytesOut: 0,
    })

    if (metric === 'http_status') {
      counters.requests += value
      if (labels.code?.startsWith('4')) counters.clientErrors += value
      if (labels.code?.startsWith('5')) counters.serverErrors += value
    } else if (metric === 'bandwidth') {
      if (labels.type === 'ingress') counters.bytesIn += value
      if (labels.type === 'egress') counters.bytesOut += value
    } else if (labels.type === 'request' && route !== 'realtime-v1-ws' && route !== 'realtime-ws') {
      // A WebSocket "request" lasts as long as somebody is connected, that is no response time
      if (metric === 'latency_sum') counters.latencyMsSum += value
      if (metric === 'latency_count') counters.latencyCount += value
    }
  }

  return { api, projects }
}

async function measureDiskIo() {
  const disks = (await readdir('/sys/block')).filter(
    (d) => !/^(loop|ram|zram|dm-|md|sr|fd)/.test(d)
  )
  return parseDiskIo(await readFile('/proc/diskstats', 'utf8'), disks)
}

async function measureDisk() {
  // A Docker volume is a folder on the server's own disk, next to the one with the database
  const { bsize, blocks, bavail, bfree } = await statfs(process.env.SOCKET_BACKUP_DIR || '/')
  // Like `df`: part of what is free is reserved for root
  return {
    size: (blocks - bfree + bavail) * bsize,
    used: (blocks - bfree) * bsize,
  }
}

async function measureDatabase(stack?: ProjectStack) {
  const run = <T>(options: QueryOptions) =>
    stack
      ? runWithProjectStack(stack, () => executeProjectQuery<T>(options))
      : executeQuery<T>(options)
  const { data, error } = await run<{
    size: string
    wal: string
    connections: number
    max: number
  }>({
    query: `SELECT
      pg_database_size(current_database())::text AS size,
      (SELECT coalesce(sum(size), 0)::text FROM pg_ls_waldir()) AS wal,
      (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend') AS connections,
      current_setting('max_connections')::int AS max`,
  })
  if (error) throw error
  const row = data![0]
  return {
    sizeBytes: Number(row.size),
    walBytes: Number(row.wal),
    connections: row.connections,
    maxConnections: row.max,
  }
}

async function measureApi() {
  const url = process.env.KONG_METRICS_URL
  if (!url) return undefined
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`Kong answered ${response.status}`)
  return parseAllKongMetrics(await response.text())
}

/**
 * `stacks` are the running projects with their own stack. Each gets its own database numbers
 * and its own request counts in the sample.
 */
export async function takeSample(stacks: ProjectStack[] = []): Promise<MetricSample> {
  const optional = <T>(promise: Promise<T>) => promise.catch(() => undefined)

  const [cpu, memory, disk, diskIo, database, kong, ...databases] = await Promise.all([
    optional(readFile('/proc/stat', 'utf8').then(parseCpu)),
    optional(readFile('/proc/meminfo', 'utf8').then(parseMemory)),
    optional(measureDisk()),
    optional(measureDiskIo()),
    optional(measureDatabase()),
    optional(measureApi()),
    ...stacks.map((stack) => optional(measureDatabase(stack))),
  ])
  const sample: MetricSample = { cpu, memory, disk, diskIo, database, api: kong?.api }
  if (stacks.length) {
    sample.projects = Object.fromEntries(
      stacks.map((stack, i) => [
        stack.ref,
        // A project nobody has called yet has no counters in Kong: that is 0 requests, not unknown
        { database: databases[i], api: kong ? (kong.projects[stack.ref] ?? {}) : undefined },
      ])
    )
  }
  return sample
}

/** A sample as one project sees it: the server's numbers with its own database and requests. */
export function sampleOfProject(sample: MetricSample, ref: string): MetricSample {
  const { projects, ...server } = sample
  return { ...server, database: projects?.[ref]?.database, api: projects?.[ref]?.api }
}

let isTableReady = false

/** Called every minute by the scheduler. */
export async function recordSample(stacks: ProjectStack[] = []) {
  const sample = await takeSample(stacks)

  if (!isTableReady) {
    const { error } = await executeQuery({
      query: `
        CREATE SCHEMA IF NOT EXISTS _socket_metadata;
        CREATE TABLE IF NOT EXISTS _socket_metadata.metric_samples (
          at timestamptz PRIMARY KEY DEFAULT now(),
          sample jsonb NOT NULL
        );`,
    })
    if (error) throw error
    isTableReady = true
  }

  const { error } = await executeQuery({
    query: `
      WITH expired AS (
        DELETE FROM _socket_metadata.metric_samples
        WHERE at < now() - make_interval(days => ${RETENTION_DAYS}, hours => 3)
      )
      INSERT INTO _socket_metadata.metric_samples (sample) VALUES ($1::jsonb)
      ON CONFLICT (at) DO NOTHING`,
    parameters: [JSON.stringify(sample)],
  })
  if (error) {
    isTableReady = false
    throw error
  }
  return sample
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** What a counter went up by. A lower value than before means that it started again at 0. */
export const increase = (before: number, after: number) => (after >= before ? after - before : after)

function toApiMetrics(before: ApiCounters | undefined, after: ApiCounters): ApiServiceMetrics {
  const diff = (key: keyof ApiCounters) => increase(before?.[key] ?? 0, after[key])
  const latencyCount = diff('latencyCount')
  return {
    requests: diff('requests'),
    clientErrors: diff('clientErrors'),
    serverErrors: diff('serverErrors'),
    averageMs: latencyCount > 0 ? diff('latencyMsSum') / latencyCount : null,
    bytesIn: diff('bytesIn'),
    bytesOut: diff('bytesOut'),
  }
}

function toPoint(before: StoredSample, after: StoredSample): MetricPoint {
  const [a, b] = [before.sample, after.sample]
  const seconds = Math.max(1, (after.at - before.at) / 1000)
  const point: MetricPoint = { at: new Date(after.at).toISOString() }

  if (a.cpu && b.cpu) {
    const user = increase(a.cpu.user, b.cpu.user)
    const system = increase(a.cpu.system, b.cpu.system)
    const iowait = increase(a.cpu.iowait, b.cpu.iowait)
    const all = user + system + iowait + increase(a.cpu.idle, b.cpu.idle)
    if (all > 0) {
      point.cpu = {
        user: (user / all) * 100,
        system: (system / all) * 100,
        iowait: (iowait / all) * 100,
      }
    }
  }
  if (b.memory) {
    const { total, available, free, swapTotal, swapFree, committed, commitLimit } = b.memory
    point.memory = {
      total,
      used: total - available,
      cache: Math.max(0, available - free),
      swap: swapTotal - swapFree,
      committed,
      commitLimit,
    }
  }
  if (b.disk) point.disk = b.disk
  if (a.diskIo && b.diskIo) {
    const busy = Object.entries(b.diskIo.busyMs).map(
      ([disk, ms]) => increase(a.diskIo!.busyMs[disk] ?? ms, ms) / (seconds * 10)
    )
    point.diskIo = {
      readPerSecond: increase(a.diskIo.readBytes, b.diskIo.readBytes) / seconds,
      writtenPerSecond: increase(a.diskIo.writtenBytes, b.diskIo.writtenBytes) / seconds,
      busyPercent: Math.min(100, Math.max(0, ...busy)),
    }
  }
  if (b.database) point.database = b.database
  if (a.api && b.api) {
    point.api = {}
    for (const service of API_SERVICES) {
      const counters = b.api[service]
      point.api[service] = counters
        ? toApiMetrics(a.api[service], counters)
        : {
            requests: 0,
            clientErrors: 0,
            serverErrors: 0,
            averageMs: null,
            bytesIn: 0,
            bytesOut: 0,
          }
    }
  }
  return point
}

/** `samples` are in order of time. The first one only serves to compare the second with. */
export function toMetrics(samples: StoredSample[], from: number, to: number): Metrics {
  const points = samples.slice(1).map((sample, i) => toPoint(samples[i], sample))
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    points,
  }
}

/** `projectRef` is given for a project with its own stack, and left out for the default project. */
export async function getMetrics(range: MetricRange, projectRef?: string): Promise<Metrics> {
  const { hours, bucketSeconds } = METRIC_RANGES[range]
  const to = Date.now()
  const from = to - hours * 60 * 60 * 1000

  // The table appears with the first sample, one minute after the first start
  const { data: exists, error: existsError } = await executeQuery<{
    exists: boolean
  }>({
    query: `SELECT to_regclass('_socket_metadata.metric_samples') IS NOT NULL AS exists`,
  })
  if (existsError) throw existsError
  if (!exists?.[0]?.exists) return toMetrics([], from, to)

  // The last sample of every bucket, and the first of all to compare them with
  const { data, error } = await executeQuery<{
    at: number
    sample: MetricSample
  }>({
    query: `
      SELECT (extract(epoch FROM at) * 1000)::float8 AS at, sample
      FROM _socket_metadata.metric_samples
      WHERE at IN (
        SELECT max(at) FROM _socket_metadata.metric_samples
        WHERE at >= to_timestamp($2::float8 / 1000)
        GROUP BY floor(extract(epoch FROM at) / $1::int)
        UNION
        SELECT min(at) FROM _socket_metadata.metric_samples
        WHERE at >= to_timestamp($2::float8 / 1000)
      )
      ORDER BY metric_samples.at`,
    parameters: [bucketSeconds, from - bucketSeconds * 1000],
  })
  if (error) throw error
  return toMetrics(
    data!.map((row) => ({
      at: Number(row.at),
      sample: projectRef ? sampleOfProject(row.sample, projectRef) : row.sample,
    })),
    from,
    to
  )
}
