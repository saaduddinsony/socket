// Socket's project helper: the only service that may talk to Docker.
// It creates, starts, stops and removes the containers of a project's own stack,
// tells the gateway about them, and starts the updater. Studio is its only caller.

import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import http from 'node:http'

import { demux, docker, DockerError, dockerRaw, execIn, inspectContainer } from './docker.mjs'
import { mergeKongConfig } from './kong.mjs'
import { majorOfImage, NEWEST_POSTGRES, assertPostgresMajor, postgresImage } from './postgres.mjs'
import {
  imageConfig,
  postgresStatus,
  pullImage,
  removeOld,
  settleUpgrade,
  startUpgrade,
  undoUpgrade,
  UpgradeError,
  upgradeLeftovers,
  upgradeRunning,
} from './postgres-upgrade.mjs'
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
  maxProjects,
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
  return { base, network }
}

/**
 * The Postgres image of a new project. A project on the version the default database runs
 * uses the very image of that database, as before; any other version uses Socket's image
 * for it.
 */
async function projectPostgres(base, wanted = NEWEST_POSTGRES) {
  const major = assertPostgresMajor(wanted)
  const baseImage = base.db.Config.Image
  if (majorOfImage(baseImage) === major) return { major, image: baseImage, baseImageConfig: null }
  const baseImageConfig = (await imageConfig(base.db.Image)) || (await imageConfig(baseImage)) || {}
  return { major, image: postgresImage(major, process.env), baseImageConfig }
}

/** The running containers of a project that hold connections to its database. */
async function projectDependents(ref) {
  const filters = encodeURIComponent(
    JSON.stringify({ label: [`socket.project=${ref}`], status: ['running'] })
  )
  const { data } = await docker('GET', `/containers/json?filters=${filters}`)
  const databaseNames = new Set([
    projectNames(ref).db,
    ...upgradeLeftovers(projectNames(ref).db).containers,
  ])
  return (data ?? [])
    .map((container) => String(container.Names?.[0] || '').replace(/^\//, ''))
    .filter((name) => name && !databaseNames.has(name))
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
  // Clients first, the database last
  for (const role of [...PROJECT_ROLES].reverse()) {
    await docker('DELETE', `/containers/${names[role]}?force=true`, undefined, { allow: [404] })
  }
  // A database kept from before an upgrade, or a copy that was being built
  for (const name of upgradeLeftovers(names.db).containers) {
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  }
}

async function createProject({ ref, secrets, apiExternalUrl, dbMemoryMb, postgresVersion }) {
  const job = { state: 'running', step: 'Reading the default stack' }
  jobs.set(ref, job)
  const createdVolumes = []
  try {
    const { base, network } = await baseStack()
    const postgres = await projectPostgres(base, postgresVersion)
    if (postgres.image !== base.db.Config.Image) {
      job.step = `Downloading Postgres ${postgres.major}`
      await pullImage(postgres.image)
    }
    const containers = buildProjectContainers({
      ref,
      base,
      network,
      secrets,
      apiExternalUrl,
      dbMemoryMb,
      postgres,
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
      if (role === 'db' && postgres.major >= 17) {
        // The Postgres 15 image turned GraphQL on by itself. Newer ones leave that to the
        // user, and a Socket project answers GraphQL from its first day.
        await execIn(name, [
          'psql', '-X', '-q', '-U', 'supabase_admin', '-d', 'postgres', '-c',
          'create extension if not exists pg_graphql with schema graphql',
        ]).catch(() => {})
      }
    }
    job.state = 'done'
    job.step = 'Ready'
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
    // Leave nothing half-made behind. Volumes that existed before this attempt hold data and stay.
    await removeContainers(ref).catch(() => {})
    for (const volume of createdVolumes) {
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
  const postgres = containers.db ? await postgresStatus(names.db).catch(() => null) : null
  return { ref, containers, volumes, postgres, job: jobs.get(ref) ?? null }
}

function assertNoUpgrade(ref) {
  if (upgradeRunning(projectNames(ref).db)) {
    throw new HttpError(409, `The database of project ${ref} is being upgraded. Wait until that has finished.`)
  }
}

async function setRunning(ref, running) {
  const names = projectNames(ref)
  assertNoUpgrade(ref)
  const order = running ? PROJECT_ROLES : [...PROJECT_ROLES].reverse()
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
}

async function removeProject(ref, withData) {
  assertNoUpgrade(ref)
  await removeContainers(ref)
  if (!withData) return
  for (const volume of [...projectVolumes(ref), ...upgradeLeftovers(projectNames(ref).db).volumes]) {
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

async function existingProjectRefs() {
  const filters = encodeURIComponent(JSON.stringify({ name: ['^/socket-'] }))
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  return projectRefsFromContainerNames((data ?? []).flatMap((container) => container.Names ?? []))
}

async function settleAll() {
  const filters = encodeURIComponent(JSON.stringify({ name: ['^/socket-'] }))
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  const refs = new Set()
  for (const name of (data ?? []).flatMap((container) => container.Names ?? [])) {
    const match = /^\/?socket-([a-z][a-z0-9]{3,39})-db(-next|-pg\d+)?$/.exec(String(name))
    if (match) refs.add(match[1])
  }
  for (const ref of refs) {
    try {
      const result = await settleUpgrade(projectNames(ref).db)
      if (result.settled) console.log(`Project ${ref}: an unfinished upgrade was tidied up (${result.action})`)
    } catch (error) {
      console.error(`Project ${ref}: an unfinished upgrade could not be tidied up: ${error.message}`)
    }
  }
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
    const postgres = await projectPostgres(base, body.postgresVersion)
    buildProjectContainers({ ...body, ref, base, network, postgres })
    void createProject({ ...body, ref })
    return [202, { ref, started: true }]
  }

  const ref = assertProjectRef(parts[1])
  if (method === 'GET' && parts.length === 2) return [200, await projectStatus(ref)]
  if (parts[2] === 'postgres') {
    const live = projectNames(ref).db
    const dependents = () => projectDependents(ref)
    try {
      if (method === 'GET' && parts.length === 3) {
        return [200, { ref, ...(await postgresStatus(live, { check: url.searchParams.get('check') === '1' })) }]
      }
      if (method === 'POST' && parts[3] === 'upgrade') {
        const body = await readBody(request)
        if (jobs.get(ref)?.state === 'running')
          throw new HttpError(409, `Project ${ref} is still being created`)
        return [202, { ref, job: await startUpgrade({ live, mode: body.mode, dependents }) }]
      }
      if (method === 'POST' && parts[3] === 'undo') {
        return [200, { ref, job: await undoUpgrade({ live, dependents }) }]
      }
      if (method === 'POST' && parts[3] === 'remove-old') {
        return [200, { ref, ...(await removeOld({ live })) }]
      }
    } catch (error) {
      if (error instanceof UpgradeError) {
        const failure = new HttpError(error.status, error.message)
        failure.details = error.details
        throw failure
      }
      throw error
    }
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
      send(status || 500, { error: error.message, ...(error.details ? { details: error.details } : {}) })
    }
  })
  server.listen(port, '0.0.0.0')
  // An upgrade that this service was restarted in the middle of is put right again
  void settleAll().catch((error) => console.error(`Could not look for unfinished upgrades: ${error.message}`))
  return server
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startProvisioner()
  console.log(`Socket project helper listening on ${PORT}`)
}
