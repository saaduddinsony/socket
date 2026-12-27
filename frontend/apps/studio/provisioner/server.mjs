// Socket's project helper: the only service that may talk to Docker.
// It creates, starts, stops and removes the containers of a project's own stack,
// tells the gateway about them, and starts the updater. Studio is its only caller.

import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import http from 'node:http'

import { demux, docker, DockerError, dockerRaw, execIn, inspectContainer } from './docker.mjs'
import { mergeKongConfig } from './kong.mjs'
import {
  allServiceVolumes,
  coreEnvFor,
  describeServices,
  missingFor,
  normalizeServices,
  SERVICE_NEEDS,
  SERVICE_ROLES,
  serviceContext,
  SERVICES,
  serviceVolumes,
} from './services/index.mjs'
import { stackUpdatePlan, versionReport } from './stack-update.mjs'
import {
  assertBackupName,
  assertRepo,
  assertVersion,
  releaseSource,
  updateStatus,
} from './update-lib.mjs'
import {
  assertProjectRef,
  buildProjectContainers,
  containerWithEnv,
  envDifference,
  maxProjects,
  projectResource,
  projectRefsFromContainerNames,
  projectNames,
  projectVolumes,
  PROJECT_ROLES,
} from './spec.mjs'

const PORT = Number(process.env.PROVISIONER_PORT || 3002)
const PREFIX = process.env.SOCKET_DEFAULT_PREFIX || 'default-'
const KONG = process.env.KONG_CONTAINER || `${PREFIX}kong`
const KONG_BASE_CONFIG = '/home/kong/kong.yml'
const MAX_PROJECTS = maxProjects(process.env.SOCKET_MAX_PROJECTS)
const SELF = process.env.SOCKET_PROVISIONER_CONTAINER || `${PREFIX}provisioner`
const UPDATER = `${PREFIX}updater`
const COMPOSE_BIN = process.env.SOCKET_COMPOSE_BIN || '/usr/local/bin/docker-compose'

export function provisionerToken(jwtSecret) {
  return crypto.createHash('sha256').update(`socket-provisioner:${jwtSecret}`).digest('hex')
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** @type {Map<string, {state: 'running' | 'done' | 'failed', step: string, error?: string}>} */
const jobs = new Map()
/** Switching a project's services on and off, apart from creating the project itself */
/** @type {Map<string, {state: 'running' | 'done' | 'failed', step: string, error?: string}>} */
const serviceJobs = new Map()

/** Moving a project's own containers to the versions and settings of the installed release */
/** @type {Map<string, {state: 'running' | 'done' | 'failed', step: string, error?: string}>} */
const updateJobs = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function baseStack() {
  const base = {}
  for (const role of PROJECT_ROLES) {
    base[role] = await inspectContainer(`${PREFIX}${role}`)
    if (!base[role])
      throw new HttpError(503, `The default ${role} container (${PREFIX}${role}) was not found`)
  }
  const networks = base.db.NetworkSettings?.Networks || {}
  const network = Object.keys(networks).find((name) =>
    (networks[name].Aliases || []).includes('db')
  )
  if (!network) throw new HttpError(503, 'The network of the default stack was not found')
  // What the optional services copy from. A server without one of them cannot offer that service.
  for (const role of SERVICE_NEEDS) base[role] = await inspectContainer(`${PREFIX}${role}`)
  return { base, network }
}

function base64url(value) {
  return Buffer.from(value).toString('base64url')
}

/** A short-lived token for the default stack's own services, signed like its service key. */
function defaultToken() {
  const now = Math.floor(Date.now() / 1000)
  const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(
    JSON.stringify({ role: 'service_role', iss: 'socket-provisioner', iat: now, exp: now + 300 })
  )
  const signature = crypto
    .createHmac('sha256', process.env.JWT_SECRET || '')
    .update(`${head}.${body}`)
    .digest('base64url')
  return `${head}.${body}.${signature}`
}

/** What a service's hooks may use. They get nothing else. */
const tools = {
  execIn,
  defaultContainer: (role) => `${PREFIX}${role}`,
  defaultToken,
  async fetchJson(method, url, body, headers = {}) {
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    const parsed = await response.json().catch(() => null)
    return { status: response.status, body: parsed }
  },
}

async function waitHealthy(name, seconds) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const info = await inspectContainer(name)
    if (!info) throw new Error(`${name} disappeared while starting`)
    const health = info.State.Health?.Status
    if (info.State.Running && (health === 'healthy' || health === undefined)) return
    if (info.State.Status === 'exited' || info.State.Status === 'dead') {
      throw new Error(`${name} stopped while starting (exit code ${info.State.ExitCode})`)
    }
    if (Date.now() > deadline) throw new Error(`${name} was not ready after ${seconds} seconds`)
    await sleep(2000)
  }
}

