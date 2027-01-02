// Socket's project helper: the only service that may talk to Docker.
// It creates, starts, stops and removes the containers of a project's own stack,
// tells the gateway about them, and starts the updater. Studio is its only caller.

import { fork } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'

import { listContainerHealth } from './container-health.mjs'
import { demux, docker, DockerError, dockerRaw, ensureImage, execIn, inspectContainer, inspectWithOwnEnv } from './docker.mjs'
import { applyDomains, describeServer } from './domains.mjs'
import { mergeKongConfig } from './kong.mjs'
import { tarOf } from '../cluster/projects.mjs'
import {
  assertMajor,
  databaseBody,
  databaseVolumes,
  imageOf,
  majorOf,
  MOVED_FILE,
  movedVolumes,
  moveNames,
  NEWEST_POSTGRES,
  POSTGRES_TAGS,
  readMovedNote,
  stackNetwork,
} from './postgres.mjs'
import { ownSecret, provisionerToken } from './secret.mjs'
import {
  assertPoolerRef,
  buildPoolerContainer,
  normalizePoolerSettings,
  POOLER_CERT_DIR,
  POOLER_LABEL,
  poolerNames,
  poolerSettingsOf,
  publishedPorts,
} from './pooler.mjs'
import {
  aiCanReach,
  assertCodeRunnerRef,
  buildCodeRunner,
  CODE_RUNNER_LABEL,
  codeRunnerIsCurrent,
  codeRunnerNames,
  codeRunnerSettings,
  codeRunnerSettingsOf,
} from './code-runner.mjs'
import {
  assertCopyId,
  assertSource,
  buildCopyContainers,
  COPY_LABEL,
  COPY_ROLES,
  copyVolumes,
  FEED_SOURCE,
} from './copies.mjs'
import { MOVE_JOBS } from './backup/moves.mjs'
import {
  assertRemoteCan,
  backupJobName,
  buildBackupJob,
  checkBackupJobRequest,
  remoteTarget,
} from './backup/spec.mjs'
import {
  allServiceVolumes,
  coreEnvFor,
  coreOnKeylessNetwork,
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
  allProjectVolumes,
  assertRestartableService,
  buildProjectContainers,
  containerWithEnv,
  envDifference,
  buildStorageMoveContainer,
  buildRelayContainer,
  initScriptsCommand,
  maxProjects,
  projectResource,
  projectRefsFromContainerNames,
  projectNames,
  projectVolumes,
  SETTINGS_FOLDER,
  PROJECT_ROLES,
  readMoveLog,
  STORAGE_MOVE_STARTS,
  STORAGE_INIT_FILE,
  STORAGE_PREPARE_SQL,
  storageInitScript,
  limitUpdate,
  needsLimits,
} from './spec.mjs'
import { checkSigning, dataApiEnv } from './signing.mjs'
import { isOutside, parseEnvFile } from './storage-move.mjs'
import {
  checkSettingsFiles,
  hasSettings,
  SETTINGS_FILES,
  textInTar,
  withSettings,
} from './storage-settings.mjs'
import {
  GUESTS,
  addressPool,
  containersByProject,
  freeSubnets,
  guardContainer,
  missingGuests,
  movePlan,
  networkBody,
  ownMain,
  ownNetworks,
  projectNetworks,
  readNetwork,
  reconnectNetworks,
  standing,
  subnetsOf,
} from './networks.mjs'
import { setAsideName, storageUpgrade } from './storage-upgrade.mjs'
import { createTurns } from './turns.mjs'

