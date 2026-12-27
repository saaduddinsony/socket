// Runs the health checks once a minute: reads what there is to look at, writes the
// Issues list and sends the alerts that are owed.

import tls from 'node:tls'

import { sendPendingAlerts } from './alerts'
import { getBackupStatus } from './backups'
import { listServers } from './cluster'
import {
  CHECKS,
  checksThatRan,
  evaluateChecks,
  type AwayServer,
  type CertificateInfo,
  type CheckName,
  type ContainerHealth,
  type HealthInputs,
} from './health-checks'
import { listOpenRows, recordFindings } from './issues'
import { logStoreUrl, queryErrorCounts } from './log-store'
import { takeSample } from './metrics'
import { listStuckPipelines } from './pipelines/problems'
import { callProvisioner, provisionerConfigured, runWithDefaultStack } from './project-stack'
import { executeQuery } from './query'
import { getUpdateStatus, updateCheckEnabled } from './updates'

export const healthChecksOn = () =>
  !['off', 'false', '0'].includes((process.env.SOCKET_HEALTH_CHECKS || 'on').toLowerCase())

export type CheckStatus = { check: CheckName; label: string; ran: boolean; note: string | null }
export type HealthStatus = { on: boolean; lastRunAt: string | null; checks: CheckStatus[] }

type Shared = {
  running?: boolean
  lastRunAt?: string
  notes?: Partial<Record<CheckName, string>>
  ran?: CheckName[]
  /** When a joined server was first found away, by its ID */
  away?: Map<string, number>
  restarts?: { at: number; counts: Record<string, number> }[]
  certificates?: { at: number; list: CertificateInfo[]; note: string | null }
}
const globals = globalThis as unknown as { __socketHealth?: Shared }
const shared = () => (globals.__socketHealth ??= {})

const RESTART_WINDOW_MS = 10 * 60 * 1000
const CERTIFICATE_EVERY_MS = 6 * 60 * 60 * 1000

/** The https addresses people reach this server by. */
export function publicHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const hosts = new Set<string>()
  for (const address of [env.SUPABASE_PUBLIC_URL, env.SOCKET_SITE_URL]) {
    try {
      const url = new URL(address || '')
      if (url.protocol === 'https:' && !/^(localhost|127\.|\[::1\])/.test(url.host))
        hosts.add(url.host)
    } catch {
      // Not an address
    }
  }
  return [...hosts]
}

function readCertificate(host: string): Promise<CertificateInfo> {
  const [name, port] = host.split(':')
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      // An expired certificate is exactly what this must be able to read
      {
        host: name,
        port: Number(port) || 443,
        servername: name,
        rejectUnauthorized: false,
        timeout: 8000,
      },
      () => {
        const validTo = socket.getPeerCertificate()?.valid_to
        socket.end()
        if (validTo) resolve({ host, validTo: new Date(validTo).toISOString() })
        else reject(new Error('no certificate'))
      }
    )
    socket.on('timeout', () => socket.destroy(new Error('timeout')))
    socket.on('error', reject)
  })
}

async function certificates(now: number) {
  const state = shared()
  if (state.certificates && now - state.certificates.at < CERTIFICATE_EVERY_MS) {
    const { list, note } = state.certificates
    return { list, note, readAll: list.length > 0 }
  }
  const hosts = publicHosts()
  let note: string | null = null
  const list: CertificateInfo[] = []
  if (hosts.length === 0)
    note =
      'The public addresses of this server do not use https, so there is no certificate to check.'
  for (const host of hosts) {
    try {
      list.push(await readCertificate(host))
    } catch {
      note = `The certificate of ${host} could not be read from inside the server.`
    }
  }
  // A failed read is tried again at the next run, a good one is kept for hours
  if (list.length === hosts.length) state.certificates = { at: now, list, note }
  return { list, note, readAll: list.length === hosts.length && hosts.length > 0 }
}

/** The restart counts of about ten minutes ago, and remembers the ones of now. */
export function restartsBefore(
  history: NonNullable<Shared['restarts']>,
  containers: ContainerHealth[],
  now: number
) {
  const counts = Object.fromEntries(containers.map((c) => [c.name, c.restartCount]))
  while (history.length > 1 && now - history[0].at > RESTART_WINDOW_MS) history.shift()
  const before = history[0]?.counts ?? {}
  history.push({ at: now, counts })
  return before
}