async function volumeExists(name) {
  const { status } = await docker('GET', `/volumes/${name}`, undefined, { allow: [404] })
  return status === 200
}

async function removeContainers(ref) {
  const names = projectNames(ref)
  // The optional services first, then the clients, the database last
  for (const role of [...SERVICE_ROLES].reverse()) {
    await docker('DELETE', `/containers/${projectResource(ref, role)}?force=true`, undefined, {
      allow: [404],
    })
  }
  for (const role of [...PROJECT_ROLES].reverse()) {
    await docker('DELETE', `/containers/${names[role]}?force=true`, undefined, { allow: [404] })
  }
}

const specHash = (body) => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')

/** Makes a container match its description. One that already matches is left running. */
async function ensureContainer(name, body, seconds = 180) {
  const hash = specHash(body)
  const existing = await inspectContainer(name)
  if (existing?.Config?.Labels?.['socket.spec'] !== hash) {
    if (existing) await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
    await docker('POST', `/containers/create?name=${name}`, {
      ...body,
      Labels: { ...body.Labels, 'socket.spec': hash },
    })
  }
  await docker('POST', `/containers/${name}/start`, undefined, { allow: [304] })
  await waitHealthy(name, seconds)
}

/** Lets go of what a service holds outside its containers. Never fails the caller. */
async function releaseService(service, ref, base) {
  if (!service.hooks?.disable || missingFor(service, base).length) return
  await service.hooks.disable({ ref, base }, tools)
}

/**
 * Brings a project's optional services in line with its switches. Only what differs is
 * touched: a service that already runs as wanted keeps running, and no volume is removed.
 */
async function applyServices(input, job) {
  const { ref } = input
  const wanted = normalizeServices(input.services)
  const { base, network } = await baseStack()
  const ctx = serviceContext({ ...input, base, network })
  const names = projectNames(ref)

  for (const service of SERVICES) {
    if (wanted[service.name]) {
      const missing = missingFor(service, base)
      if (missing.length) {
        throw new Error(
          `${service.label} is not available on this server: its compose file has no ${missing.join(', ')} service`
        )
      }
      job.step = `Starting ${service.label}`
      for (const volume of serviceVolumes(ref, service)) {
        if (await volumeExists(volume)) continue
        await docker('POST', '/volumes/create', { Name: volume, Labels: { 'socket.project': ref } })
      }
      if (service.hooks?.before) await service.hooks.before(ctx, tools)
      for (const { name, body } of service.containers(ctx)) await ensureContainer(name, body)
      if (service.hooks?.after) await service.hooks.after(ctx, tools)
    } else {
      job.step = `Stopping ${service.label}`
      await releaseService(service, ref, base)
      for (const role of [...service.roles].reverse()) {
        await docker('DELETE', `/containers/${projectResource(ref, role)}?force=true`, undefined, {
          allow: [404],
        })
      }
    }
  }

  // Settings of the project's own containers that follow the switches
  for (const [role, values] of Object.entries(coreEnvFor(ctx, wanted))) {
    const info = await inspectContainer(names[role])
    if (!info) continue
    const patch = envDifference(info, values)
    if (!Object.keys(patch).length) continue
    job.step = `Restarting ${role} with its new settings`
    const body = containerWithEnv(info, patch, network)
    await docker('DELETE', `/containers/${names[role]}?force=true`)
    await docker('POST', `/containers/create?name=${names[role]}`, body)
    await docker('POST', `/containers/${names[role]}/start`)
    await waitHealthy(names[role], 120)
  }
}