const PORT = Number(process.env.PROVISIONER_PORT || 3002)
const PREFIX = process.env.SOCKET_DEFAULT_PREFIX || 'default-'
const KONG = process.env.KONG_CONTAINER || `${PREFIX}kong`
const KONG_BASE_CONFIG = '/home/kong/kong.yml'
const MAX_PROJECTS = maxProjects(process.env.SOCKET_MAX_PROJECTS)
// Containers of projects that ask for no key are on this network and on no other. No
// database is on it, so SQL that runs in a project cannot reach them.
const KEYLESS_NETWORK = `${PREFIX}project-images`
/** Whether each project gets networks of its own, see networks.mjs */
const SEPARATE = ownNetworks(process.env.SOCKET_PROJECT_NETWORKS)
/** With SOCKET_ASSISTANT=server the AI service of a project starts without the server's keys */
const OWN_PROVIDER_KEYS = process.env.SOCKET_ASSISTANT?.trim().toLowerCase() === 'server'
const NETWORK_POOL = addressPool(process.env.SOCKET_PROJECT_ADDRESSES)
const SELF = process.env.SOCKET_PROVISIONER_CONTAINER || `${PREFIX}provisioner`
const UPDATER = `${PREFIX}updater`
const REALTIME_KEYS_FILE = '/etc/socket-keys/realtime.env'
const COMPOSE_BIN = process.env.SOCKET_COMPOSE_BIN || '/usr/local/bin/docker-compose'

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
/** Starting a project's code runner, which may have to be downloaded first */
/** @type {Map<string, {state: 'running' | 'failed', step: string, error?: string}>} */
const codeRunnerJobs = new Map()
const storageJobs = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function baseStack() {
  const base = {}
  for (const role of PROJECT_ROLES) {
    // Projects run a Postgres version of their own, so the database's settings come without
    // those of its image
    const inspect = role === 'db' ? inspectWithOwnEnv : inspectContainer
    base[role] = await inspect(`${PREFIX}${role}`)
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

/**
 * The default stack, and the networks of one project: its own where it has them, and the shared
 * ones where it is from before. A project that is not there yet gets what the setting says.
 */
async function stackFor(ref) {
  const { base, network: shared } = await baseStack()
  const common = { base, shared, network: shared, keylessNetwork: KEYLESS_NETWORK, functionsNetwork: null }
  if (!ref || ref === 'default') return common
  const names = projectNames(ref)
  const there = (await inspectContainer(names.db)) ?? (await inspectContainer(names.relay))
  if (there ? !ownMain(there) : !SEPARATE) return common
  const own = projectNetworks(ref)
  return { ...common, network: own.main, keylessNetwork: own.images, functionsNetwork: own.functions, own: true }
}

let networkQueue = Promise.resolve()

/** Makes the networks of a project that are missing, and puts the services on them that work in every project. */
function openNetworks(ref) {
  const result = networkQueue.then(async () => {
    const { data: networks } = await docker('GET', '/networks')
    const taken = subnetsOf(networks)
    for (const [kind, name] of Object.entries(projectNetworks(ref))) {
      const existing = networks.find((network) => network.Name === name)
      if (existing) {
        if (!readNetwork(existing)) throw new Error(`The network ${name} exists, but Socket did not make it`)
        continue
      }
      await makeNetwork(ref, kind, taken)
    }
    await joinGuests()
  })
  networkQueue = result.catch(() => {})
  return result
}

/** Another program on this server may use a piece of the pool that Docker does not list, so it tries a few. */
async function makeNetwork(ref, kind, taken) {
  let reason = `There are no addresses left in ${NETWORK_POOL}. Give another range in SOCKET_PROJECT_ADDRESSES.`
  for (const subnet of freeSubnets(NETWORK_POOL, taken, 20)) {
    try {
      await docker('POST', '/networks/create', networkBody(ref, kind, subnet))
      taken.push(subnet)
      return
    } catch (error) {
      if (!/overlap|conflict|in use/i.test(error.message)) throw error
      reason = error.message
    }
  }
  throw new Error(`The project could not get a network of its own: ${reason}`)
}

/** A service that was made again is on the networks of the compose file only. This puts it back. */
async function joinGuests() {
  const { data: networks } = await docker('GET', '/networks')
  if (!networks.some(readNetwork)) return
  const guests = {}
  for (const name of GUESTS.main) guests[name] = await inspectContainer(`${PREFIX}${name}`)
  const shared = stackNetwork(await inspectContainer(`${PREFIX}db`))
  for (const { network, container, aliases } of missingGuests(networks, guests, shared)) {
    await docker('POST', `/networks/${network}/connect`, {
      Container: container,
      EndpointConfig: { Aliases: aliases },
    }, { allow: [403, 409] })
  }
}

/** Keeps the running containers of a project within limits. Nothing is started again for it. */
async function setLimits(ref, limits) {
  const filters = encodeURIComponent(JSON.stringify({ label: [`socket.project=${ref}`], status: ['running'] }))
  const { data } = await docker('GET', `/containers/json?filters=${filters}`)
  const changed = []
  for (const { Id } of data) {
    const info = await inspectContainer(Id)
    const name = info?.Name.replace(/^\//, '')
    if (!name || !name.startsWith(`socket-${ref}-`)) continue
    const update = limitUpdate(limits, name === projectNames(ref).db)
    if (!needsLimits(info, update)) continue
    await docker('POST', `/containers/${Id}/update`, update)
    changed.push(name)
  }
  return { ref, changed }
}

/** Removes the networks of a project that is gone. */
async function closeNetworks(ref) {
  const { data: networks } = await docker('GET', '/networks')
  for (const network of networks) {
    if (readNetwork(network)?.ref !== ref) continue
    const { status, data } = await docker('GET', `/networks/${network.Id}`, undefined, { allow: [404] })
    if (status === 404) continue
    for (const { Name } of Object.values(data.Containers ?? {})) {
      if (GUESTS.main.some((name) => Name === `${PREFIX}${name}`)) {
        await docker('POST', `/networks/${network.Id}/disconnect`, { Container: Name, Force: true }, { allow: [404] })
      }
    }
    await docker('DELETE', `/networks/${network.Id}`, undefined, { allow: [403, 404] })
  }
}

/** Moves a project that shares its networks with others to its own, without stopping anything. */
async function separateProject(ref) {
  const { shared, base } = await stackFor(ref)
  const containers = []
  for (const { name } of (await everyProject()).get(ref) ?? []) {
    const info = await inspectContainer(name)
    if (info) containers.push(info)
  }
  const functions = Object.keys(base.functions?.NetworkSettings?.Networks ?? {}).find((name) => name !== shared)
  const plan = movePlan(ref, containers, { shared, functions: functions ?? null, images: KEYLESS_NETWORK })
  if (!plan.length) return false
  await openNetworks(ref)
  for (const { container, next, aliases, joined } of plan) {
    if (joined) continue
    await docker('POST', `/networks/${next}/connect`, { Container: container, EndpointConfig: { Aliases: aliases } })
  }
  // The gateway looks addresses up again every 10 seconds
  await sleep(11_000)
  // The pooler lets in the addresses of its network, which is another one now
  const pooler = poolerNames(ref, PREFIX).container
  const problem = plan.some(({ container }) => container === pooler) ? await movePooler(ref) : null
  // Last: what is still on an old network says that there is something left to do. Also when the
  // pooler did not start: the project is separate then, and the log says what became of the pooler.
  for (const { container, old } of plan) {
    // The pooler that was made anew never was on the old one
    if (!(await inspectContainer(container))?.NetworkSettings?.Networks?.[old]) continue
    await docker('POST', `/networks/${old}/disconnect`, { Container: container, Force: true }, { allow: [403, 404] })
  }
  if (problem) throw problem
  return true
}

/** Makes the pooler of a project again on the network that its database is on now. Answers what went wrong. */
async function movePooler(ref) {
  const before = await inspectContainer(poolerNames(ref, PREFIX).container)
  const settings = before && poolerSettingsOf(before)
  if (!settings) return null
  try {
    if (before.State?.Running) {
      const ports = publishedPorts(before)
      await applyPooler(ref, {
        ...settings,
        outside: settings.outside && ports.transaction !== null && ports.session !== null,
      })
    } else {
      // The project is paused, and its pooler starts with it
      const password = before.Config?.Env?.find((entry) => entry.startsWith('POOLER_AUTH_PASSWORD='))?.slice(21)
      const { name, body } = await poolerParts(ref, settings, password)
      await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
      await docker('POST', `/containers/create?name=${name}`, body)
    }
    return null
  } catch (error) {
    return error
  }
}

const GUARD = `${PREFIX}network-guard`

/** See guardContainer(). A server whose iptables cannot be run this way says so once in the log. */
async function guardLinkLocal() {
  const self = await inspectContainer(SELF)
  if (!self) return
  await docker('DELETE', `/containers/${GUARD}?force=true`, undefined, { allow: [404] })
  try {
    await docker('POST', `/containers/create?name=${GUARD}`, guardContainer(self.Image))
    await docker('POST', `/containers/${GUARD}/start`)
    const { data } = await docker('POST', `/containers/${GUARD}/wait`)
    if (data?.StatusCode !== 0) {
      const { body } = await dockerRaw('GET', `/containers/${GUARD}/logs?stdout=true&stderr=true&tail=5`)
      throw new Error(demux(body).trim().split('\n').at(-1) || `it ended with ${data?.StatusCode}`)
    }
  } finally {
    await docker('DELETE', `/containers/${GUARD}?force=true`, undefined, { allow: [404] })
  }
}

const isBusy = (ref) =>
  [jobs, serviceJobs, updateJobs, codeRunnerJobs, storageJobs].some((all) => all.get(ref)?.state === 'running')

/** A backup, a restore or a move to another Postgres that is at work would lose its connection. */
async function hasJob(ref) {
  const filters = encodeURIComponent(JSON.stringify({ label: ['socket.backup-job', `socket.project=${ref}`] }))
  const { data } = await docker('GET', `/containers/json?filters=${filters}`)
  return Boolean(data?.length)
}

function watchNetworks() {
  const failed = new Map()
  const say = (what, error) => {
    if (failed.get(what) === error.message) return
    failed.set(what, error.message)
    console.log(`${what}: ${error.message}`)
  }
  let guarded = 0
  const look = async () => {
    await joinGuests()
    // Again every ten minutes: a firewall that starts anew forgets the rule
    if (SEPARATE && Date.now() - guarded > 600_000) {
      guarded = Date.now()
      await guardLinkLocal().catch((error) =>
        say("Containers can still reach the server's own link-local addresses. Block 169.254.0.0/16 in its firewall", error)
      )
    }
    for (const [ref, containers] of await everyProject()) {
      const what = `Project ${ref} is not on networks of its own yet`
      const { state, elsewhere } = standing(ref, containers)
      // One that has begun to move is brought to the end, also when the setting was taken out
      if (state === 'own' || (state === 'shared' && !SEPARATE)) {
        failed.delete(what)
        continue
      }
      say(what, { message: elsewhere.map(({ container, network }) => `${container} is on ${network}`).sort().join(', ') })
      if (isBusy(ref) || (await hasJob(ref))) continue
      await separateProject(ref)
        .then((moved) => moved && console.log(`Project ${ref} has networks of its own now`))
        .catch((error) => say(`The networks of project ${ref}`, error))
    }
  }
  const round = () =>
    look()
      .catch((error) => say('The networks of projects', error))
      .finally(() => setTimeout(round, 10_000).unref())
  void round()
}

/** The containers of every project here but the first one, by project. */
async function everyProject() {
  const filters = encodeURIComponent(JSON.stringify({ label: ['socket.project'] }))
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  return containersByProject(data)
}

function base64url(value) {
  return Buffer.from(value).toString('base64url')
}

/**
 * What Realtime's management checks tokens with: the secret from .env, until that was
 * replaced. Realtime then starts with the one in this file (lib/api/self-hosted/signing).
 */
async function realtimeSecret() {
  const read = await execIn(`${PREFIX}realtime`, ['cat', REALTIME_KEYS_FILE]).catch(() => null)
  const saved = read?.exitCode === 0 ? parseEnvFile(read.output.trim()) : {}
  return saved.API_JWT_SECRET || process.env.JWT_SECRET || ''
}

/** A short-lived token for the default stack's own services. */
async function defaultToken() {
  const now = Math.floor(Date.now() / 1000)
  const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(
    JSON.stringify({ role: 'service_role', iss: 'socket-provisioner', iat: now, exp: now + 300 })
  )
  const signature = crypto
    .createHmac('sha256', await realtimeSecret())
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

// ---------------------------------------------------------------------------
// Which Postgres a project runs (see postgres.mjs)
// ---------------------------------------------------------------------------

/**
 * The container a project's database runs in. For the default project that is another one than
 * the compose service once its database has moved to a newer Postgres.
 */
async function databaseContainer(ref) {
  if (ref !== 'default') return inspectContainer(projectNames(ref).db)
  const door = await inspectContainer(`${PREFIX}db`)
  const note = door && (await readMoved())
  return (note && (await inspectContainer(note.host))) || door
}

/** Where the default project's database moved to, or null when it did not. */
async function readMoved() {
  const door = await inspectContainer(`${PREFIX}db`)
  if (!door) return null
  const { status, body } = await dockerRaw(
    'GET',
    `/containers/${PREFIX}db/archive?path=/var/lib/postgresql/data/${MOVED_FILE}`
  )
  if (status !== 200) return null
  // One file in a tar: a header of 512 bytes, then the text
  const note = readMovedNote(body.subarray(512).toString('utf8').split('\0')[0])
  const names = note && moveNames('default', note.major, PREFIX)
  return names && note.host === names.database && note.data === names.data ? note : null
}

/** The job that moves a project's database right now, or null. */
async function runningMove(ref) {
  const info = await inspectContainer(backupJobName(PREFIX, ref))
  const type = info?.Config?.Labels?.['socket.postgres-move']
  return info?.State?.Running && type && type !== 'postgres-check' ? type : null
}

async function refuseDuringMove(ref) {
  if (await runningMove(ref)) {
    throw new HttpError(
      409,
      `The database of project ${ref} is being moved to another Postgres version. Try again when that is done.`
    )
  }
}

/** Every project whose database is being moved right now. */
async function movesRunning() {
  const filters = encodeURIComponent(JSON.stringify({ label: ['socket.postgres-move'] }))
  const { data } = await docker('GET', `/containers/json?filters=${filters}`)
  return (data ?? []).map((item) => item.Labels['socket.project'])
}

/**
 * Keeps the default project's database there after it moved. Docker Compose does not know the
 * container it runs in, so the helper makes it again when it is gone, starts it when it
 * stopped, and gives it what the db service of docker-compose.yml says today: memory, processors,
 * password and the image of its own version.
 */
async function ensureMovedDatabase() {
  if (await runningMove('default')) return
  const note = await readMoved()
  if (!note) return
  const door = await inspectWithOwnEnv(`${PREFIX}db`)
  const network = stackNetwork(door)
  if (!network) return
  const existing = await inspectContainer(note.host)
  const image = imageOf(note.major, door.Config.Image)
  const same =
    existing &&
    existing.Config.Image === image &&
    Object.keys(existing.NetworkSettings?.Networks ?? {}).includes(network)
  if (same) {
    const { Memory = 0, NanoCpus = 0 } = door.HostConfig
    if (existing.HostConfig.Memory !== Memory || existing.HostConfig.NanoCpus !== NanoCpus) {
      await docker('POST', `/containers/${note.host}/update`, {
        Memory: Memory || -1,
        MemorySwap: Memory ? Memory * 2 : -1,
        ...(NanoCpus ? { NanoCpus } : {}),
      })
    }
    if (!existing.State.Running) {
      await docker('POST', `/containers/${note.host}/start`, undefined, { allow: [304] })
    }
    return
  }
  // Data that is not there must never become an empty database under the same name
  for (const volume of [note.data, note.config]) {
    if (!(await volumeExists(volume))) {
      throw new Error(`The volume ${volume} with the data of the default project is missing`)
    }
  }
  await ensureImage(image)
  if (existing) {
    await docker('POST', `/containers/${note.host}/stop?t=120`, undefined, { allow: [304, 404] })
    await docker('DELETE', `/containers/${note.host}?force=true`, undefined, { allow: [404] })
  }
  await docker(
    'POST',
    `/containers/create?name=${note.host}`,
    databaseBody({
      like: door,
      major: note.major,
      name: note.host,
      network,
      volumes: note,
      labels: { 'socket.project': 'default', 'socket.role': 'db' },
      scripts: false,
    })
  )
  await docker('POST', `/containers/${note.host}/start`)
  console.log(`Started ${note.host}, the database of the default project`)
}

function watchMovedDatabase() {
  let failed = ''
  const look = () =>
    ensureMovedDatabase().then(
      () => (failed = ''),
      (error) => {
        if (error.message !== failed) console.log(`The default database: ${error.message}`)
        failed = error.message
      }
    )
  // One at a time, and again every half minute: a redeploy may have changed something
  const round = () => look().finally(() => setTimeout(round, 30_000).unref())
  void round()
}

/** What a project's page about its Postgres version shows. */
async function postgresStatus(ref) {
  const info = await databaseContainer(ref)
  if (!info) throw new HttpError(404, `Project ${ref} has no database on this server`)
  return {
    ref,
    major: majorOf(info.Config.Image),
    image: info.Config.Image,
    running: info.State.Running,
    newest: NEWEST_POSTGRES,
    versions: Object.keys(POSTGRES_TAGS).map(Number),
    moving: await runningMove(ref),
  }
}

async function removeContainers(ref) {
  const names = projectNames(ref)
  await docker(
    'DELETE',
    `/containers/${poolerNames(ref, PREFIX).container}?force=true`,
    undefined,
    {
      allow: [404],
    }
  )
  await docker('DELETE', `/containers/${codeRunnerNames(ref).container}?force=true`, undefined, {
    allow: [404],
  })
  // Clients first, the database last
  // The optional services first, then the clients, the database last
  for (const role of [...SERVICE_ROLES].reverse()) {
    const resource = projectResource(ref, role)
    // The set-aside name too, so an interrupted swap of a data-keeping service leaves nothing.
    for (const container of [resource, setAsideName(resource)]) {
      await docker('DELETE', `/containers/${container}?force=true`, undefined, { allow: [404] })
    }
  }
  for (const name of [
    setAsideName(names.storage),
    projectResource(ref, 'storage-move'),
    projectResource(ref, 'storage-settings'),
  ]) {
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  }
  for (const role of [...PROJECT_ROLES].reverse()) {
    await docker('DELETE', `/containers/${names[role]}?force=true`, undefined, { allow: [404] })
  }
  // What a move to another Postgres version left when it was cut off
  for (const side of ['next', 'before']) {
    await docker('DELETE', `/containers/${names.db}-${side}?force=true`, undefined, {
      allow: [404],
    })
  }
}

/** Storage starts without these too, so a statement that fails is logged and passed over. */
async function prepareForStorage(container) {
  const psql = ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'supabase_admin', '-c']
  for (const sql of STORAGE_PREPARE_SQL) {
    const { exitCode, output } = await execIn(container, [...psql, sql])
    if (exitCode !== 0) console.error(`${container}: ${sql}: ${output.trim().slice(-300)}`)
  }
}

async function ensureKeylessNetwork() {
  const { status, data } = await docker('GET', `/networks/${KEYLESS_NETWORK}`, undefined, {
    allow: [404],
  })
  if (status !== 404) {
    if (data?.Internal !== true) {
      throw new Error(`The network ${KEYLESS_NETWORK} exists, but Socket did not make it`)
    }
    return
  }
  await docker('POST', '/networks/create', {
    Name: KEYLESS_NETWORK,
    Driver: 'bridge',
    Internal: true,
    Labels: { 'socket.network': 'project-images' },
  })
}

const onKeylessNetwork = (info, network = KEYLESS_NETWORK) =>
  Boolean(info?.NetworkSettings?.Networks?.[network])

/** Puts one of a project's own containers on the keyless network, or takes it off. */
async function setKeylessNetwork(name, wanted, network = KEYLESS_NETWORK) {
  const info = await inspectContainer(name)
  if (!info || onKeylessNetwork(info, network) === wanted) return
  await docker('POST', `/networks/${network}/${wanted ? 'connect' : 'disconnect'}`, {
    Container: name,
    ...(wanted ? {} : { Force: true }),
  })
}

const specHash = (body) => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')

/**
 * True for a volume the engine named itself, such as the queue's /data, as opposed to one of
 * ours. Ours always carry a `socket.project` label (see applyServices); an engine-named one has a
 * 64-hex name and no such label.
 */
async function isAnonymousVolume(name) {
  if (!/^[0-9a-f]{64}$/.test(name)) return false
  const { status, data } = await docker('GET', `/volumes/${encodeURIComponent(name)}`, undefined, {
    allow: [404],
  })
  return status !== 404 && !data?.Labels?.['socket.project']
}

/**
 * Adds to `body` the anonymous volumes the old container held at mount points the new body does
 * not itself bind (the queue's /data). This is what `docker compose up` does: the queue that is
 * waiting carries over to the new container, with no new volume and no copying. Mount points the
 * body binds to one of our named volumes are left as they are.
 */
async function withCarriedVolumes(existing, body) {
  const bound = new Set((body.HostConfig?.Binds ?? []).map((bind) => bind.split(':')[1]))
  const carry = []
  for (const mount of existing.Mounts ?? []) {
    if (mount.Type !== 'volume' || !mount.Name || bound.has(mount.Destination)) continue
    if (await isAnonymousVolume(mount.Name)) carry.push(`${mount.Name}:${mount.Destination}`)
  }
  if (!carry.length) return body
  return {
    ...body,
    HostConfig: { ...(body.HostConfig ?? {}), Binds: [...(body.HostConfig?.Binds ?? []), ...carry] },
  }
}

/** The engine-named volumes one container holds (the queue's /data). */
async function anonymousVolumeNames(info) {
  const names = []
  for (const mount of info?.Mounts ?? []) {
    if (mount.Type === 'volume' && mount.Name && (await isAnonymousVolume(mount.Name))) {
      names.push(mount.Name)
    }
  }
  return names
}

/** The engine-named volumes a project's service containers hold (the queue's /data). */
async function anonymousProjectVolumes(ref) {
  const names = new Set()
  for (const role of SERVICE_ROLES) {
    const resource = projectResource(ref, role)
    // The set-aside name too, so a volume an interrupted swap left with an aside is found as well.
    for (const container of [resource, setAsideName(resource)]) {
      for (const name of await anonymousVolumeNames(await inspectContainer(container))) names.add(name)
    }
  }
  return [...names]
}

/**
 * Replaces a data-keeping container (the queue) so its jobs survive, the way compose and
 * swapStorage do. The old container is stopped gently, so Redis saves, then renamed aside rather
 * than removed; the new one is created with the old one's anonymous volume bound at the same
 * place, started, and only then is the old one removed. If anything fails, the set-aside container
 * is brought back, so the queue keeps running on what it had and no job is lost. A try that died
 * earlier leaves the set-aside container in place, so this one reads the volume from there — the
 * volume's name never lives only in memory.
 */
async function swapKeepingData(name, body, hash, seconds) {
  const aside = setAsideName(name)
  const create = (from) => ({
    ...from,
    Labels: { ...from.Labels, 'socket.spec': hash },
  })
  const current = await inspectContainer(name)
  const leftover = await inspectContainer(aside)
  if (current && leftover) {
    // An earlier swap started the new container but died before it removed the old one, and the
    // description has since changed again. The rename below would hit a name already taken. If the
    // set-aside copy holds the same data volume as the running one, it is stale and is removed so
    // the rename can go ahead; if it holds a different volume, we cannot tell which has the jobs,
    // so both are left and the swap stops with a message for a person to resolve.
    const running = await anonymousVolumeNames(current)
    const old = await anonymousVolumeNames(leftover)
    if (old.every((volume) => running.includes(volume))) {
      await docker('DELETE', `/containers/${aside}?force=true`, undefined, { allow: [404] })
    } else {
      throw new Error(
        `The queue ${name} has a set-aside copy ${aside} on a different data volume; resolve it by hand so no jobs are lost`
      )
    }
  }
  if (await inspectContainer(name)) {
    await docker('POST', `/containers/${name}/stop?t=120`, undefined, { allow: [304, 404] })
    await docker('POST', `/containers/${name}/rename?name=${aside}`)
  }
  try {
    const old = await inspectContainer(aside)
    await docker('POST', `/containers/create?name=${name}`, create(old ? await withCarriedVolumes(old, body) : body))
    await docker('POST', `/containers/${name}/start`, undefined, { allow: [304] })
    await waitHealthy(name, seconds)
  } catch (error) {
    if (await inspectContainer(aside)) {
      await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
      await docker('POST', `/containers/${aside}/rename?name=${name}`)
      await docker('POST', `/containers/${name}/start`, undefined, { allow: [304] })
      await waitHealthy(name, seconds).catch(() => {})
    }
    throw error
  }
  await docker('DELETE', `/containers/${aside}?force=true`, undefined, { allow: [404] })
}

/** Makes a container match its description. One that already matches is left running. */
async function ensureContainer(name, body, seconds = 180) {
  const hash = specHash(body)
  const keepData = body.Labels?.['socket.keep-data'] === 'true'
  const existing = await inspectContainer(name)
  if (existing?.Config?.Labels?.['socket.spec'] === hash) {
    // Already the wanted container. Tidy a copy an interrupted swap may have set aside; its data
    // volume is shared with the running container, so removing the container never drops it.
    if (keepData) await docker('DELETE', `/containers/${setAsideName(name)}?force=true`, undefined, { allow: [404] })
  } else if (keepData) {
    await swapKeepingData(name, body, hash, seconds)
    return
  } else {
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
  const { base, network, keylessNetwork, functionsNetwork, own } = await stackFor(ref)
  const ctx = serviceContext({
    ...input,
    base,
    network,
    keylessNetwork,
    functionsNetwork,
    ownProviderKeys: OWN_PROVIDER_KEYS,
  })
  const names = projectNames(ref)
  const keyless = coreOnKeylessNetwork(wanted)
  if (own) await openNetworks(ref)
  else if (Object.values(keyless).some(Boolean)) await ensureKeylessNetwork()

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
      // Bring a running code runner up to this version before the AI containers start, so a new AI
      // service (which runs as a user of its own) never meets an older runner that still keeps the
      // request socket for root and would refuse it.
      if (service.name === 'ai') await ensureCodeRunnerCurrent(ref)
      for (const { name, body } of service.containers(ctx)) await ensureContainer(name, body)
      if (service.hooks?.after) await service.hooks.after(ctx, tools)
    } else {
      job.step = `Stopping ${service.label}`
      await releaseService(service, ref, base)
      for (const role of [...service.roles].reverse()) {
        if (service.keepData?.includes(role)) {
          // A data-keeping container (the queue): stop it, keep it and its volume, so the jobs
          // waiting in it are there when the service is switched on again. A full project delete
          // removes it; a paused or switched-off one holds the volume, so a prune leaves it.
          await docker('POST', `/containers/${projectResource(ref, role)}/stop?t=120`, undefined, {
            allow: [304, 404],
          })
        } else {
          await docker('DELETE', `/containers/${projectResource(ref, role)}?force=true`, undefined, {
            allow: [404],
          })
        }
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
  // A container that was made again starts on one network only
  for (const [role, joined] of Object.entries(keyless)) {
    await setKeylessNetwork(names[role], joined, keylessNetwork)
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

/**
 * Gives a Data API the keys it checks tokens with. It is made again when it has others, which
 * takes a second or two, and gets the ones from before back when it does not start with them.
 * @returns whether it was made again
 */
async function giveDataApiKeys(name, env, { wait = true } = {}) {
  const info = await inspectContainer(name)
  if (!info) throw new HttpError(404, `The container ${name} was not found`)
  const patch = envDifference(info, env)
  if (!Object.keys(patch).length) return false
  const network = ownMain(info) ?? (await baseStack()).network
  const replace = async (body) => {
    if (wait) return replaceContainer(name, body, 90)
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
    await docker('POST', `/containers/create?name=${name}`, body)
    if (info.State.Running) await docker('POST', `/containers/${name}/start`)
  }
  try {
    await replace(containerWithEnv(info, patch, network))
  } catch (error) {
    await replace(containerWithEnv(info, {}, network)).catch(() => {})
    throw new Error(`The Data API did not start with the new keys and has the ones from before. ${error.message}`)
  }
  return true
}

/**
 * Brings the services of a project to the signing keys in use. Auth and Storage are not here:
 * they read theirs from files that Studio writes.
 */
async function changeSigningKeys(input) {
  const job = { state: 'running', step: 'Telling the Data API' }
  serviceJobs.set(input.ref, job)
  try {
    const env = dataApiEnv(checkSigning(input.signing), input.secrets.jwtSecret)
    await giveDataApiKeys(projectNames(input.ref).rest, env)
    const wanted = normalizeServices(input.services)
    if (['realtime', 'functions', 'ai'].some((name) => wanted[name])) await applyServices(input, job)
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
  const { base, network, keylessNetwork, functionsNetwork } = await stackFor(ref)
  const existing = await projectContainers(ref)
  const gone = PROJECT_ROLES.filter((role) => !existing[role])
  if (gone.length) throw new HttpError(409, `Project ${ref} has no ${gone.join(', ')} container`)
  const memory = existing.db.HostConfig?.Memory
  const containers = buildProjectContainers({
    ...input,
    base,
    network,
    // Its own version and its own volumes: an update never moves a database
    postgres: majorOf(existing.db.Config.Image) ?? undefined,
    dbVolumes: databaseVolumes(existing.db),
    ...(memory ? { dbMemoryMb: Math.round(memory / (1024 * 1024)) } : {}),
  })
  const ctx = serviceContext({
    ...input,
    base,
    network,
    keylessNetwork,
    functionsNetwork,
    ownProviderKeys: OWN_PROVIDER_KEYS,
  })
  const coreEnv = coreEnvFor(ctx, normalizeServices(input.services))
  return { plan: stackUpdatePlan({ existing, containers, coreEnv }), existing, network, keylessNetwork }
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
    const { plan, existing, network, keylessNetwork } = await planStackUpdate(input)
    const changed = []
    try {
      for (const step of plan) {
        job.step = `Updating ${step.role}`
        if (step.role === 'db') await ensureImage(step.body.Image)
        changed.push(step)
        // A project from an older release lacks what this Storage needs in its database
        if (step.role === 'storage') await prepareForStorage(projectNames(ref).db)
        await replaceContainer(step.name, step.body, step.role === 'db' ? 240 : 120)
      }
    } catch (error) {
      job.step = 'Going back to the versions it had'
      for (const step of changed.reverse()) {
        await replaceContainer(
          step.name,
          containerWithEnv(existing[step.role], {}, network),
          step.role === 'db' ? 240 : 120
        )
          .then(() => onKeylessNetwork(existing[step.role], keylessNetwork) && setKeylessNetwork(step.name, true, keylessNetwork))
          .catch(() => {})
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
    const { base, network, own } = await stackFor(ref)
    if (own) {
      job.step = 'Making its networks'
      await openNetworks(ref)
    }
    const postgres = assertMajor(input.postgres ?? NEWEST_POSTGRES)
    const containers = buildProjectContainers({
      postgres,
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

    // The default project may run another version, so this image can be new to the server
    job.step = `Getting Postgres ${postgres}`
    await ensureImage(containers.find(({ role }) => role === 'db').body.Image, (percent) => {
      job.step = `Downloading Postgres ${postgres} (${percent}%)`
    })
    for (const { role, name, body } of containers) {
      job.step = `Starting ${role}`
      await docker('POST', `/containers/create?name=${name}`, body)
      await docker('POST', `/containers/${name}/start`)
      await waitHealthy(name, role === 'db' ? 240 : 120)
      if (role === 'db') await prepareForStorage(name)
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
    await closeNetworks(ref).catch(() => {})
    for (const volume of [...createdVolumes, ...allServiceVolumes(ref)]) {
      await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404, 409] }).catch(() => {})
    }
  }
}

/**
 * Makes sure no replaced Storage container is left over. When the helper stopped in the
 * middle of a replacement, the project gets back the container it had.
 */
async function tidyStorage(name) {
  const aside = setAsideName(name)
  if (!(await inspectContainer(aside))) return
  const current = await inspectContainer(name)
  if (current?.State?.Running && current.State.Health?.Status === 'healthy') {
    await docker('DELETE', `/containers/${aside}?force=true`, undefined, { allow: [404] })
    return
  }
  await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/${aside}/rename?name=${name}`)
  await docker('POST', `/containers/${name}/start`, undefined, { allow: [304] })
}

async function planStorageUpgrade(ref) {
  const { base, network } = await stackFor(ref)
  const existing = await inspectContainer(projectNames(ref).storage)
  if (!existing) throw new HttpError(404, `Project ${ref} has no storage container`)
  return { plan: storageUpgrade({ existing, base: base.storage, network }), existing }
}

/**
 * Puts another Storage container in the place of a project's. The one it had is only set
 * aside until the new one answers, and it comes back if that never happens.
 * @param {string} name
 * @param {{body: object, networks: string[]}} next
 */
async function swapStorage(name, next) {
  try {
    await docker('POST', `/containers/${name}/stop?t=20`, undefined, { allow: [304] })
    await docker('POST', `/containers/${name}/rename?name=${setAsideName(name)}`)
    await docker('POST', `/containers/create?name=${name}`, next.body)
    for (const network of next.networks) {
      await docker('POST', `/networks/${encodeURIComponent(network)}/connect`, { Container: name })
    }
    await docker('POST', `/containers/${name}/start`)
    await waitHealthy(name, 120)
  } catch (error) {
    if (await inspectContainer(setAsideName(name))) {
      await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
      await docker('POST', `/containers/${setAsideName(name)}/rename?name=${name}`)
    }
    await docker('POST', `/containers/${name}/start`, undefined, { allow: [304] })
    await waitHealthy(name, 120)
    throw new Error(`${error.message}. The project runs with the Storage service it had.`)
  }
  await docker('DELETE', `/containers/${setAsideName(name)}?force=true`, undefined, {
    allow: [404],
  })
}

/**
 * Starts the Storage service of an older project the way a new project gets it. Its files,
 * keys, settings and database stay. The container it had is only set aside until the new
 * one answers, and it comes back if that never happens.
 */
async function upgradeStorage(ref, plan) {
  const job = { state: 'running', step: 'Preparing the database' }
  storageJobs.set(ref, job)
  const { db, storage: name } = projectNames(ref)
  try {
    await prepareForStorage(db)
    job.step = 'Starting Storage again'
    await swapStorage(name, plan)
    // The gateway looks up addresses every 10 seconds, and the new container may have another
    job.step = 'Waiting for the gateway'
    await sleep(11_000)
    job.state = 'done'
    job.step = 'Ready'
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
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
  const own = databaseVolumes(await inspectContainer(names.db))
  for (const volume of [own.data, own.config]) if (volume) volumes[volume] = true
  // Which of its containers run an older version than the default project's
  const versions = await baseStack()
    .then(async ({ base }) => versionReport(await projectContainers(ref), base))
    .catch(() => ({}))
  return {
    ref,
    moving: await runningMove(ref),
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

/**
 * The keys a project's containers run with, for Studio when its own record of them cannot be
 * read. Null when the containers are not there.
 */
async function projectSecrets(ref) {
  const names = projectNames(ref)
  const read = async (role) => {
    const info = await inspectContainer(names[role])
    return new Map(
      (info?.Config?.Env ?? []).map((line) => {
        const at = line.indexOf('=')
        return [line.slice(0, at), line.slice(at + 1)]
      })
    )
  }
  const [db, storage] = await Promise.all([read('db'), read('storage')])
  const secrets = {
    jwtSecret: storage.get('AUTH_JWT_SECRET') || storage.get('PGRST_JWT_SECRET'),
    anonKey: storage.get('ANON_KEY'),
    serviceKey: storage.get('SERVICE_KEY'),
    dbPassword: db.get('POSTGRES_PASSWORD'),
  }
  return { ref, secrets: Object.values(secrets).every(Boolean) ? secrets : null }
}

async function setRunning(ref, running) {
  const names = projectNames(ref)
  const order = running ? PROJECT_ROLES : [...PROJECT_ROLES].reverse()
  const pooler = poolerNames(ref, PREFIX).container
  // A project without a pooler has none to stop or start
  if (!running) await docker('POST', `/containers/${pooler}/stop`, undefined, { allow: [304, 404] })
  // The same for the code runner, whose supervisor ends at once
  const runner = codeRunnerNames(ref).container
  if (!running) await docker('POST', `/containers/${runner}/stop?t=2`, undefined, { allow: [304, 404] })
  if (running) {
    const own = [...PROJECT_ROLES.map((role) => names[role]), pooler, runner]
    own.push(...SERVICE_ROLES.map((role) => projectResource(ref, role)))
    for (const name of own) await reconnectNetworks(docker, name, await inspectContainer(name))
  }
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
  if (running) await docker('POST', `/containers/${pooler}/start`, undefined, { allow: [304, 404] })
  if (running) await docker('POST', `/containers/${runner}/start`, undefined, { allow: [304, 404] })
}

async function removeProject(ref, withData) {
  // Before the containers go: a service may hold something elsewhere, such as Realtime's
  // entry for this project. Best effort, so that a broken service never blocks a delete.
  const base = {}
  for (const role of SERVICE_NEEDS) base[role] = await inspectContainer(`${PREFIX}${role}`)
  for (const service of SERVICES) await releaseService(service, ref, base).catch(() => {})
  // The queue's /data is an engine-named volume carried across updates, so it is not in the named
  // lists below. Read it off the containers before they go, so a full delete takes it too.
  const anonymous = withData ? await anonymousProjectVolumes(ref) : []
  await removeContainers(ref)
  // What its last backup or restore left behind
  await docker('DELETE', `/containers/${backupJobName(PREFIX, ref)}?force=true`, undefined, {
    allow: [404],
  })
  await closeNetworks(ref).catch((error) => console.log(`The networks of project ${ref}: ${error.message}`))
  if (!withData) return
  for (const volume of [
    ...allProjectVolumes(ref),
    ...allServiceVolumes(ref),
    ...anonymous,
    poolerNames(ref, PREFIX).volume,
    codeRunnerNames(ref).volume,
  ]) {
    await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
  }
}

// ---------------------------------------------------------------------------
// Read copies of a database
// ---------------------------------------------------------------------------

/** The name a project's database answers to, whichever container it is in. */
const databaseAddress = (ref) => (ref === 'default' ? `${PREFIX}db` : projectNames(ref).db)

/** The containers of a copy, as this server or (`remote`) a joined server runs them. */
async function copyContainers(body, { remote }) {
  const id = assertCopyId(body.id)
  const { base, network } = await stackFor(remote ? undefined : body.ref)
  // Next to its database, a copy asks it directly. A project on a joined server answers here
  // under the same name, through its stand-in.
  const nextToIt = !remote || body.nextToIt === true
  const ref = assertSource(body.ref, { remote })
  const local = await databaseContainer(ref)
  return {
    id,
    ref,
    containers: buildCopyContainers({
      id,
      ref,
      base,
      network: remote ? 'unused' : network,
      source: nextToIt ? { host: databaseAddress(ref), port: 5432 } : FEED_SOURCE,
      // The copy runs what its database runs, which is not always what the default one runs
      dbImage: local?.Config?.Image ?? body.dbImage,
      // Studio of an older version names no secret for a copy of the first project
      secrets: { jwtSecret: process.env.JWT_SECRET, ...body.secrets },
      signing: body.signing,
      dbMemoryMb: body.dbMemoryMb,
    }),
  }
}

async function createCopy({ id, containers }) {
  const existing = await existingProjectRefs()
  if (existing.length >= MAX_PROJECTS) {
    throw new HttpError(
      409,
      `This server is set to hold at most ${MAX_PROJECTS} projects and read copies besides the default project, and it has ${existing.length}. Delete one, or raise SOCKET_MAX_PROJECTS in the .env file and run docker compose up -d.`
    )
  }
  const createdVolumes = []
  try {
    for (const volume of copyVolumes(id)) {
      if (await volumeExists(volume)) continue
      await docker('POST', '/volumes/create', { Name: volume, Labels: { 'socket.project': id } })
      createdVolumes.push(volume)
    }
    for (const { name, body } of containers) {
      await docker('POST', `/containers/create?name=${name}`, body)
      // Not waited for: the first copy of a large database takes long
      await docker('POST', `/containers/${name}/start`)
    }
  } catch (error) {
    await removeCopy(id, createdVolumes).catch(() => {})
    throw error
  }
}

async function removeCopy(id, volumes = copyVolumes(id)) {
  const names = projectNames(assertCopyId(id))
  for (const role of [...COPY_ROLES].reverse()) {
    await docker('DELETE', `/containers/${names[role]}?force=true`, undefined, { allow: [404] })
  }
  for (const volume of volumes) {
    await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
  }
}

async function copyStatus(id) {
  const names = projectNames(assertCopyId(id))
  const containers = {}
  let copyOf = null
  for (const role of COPY_ROLES) {
    const info = await inspectContainer(names[role])
    copyOf ??= info?.Config?.Labels?.[COPY_LABEL] ?? null
    containers[role] = info
      ? {
          state: info.State.Status,
          health: info.State.Health?.Status ?? null,
          image: info.Config.Image,
          memoryLimit: info.HostConfig.Memory || 0,
        }
      : null
  }
  let lastLine = null
  if (containers.db) {
    const { status, body } = await dockerRaw('GET', `/containers/${names.db}/logs?stdout=true&stderr=true&tail=3`)
    if (status < 300) lastLine = demux(body).trim().split('\n').at(-1)?.slice(0, 300) || null
  }
  return { ref: id, copyOf, containers, job: null, lastLine }
}

async function copyRequest(method, parts, request) {
  if (method === 'POST' && parts.length === 2 && parts[1] === 'plan') {
    const { id, ref, containers } = await copyContainers(await readBody(request), { remote: true })
    return [200, { ref: id, copyOf: ref, containers }]
  }
  if (method === 'POST' && parts.length === 2 && parts[1] === 'images') {
    // To see whether an update changed them. No settings and no passwords.
    const { containers } = await copyContainers(await readBody(request), { remote: false })
    return [200, { containers: containers.map(({ role, body }) => ({ role, body: { Image: body.Image } })) }]
  }
  if (method === 'POST' && parts.length === 1) {
    const copy = await copyContainers(await readBody(request), { remote: false })
    if (await inspectContainer(projectNames(copy.id).db)) throw new HttpError(409, 'This read copy already exists')
    await createCopy(copy)
    return [202, { ref: copy.id, started: true }]
  }
  const id = assertCopyId(parts[1])
  if (method === 'GET' && parts.length === 2) return [200, await copyStatus(id)]
  if (method === 'DELETE' && parts.length === 2) {
    await removeCopy(id)
    return [200, { ref: id, removed: true }]
  }
  if (method === 'POST' && parts.length === 3 && ['start', 'stop'].includes(parts[2])) {
    const names = projectNames(id)
    for (const role of parts[2] === 'start' ? COPY_ROLES : [...COPY_ROLES].reverse()) {
      await docker('POST', `/containers/${names[role]}/${parts[2]}`, undefined, { allow: [304, 404] })
    }
    return [200, { ref: id, running: parts[2] === 'start' }]
  }
  if (method === 'POST' && parts.length === 3 && parts[2] === 'reload') {
    // The Data API reads the tables of its database again. A copy's cannot be told by SQL.
    await docker('POST', `/containers/${projectNames(id).rest}/kill?signal=SIGUSR1`)
    return [200, { ref: id, reloaded: true }]
  }
  if (method === 'POST' && parts.length === 3 && parts[2] === 'signing') {
    const { signing, jwtSecret } = await readBody(request)
    const env = dataApiEnv(checkSigning(signing), jwtSecret || process.env.JWT_SECRET)
    return [200, { ref: id, changed: await giveDataApiKeys(projectNames(id).rest, env, { wait: false }) }]
  }
  throw new HttpError(404, 'Not found')
}

// ---------------------------------------------------------------------------
// Code runner: runs the programs that agents write (see code-runner.mjs)
// ---------------------------------------------------------------------------

const aiContainerOf = (ref) =>
  ref === 'default' ? `${PREFIX}project-api` : projectResource(ref, 'ai-api')

async function codeRunnerStatus(ref) {
  const settings = codeRunnerSettings(process.env)
  const info = await inspectContainer(codeRunnerNames(ref).container)
  const own = info && codeRunnerSettingsOf(info) ? info : null
  const ai = await inspectContainer(aiContainerOf(ref))
  const job = codeRunnerJobs.get(ref) ?? null
  return {
    ref,
    enabled: own !== null,
    state: own ? own.State.Status : 'off',
    health: own?.State.Health?.Status ?? null,
    job,
    // False while an update is still replacing it, or could not
    current: own ? codeRunnerIsCurrent(own, ref, settings) : true,
    limits: own ? codeRunnerSettingsOf(own) : settings,
    ai: ai === null ? 'missing' : aiCanReach(ai, ref) ? 'connected' : 'outdated',
  }
}

async function startCodeRunner(ref, job) {
  const settings = codeRunnerSettings(process.env)
  const { name, volume, body } = buildCodeRunner(ref, settings)
  const before = await inspectContainer(name)
  if (before && !before.Config?.Labels?.[CODE_RUNNER_LABEL]) {
    throw new HttpError(409, `A container named ${name} exists and is not a code runner`)
  }
  job.step = 'Downloading the code runner (about 100 MB)'
  await ensureImage(settings.image, (percent) => {
    job.step = `Downloading the code runner, ${percent}%`
  })
  job.step = 'Starting the code runner'
  if (!(await volumeExists(volume))) {
    await docker('POST', '/volumes/create', { Name: volume, Labels: { 'socket.project': ref } })
  }
  await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${name}`, body)
  try {
    await docker('POST', `/containers/${name}/start`)
    await waitHealthy(name, 90)
  } catch (error) {
    // Never half on: a runner that does not start is no runner
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] }).catch(() => {})
    throw error
  }
}

/**
 * Brings a project's running code runner up to this version, now, before its AI containers start.
 * A switched-off runner has no socket and is left alone; a current one is left running. Unlike
 * switchOnCodeRunner this waits, so the AI service that follows meets a runner that gives it the
 * socket rather than one that still keeps it for root.
 */
async function ensureCodeRunnerCurrent(ref) {
  const settings = codeRunnerSettings(process.env)
  const { name, body } = buildCodeRunner(ref, settings)
  const info = await inspectContainer(name)
  if (!info || !codeRunnerSettingsOf(info) || !info.State?.Running || codeRunnerIsCurrent(info, ref, settings)) {
    return
  }
  await ensureImage(settings.image)
  await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${name}`, body)
  await docker('POST', `/containers/${name}/start`)
  await waitHealthy(name, 90)
}

/** Answers at once: the download can take minutes. The status says how far it is. */
async function switchOnCodeRunner(ref) {
  if (codeRunnerJobs.get(ref)?.state !== 'running') {
    if ((await inspectContainer(aiContainerOf(ref))) === null) {
      throw new HttpError(409, 'Switch on the AI service of this project first')
    }
    const job = { state: 'running', step: 'Getting ready' }
    codeRunnerJobs.set(ref, job)
    startCodeRunner(ref, job)
      .then(() => codeRunnerJobs.delete(ref))
      .catch((error) => {
        console.log(`The code runner of project ${ref} did not start: ${error.message}`)
        codeRunnerJobs.set(ref, { state: 'failed', step: job.step, error: error.message })
      })
  }
  return codeRunnerStatus(ref)
}

async function removeCodeRunner(ref) {
  if (codeRunnerJobs.get(ref)?.state === 'running') {
    throw new HttpError(409, 'The code runner is still starting. Try again in a moment')
  }
  const { container } = codeRunnerNames(ref)
  const info = await inspectContainer(container)
  if (info && !info.Config?.Labels?.[CODE_RUNNER_LABEL]) {
    throw new HttpError(409, `A container named ${container} exists and is not a code runner`)
  }
  codeRunnerJobs.delete(ref)
  await docker('DELETE', `/containers/${container}?force=true`, undefined, { allow: [404] })
  return codeRunnerStatus(ref)
}

/** After an update: a code runner that is switched on moves to this version's image and limits. */
async function refreshCodeRunners() {
  const filters = encodeURIComponent(JSON.stringify({ label: ['socket.role=code-runner'] }))
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  const settings = codeRunnerSettings(process.env)
  for (const item of data ?? []) {
    const info = await inspectContainer(item.Id)
    const ref = info?.Config?.Labels?.['socket.project']
    if (!ref || !codeRunnerSettingsOf(info) || codeRunnerIsCurrent(info, ref, settings)) continue
    try {
      if (info.State?.Running) {
        await switchOnCodeRunner(ref)
        continue
      }
      // The project is paused: made ready, and started together with the project
      const { name, body } = buildCodeRunner(ref, settings)
      await ensureImage(settings.image)
      await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
      await docker('POST', `/containers/create?name=${name}`, body)
    } catch (error) {
      console.log(`The code runner of project ${ref} could not be moved to this version: ${error.message}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Connection pooler
// ---------------------------------------------------------------------------

async function poolerStatus(ref) {
  const names = poolerNames(ref, PREFIX)
  const info = await inspectContainer(names.container)
  if (!info || !info.Config?.Labels?.[POOLER_LABEL]) {
    return { ref, enabled: false, state: 'off', health: null, settings: null, published: null }
  }
  return {
    ref,
    enabled: true,
    state: info.State.Status,
    health: info.State.Health?.Status ?? null,
    settings: poolerSettingsOf(info),
    // What Docker really publishes, whatever the settings say
    published: publishedPorts(info),
    host: names.container,
    memoryLimit: info.HostConfig.Memory || 0,
  }
}

/**
 * A project on a joined server has no database container here, only the stand-in that
 * answers under its name. The pooler uses that one, with the password Studio sent.
 */
async function standInDatabase(ref, password) {
  const relay = ref === 'default' ? null : await inspectContainer(projectNames(ref).relay)
  if (!relay || typeof password !== 'string' || !/^[A-Za-z0-9._-]{16,}$/.test(password)) return null
  return { Config: { Env: [`POSTGRES_PASSWORD=${password}`] }, NetworkSettings: relay.NetworkSettings }
}

async function poolerParts(ref, settings, password) {
  const names = poolerNames(ref, PREFIX)
  const db = (await standInDatabase(ref, password)) ?? (await inspectContainer(names.db))
  if (!db) throw new HttpError(404, `The database container of project ${ref} was not found`)
  const networkName = stackNetwork(db)
  if (!networkName) throw new HttpError(503, 'The network of the database was not found')
  const { data: network } = await docker('GET', `/networks/${encodeURIComponent(networkName)}`)
  const self = await inspectContainer(SELF)
  if (!self) throw new HttpError(503, `The helper's own container (${SELF}) was not found`)
  return buildPoolerContainer({
    ref,
    image: self.Image,
    db,
    networkName,
    network,
    settings,
    defaultPrefix: PREFIX,
  })
}

async function startPooler({ name, volume, body }, ref) {
  if (!(await volumeExists(volume))) {
    await docker('POST', '/volumes/create', { Name: volume, Labels: { 'socket.project': ref } })
  }
  await docker('POST', `/containers/create?name=${name}`, body)
  await docker('POST', `/containers/${name}/start`)
  await waitHealthy(name, 60)
}

/**
 * Turns the pooler on, or replaces it with one that has other settings. If the new one
 * does not start (most often: a port that something else already uses), the one that
 * ran before is put back, so a failed change never leaves a project without its pooler.
 */
async function applyPooler(ref, input, password) {
  let settings
  try {
    settings = normalizePoolerSettings(input)
  } catch (error) {
    throw new HttpError(400, error.message)
  }
  const names = poolerNames(ref, PREFIX)
  const before = await inspectContainer(names.container)
  if (before && !before.Config?.Labels?.[POOLER_LABEL]) {
    throw new HttpError(409, `A container named ${names.container} exists and is not a pooler`)
  }
  const previous = before ? poolerSettingsOf(before) : null
  password ??= before?.Config?.Env?.find((entry) => entry.startsWith('POOLER_AUTH_PASSWORD='))?.slice(21)
  const next = await poolerParts(ref, settings, password)
  await docker('DELETE', `/containers/${names.container}?force=true`, undefined, { allow: [404] })
  try {
    await startPooler(next, ref)
  } catch (error) {
    await docker('DELETE', `/containers/${names.container}?force=true`, undefined, {
      allow: [404],
    }).catch(() => {})
    let restored = false
    if (previous) {
      // Never with more open than before: the old container's real ports decide
      const ports = publishedPorts(before)
      const safe = { ...previous, outside: previous.outside && ports.transaction !== null }
      restored = await poolerParts(ref, safe, password)
        .then((parts) => startPooler(parts, ref))
        .then(() => true)
        .catch(() => false)
    }
    const reason = /port is already allocated|address already in use/i.test(error.message)
      ? 'One of the chosen ports is already in use on this server. Choose another port.'
      : error.message
    throw new HttpError(
      409,
      `The pooler did not start: ${reason}${previous ? (restored ? ' The earlier settings are back in place.' : ' The earlier pooler could not be started again either, so the pooler is off.') : ''}`
    )
  }
  return poolerStatus(ref)
}

async function removePooler(ref) {
  const names = poolerNames(ref, PREFIX)
  const info = await inspectContainer(names.container)
  if (info && !info.Config?.Labels?.[POOLER_LABEL]) {
    throw new HttpError(409, `A container named ${names.container} exists and is not a pooler`)
  }
  await docker('DELETE', `/containers/${names.container}?force=true`, undefined, { allow: [404] })
  // The certificate volume stays: clients that trust it keep working when the pooler returns
  return poolerStatus(ref)
}

async function poolerCertificate(ref) {
  const names = poolerNames(ref, PREFIX)
  const info = await inspectContainer(names.container)
  if (!info?.State?.Running) throw new HttpError(409, 'The pooler is not running')
  const read = await execIn(names.container, ['cat', `${POOLER_CERT_DIR}/ca.crt`])
  if (read.exitCode !== 0 || !read.output.includes('BEGIN CERTIFICATE')) {
    throw new HttpError(502, 'The certificate could not be read')
  }
  return { ref, certificate: read.output }
}

/**
 * After an update this helper runs from a new image. Poolers started from the old one are
 * replaced, with the settings they had and with no more published than Docker shows now.
 */
async function refreshPoolers() {
  const self = await inspectContainer(SELF)
  if (!self) return
  const filters = encodeURIComponent(JSON.stringify({ label: ['socket.role=pooler'] }))
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  for (const item of data ?? []) {
    const info = await inspectContainer(item.Id)
    const ref = info?.Config?.Labels?.['socket.project']
    const settings = poolerSettingsOf(info)
    if (!info || !ref || !settings || info.Image === self.Image) continue
    if (!info.State?.Running) continue
    const ports = publishedPorts(info)
    const outside = settings.outside && ports.transaction !== null && ports.session !== null
    try {
      await applyPooler(ref, { ...settings, outside })
      console.log(`Pooler of project ${ref} moved to this version`)
    } catch (error) {
      console.log(`Pooler of project ${ref} could not be moved to this version: ${error.message}`)
    }
  }
}

let appliedHash = null

let gatewayQueue = Promise.resolve()

/** One after the other: two at once write into the same file, and the gateway refuses both. */
function syncGateway(projects, defaults, copies) {
  const result = gatewayQueue.then(() => applyGateway(projects, defaults, copies))
  gatewayQueue = result.catch(() => {})
  return result
}

async function applyGateway(projects, defaults = {}, copies = []) {
  tellLogCollector(projects)
  // Any route that is only there because this service put it there says whether the gateway
  // still has them
  const first = projects[0] ?? copies[0]
  const defaultKeys = Array.isArray(defaults.keys) ? defaults.keys : []
  const defaultBans = Array.isArray(defaults.networkBans) ? defaults.networkBans : []
  const extra = defaultKeys[0]?.role ?? (defaults.other ? 'anon' : null)
  const plain =
    !first && !extra && !defaults.signing && !defaultBans.length && defaults.legacy !== false
  const hash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([projects, { ...defaults, keys: defaultKeys }, defaults.legacy !== false, copies])
    )
    .digest('hex')
  if (hash === appliedHash) {
    // The gateway forgets project routes and dashboard keys when it restarts
    if (plain) return { applied: false }
    const probe = first
      ? `services/p-${first.ref}-rest`
      : extra
        ? `consumers/socket_keys_${extra === 'service' ? 'service' : 'anon'}`
        : null
    if (probe) {
      const check = await execIn(KONG, ['wget', '-qO-', `http://127.0.0.1:8001/${probe}`])
      // No cheap probe tells whether the first project's bans are in, so they are applied again
      if (check.exitCode === 0 && !defaultBans.length) return { applied: false }
    } else if (!defaultBans.length) {
      // Only the first keys, off or replaced: the gateway reads them from kong.env at its start
      return { applied: false }
    }
  } else if (plain && appliedHash === null) {
    return { applied: false }
  }

  const base = await execIn(KONG, ['cat', KONG_BASE_CONFIG])
  if (base.exitCode !== 0 || !base.output.includes('services:')) {
    throw new HttpError(502, 'The gateway configuration could not be read')
  }
  const encoded = Buffer.from(mergeKongConfig(base.output, projects, defaults, copies)).toString('base64')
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
  const [moving] = await movesRunning()
  if (moving) await refuseDuringMove(moving)
  if ([...storageMoves.keys()].some(movingFiles))
    throw new HttpError(409, 'Stored files are being moved. Update when that is done.')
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

  if (running)
    await docker('DELETE', `/containers/${UPDATER}?force=true`, undefined, { allow: [404] })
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

// ---------------------------------------------------------------------------
// Storage's files: on this server or in an S3 bucket (storage-move.mjs does the work)
// ---------------------------------------------------------------------------
//
// A project's Storage is only stopped by us while the container that moves its files exists.
// So a helper that starts and finds that container knows that a move was cut off, and starts
// Storage again. That is safe at any moment: the switch is one rename of a file, and Storage
// reads what is there.

/**
 * One project's files: its Storage container, the container that moves them, and how that goes.
 * @typedef {{state: 'idle' | 'running' | 'done' | 'failed', step?: string, progress?: object, result?: object, error?: string, startedAt?: string, endedAt?: string}} MoveJob
 * @type {Map<string, {ref: string, storage: string, mover: string, job: MoveJob}>}
 */
const storageMoves = new Map()

function storageMoveOf(ref) {
  let move = storageMoves.get(ref)
  if (!move) {
    const names =
      ref === 'default'
        ? { storage: `${PREFIX}storage`, mover: `${PREFIX}storage-move` }
        : { storage: projectNames(ref).storage, mover: projectResource(ref, 'storage-move') }
    move = { ref, ...names, job: { state: 'idle' } }
    storageMoves.set(ref, move)
  }
  return move
}

const movingFiles = (ref) => storageMoves.get(ref)?.job.state === 'running'

function refuseWhileFilesMove(ref) {
  if (movingFiles(ref)) {
    throw new HttpError(409, 'Stored files are being moved. Try again when that is done.')
  }
}

/** The look at the files after a restore is short, so what comes right behind it waits. */
async function waitForSettle(ref) {
  const settling = () => movingFiles(ref) && storageMoveOf(ref).job.kind === 'settle'
  for (let i = 0; i < 40 && settling(); i += 1) await sleep(500)
}

async function removeMover({ mover }) {
  await docker('DELETE', `/containers/${mover}?force=true`, undefined, { allow: [404, 409] })
}

async function createMover(move, pass) {
  await removeMover(move)
  const storage = await inspectContainer(move.storage)
  if (!storage) throw new Error(`The storage container (${move.storage}) was not found`)
  // Storage is on a second network too, one without a way out to an S3 service
  const { network } = await stackFor(move.ref)
  const program = readFileSync(new URL('./storage-move.mjs', import.meta.url), 'utf8')
  const ref = move.ref === 'default' ? undefined : move.ref
  await docker(
    'POST',
    `/containers/create?name=${move.mover}`,
    buildStorageMoveContainer({ storage, program, pass, network, ref })
  )
}

async function readMover({ mover }) {
  const { body } = await dockerRaw('GET', `/containers/${mover}/logs?stdout=1&tail=20`)
  return readMoveLog(demux(body))
}

/** Starts the container and waits for its end. Returns what it found, or throws what stopped it. */
async function runMover(move) {
  await docker('POST', `/containers/${move.mover}/start`)
  for (;;) {
    await sleep(500)
    const info = await inspectContainer(move.mover)
    if (!info) throw new Error('The move was stopped.')
    const said = await readMover(move)
    if (said?.progress) move.job.progress = said.progress
    if (info.State.Running) continue
    if (info.State.ExitCode === 0 && said?.result) return said.result
    throw new Error(said?.error || `The move stopped (exit code ${info.State.ExitCode}).`)
  }
}

async function runPass(move, pass) {
  await createMover(move, pass)
  return runMover(move)
}

/**
 * Starts Storage, also when it runs already: a redeploy may have started it before the switch,
 * and it reads where its files are only when it starts.
 */
async function restartStorage({ storage }) {
  await docker('POST', `/containers/${storage}/restart?t=10`)
}

async function moveStorageFiles(move) {
  move.job.step = 'copy'
  await runPass(move, 'copy')

  move.job.step = 'finish'
  delete move.job.progress
  await createMover(move, 'finish')
  try {
    await docker('POST', `/containers/${move.storage}/stop?t=30`, undefined, { allow: [304] })
    await runMover(move)
  } finally {
    await restartStorage(move)
  }
  try {
    await waitHealthy(move.storage, 90)
  } catch (error) {
    // Files are in both places now, so going back loses nothing
    await runPass(move, 'undo')
    await restartStorage(move)
    throw new Error(`Storage did not start in the new place and is back in the old one. ${error.message}`)
  }
  move.job.step = 'sweep'
  delete move.job.progress
  // Everything is switched and checked. What this finds, if anything, came in between.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runPass(move, 'sweep')
    } catch (error) {
      if (attempt === 3) {
        throw new Error(
          `Storage uses the new place now, and every file was checked before that. Only a last look for files stored during the switch failed: ${error.message}`
        )
      }
      await sleep(5000)
    }
  }
}

function startStorageWork(move, start) {
  move.job = { state: 'running', kind: start, step: start, startedAt: new Date().toISOString() }
  const work = start === 'move' ? moveStorageFiles(move) : runPass(move, start)
  const end = (outcome) => {
    move.job = { ...move.job, ...outcome, endedAt: new Date().toISOString() }
    delete move.job.progress
  }
  return work
    .then((result) => end({ state: 'done', result }))
    .catch((error) => end({ state: 'failed', error: error.message }))
    .finally(() => removeMover(move).catch(() => {}))
}

/** Whether a project's Storage works with an S3 bucket. Without a settings file it does not. */
async function storesOutside(ref) {
  return isOutside(parseEnvFile((await readStorageSettings(ref))['storage-place']))
}

/**
 * A restore puts missing files back on this server. When Storage works with an S3 bucket,
 * they go there once the restore of the project is over.
 */
async function settleAfterRestore(ref) {
  const name = backupJobName(PREFIX, ref)
  const move = storageMoveOf(ref)
  const isRestore = (info) => ['restore', 'undo'].includes(info?.Config?.Labels?.['socket.backup-job'])
  try {
    let job = await inspectContainer(name)
    if (!isRestore(job) || !job.State.Running) return
    if (ref !== 'default' && !(await storesOutside(ref))) return
    while (isRestore(job) && job.State.Running) {
      await sleep(3000)
      job = await inspectContainer(name)
    }
    if (move.job.state !== 'running') await startStorageWork(move, 'settle')
  } catch (error) {
    console.error('Files of a restore were not taken along to the S3 bucket:', error)
  }
}

async function recoverStorageMove(ref) {
  const move = storageMoveOf(ref)
  const mover = await inspectContainer(move.mover)
  if (!mover) return
  console.warn(`A move of the stored files of ${ref} was cut off. Starting Storage again.`)
  await docker('POST', `/containers/${move.mover}/stop?t=5`, undefined, { allow: [304, 404] })
  await restartStorage(move)
  await removeMover(move)
  if (['check', 'clear'].includes(mover.Config.Labels?.['socket.storage-move'])) return
  // The switch may have been made just before the cut
  startStorageWork(move, 'sweep').then(() => {
    move.job = {
      ...move.job,
      state: 'failed',
      kind: 'move',
      error: 'A restart cut the move off. No file is lost, and this page shows where the files are.',
    }
  })
}

async function routeStorageFiles(ref, method, request) {
  const move = storageMoveOf(ref)
  if (method === 'GET') return [200, move.job]
  if (method === 'DELETE') {
    // Only while files are being copied: Storage still works in the old place then
    if (move.job.state !== 'running' || move.job.step !== 'copy')
      throw new HttpError(409, 'There is nothing that can be stopped now')
    await removeMover(move)
    return [200, { stopped: true }]
  }
  if (method !== 'POST') throw new HttpError(404, 'Not found')
  const { start } = await readBody(request)
  if (!STORAGE_MOVE_STARTS.includes(start))
    throw new HttpError(400, `start must be one of: ${STORAGE_MOVE_STARTS.join(', ')}`)
  if (move.job.state === 'running')
    throw new HttpError(409, 'Files are being moved or checked already')
  if ((await inspectContainer(UPDATER))?.State?.Running)
    throw new HttpError(409, 'An update is running. Try again when it is done.')
  if ((await inspectContainer(backupJobName(PREFIX, ref)))?.State?.Running)
    throw new HttpError(409, 'A backup or restore is running. Try again when it is done.')
  if (ref !== 'default') await runningStorage(ref)
  void startStorageWork(move, start)
  return [202, move.job]
}

// ---------------------------------------------------------------------------
// Storage's settings of a project with a stack of its own (storage-settings.mjs)
// ---------------------------------------------------------------------------

/** A project's Storage container, when nothing else is being done to the project. */
async function runningStorage(ref) {
  const busy = [jobs, serviceJobs, updateJobs, storageJobs].some(
    (all) => all.get(ref)?.state === 'running'
  )
  if (busy) {
    throw new HttpError(409, `Project ${ref} is still being changed. Try again in a moment.`)
  }
  await refuseDuringMove(ref)
  const info = await inspectContainer(projectNames(ref).storage)
  if (!info) throw new HttpError(404, `Project ${ref} has no storage container`)
  if (!info.State.Running) throw new HttpError(409, 'This project is paused. Resume it first.')
  return info
}

/** What is saved for a project's Storage, as text by file name. A file without settings is ''. */
async function readStorageSettings(ref) {
  const { storage } = projectNames(ref)
  const info = await inspectContainer(storage)
  if (!info) throw new HttpError(404, `Project ${ref} has no storage container`)
  const files = Object.fromEntries(SETTINGS_FILES.map((name) => [name, '']))
  if (!hasSettings(info)) return files
  for (const name of SETTINGS_FILES) {
    const path = encodeURIComponent(`${SETTINGS_FOLDER}/${name}.env`)
    const { status, body } = await dockerRaw('GET', `/containers/${storage}/archive?path=${path}`)
    if (status === 200) files[name] = textInTar(body) ?? ''
  }
  return files
}

/** Writes settings into the project's volume, through a container that is never started. */
async function writeStorageSettings(ref, image, entries) {
  const name = projectResource(ref, 'storage-settings')
  await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${name}`, {
    Image: image,
    Entrypoint: ['true'],
    Cmd: [],
    Labels: { 'socket.project': ref },
    HostConfig: {
      NetworkMode: 'none',
      Binds: [`${projectNames(ref).storageConfig}:${SETTINGS_FOLDER}`],
    },
  })
  try {
    for (const [file, text] of entries) {
      await docker(
        'PUT',
        `/containers/${name}/archive?path=${encodeURIComponent(SETTINGS_FOLDER)}`,
        tarOf(`${file}.env`, text)
      )
    }
  } finally {
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  }
}

/**
 * Saves settings for a project's Storage and starts it again, so that it runs with them. A
 * Storage made before projects could have such settings is made again first, with its version,
 * files and keys. What was saved before comes back when Storage does not start.
 */
async function saveStorageSettings(ref, input) {
  let entries
  try {
    entries = checkSettingsFiles(input.files)
  } catch (error) {
    throw new HttpError(400, error.message)
  }
  refuseWhileFilesMove(ref)
  let info = await runningStorage(ref)
  const { storage, storageConfig } = projectNames(ref)
  const job = { state: 'running', step: 'Saving the settings of Storage' }
  storageJobs.set(ref, job)
  try {
    if (!hasSettings(info)) {
      const { base, network } = await stackFor(ref)
      const next = withSettings({ ref, existing: info, base: base.storage, network })
      if (!(await volumeExists(storageConfig))) {
        await docker('POST', '/volumes/create', {
          Name: storageConfig,
          Labels: { 'socket.project': ref },
        })
      }
      await swapStorage(storage, next)
      info = await inspectContainer(storage)
    }
    const before = await readStorageSettings(ref)
    const changed = entries.filter(([name, text]) => before[name] !== text)
    if (changed.length) await writeStorageSettings(ref, info.Config.Image, changed)
    if (input.restart === true) {
      try {
        await restartStorage({ storage })
        await waitHealthy(storage, 90)
      } catch (error) {
        const old = changed.map(([name]) => [name, before[name]])
        if (old.length) await writeStorageSettings(ref, info.Config.Image, old)
        await restartStorage({ storage })
        throw new Error(`Storage did not start with these settings and has the ones from before. ${error.message}`)
      }
    }
    job.state = 'done'
    job.step = 'Ready'
    return { ref, changed: changed.map(([name]) => name) }
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
    throw error
  }
}

/** Studio waits and asks again when it reads these words, see `whenFree` in backups.ts. */
const BACKUP_BUSY = 'A backup or restore of this project is already running.'
const backupStarts = createTurns()

/**
 * Starts the backup worker for one project, in a container of its own with that project's
 * volumes. A caller chooses what to do, for which project and with which backup: which
 * volumes, database and passwords that means is read here, from the containers themselves.
 */
async function startBackupJob(input) {
  const job = checkBackupJobRequest(input)
  // Two at once would both find no worker and then ask Docker for the same name
  const done = backupStarts.take(job.ref)
  if (!done) throw new HttpError(409, BACKUP_BUSY)
  try {
    return await launchBackupJob(input, job)
  } finally {
    done()
  }
}

async function launchBackupJob(input, job) {
  const name = backupJobName(PREFIX, job.ref)
  const running = await inspectContainer(name)
  if (running?.State?.Running) throw new HttpError(409, BACKUP_BUSY)
  // A restore and an undo replace the database under the server's list of projects
  if (job.usesDocker) {
    const updater = await inspectContainer(UPDATER)
    if (updater?.State?.Running) throw new HttpError(409, 'An update is running. Try again when it is done.')
    // An undo right behind a restore waits for its look at the files
    await waitForSettle(job.ref)
    refuseWhileFilesMove(job.ref)
  }

  const roleNames = (ref) =>
    ref === 'default'
      ? Object.fromEntries(PROJECT_ROLES.map((role) => [role, `${PREFIX}${role}`]))
      : projectNames(ref)
  const inspectRoles = async (ref) => {
    const found = {}
    for (const role of ['db', 'storage']) {
      found[role] =
        role === 'db' ? await databaseContainer(ref) : await inspectContainer(roleNames(ref)[role])
    }
    // Studio knows which projects are on a joined server, and with which passwords
    if (!found.db && ref !== 'default' && input.remote?.[ref]) {
      return remoteTarget({ names: projectNames(ref), secrets: input.remote[ref] })
    }
    if (!found.db) throw new HttpError(404, `Project ${ref} has no database on this server`)
    if (!found.db.State?.Running && job.type !== 'offsite-test' && job.type !== 'offsite-list') {
      throw new HttpError(409, `The database of project ${ref} is not running. Resume the project first.`)
    }
    return found
  }
  const target = await inspectRoles(job.ref)
  if (target.remote) assertRemoteCan(job.type)
  const source = job.fromRef && job.fromRef !== job.ref ? await inspectRoles(job.fromRef) : null
  const self = await inspectContainer(SELF)
  const studio = await inspectContainer(`${PREFIX}studio`)
  if (!self || !studio) throw new HttpError(503, 'The Studio container was not found')
  const { base, network } = await stackFor(job.ref)
  const sourceNetwork = source ? (await stackFor(job.fromRef)).network : network
  if (MOVE_JOBS.includes(job.type)) {
    if ([jobs, serviceJobs, updateJobs].some((all) => all.get(job.ref)?.state === 'running')) {
      throw new HttpError(409, `Project ${job.ref} is still being changed. Try again in a moment.`)
    }
    // Two databases at once per move is what the server was checked for
    const others = (await movesRunning()).filter((ref) => ref !== job.ref)
    if (others.length && job.type !== 'postgres-check') {
      throw new HttpError(409, `The database of project ${others[0]} is being moved. One at a time.`)
    }
  }
  const firstData = job.ref === 'default' ? databaseVolumes(base.db).data : null

  const body = buildBackupJob({
    job,
    prefix: PREFIX,
    self,
    studio,
    target,
    source,
    network,
    firstData,
  })
  if (running) await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${name}`, body)
  // It reads one project and writes another, and each may have a network of its own
  if (sourceNetwork !== network) {
    await docker('POST', `/networks/${sourceNetwork}/connect`, { Container: name })
  }
  await docker('POST', `/containers/${name}/start`)

  // A worker that cannot even start says why at once, not through a status nobody wrote
  await sleep(1200)
  const started = await inspectContainer(name)
  if (started && !started.State.Running && started.State.ExitCode !== 0) {
    const { body: logs } = await dockerRaw('GET', `/containers/${name}/logs?stdout=true&stderr=true&tail=20`)
    const lines = demux(logs).trim().split('\n')
    throw new HttpError(502, lines.at(-1)?.replace(/^Failed: /, '') || 'The backup worker stopped at once')
  }
  void settleAfterRestore(job.ref)
  return { started: true, type: job.type, ref: job.ref }
}

/** Whether a project's backup worker runs, and how it ended if it does not. */
async function backupJobState(ref) {
  const info = await inspectContainer(backupJobName(PREFIX, ref))
  if (!info) return { running: false, exitCode: null }
  if (info.State.Running) return { running: true, exitCode: null }
  const { body: logs } = await dockerRaw(
    'GET',
    `/containers/${backupJobName(PREFIX, ref)}/logs?stdout=true&stderr=true&tail=20`
  )
  const last = demux(logs).trim().split('\n').at(-1) || ''
  return {
    running: false,
    exitCode: info.State.ExitCode,
    error: info.State.ExitCode === 0 ? null : last.replace(/^Failed: /, ''),
  }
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
function checkServices(input, { base, network, keylessNetwork, functionsNetwork }) {
  const wanted = normalizeServices(input.services)
  if (!Object.values(wanted).some(Boolean) && input.services === undefined) return wanted
  const ctx = serviceContext({
    ...input,
    base,
    network,
    keylessNetwork,
    functionsNetwork,
    ownProviderKeys: OWN_PROVIDER_KEYS,
  })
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

/**
 * What a project on a joined server consists of. Nothing is started here: the joined server
 * makes the containers, and its database gets what Storage needs as a start script.
 */
async function projectPlan(body) {
  const ref = assertProjectRef(body.ref)
  const { base } = await baseStack()
  const containers = buildProjectContainers({
    ...body,
    postgres: assertMajor(body.postgres ?? NEWEST_POSTGRES),
    ref,
    base,
    network: 'unused',
    remote: true,
  })
  const packed = await execIn(`${PREFIX}db`, initScriptsCommand(base.db))
  if (packed.exitCode !== 0 || !/^[A-Za-z0-9+/=]+$/.test(packed.output.trim())) {
    throw new HttpError(502, "The database's start scripts could not be read")
  }
  // One tar after the other, without the end mark of the first
  const initFiles = Buffer.concat([
    tarOf(STORAGE_INIT_FILE, storageInitScript()).subarray(0, -1024),
    Buffer.from(packed.output.trim(), 'base64'),
  ])
  return { ref, containers, initFiles: initFiles.toString('base64') }
}

/** The container that stands in for a joined server's project on this server's network. */
async function startRelay(body) {
  const ref = assertProjectRef(body.ref)
  const { shared, network, own } = await stackFor(ref)
  // A relay takes the names of the project's containers on this network
  const local = await inspectContainer(projectNames(ref).db)
  if (local?.NetworkSettings?.Networks?.[network] || local?.NetworkSettings?.Networks?.[shared])
    throw new HttpError(409, `Project ${ref} has a stack on this server`)
  const self = await inspectContainer(SELF)
  if (!self) throw new HttpError(503, 'This service could not find its own container')
  const relay = buildRelayContainer({ ...body, ref, image: self.Image, network })
  if (own) await openNetworks(ref)
  const existing = await inspectContainer(relay.name)
  const same =
    existing &&
    relay.body.Env.every((entry) => (existing.Config.Env ?? []).includes(entry)) &&
    existing.Image === self.Image
  if (existing && !same) {
    await docker('DELETE', `/containers/${relay.name}?force=true`, undefined, { allow: [404] })
  }
  if (!existing || !same) await docker('POST', `/containers/create?name=${relay.name}`, relay.body)
  await docker('POST', `/containers/${relay.name}/start`, undefined, { allow: [304] })
  return { ref, relay: relay.name }
}

async function route(request) {
  const url = new URL(request.url, 'http://provisioner')
  const parts = url.pathname.split('/').filter(Boolean)
  const method = request.method

  if (method === 'POST' && url.pathname === '/gateway') {
    const body = await readBody(request)
    if (!Array.isArray(body.projects)) throw new HttpError(400, 'projects must be a list')
    const defaults = body.default && typeof body.default === 'object' ? body.default : {}
    const copies = Array.isArray(body.copies) ? body.copies : []
    return [200, await syncGateway(body.projects, defaults, copies)]
  }

  if (method === 'GET' && url.pathname === '/containers') {
    return [200, { containers: await listContainerHealth({ docker, inspectContainer, prefix: PREFIX }) }]
  }

  if (url.pathname === '/domains') {
    if (method === 'GET') return [200, await describeServer()]
    if (method === 'POST') return [200, await applyDomains((await readBody(request)).domains)]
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

  if (url.pathname === '/storage-files') return routeStorageFiles('default', method, request)

  // Starts one service of the default stack again, so that it reads its saved settings
  if (method === 'POST' && parts[0] === 'services' && parts[2] === 'restart' && parts.length === 3) {
    let service
    try {
      service = assertRestartableService(parts[1])
    } catch (error) {
      throw new HttpError(400, error.message)
    }
    if (service === 'storage') refuseWhileFilesMove('default')
    const container = `${PREFIX}${service}`
    await refuseDuringMove('default')
    if (!(await inspectContainer(container)))
      throw new HttpError(404, `The ${service} container (${container}) was not found`)
    await docker('POST', `/containers/${encodeURIComponent(container)}/restart?t=10`)
    return [200, { service, restarted: true }]
  }

  if (parts[0] === 'pooler' && parts.length >= 2) {
    let ref
    try {
      ref = assertPoolerRef(parts[1])
    } catch (error) {
      throw new HttpError(400, error.message)
    }
    if (parts.length === 2) {
      if (method === 'GET') return [200, await poolerStatus(ref)]
      await refuseDuringMove(ref)
      if (method === 'POST') {
        const { settings, dbPassword } = await readBody(request)
        return [200, await applyPooler(ref, settings, dbPassword)]
      }
      if (method === 'DELETE') return [200, await removePooler(ref)]
    }
    if (method === 'GET' && parts.length === 3 && parts[2] === 'certificate') {
      return [200, await poolerCertificate(ref)]
    }
    throw new HttpError(404, 'Not found')
  }

  if (parts[0] === 'code-runner' && parts.length === 2) {
    let ref
    try {
      ref = assertCodeRunnerRef(parts[1])
    } catch (error) {
      throw new HttpError(400, error.message)
    }
    if (method === 'GET') return [200, await codeRunnerStatus(ref)]
    if (method === 'POST') return [202, await switchOnCodeRunner(ref)]
    if (method === 'DELETE') return [200, await removeCodeRunner(ref)]
    throw new HttpError(404, 'Not found')
  }

  // A project on a joined server: this server only works out what its containers are, and
  // runs a small relay that stands in for them on this server's network.
  if (method === 'POST' && url.pathname === '/projects/plan') {
    return [200, await projectPlan(await readBody(request))]
  }

  if (parts[0] === 'relays') {
    if (method === 'POST' && parts.length === 1) {
      return [200, await startRelay(await readBody(request))]
    }
    if (method === 'DELETE' && parts.length === 2) {
      const ref = assertProjectRef(parts[1])
      // The pooler runs next to the relay, and without it has no database to reach
      const pooler = poolerNames(ref, PREFIX)
      for (const name of [pooler.container, projectNames(ref).relay]) {
        await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
      }
      if (url.searchParams.get('data') === 'delete') {
        await docker('DELETE', `/volumes/${pooler.volume}`, undefined, { allow: [404] })
      }
      if (!(await inspectContainer(projectNames(ref).db))) await closeNetworks(ref).catch(() => {})
      return [200, { ref, removed: true }]
    }
    throw new HttpError(404, 'Not found')
  }

  if (parts[0] === 'copies') return copyRequest(method, parts, request)

  if (parts[0] === 'backup-jobs') {
    try {
      if (method === 'POST' && parts.length === 1) {
        return [202, await startBackupJob(await readBody(request))]
      }
      if (method === 'GET' && parts.length === 2) {
        const ref = parts[1] === 'default' ? 'default' : assertProjectRef(parts[1])
        return [200, await backupJobState(ref)]
      }
    } catch (error) {
      if (error instanceof HttpError || error instanceof DockerError) throw error
      throw new HttpError(400, error.message)
    }
  }

  if (method === 'GET' && parts[0] === 'postgres' && parts.length === 2) {
    return [200, await postgresStatus(parts[1] === 'default' ? 'default' : assertProjectRef(parts[1]))]
  }

  if (method === 'GET' && url.pathname === '/services') {
    const { base } = await baseStack()
    return [200, { services: describeServices(base) }]
  }

  // Read from Docker: whether everything of a project is on its own networks and on no other
  if (method === 'GET' && parts[0] === 'networks' && parts.length === 1) {
    const projects = {}
    for (const [ref, containers] of await everyProject()) projects[ref] = standing(ref, containers).state
    return [200, { projects }]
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
          : `This server is set to hold at most ${MAX_PROJECTS} projects and read copies besides the default project, and it has ${existing.length + beingCreated}. Delete one, or raise SOCKET_MAX_PROJECTS in the .env file and run docker compose up -d. Each running project needs about 250 MB of memory.`
      )
    }
    // Fail on bad input now, not in the background
    const place = await stackFor(ref)
    buildProjectContainers({ ...body, ref, base: place.base, network: place.network })
    checkServices({ ...body, ref }, place)
    void createProject({ ...body, ref })
    return [202, { ref, started: true }]
  }

  const ref = assertProjectRef(parts[1])
  if (method === 'GET' && parts.length === 2) return [200, await projectStatus(ref)]
  await refuseDuringMove(ref)
  // Moving files needs the project as it is, from the first copy to the switch
  if (method !== 'GET' && !(parts[2] === 'storage-files' && method === 'DELETE')) {
    await waitForSettle(ref)
    refuseWhileFilesMove(ref)
  }
  if (method === 'POST' && ['services', 'signing'].includes(parts[2]) && parts.length === 3) {
    const body = await readBody(request)
    if (
      [jobs, serviceJobs, updateJobs, storageJobs].some((running) => running.get(ref)?.state === 'running')
    ) {
      throw new HttpError(409, `Project ${ref} is still being changed. Try again in a moment.`)
    }
    const database = await inspectContainer(projectNames(ref).db)
    if (!database) throw new HttpError(404, `Project ${ref} has no stack`)
    if (!database.State.Running) {
      throw new HttpError(409, 'This project is paused. Resume it first.')
    }
    // Fail on bad input now, not in the background
    const wanted = checkServices({ ...body, ref }, await stackFor(ref))
    if (parts[2] === 'signing') {
      checkSigning(body.signing)
      void changeSigningKeys({ ...body, ref })
    } else {
      void switchServices({ ...body, ref })
    }
    return [202, { ref, started: true, services: wanted }]
  }
  if (method === 'POST' && parts[2] === 'update' && parts.length === 3) {
    const body = await readBody(request)
    if (
      [jobs, serviceJobs, updateJobs, storageJobs].some((running) => running.get(ref)?.state === 'running')
    ) {
      throw new HttpError(409, `Project ${ref} is still being changed. Try again in a moment.`)
    }
    const database = await inspectContainer(projectNames(ref).db)
    if (!database) throw new HttpError(404, `Project ${ref} has no stack`)
    if (!database.State.Running) {
      throw new HttpError(409, 'This project is paused. Resume it, then update its services.')
    }
    // Fail on bad input now, not in the background
    checkServices({ ...body, ref }, await stackFor(ref))
    const { plan } = await planStackUpdate({ ...body, ref })
    void updateStack({ ...body, ref })
    return [202, { ref, started: true, changes: plan.map(({ role, reason, from, to }) => ({ role, reason, from, to })) }]
  }
  if (['stop', 'start'].includes(parts[2]) && storageJobs.get(ref)?.state === 'running') {
    throw new HttpError(
      409,
      'The Storage service of this project is starting again. Try again in a minute.'
    )
  }
  if (method === 'GET' && parts.length === 3 && parts[2] === 'secrets')
    return [200, await projectSecrets(ref)]
  if (parts[2] === 'storage-files' && parts.length === 3) return routeStorageFiles(ref, method, request)
  if (parts[2] === 'storage-settings' && parts.length === 3) {
    if (method === 'GET') return [200, { ref, files: await readStorageSettings(ref) }]
    if (method === 'POST') return [200, await saveStorageSettings(ref, await readBody(request))]
  }
  if (method === 'POST' && parts[2] === 'limits' && parts.length === 3) {
    return [200, await setLimits(ref, await readBody(request))]
  }
  if (method === 'POST' && parts[2] === 'stop')
    return [200, (await setRunning(ref, false), { ref, running: false })]
  if (method === 'POST' && parts[2] === 'start')
    return [200, (await setRunning(ref, true), { ref, running: true })]
  if (parts[2] === 'storage-upgrade' && parts.length === 3) {
    const running = storageJobs.get(ref)?.state === 'running'
    if (method === 'GET') {
      const needed = running || (await planStorageUpgrade(ref)).plan !== null
      return [200, { ref, needed, job: storageJobs.get(ref) ?? null }]
    }
    if (method === 'POST') {
      const busy =
        running ||
        jobs.get(ref)?.state === 'running' ||
        (await inspectContainer(backupJobName(PREFIX, ref)))?.State?.Running
      if (busy) {
        throw new HttpError(409, 'Another job of this project is running. Try again when it is done.')
      }
      await tidyStorage(projectNames(ref).storage)
      const { plan, existing } = await planStorageUpgrade(ref)
      if (!plan) return [200, { ref, needed: false, job: null }]
      if (!existing.State.Running) {
        throw new HttpError(409, 'This project is paused. Resume it first.')
      }
      void upgradeStorage(ref, plan)
      return [202, { ref, needed: true, job: storageJobs.get(ref) ?? null }]
    }
  }
  if (method === 'DELETE' && parts.length === 2) {
    if (jobs.get(ref)?.state === 'running')
      throw new HttpError(409, `Project ${ref} is still being created`)
    if (storageJobs.get(ref)?.state === 'running')
      throw new HttpError(
        409,
        'The Storage service of this project is starting again. Try again in a minute.'
      )
    await removeProject(ref, url.searchParams.get('data') === 'delete')
    jobs.delete(ref)
    serviceJobs.delete(ref)
    updateJobs.delete(ref)
    storageJobs.delete(ref)
    return [200, { ref, removed: true }]
  }
  throw new HttpError(404, 'Not found')
}

export function startProvisioner({
  jwtSecret = process.env.JWT_SECRET,
  tokenFile = process.env.SOCKET_PROVISIONER_TOKEN_FILE,
  port = PORT,
} = {}) {
  if (!jwtSecret && !tokenFile) throw new Error('JWT_SECRET is not set')
  if (!tokenFile) {
    console.warn(
      'SOCKET_PROVISIONER_TOKEN_FILE is not set: update docker-compose.yml to the current release, which gives this service a secret of its own.'
    )
  }
  const token = tokenFile ? ownSecret(tokenFile) : provisionerToken(jwtSecret)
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
  // First, so that no request can start a move before a cut-off one is settled
  existingProjectRefs()
    .catch(() => [])
    .then(async (projects) => {
      const refs = ['default', ...projects]
      for (const ref of refs) {
        await recoverStorageMove(ref).catch((error) =>
          console.error(`A cut-off move of stored files of ${ref} was not settled:`, error)
        )
      }
      server.listen(port, '0.0.0.0')
      for (const ref of refs) void settleAfterRestore(ref)
    })
  return server
}

let collector = null
let projectAliases = null

/** The log collector files the gateway's lines by project, and addresses carry the IDs people see. */
function tellLogCollector(projects) {
  const next = projects.flatMap((project) =>
    (Array.isArray(project?.aliases) ? project.aliases : []).map((alias) => [alias, project.ref])
  )
  if (JSON.stringify(next) === JSON.stringify(projectAliases)) return
  projectAliases = next
  if (collector?.connected) collector.send({ aliases: next })
}

/**
 * The log collector reads container output, which needs Docker. It runs here, as a child
 * with a memory cap, so that no other service needs access to Docker and a fault in it
 * cannot stop the helper. It is started again if it ends.
 */
export function startLogCollector() {
  if (!process.env.SOCKET_LOGS_URL) return
  if (/^(off|false|0|no)$/i.test(process.env.SOCKET_LOGS || '')) return
  const start = () => {
    const child = fork(new URL('./log-collector.mjs', import.meta.url), {
      execArgv: ['--max-old-space-size=96'],
      stdio: 'inherit',
    })
    collector = child
    if (projectAliases) child.send({ aliases: projectAliases })
    child.on('exit', () => setTimeout(start, 10_000))
  }
  start()
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startProvisioner()
  startLogCollector()
  console.log(`Socket project helper listening on ${PORT}`)
  watchMovedDatabase()
  existingProjectRefs()
    .then((refs) => Promise.all(refs.map((ref) => tidyStorage(projectNames(ref).storage))))
    .catch((error) => console.log(`Storage containers were not checked: ${error.message}`))
  watchNetworks()
  refreshCodeRunners().catch((error) => console.log(`Code runners were not checked: ${error.message}`))
  refreshPoolers().catch((error) => console.log(`Poolers were not checked: ${error.message}`))
}