/** The joined servers without a link, and how many projects are on each. */
async function readAwayServers(now: number): Promise<AwayServer[]> {
  if (!process.env.SOCKET_CLUSTER_URL) return []
  const away = (await listServers()).servers.filter(
    (server) => server.state === 'out-of-contact' && server.lastSeenAt
  )
  // After an update of this server every other one is away for a moment, so the time counts
  // from when it was first found away, not from when it was last heard of
  const before = shared().away
  const since = new Map(away.map(({ id }) => [id, before?.get(id) ?? now]))
  shared().away = since
  if (away.length === 0) return []
  const { data } = await executeQuery<{ server_id: string; projects: number }>({
    query: `SELECT server_id, count(*)::int AS projects FROM _socket_metadata.projects
            WHERE server_id IS NOT NULL AND removed_at IS NULL GROUP BY server_id`,
  })
  return away.map(({ id, name }) => ({
    id,
    name,
    since: since.get(id)!,
    projects: data?.find((row) => row.server_id === id)?.projects ?? 0,
  }))
}

async function gather(now: number) {
  const inputs: HealthInputs = {}
  const notes: Partial<Record<CheckName, string>> = {}
  const state = shared()

  await Promise.all([
    (async () => {
      if (!provisionerConfigured()) {
        notes.services =
          'The project helper service is not part of this install, so containers cannot be looked at.'
        return
      }
      try {
        const { containers } = await callProvisioner<{ containers: ContainerHealth[] }>(
          'GET',
          '/containers'
        )
        inputs.containers = containers
        inputs.restartsBefore = restartsBefore((state.restarts ??= []), containers, now)
        inputs.awayServers = await readAwayServers(now)
      } catch {
        notes.services = 'The project helper service did not answer.'
      }
    })(),
    (async () => {
      try {
        inputs.sample = await takeSample()
      } catch {
        // The three checks below are marked as not run
      }
      const missing = 'The server did not report this value.'
      if (!inputs.sample?.disk) notes.disk = missing
      if (!inputs.sample?.memory) notes.memory = missing
      if (!inputs.sample?.database) notes.database = 'The database did not answer.'
    })(),
    (async () => {
      try {
        inputs.backups = await getBackupStatus()
      } catch {
        notes.backups = 'The backup folder could not be read.'
      }
    })(),
    (async () => {
      const result = await certificates(now)
      if (result.readAll) inputs.certificates = result.list
      if (result.note) notes.certificate = result.note
    })(),
    (async () => {
      if (!updateCheckEnabled()) {
        notes.update = 'Looking for updates is turned off (SOCKET_UPDATE_CHECK=false).'
        return
      }
      try {
        const update = await getUpdateStatus()
        if (update.checkedAt) inputs.update = update
        else notes.update = update.checkError ?? 'No answer about the newest release yet.'
      } catch {
        notes.update = 'The newest release could not be looked up.'
      }
    })(),
    (async () => {
      if (!logStoreUrl()) {
        notes.errors = 'Logs are not kept on this server.'
        return
      }
      try {
        inputs.errorCounts = await queryErrorCounts(10)
      } catch {
        notes.errors = 'The log service did not answer.'
      }
    })(),
    (async () => {
      try {
        inputs.pipelines = await listStuckPipelines()
      } catch {
        notes.pipelines = 'The list of pipelines could not be read.'
      }
    })(),
  ])
  return { inputs, notes }
}

/** One round of checks. Called every minute by the scheduler; one round at a time. */
export async function runHealthChecks(now = Date.now()) {
  if (!healthChecksOn()) return
  const state = shared()
  if (state.running) return
  state.running = true
  try {
    await runWithDefaultStack(async () => {
      const open = await listOpenRows()
      const { inputs, notes } = await gather(now)
      inputs.openKeys = new Set(open.map((row) => row.key))
      const ran = checksThatRan(inputs)
      await recordFindings(evaluateChecks(inputs, now), ran)
      state.ran = ran
      state.notes = notes
      state.lastRunAt = new Date(now).toISOString()
      await sendPendingAlerts()
    })
  } finally {
    state.running = false
  }
}

export function getHealthStatus(): HealthStatus {
  const state = shared()
  return {
    on: healthChecksOn(),
    lastRunAt: state.lastRunAt ?? null,
    checks: (Object.keys(CHECKS) as CheckName[]).map((check) => ({
      check,
      label: CHECKS[check],
      ran: state.ran?.includes(check) ?? false,
      note: state.notes?.[check] ?? null,
    })),
  }
}

export function resetHealthForTests() {
  delete globals.__socketHealth
}