async function switchServices(input) {
  const job = { state: 'running', step: 'Reading the default stack' }
  serviceJobs.set(input.ref, job)
  try {
    await applyServices(input, job)
    job.state = 'done'
    job.step = 'Ready'
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
  }
}

async function projectContainers(ref) {
  const names = projectNames(ref)
  const existing = {}
  for (const role of PROJECT_ROLES) existing[role] = await inspectContainer(names[role])
  return existing
}

async function replaceContainer(name, body, seconds) {
  await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${name}`, body)
  await docker('POST', `/containers/${name}/start`)
  await waitHealthy(name, seconds)
}

/** What an update of this project's containers would change. Throws on input that cannot work. */
async function planStackUpdate(input) {
  const { ref } = input
  const { base, network } = await baseStack()
  const existing = await projectContainers(ref)
  const gone = PROJECT_ROLES.filter((role) => !existing[role])
  if (gone.length) throw new HttpError(409, `Project ${ref} has no ${gone.join(', ')} container`)
  const memory = existing.db.HostConfig?.Memory
  const containers = buildProjectContainers({
    ...input,
    base,
    network,
    ...(memory ? { dbMemoryMb: Math.round(memory / (1024 * 1024)) } : {}),
  })
  const ctx = serviceContext({ ...input, base, network })
  const coreEnv = coreEnvFor(ctx, normalizeServices(input.services))
  return { plan: stackUpdatePlan({ existing, containers, coreEnv }), existing, network }
}

/**
 * Brings a project's own containers to what this release creates: the versions the default
 * project runs and the settings a new project gets. Data volumes are never touched. When a
 * container does not come up, every container changed so far gets back the version and
 * settings it had. The database is not restored: nothing was removed from it.
 */
async function updateStack(input) {
  const { ref } = input
  const job = { state: 'running', step: 'Comparing with the installed release' }
  updateJobs.set(ref, job)
  try {
    const { plan, existing, network } = await planStackUpdate(input)
    const changed = []
    try {
      for (const step of plan) {
        job.step = `Updating ${step.role}`
        changed.push(step)
        await replaceContainer(step.name, step.body, step.role === 'db' ? 240 : 120)
      }
    } catch (error) {
      job.step = 'Going back to the versions it had'
      for (const step of changed.reverse()) {
        await replaceContainer(
          step.name,
          containerWithEnv(existing[step.role], {}, network),
          step.role === 'db' ? 240 : 120
        ).catch(() => {})
      }
      throw new Error(`${error.message}. The project is back on the versions it had.`)
    }
    // The optional services are copies of the default ones too, and follow by themselves
    await applyServices(input, job)
    job.state = 'done'
    job.step = plan.length ? `Updated ${plan.map((step) => step.role).join(', ')}` : 'Already up to date'
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
  }
}

async function createProject(input) {
  const { ref, secrets, apiExternalUrl, dbMemoryMb } = input
  const job = { state: 'running', step: 'Reading the default stack' }
  jobs.set(ref, job)
  const createdVolumes = []
  try {
    const { base, network } = await baseStack()
    const containers = buildProjectContainers({
      ref,
      base,
      network,
      secrets,
      apiExternalUrl,
      dbMemoryMb,
    })

    for (const volume of projectVolumes(ref)) {
      if (await volumeExists(volume)) continue
      await docker('POST', '/volumes/create', { Name: volume, Labels: { 'socket.project': ref } })
      createdVolumes.push(volume)
    }

    for (const { role, name, body } of containers) {
      job.step = `Starting ${role}`
      await docker('POST', `/containers/create?name=${name}`, body)
      await docker('POST', `/containers/${name}/start`)
      await waitHealthy(name, role === 'db' ? 240 : 120)
    }
    // The services the project was created with
    if (Object.values(normalizeServices(input.services)).some(Boolean)) {
      await applyServices(input, job)
    }
    job.state = 'done'
    job.step = 'Ready'
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
    // Leave nothing half-made behind. Volumes that existed before this attempt hold data and stay.
    await removeContainers(ref).catch(() => {})
    for (const volume of [...createdVolumes, ...allServiceVolumes(ref)]) {
      await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404, 409] }).catch(() => {})
    }
  }
}

async function projectStatus(ref) {
  const names = projectNames(ref)
  const containers = {}
  for (const role of PROJECT_ROLES) {
    const info = await inspectContainer(names[role])
    containers[role] = info
      ? {
          state: info.State.Status,
          health: info.State.Health?.Status ?? null,
          memoryLimit: info.HostConfig.Memory || 0,
        }
      : null
  }
  const volumes = {}
  for (const volume of projectVolumes(ref)) volumes[volume] = await volumeExists(volume)
  // Which of its containers run an older version than the default project's
  const versions = await baseStack()
    .then(async ({ base }) => versionReport(await projectContainers(ref), base))
    .catch(() => ({}))
  return {
    ref,
    containers,
    volumes,
    versions,
    updateJob: updateJobs.get(ref) ?? null,
    job: jobs.get(ref) ?? null,
    services: await servicesStatus(ref),
    serviceJob: serviceJobs.get(ref) ?? null,
  }
}

/** What runs of each optional service: 'running', 'stopped', 'starting', 'unhealthy' or 'off'. */
async function servicesStatus(ref) {
  const base = {}
  for (const role of SERVICE_NEEDS) base[role] = await inspectContainer(`${PREFIX}${role}`)
  const result = {}
  for (const service of SERVICES) {
    const states = []
    for (const role of service.roles) {
      const info = await inspectContainer(projectResource(ref, role))
      if (!info) states.push('off')
      else if (!info.State.Running) states.push('stopped')
      else if ((info.State.Health?.Status ?? 'healthy') === 'healthy') states.push('running')
      else states.push(info.State.Health.Status === 'starting' ? 'starting' : 'unhealthy')
    }
    if (!service.roles.length) {
      const known =
        service.hooks?.status && !missingFor(service, base).length
          ? await service.hooks.status({ ref, base }, tools).catch(() => ({ state: 'unhealthy' }))
          : { state: 'off' }
      states.push(known.state)
    }
    const state =
      ['off', 'stopped', 'unhealthy', 'starting'].find((value) => states.includes(value)) ??
      'running'
    // Partly there counts as not working, never as off: its switch is on
    result[service.name] = {
      state: state === 'off' && states.some((value) => value !== 'off') ? 'unhealthy' : state,
      available: missingFor(service, base).length === 0,
    }
  }
  return result
}

async function setRunning(ref, running) {
  const names = projectNames(ref)
  const order = running ? PROJECT_ROLES : [...PROJECT_ROLES].reverse()
  // The optional services stop before the database they use, and start after it
  if (!running) {
    for (const role of [...SERVICE_ROLES].reverse()) {
      await docker('POST', `/containers/${projectResource(ref, role)}/stop`, undefined, {
        allow: [304, 404],
      })
    }
  }
  for (const role of order) {
    const { status } = await docker(
      'POST',
      `/containers/${names[role]}/${running ? 'start' : 'stop'}`,
      undefined,
      {
        allow: [304, 404],
      }
    )
    if (status === 404) throw new HttpError(404, `Project ${ref} has no ${role} container`)
    if (running) await waitHealthy(names[role], role === 'db' ? 240 : 120)
  }
  if (running) {
    for (const role of SERVICE_ROLES) {
      const name = projectResource(ref, role)
      const { status } = await docker('POST', `/containers/${name}/start`, undefined, {
        allow: [304, 404],
      })
      if (status !== 404) await waitHealthy(name, 180)
    }
  }
}

async function removeProject(ref, withData) {
  // Before the containers go: a service may hold something elsewhere, such as Realtime's
  // entry for this project. Best effort, so that a broken service never blocks a delete.
  const base = {}
  for (const role of SERVICE_NEEDS) base[role] = await inspectContainer(`${PREFIX}${role}`)
  for (const service of SERVICES) await releaseService(service, ref, base).catch(() => {})
  await removeContainers(ref)
  if (!withData) return
  for (const volume of [...projectVolumes(ref), ...allServiceVolumes(ref)]) {
    await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
  }
}

let appliedHash = null

async function syncGateway(projects) {
  const first = projects[0]
  const hash = crypto.createHash('sha256').update(JSON.stringify(projects)).digest('hex')
  if (hash === appliedHash) {
    // The gateway forgets project routes when it restarts
    if (!first) return { applied: false }
    const check = await execIn(KONG, [
      'wget',
      '-qO-',
      `http://127.0.0.1:8001/services/p-${first.ref}-rest`,
    ])
    if (check.exitCode === 0) return { applied: false }
  } else if (!first && appliedHash === null) {
    return { applied: false }
  }

  const base = await execIn(KONG, ['cat', KONG_BASE_CONFIG])
  if (base.exitCode !== 0 || !base.output.includes('services:')) {
    throw new HttpError(502, 'The gateway configuration could not be read')
  }
  const encoded = Buffer.from(mergeKongConfig(base.output, projects)).toString('base64')
  const target = '/tmp/socket-kong.yml'
  await execIn(KONG, ['sh', '-c', `: > ${target}.b64`])
  for (let at = 0; at < encoded.length; at += 60000) {
    const write = await execIn(
      KONG,
      ['sh', '-c', `printf %s "$PART" >> ${target}.b64`],
      [`PART=${encoded.slice(at, at + 60000)}`]
    )
    if (write.exitCode !== 0)
      throw new HttpError(502, 'The gateway configuration could not be written')
  }
  const load = await execIn(KONG, [
    'sh',
    '-c',
    `base64 -d ${target}.b64 > ${target} && wget -qO /dev/null --header 'Content-Type: text/yaml' --post-file ${target} http://127.0.0.1:8001/config`,
  ])
  if (load.exitCode !== 0) {
    throw new HttpError(
      502,
      `The gateway refused the new configuration: ${load.output.trim().slice(0, 300)}`
    )
  }
  appliedHash = hash
  return { applied: true }
}

