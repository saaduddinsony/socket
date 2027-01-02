// Health checks: what is wrong on this server right now.
//
// Each check looks at something Socket already measures and returns findings. A finding
// has a key that stays the same for as long as the problem lasts, so the Issues list can
// tell a problem that goes on from a new one. This file only decides; `issues.ts` keeps
// the list and `alerts.ts` tells people.

import type { BackupStatus } from './backups'
import type { MetricSample } from './metrics'
import type { UpdateStatus } from './updates'

export type Severity = 'critical' | 'warning' | 'info'

export const CHECKS = {
  services: 'Services running',
  disk: 'Disk space',
  memory: 'Memory',
  database: 'Database connections',
  backups: 'Backups',
  certificate: 'Certificates',
  update: 'Updates',
  errors: 'Errors in the logs',
  pipelines: 'Data pipelines',
} as const

export type CheckName = keyof typeof CHECKS

export type Finding = {
  /** The same for as long as the problem lasts */
  key: string
  check: CheckName
  severity: Severity
  title: string
  detail: string
  /** null for a problem of the whole server */
  projectRef: string | null
  /** A page of the dashboard that helps, with :ref for the project */
  link: string | null
}

export type ContainerHealth = {
  name: string
  project: string
  service: string
  state: string
  health: string | null
  exitCode: number | null
  restartCount: number
  startedAt: string | null
  runsOnce: boolean
  outOfMemory: boolean
}

/** A joined server, and since when (in milliseconds) it is known to be away. */
export type AwayServer = { id: string; name: string; since: number; projects: number }

/** A pipeline that does not send its changes, and since when (in milliseconds) */
export type StuckPipeline = {
  id: string
  name: string
  project: string
  /**
   * failing: it keeps trying. locked: its saved password cannot be read any more.
   * ended: it stopped and waits for "Start over".
   */
  state: 'failing' | 'locked' | 'ended'
  since: number
}

export type CertificateInfo = { host: string; validTo: string }
export type ErrorCount = { project: string; service: string; errors: number }

/** What the checks look at. A part that could not be read is left out, and its check is skipped. */
export type HealthInputs = {
  containers?: ContainerHealth[]
  /** Joined servers that are out of contact now */
  awayServers?: AwayServer[]
  /** Restart counts some minutes ago, by container name */
  restartsBefore?: Record<string, number>
  sample?: MetricSample
  backups?: Pick<BackupStatus, 'enabled' | 'intervalHours' | 'lastError'> & {
    backups: (Partial<BackupStatus['backups'][number]> & { createdAt: string })[]
  }
  certificates?: CertificateInfo[]
  update?: UpdateStatus
  errorCounts?: ErrorCount[]
  pipelines?: StuckPipeline[]
  /** Keys of the problems that are open. An open problem ends a little later than it began. */
  openKeys?: Set<string>
}

export const LIMITS = {
  diskWarning: 0.9,
  diskCritical: 0.95,
  memoryWarning: 0.1,
  memoryCritical: 0.05,
  connections: 0.9,
  /** How far a value must come back before its problem counts as over */
  margin: 0.05,
  restarts: 3,
  /** A short break of the link, such as during an update, is no problem yet */
  awayMinutes: 5,
  /** Shorter troubles of a pipeline pass by themselves */
  pipelineMinutes: 5,
  certificateWarningDays: 14,
  certificateCriticalDays: 3,
  errors: 20,
  errorsOver: 5,
}

const SERVICE_NAMES: Record<string, string> = {
  kong: 'The API gateway',
  db: 'The database',
  auth: 'Auth',
  rest: 'The Data API',
  storage: 'Storage',
  imgproxy: 'Image resizing',
  realtime: 'Realtime',
  meta: 'The schema service',
  studio: 'The dashboard',
  provisioner: 'The project helper',
  'project-api': 'The AI service',
  'project-worker': 'The AI worker',
  redis: 'The cache',
  logs: 'The log service',
  functions: 'Server functions',
  pooler: 'The connection pooler',
  cluster: 'The link to other servers',
  relay: 'The connection to its server',
}