async function readUpdate() {
  const info = await inspectContainer(UPDATER)
  if (!info) return updateStatus(null)
  const { body } = await dockerRaw(
    'GET',
    `/containers/${UPDATER}/logs?stdout=true&stderr=true&tail=400`
  )
  return updateStatus(info, demux(body))
}

/**
 * Starts the updater in a container of its own. The only things a caller chooses are the
 * version number and which of Studio's backups was made for it: where releases come from, which folder is updated and what the updater may touch are
 * all read from this service's own settings and from how Docker Compose started it.
 */
async function startUpdate(version, backupName) {
  assertVersion(version)
  const backup = assertBackupName(backupName)
  const repo = assertRepo(process.env.SOCKET_UPDATE_REPO || 'saaduddinsony/socket')
  const mirror = process.env.SOCKET_UPDATE_MIRROR || ''
  releaseSource({ repo, mirror })

  const running = await inspectContainer(UPDATER)
  if (running?.State?.Running) throw new HttpError(409, 'An update is already running')
  if (!existsSync(COMPOSE_BIN)) {
    throw new HttpError(
      409,
      'This version of Socket cannot update itself yet. Update it by hand once, and the button works from then on.'
    )
  }

  const self = await inspectContainer(SELF)
  const labels = self?.Config?.Labels ?? {}
  const project = labels['com.docker.compose.project']
  const workdir = labels['com.docker.compose.project.working_dir']
  const configFiles = labels['com.docker.compose.project.config_files']
  if (!project || !workdir || !configFiles) {
    throw new HttpError(
      409,
      'This install was not started with Docker Compose, so it cannot update itself. Update it the way it was installed.'
    )
  }
  const socket =
    (self.HostConfig?.Binds ?? [])
      .map((bind) => bind.split(':'))
      .find((parts) => parts[1] === '/var/run/docker.sock')?.[0] ?? '/var/run/docker.sock'

  if (running) await docker('DELETE', `/containers/${UPDATER}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${UPDATER}`, {
    // The image this service runs from: already on the server, and the same version as Studio
    Image: self.Image,
    User: '0',
    WorkingDir: '/app',
    Entrypoint: ['node'],
    Cmd: ['apps/studio/provisioner/update.mjs'],
    Env: [
      `SOCKET_UPDATE_VERSION=${version}`,
      `SOCKET_UPDATE_FROM=${process.env.SOCKET_VERSION || ''}`,
      `SOCKET_UPDATE_BACKUP=${backup}`,
      `SOCKET_UPDATE_REPO=${repo}`,
      `SOCKET_UPDATE_MIRROR=${mirror}`,
      `SOCKET_UPDATE_PROJECT=${project}`,
      `SOCKET_UPDATE_WORKDIR=${workdir}`,
      `SOCKET_UPDATE_CONFIG_FILES=${configFiles}`,
      `SOCKET_UPDATE_ENV_FILES=${labels['com.docker.compose.project.environment_file'] || ''}`,
      `SOCKET_DEFAULT_PREFIX=${PREFIX}`,
      `SOCKET_COMPOSE_BIN=${COMPOSE_BIN}`,
    ],
    Labels: { 'socket.updater': version },
    HostConfig: {
      // Not part of the compose project, so the restart it performs leaves it alone
      Binds: [`${socket}:/var/run/docker.sock`, `${workdir}:${workdir}`],
      RestartPolicy: { Name: 'no' },
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,nosuid,size=256m' },
    },
  })
  await docker('POST', `/containers/${UPDATER}/start`)
  return { started: true, version }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > 1024 * 1024) reject(new HttpError(413, 'The request is too large'))
      else chunks.push(chunk)
    })
    request.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new HttpError(400, 'The request is not valid JSON'))
      }
    })
    request.on('error', reject)
  })
}

function authorized(request, token) {
  const given = Buffer.from(String(request.headers.authorization || ''))
  const expected = Buffer.from(`Bearer ${token}`)
  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
}

/** Checks a request's switches and builds every wanted container once, so that mistakes show at once. */
function checkServices(input, base, network) {
  const wanted = normalizeServices(input.services)
  if (!Object.values(wanted).some(Boolean) && input.services === undefined) return wanted
  const ctx = serviceContext({ ...input, base, network })
  for (const service of SERVICES) {
    if (!wanted[service.name]) continue
    const missing = missingFor(service, base)
    if (missing.length) {
      throw new HttpError(
        409,
        `${service.label} is not available on this server: its compose file has no ${missing.join(', ')} service`
      )
    }
    service.containers(ctx)
  }
  return wanted
}

async function existingProjectRefs() {
  const filters = encodeURIComponent(JSON.stringify({ name: ['^/socket-'] }))
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  return projectRefsFromContainerNames((data ?? []).flatMap((container) => container.Names ?? []))
}

async function route(request) {
  const url = new URL(request.url, 'http://provisioner')
  const parts = url.pathname.split('/').filter(Boolean)
  const method = request.method

  if (method === 'POST' && url.pathname === '/gateway') {
    const body = await readBody(request)
    if (!Array.isArray(body.projects)) throw new HttpError(400, 'projects must be a list')
    return [200, await syncGateway(body.projects)]
  }

  if (url.pathname === '/update') {
    if (method === 'GET') return [200, await readUpdate()]
    if (method === 'POST') {
      const body = await readBody(request)
      try {
        return [202, await startUpdate(body.version, body.backup)]
      } catch (error) {
        if (error instanceof HttpError || error instanceof DockerError) throw error
        throw new HttpError(400, error.message)
      }
    }
  }

  if (method === 'GET' && url.pathname === '/services') {
    const { base } = await baseStack()
    return [200, { services: describeServices(base) }]
  }

  if (parts[0] !== 'projects') throw new HttpError(404, 'Not found')

  if (method === 'POST' && parts.length === 1) {
    const body = await readBody(request)
    const ref = assertProjectRef(body.ref)
    if (jobs.get(ref)?.state === 'running')
      throw new HttpError(409, `Project ${ref} is already being created`)
    if (await inspectContainer(projectNames(ref).db))
      throw new HttpError(409, `Project ${ref} already has a stack`)
    // Paused projects count too: they keep their place and can be resumed at any time
    const existing = await existingProjectRefs()
    const beingCreated = [...jobs].filter(
      ([other, job]) => job.state === 'running' && !existing.includes(other)
    ).length
    if (existing.length + beingCreated >= MAX_PROJECTS) {
      throw new HttpError(
        409,
        MAX_PROJECTS === 0
          ? 'Creating projects is turned off on this server (SOCKET_MAX_PROJECTS=0).'
          : `This server is set to hold at most ${MAX_PROJECTS} projects besides the default one, and it has ${existing.length + beingCreated}. Delete a project, or raise SOCKET_MAX_PROJECTS in the .env file and run docker compose up -d. Each running project needs about 250 MB of memory.`
      )
    }
    // Fail on bad input now, not in the background
    const { base, network } = await baseStack()
    buildProjectContainers({ ...body, ref, base, network })
    checkServices({ ...body, ref }, base, network)
    void createProject({ ...body, ref })
    return [202, { ref, started: true }]
  }

  const ref = assertProjectRef(parts[1])
  if (method === 'GET' && parts.length === 2) return [200, await projectStatus(ref)]
  if (method === 'POST' && parts[2] === 'services' && parts.length === 3) {
    const body = await readBody(request)
    if (
      [jobs, serviceJobs, updateJobs].some((running) => running.get(ref)?.state === 'running')
    ) {
      throw new HttpError(409, `Project ${ref} is still being changed. Try again in a moment.`)
    }
    const database = await inspectContainer(projectNames(ref).db)
    if (!database) throw new HttpError(404, `Project ${ref} has no stack`)
    if (!database.State.Running) {
      throw new HttpError(409, 'This project is paused. Resume it, then switch its services.')
    }
    // Fail on bad input now, not in the background
    const { base, network } = await baseStack()
    const wanted = checkServices({ ...body, ref }, base, network)
    void switchServices({ ...body, ref })
    return [202, { ref, started: true, services: wanted }]
  }
  if (method === 'POST' && parts[2] === 'update' && parts.length === 3) {
    const body = await readBody(request)
    if (
      [jobs, serviceJobs, updateJobs].some((running) => running.get(ref)?.state === 'running')
    ) {
      throw new HttpError(409, `Project ${ref} is still being changed. Try again in a moment.`)
    }
    const database = await inspectContainer(projectNames(ref).db)
    if (!database) throw new HttpError(404, `Project ${ref} has no stack`)
    if (!database.State.Running) {
      throw new HttpError(409, 'This project is paused. Resume it, then update its services.')
    }
    // Fail on bad input now, not in the background
    const { base, network } = await baseStack()
    checkServices({ ...body, ref }, base, network)
    const { plan } = await planStackUpdate({ ...body, ref })
    void updateStack({ ...body, ref })
    return [202, { ref, started: true, changes: plan.map(({ role, reason, from, to }) => ({ role, reason, from, to })) }]
  }
  if (method === 'POST' && parts[2] === 'stop')
    return [200, (await setRunning(ref, false), { ref, running: false })]
  if (method === 'POST' && parts[2] === 'start')
    return [200, (await setRunning(ref, true), { ref, running: true })]
  if (method === 'DELETE' && parts.length === 2) {
    if (jobs.get(ref)?.state === 'running')
      throw new HttpError(409, `Project ${ref} is still being created`)
    await removeProject(ref, url.searchParams.get('data') === 'delete')
    jobs.delete(ref)
    serviceJobs.delete(ref)
    updateJobs.delete(ref)
    return [200, { ref, removed: true }]
  }
  throw new HttpError(404, 'Not found')
}

export function startProvisioner({ jwtSecret = process.env.JWT_SECRET, port = PORT } = {}) {
  if (!jwtSecret) throw new Error('JWT_SECRET is not set')
  const token = provisionerToken(jwtSecret)
  const server = http.createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'GET' && request.url === '/health') return send(200, { ok: true })
    if (!authorized(request, token)) return send(401, { error: 'Unauthorized' })
    try {
      const [status, body] = await route(request)
      send(status, body)
    } catch (error) {
      const status = error instanceof HttpError || error instanceof DockerError ? error.status : 400
      send(status || 500, { error: error.message })
    }
  })
  server.listen(port, '0.0.0.0')
  return server
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startProvisioner()
  console.log(`Socket project helper listening on ${PORT}`)
}