export const serviceName = (service: string) => SERVICE_NAMES[service] ?? `The service ${service}`

const percent = (share: number) => `${Math.round(share * 100)}%`
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`
const projectOf = (project: string) => (project === 'default' ? null : project)
const where = (project: string) => (project === 'default' ? '' : ` of project ${project}`)

function checkServices(inputs: HealthInputs): Finding[] {
  const containers = inputs.containers ?? []
  const findings: Finding[] = []
  // A paused project has all its services stopped on purpose
  const projectsRunning = new Set(
    containers.filter((container) => container.state === 'running').map((c) => c.project)
  )
  for (const container of containers) {
    const base = {
      check: 'services' as const,
      projectRef: projectOf(container.project),
      link: `/project/:ref/logs?service=${container.service}`,
    }
    const name = `${serviceName(container.service)}${where(container.project)}`
    const finishedItsJob = container.runsOnce && container.exitCode === 0
    const before = inputs.restartsBefore?.[container.name]
    const restarts = before === undefined ? 0 : container.restartCount - before

    if (container.state === 'restarting' || restarts >= LIMITS.restarts) {
      findings.push({
        ...base,
        key: `services:${container.name}:restarting`,
        severity: 'critical',
        title: `${name} keeps restarting`,
        detail: container.outOfMemory
          ? 'It was stopped because it used more memory than it is allowed. Its logs show what it did before.'
          : `It stopped${container.exitCode ? ` with exit code ${container.exitCode}` : ''} and was started again several times in the last minutes. Its logs show why.`,
      })
    } else if (container.state !== 'running') {
      if (finishedItsJob || !projectsRunning.has(container.project)) continue
      findings.push({
        ...base,
        key: `services:${container.name}:stopped`,
        severity: 'critical',
        title: `${name} is not running`,
        detail: `Its container is ${container.state}${container.exitCode ? ` (exit code ${container.exitCode})` : ''}. Run "docker compose up -d" on the server, or look at its logs.`,
      })
    } else if (container.health === 'unhealthy') {
      findings.push({
        ...base,
        key: `services:${container.name}:unhealthy`,
        severity: 'critical',
        title: `${name} does not answer its health check`,
        detail: 'The container runs, but the service inside does not answer. Its logs show why.',
      })
    }
  }
  return findings
}

function checkServers({ awayServers, openKeys }: HealthInputs, now: number): Finding[] {
  return (awayServers ?? [])
    .map((server) => ({ ...server, key: `services:server:${server.id}:away` }))
    .filter(({ key, since }) => openKeys?.has(key) || now - since >= LIMITS.awayMinutes * 60000)
    .map((server) => ({
      key: server.key,
      check: 'services' as const,
      severity: server.projects > 0 ? ('critical' as const) : ('warning' as const),
      title: `The server ${server.name} is out of contact`,
      detail: `${
        server.projects > 0
          ? `${server.projects === 1 ? 'The project' : `The ${server.projects} projects`} on it cannot be reached until it is back. Their data stays on its disk. `
          : ''
      }It connects again by itself. If it does not, look on that server whether its container socket-node runs and whether it can reach this server.`,
      projectRef: null,
      link: '/org/:org/servers',
    }))
}

function checkDisk({ sample, openKeys }: HealthInputs): Finding[] {
  const disk = sample?.disk
  if (!disk?.size) return []
  const key = 'disk:full'
  const share = disk.used / disk.size
  const margin = openKeys?.has(key) ? LIMITS.margin : 0
  if (share < LIMITS.diskWarning - margin) return []
  return [
    {
      key,
      check: 'disk',
      severity: share >= LIMITS.diskCritical ? 'critical' : 'warning',
      title: `The disk is ${percent(share)} full`,
      detail: `${gib(disk.size - disk.used)} of ${gib(disk.size)} are free. A full disk stops the database. Delete old backups or files, or give the server a larger disk.`,
      projectRef: null,
      link: '/project/:ref/observability/database',
    },
  ]
}

function checkMemory({ sample, openKeys }: HealthInputs): Finding[] {
  const memory = sample?.memory
  if (!memory?.total) return []
  const key = 'memory:low'
  const share = memory.available / memory.total
  const margin = openKeys?.has(key) ? LIMITS.margin : 0
  if (share >= LIMITS.memoryWarning + margin) return []
  return [
    {
      key,
      check: 'memory',
      severity: share < LIMITS.memoryCritical ? 'critical' : 'warning',
      title: `Only ${percent(share)} of the memory is free`,
      detail: `${gib(memory.available)} of ${gib(memory.total)} are available. When memory runs out, the server stops services to free some. Pause projects that are not used, or give the server more memory.`,
      projectRef: null,
      link: '/project/:ref/observability/database',
    },
  ]
}

function checkDatabase({ sample, openKeys }: HealthInputs): Finding[] {
  const database = sample?.database
  if (!database?.maxConnections) return []
  const key = 'database:connections'
  const share = database.connections / database.maxConnections
  const margin = openKeys?.has(key) ? LIMITS.margin : 0
  if (share < LIMITS.connections - margin) return []
  return [
    {
      key,
      check: 'database',
      severity: 'warning',
      title: `${database.connections} of ${database.maxConnections} database connections are in use`,
      detail:
        'When all are in use, new requests fail. Look at who holds them, or let apps connect through the connection pooler.',
      projectRef: null,
      link: '/project/:ref/observability/connections',
    },
  ]
}

function checkBackups({ backups }: HealthInputs, now: number): Finding[] {
  if (!backups) return []
  const base = {
    check: 'backups' as const,
    projectRef: null,
    link: '/project/:ref/database/backups/scheduled',
  }
  if (!backups.enabled) {
    return [
      {
        ...base,
        key: 'backups:off',
        severity: 'warning',
        title: 'No backups are being made',
        detail:
          'The backup folder is missing or cannot be written to. Without a backup, a broken disk or a mistake cannot be undone.',
      },
    ]
  }
  const newest = backups.backups
    .map((backup) => Date.parse(backup.createdAt))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0]
  if (backups.lastError && (!newest || Date.parse(backups.lastError.at) > newest)) {
    return [
      {
        ...base,
        key: 'backups:failed',
        severity: 'critical',
        title: 'The last backup failed',
        detail: backups.lastError.message.slice(0, 400),
      },
    ]
  }
  // Two missed turns, so one slow backup is not a problem yet
  const tooOld = backups.intervalHours * 2 * 3600 * 1000 + 3600 * 1000
  if (backups.intervalHours > 0 && newest && now - newest > tooOld) {
    const days = Math.floor((now - newest) / 86400000)
    return [
      {
        ...base,
        key: 'backups:old',
        severity: 'warning',
        title: `The newest backup is ${days >= 2 ? `${days} days` : `${Math.round((now - newest) / 3600000)} hours`} old`,
        detail: `A backup is due every ${backups.intervalHours} hours, and none was made in that time.`,
      },
    ]
  }
  return []
}

function checkCertificates({ certificates }: HealthInputs, now: number): Finding[] {
  const findings: Finding[] = []
  for (const certificate of certificates ?? []) {
    const validTo = Date.parse(certificate.validTo)
    if (!Number.isFinite(validTo)) continue
    const days = Math.floor((validTo - now) / 86400000)
    if (days >= LIMITS.certificateWarningDays) continue
    const expired = validTo <= now
    findings.push({
      key: `certificate:${certificate.host}`,
      check: 'certificate',
      severity: expired || days < LIMITS.certificateCriticalDays ? 'critical' : 'warning',
      title: expired
        ? `The certificate of ${certificate.host} has run out`
        : `The certificate of ${certificate.host} runs out in ${days} ${days === 1 ? 'day' : 'days'}`,
      detail:
        'Browsers and apps refuse an address whose certificate has run out. The proxy in front of Socket (Traefik, Caddy or the hosting panel) renews it; look there for why it did not.',
      projectRef: null,
      link: null,
    })
  }
  return findings
}

function checkUpdate({ update }: HealthInputs): Finding[] {
  if (!update?.updateAvailable || !update.latest) return []
  return [
    {
      key: `update:${update.latest.version}`,
      check: 'update',
      severity: 'info',
      title: `Socket ${update.latest.version} is ready to install`,
      detail: update.currentVersion
        ? `This server runs ${update.currentVersion}.`
        : 'This server runs a build without a version number.',
      projectRef: null,
      link: '/org/:org/updates',
    },
  ]
}

function checkErrors({ errorCounts, openKeys }: HealthInputs): Finding[] {
  const findings: Finding[] = []
  for (const { project, service, errors } of errorCounts ?? []) {
    const key = `errors:${project}:${service}`
    if (errors < (openKeys?.has(key) ? LIMITS.errorsOver : LIMITS.errors)) continue
    findings.push({
      key,
      check: 'errors',
      severity: 'warning',
      title: `${serviceName(service)}${where(project)} wrote ${errors} errors in 10 minutes`,
      detail: 'Open the logs to read them.',
      projectRef: projectOf(project),
      link: `/project/:ref/logs?service=${service}&level=error`,
    })
  }
  return findings
}

/** Which checks could look at something this time. Only those can end a problem. */
// The reason stays on the page: an error of a database can hold values of a row, and
// alerts leave the server
const PIPELINE_DETAILS: Record<StuckPipeline['state'], string> = {
  failing:
    'It keeps trying by itself. Meanwhile the changes wait on the disk of the database, up to the limit of the pipeline. The Pipelines page says what went wrong.',
  locked:
    'Its saved password cannot be read any more. Choose Change on the Pipelines page and enter it again.',
  ended:
    'Changes it still had to send are gone, so it has to start over. The Pipelines page says why.',
}

function checkPipelines({ pipelines, openKeys }: HealthInputs, now: number): Finding[] {
  return (pipelines ?? [])
    .map((pipeline) => ({ ...pipeline, key: `pipelines:${pipeline.id}:${pipeline.state}` }))
    .filter(
      ({ key, state, since }) =>
        state !== 'failing' || openKeys?.has(key) || now - since >= LIMITS.pipelineMinutes * 60000
    )
    .map(({ key, name, project, state }) => ({
      key,
      check: 'pipelines',
      severity: state === 'ended' ? 'critical' : 'warning',
      title: `The pipeline ${name}${where(project)} ${state === 'ended' ? 'stopped' : 'cannot send its changes'}`,
      detail: PIPELINE_DETAILS[state],
      projectRef: projectOf(project),
      link: '/project/:ref/database/pipelines',
    }))
}

export function checksThatRan(inputs: HealthInputs): CheckName[] {
  const ran: CheckName[] = []
  if (inputs.containers) ran.push('services')
  if (inputs.sample?.disk) ran.push('disk')
  if (inputs.sample?.memory) ran.push('memory')
  if (inputs.sample?.database) ran.push('database')
  if (inputs.backups) ran.push('backups')
  if (inputs.certificates) ran.push('certificate')
  if (inputs.update) ran.push('update')
  if (inputs.errorCounts) ran.push('errors')
  if (inputs.pipelines) ran.push('pipelines')
  return ran
}

export function evaluateChecks(inputs: HealthInputs, now = Date.now()): Finding[] {
  return [
    ...checkServices(inputs),
    ...checkServers(inputs, now),
    ...checkDisk(inputs),
    ...checkMemory(inputs),
    ...checkDatabase(inputs),
    ...checkBackups(inputs, now),
    ...checkCertificates(inputs, now),
    ...checkUpdate(inputs),
    ...checkErrors(inputs),
    ...checkPipelines(inputs, now),
  ]
}
