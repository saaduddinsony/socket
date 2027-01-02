// A joined server's side of running projects.
//
// The main server sends a plan: the containers of one project's stack. This file decides
// what of that plan is acceptable and builds everything that touches the host itself.
// A plan can therefore never ask for a host folder, extra privileges, the host's network,
// another project's volumes, or an image outside the list below.

import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

import { demux } from '../provisioner/docker.mjs'
import {
  addressPool,
  freeSubnets,
  networkBody,
  ownNetworks,
  projectNetworks,
  readNetwork,
  standing,
  subnetsOf,
} from '../provisioner/networks.mjs'
import { checkSigning, dataApiEnv } from '../provisioner/signing.mjs'
import {
  containerWithEnv,
  envDifference,
  limitUpdate,
  needsLimits,
  SETTINGS_FOLDER,
} from '../provisioner/spec.mjs'
import { checkSettingsFiles, textInTar } from '../provisioner/storage-settings.mjs'
import { FEED_HOST } from './feeds.mjs'
import { TUNNEL_ROLES, tunnelTarget } from './roles.mjs'

export const PROJECT_NETWORK = 'socket-projects'
/** With networks of their own, projects on this server do not reach each other. */
const networkFor = (ref, separate) => (separate ? projectNetworks(ref).main : PROJECT_NETWORK)
export const DEFAULT_MAX_PROJECTS = 5
const REF = /^[a-z][a-z0-9]{3,39}$/
const ROLES = Object.keys(TUNNEL_ROLES)
/** In the order they start. */
const ORDER = ['db', 'auth', 'rest', 'storage']
/** What a read copy is made of. */
const COPY_ROLES = ['db', 'rest']
export const COPY_LABEL = 'socket.copy-of'
const AUTH_ENV_FILE = '50-studio.env'

/** Image repositories a project's containers may come from. */
export const DEFAULT_IMAGES = [
  'supabase/postgres',
  'supabase/gotrue',
  'postgrest/postgrest',
  'supabase/storage-api',
]

/** Memory limit for a service whose plan names none. */
const GB = 1024 * 1024 * 1024
const DEFAULT_MEMORY = { db: 2 * GB, auth: GB / 2, rest: GB / 2, storage: GB }

export class PlanError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function assertRef(ref) {
  if (typeof ref !== 'string' || !REF.test(ref) || ref === 'default')
    throw new PlanError('Not a project ref')
  return ref
}

export const containerName = (ref, role) => `socket-${ref}-${role}`

const strings = (value, what, { optional = true } = {}) => {
  if (value === undefined || value === null) {
    if (optional) return undefined
    throw new PlanError(`${what} is missing`)
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    throw new PlanError(`${what} must be a list of text`)
  return value
}

function assertImage(image, allowed) {
  const match = /^([a-z0-9][a-z0-9._/-]*?)(?::([A-Za-z0-9_][A-Za-z0-9._-]{0,127}))?(?:@sha256:[a-f0-9]{64})?$/.exec(
    String(image)
  )
  if (!match || !allowed.includes(match[1])) {
    throw new PlanError(
      `The image ${String(image).slice(0, 120)} is not one this server runs for projects. Allowed: ${allowed.join(', ')}`
    )
  }
  return image
}

function assertBind(bind, ref) {
  // "<volume of this project>:<absolute path in the container>[:ro]"
  const match = /^(socket-[a-z0-9]+-[a-z0-9-]+):(\/[A-Za-z0-9._/-]+)(:ro)?$/.exec(String(bind))
  if (!match || !match[1].startsWith(`socket-${ref}-`) || match[2].includes('..'))
    throw new PlanError('A project container may only mount volumes of its own project')
  return bind
}

function assertHealthcheck(value) {
  if (value === undefined || value === null) return undefined
  const out = {}
  if (value.Test !== undefined) out.Test = strings(value.Test, 'Healthcheck.Test')
  onlyKeys(value, ['Test', 'Interval', 'Timeout', 'StartPeriod', 'StartInterval', 'Retries'], 'Healthcheck')
  for (const key of ['Interval', 'Timeout', 'StartPeriod', 'StartInterval', 'Retries']) {
    if (value[key] === undefined) continue
    if (!Number.isFinite(value[key]) || value[key] < 0) throw new PlanError(`Healthcheck.${key} is not a number`)
    out[key] = value[key]
  }
  return out
}

// What a plan may name. The values of Labels, NetworkingConfig, RestartPolicy and
// NetworkMode are not used: this server sets those itself.
const BODY_KEYS = ['Image', 'Env', 'Cmd', 'Entrypoint', 'Healthcheck', 'Labels', 'HostConfig', 'NetworkingConfig']
const HOST_KEYS = ['RestartPolicy', 'NetworkMode', 'Binds', 'Memory']

function onlyKeys(value, allowed, what) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new PlanError(`${what} has a setting this server does not accept: ${key.slice(0, 40)}`)
  }
}

/** One container of a plan, as this server creates it. */
function acceptContainer(container, { ref, copyOf, allowedImages, network = PROJECT_NETWORK }) {
  const role = container?.role
  if (!ROLES.includes(role)) throw new PlanError('Unknown or repeated service')
  if (copyOf && !COPY_ROLES.includes(role)) throw new PlanError('A read copy has no such service')
  const body = container.body || {}
  // A field this server does not know is refused, not passed over: it may be one that
  // matters (a device, a capability, the host's network) in a plan from a newer version.
  onlyKeys(container, ['role', 'name', 'body'], 'A container')
  onlyKeys(body, BODY_KEYS, 'A container')
  onlyKeys(body.HostConfig || {}, HOST_KEYS, 'HostConfig')
  if (container.name !== undefined && container.name !== containerName(ref, role))
    throw new PlanError('A container has a name that is not its project and service')
  const memory = body.HostConfig?.Memory
  if (memory !== undefined && (!Number.isSafeInteger(memory) || memory < 0))
    throw new PlanError('Memory is not a number')
  const binds = (strings(body.HostConfig?.Binds, 'Binds') ?? []).map((bind) => assertBind(bind, ref))
  const name = containerName(ref, role)
  return {
    role,
    name,
    volumes: binds.map((bind) => bind.split(':')[0]),
    body: {
      Image: assertImage(body.Image, allowedImages),
      Env: strings(body.Env, 'Env') ?? [],
      Cmd: strings(body.Cmd, 'Cmd'),
      Entrypoint: strings(body.Entrypoint, 'Entrypoint'),
      Healthcheck: assertHealthcheck(body.Healthcheck),
      Labels: {
        'socket.project': ref,
        'socket.role': role,
        ...(copyOf ? { [COPY_LABEL]: copyOf } : {}),
      },
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped' },
        NetworkMode: network,
        Binds: binds,
        // A plan that names no limit still gets one: without it a container may use
        // all the memory of this server
        Memory: memory || DEFAULT_MEMORY[role],
        PidsLimit: 2048,
        // Only what these services need to start: change owners of their files and
        // step down to their own user. No raw sockets, no mounts, no device access.
        CapDrop: ['ALL'],
        CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'],
        SecurityOpt: ['no-new-privileges:true'],
      },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [name] } } },
    },
  }
}

/**
 * Turns the main server's plan into the requests this server sends to Docker.
 * Everything not copied here is dropped.
 */
export function acceptPlan(plan, { allowedImages = DEFAULT_IMAGES, separate = false } = {}) {
  const ref = assertRef(plan?.ref)
  const network = networkFor(ref, separate)
  onlyKeys(plan, ['ref', 'containers', 'initFiles', 'copyOf'], 'The plan')
  // A read copy of another project's database: a database that follows, and a Data API
  const copyOf = plan.copyOf === undefined || plan.copyOf === null ? null : assertRef(plan.copyOf)
  if (!Array.isArray(plan.containers) || plan.containers.length === 0)
    throw new PlanError('The plan has no containers')
  const seen = new Set()
  const containers = plan.containers.map((container) => {
    if (seen.has(container?.role)) throw new PlanError('Unknown or repeated service')
    seen.add(container?.role)
    return acceptContainer(container, { ref, copyOf, allowedImages, network })
  })
  if (!seen.has('db')) throw new PlanError('The plan has no database')
  containers.sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role))
  let initFiles
  if (plan.initFiles !== undefined && plan.initFiles !== null) {
    if (typeof plan.initFiles !== 'string' || !/^[A-Za-z0-9+/=]*$/.test(plan.initFiles))
      throw new PlanError('The start scripts are not valid')
    initFiles = Buffer.from(plan.initFiles, 'base64')
  }
  return { ref, copyOf, containers, initFiles }
}

/** One regular file as a tar archive. */
export function tarOf(name, content, mode = 0o644) {
  const data = Buffer.from(content)
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0' + '00', 257, 8, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([header, data, padding, Buffer.alloc(1024)])
}

/** The refs of the projects on this server, from Docker's container names. */
export function refsFromNames(names) {
  const refs = new Set()
  for (const name of names) {
    const match = /^\/?socket-([a-z][a-z0-9]{3,39})-db$/.exec(String(name))
    if (match) refs.add(match[1])
  }
  return [...refs].sort()
}

export function maxProjects(value) {
  const text = String(value ?? '').trim()
  return /^\d{1,4}$/.test(text) ? Number(text) : DEFAULT_MAX_PROJECTS
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function putArchive(socketPath, container, path, tar) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        method: 'PUT',
        path: `/containers/${container}/archive?path=${encodeURIComponent(path)}`,
        headers: { 'Content-Type': 'application/x-tar', 'Content-Length': tar.length },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          if (response.statusCode < 300) return resolve()
          reject(new PlanError(`Docker refused the files: ${Buffer.concat(chunks).toString('utf8').slice(0, 200)}`, 502))
        })
      }
    )
    request.on('error', reject)
    request.end(tar)
  })
}

/**
 * Whether this agent made a project. A Socket server on the same machine has projects too, and
 * looks after their networks itself: they are on the network of its stack, or on networks of
 * their own. Of those it always makes three, and an agent only the main one. A project for which
 * that server has a stand-in runs on a joined server, whatever networks the stand-in has.
 * @param {string} ref
 * @param {object[]} containers  `docker inspect` of the project's containers
 * @param {{networks: object[], standIn: boolean}} beside  Docker's networks, and whether there is a stand-in
 */
export function madeHere(ref, containers, { networks, standIn }) {
  const on = containers.flatMap((info) => Object.keys(info?.NetworkSettings?.Networks ?? {}))
  if (!on.includes(PROJECT_NETWORK) && !on.includes(projectNetworks(ref).main)) return false
  return standIn || !networks.map(readNetwork).some((found) => found?.ref === ref && found.kind !== 'main')
}

/**
 * @param {object} deps
 * @param {Function} deps.docker           provisioner/docker.mjs `docker`
 * @param {Function} deps.dockerRaw
 * @param {Function} deps.inspectContainer
 * @param {string} deps.self               this agent's container name or id
 */
export function createProjects({
  docker,
  dockerRaw,
  inspectContainer,
  self,
  limit = maxProjects(process.env.SOCKET_MAX_PROJECTS),
  allowedImages = (process.env.SOCKET_NODE_IMAGES || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
  socketPath = process.env.DOCKER_SOCKET || '/var/run/docker.sock',
  separate = ownNetworks(process.env.SOCKET_PROJECT_NETWORKS),
  pool = addressPool(process.env.SOCKET_PROJECT_ADDRESSES),
  log = () => {},
}) {
  const images = allowedImages.length ? allowedImages : DEFAULT_IMAGES
  /** @type {Map<string, {state: 'running' | 'done' | 'failed', step: string, error?: string}>} */
  const jobs = new Map()
  const ready = new Set()

  async function createNetwork(ref) {
    if (!separate) {
      await docker('POST', '/networks/create', {
        Name: PROJECT_NETWORK,
        Driver: 'bridge',
        Labels: { 'socket.network': 'projects' },
      })
      return
    }
    const { data } = await docker('GET', '/networks')
    let reason = `There are no addresses left in ${pool}. Give another range in SOCKET_PROJECT_ADDRESSES.`
    for (const subnet of freeSubnets(pool, subnetsOf(data), 20)) {
      try {
        await docker('POST', '/networks/create', networkBody(ref, 'main', subnet))
        return
      } catch (error) {
        if (!/overlap|conflict|in use/i.test(error.message)) throw error
        reason = error.message
      }
    }
    throw new Error(`The project could not get a network of its own on this server: ${reason}`)
  }

  /** The project's network exists and this agent is on it, so that it can reach the services. */
  async function ensureNetwork(ref) {
    const network = networkFor(ref, separate)
    if (ready.has(network)) return network
    const found = await docker('GET', `/networks/${network}`, undefined, { allow: [404] })
    if (found.status === 404) await createNetwork(ref)
    const me = await inspectContainer(self)
    if (me && !me.NetworkSettings?.Networks?.[network]) {
      await docker('POST', `/networks/${network}/connect`, {
        Container: me.Id,
        // The name read copies on this server ask for their data
        EndpointConfig: { Aliases: [FEED_HOST] },
      }, { allow: [403, 409] })
    }
    ready.add(network)
    return network
  }

  /** Brings a project that shares a network onto its own, or back, while it runs. */
  async function moveNetwork(ref) {
    const network = networkFor(ref, separate)
    const ours = [PROJECT_NETWORK, projectNetworks(ref).main]
    const found = []
    for (const role of ORDER) {
      const info = await inspectContainer(containerName(ref, role))
      if (info) found.push([containerName(ref, role), info])
    }
    const { data: networks } = await docker('GET', '/networks')
    const standIn = Boolean(await inspectContainer(`socket-${ref}-relay`))
    if (!madeHere(ref, found.map(([, info]) => info), { networks: networks ?? [], standIn })) return
    for (const [name, info] of found) {
      const others = Object.keys(info.NetworkSettings?.Networks ?? {}).filter((other) => ours.includes(other) && other !== network)
      if (!others.length && info.NetworkSettings.Networks[network]) continue
      await ensureNetwork(ref)
      if (!info.NetworkSettings.Networks[network]) {
        await docker('POST', `/networks/${network}/connect`, {
          Container: info.Id,
          EndpointConfig: { Aliases: [name] },
        }, { allow: [403, 409] })
      }
      for (const other of others) {
        await docker('POST', `/networks/${other}/disconnect`, { Container: info.Id, Force: true }, { allow: [403, 404] })
      }
    }
  }

  async function removeNetwork(ref) {
    const name = projectNetworks(ref).main
    ready.delete(name)
    const found = await docker('GET', `/networks/${name}`, undefined, { allow: [404] })
    if (found.status === 404 || !readNetwork(found.data)) return
    await docker('POST', `/networks/${name}/disconnect`, { Container: self, Force: true }, { allow: [403, 404] })
    await docker('DELETE', `/networks/${name}`, undefined, { allow: [403, 404] })
  }

  /** At the start of the agent, and every minute where projects have networks of their own. */
  async function moveAll() {
    for (const ref of await existingRefs()) {
      if (jobs.get(ref)?.state === 'running') continue
      await moveNetwork(ref).catch((error) => log(`project ${ref} stays on its network: ${error.message}`))
    }
  }

  async function existingRefs() {
    const filters = encodeURIComponent(JSON.stringify({ name: ['^/socket-'] }))
    const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
    return refsFromNames((data ?? []).flatMap((container) => container.Names ?? []))
  }

  async function volumeExists(name) {
    const { status } = await docker('GET', `/volumes/${name}`, undefined, { allow: [404] })
    return status === 200
  }

  async function projectVolumes(ref) {
    const filters = encodeURIComponent(JSON.stringify({ label: [`socket.project=${ref}`] }))
    const { data } = await docker('GET', `/volumes?filters=${filters}`)
    return (data?.Volumes ?? []).map((volume) => volume.Name).filter((name) => name.startsWith(`socket-${ref}-`))
  }

  async function waitHealthy(name, seconds) {
    const deadline = Date.now() + seconds * 1000
    for (;;) {
      const info = await inspectContainer(name)
      if (!info) throw new Error(`${name} disappeared while starting`)
      const health = info.State.Health?.Status
      if (info.State.Running && (health === 'healthy' || health === undefined)) return
      if (info.State.Status === 'exited' || info.State.Status === 'dead')
        throw new Error(`${name} stopped while starting (exit code ${info.State.ExitCode})`)
      if (Date.now() > deadline) throw new Error(`${name} was not ready after ${seconds} seconds`)
      await sleep(2000)
    }
  }

  async function pull(image) {
    const present = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, { allow: [404] })
    if (present.status === 200) return
    // "repo@sha256:..." (with or without a tag in front) is pulled by its digest,
    // "repo:tag" by its tag
    const digestAt = image.indexOf('@')
    let query
    if (digestAt > 0) {
      const repo = image.slice(0, digestAt).replace(/:[^/:]+$/, '')
      query = `fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(image.slice(digestAt + 1))}`
    } else {
      const at = image.lastIndexOf(':')
      const tagged = at > image.lastIndexOf('/')
      query = `fromImage=${encodeURIComponent(tagged ? image.slice(0, at) : image)}&tag=${encodeURIComponent(tagged ? image.slice(at + 1) : 'latest')}`
    }
    const { status, body } = await dockerRaw('POST', `/images/create?${query}`)
    const text = body.toString('utf8')
    const failed = /"error(?:Detail)?":/.test(text)
    if (status >= 300 || failed) {
      throw new Error(`The image ${image} could not be downloaded on this server. It needs a way out to the image registry.`)
    }
  }

  async function removeContainers(ref) {
    for (const role of [...ORDER].reverse()) {
      await docker('DELETE', `/containers/${containerName(ref, role)}?force=true`, undefined, { allow: [404] })
    }
  }

  async function create(accepted) {
    const { ref, copyOf, containers, initFiles } = accepted
    const job = { state: 'running', step: 'Preparing' }
    jobs.set(ref, job)
    const createdVolumes = []
    try {
      await ensureNetwork(ref)
      for (const image of new Set(containers.map((container) => container.body.Image))) {
        job.step = `Downloading ${image}`
        await pull(image)
      }
      for (const volume of new Set(containers.flatMap((container) => container.volumes))) {
        if (await volumeExists(volume)) continue
        await docker('POST', '/volumes/create', { Name: volume, Labels: { 'socket.project': ref } })
        createdVolumes.push(volume)
      }
      for (const { role, name, body } of containers) {
        job.step = `Starting ${role}`
        await docker('POST', `/containers/create?name=${name}`, body)
        if (role === 'db' && initFiles?.length) {
          await putArchive(socketPath, name, '/docker-entrypoint-initdb.d', initFiles)
        }
        await docker('POST', `/containers/${name}/start`)
        // A read copy fetches the whole database first, which takes as long as it takes. Its
        // state is read from the databases themselves, and a failed try starts over by itself.
        if (!copyOf) await waitHealthy(name, role === 'db' ? 300 : 150)
      }
      job.state = 'done'
      job.step = 'Ready'
      log(`project ${ref} is running`)
    } catch (error) {
      job.state = 'failed'
      job.error = error.message
      log(`project ${ref} could not be started: ${error.message}`)
      // Volumes that existed before this attempt hold data and stay
      await removeContainers(ref).catch(() => {})
      await removeNetwork(ref).catch(() => {})
      for (const volume of createdVolumes) {
        await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404, 409] }).catch(() => {})
      }
    }
  }

  async function status(ref) {
    const containers = {}
    const places = []
    let copyOf = null
    let image = null
    for (const role of ORDER) {
      const info = await inspectContainer(containerName(ref, role))
      if (role === 'db' && info) {
        copyOf = info.Config?.Labels?.[COPY_LABEL] ?? null
        image = info.Config?.Image ?? null
      }
      if (copyOf && !COPY_ROLES.includes(role)) continue
      if (info) places.push({ name: containerName(ref, role), networks: Object.keys(info.NetworkSettings?.Networks ?? {}) })
      containers[role] = info
        ? {
            state: info.State.Status,
            health: info.State.Health?.Status ?? null,
            image: info.Config?.Image ?? null,
            memoryLimit: info.HostConfig.Memory || 0,
          }
        : null
    }
    return {
      ref,
      copyOf,
      image,
      containers,
      // Whether all of it is on a network of its own, see provisioner/networks.mjs
      networks: standing(ref, places).state,
      volumes: await projectVolumes(ref),
      job: jobs.get(ref) ?? null,
      ...(copyOf ? { lastLine: await lastLine(containerName(ref, 'db')) } : {}),
    }
  }

  /** The last thing a container said: why a read copy cannot start is only there. */
  async function lastLine(name) {
    const { status, body } = await dockerRaw('GET', `/containers/${name}/logs?stdout=true&stderr=true&tail=3`)
    if (status >= 300) return null
    return demux(body).trim().split('\n').at(-1)?.slice(0, 300) || null
  }

  async function rolesOf(ref) {
    const info = await inspectContainer(containerName(ref, 'db'))
    return info?.Config?.Labels?.[COPY_LABEL] ? COPY_ROLES : ORDER
  }

  /**
   * The keys a project's containers run with, for the main server when its own record of them
   * cannot be read. It made and sent them, so this tells it nothing it was not to know.
   */
  async function secrets(ref) {
    const read = async (role) => {
      const info = await inspectContainer(containerName(ref, role))
      return new Map(
        (info?.Config?.Env ?? []).map((line) => {
          const at = line.indexOf('=')
          return [line.slice(0, at), line.slice(at + 1)]
        })
      )
    }
    const [db, storage] = [await read('db'), await read('storage')]
    const found = {
      jwtSecret: storage.get('AUTH_JWT_SECRET') || storage.get('PGRST_JWT_SECRET'),
      anonKey: storage.get('ANON_KEY'),
      serviceKey: storage.get('SERVICE_KEY'),
      dbPassword: db.get('POSTGRES_PASSWORD'),
    }
    return { ref, secrets: Object.values(found).every(Boolean) ? found : null }
  }

  async function setRunning(ref, running) {
    if (running) await moveNetwork(ref)
    const roles = await rolesOf(ref)
    for (const role of running ? roles : [...roles].reverse()) {
      const name = containerName(ref, role)
      const answer = await docker('POST', `/containers/${name}/${running ? 'start' : 'stop'}`, undefined, {
        allow: [304, 404],
      })
      if (answer.status === 404) throw new PlanError(`Project ${ref} has no ${role} container`, 404)
      if (running && roles === ORDER) await waitHealthy(name, role === 'db' ? 300 : 150)
    }
  }

  async function remove(ref, withData) {
    await removeContainers(ref)
    await removeNetwork(ref)
    if (!withData) return
    for (const volume of await projectVolumes(ref)) {
      await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
    }
  }

  /**
   * Storage's saved settings. Its start command reads them from this file of its container,
   * which stays there when the container stops and starts. Unchanged settings are left alone.
   */
  async function saveStorageSettings(ref, content) {
    checkSettingsFiles({ storage: content })
    const name = containerName(ref, 'storage')
    const info = await inspectContainer(name)
    if (!info) throw new PlanError(`Project ${ref} has no storage container`, 404)
    if (!info.State.Running) throw new PlanError('This project is paused. Resume it first.', 409)
    const file = `${SETTINGS_FOLDER}/storage.env`
    if (!JSON.stringify(info.Config?.Entrypoint ?? []).includes(file)) {
      throw new PlanError('The Storage service of this project is too old to take settings.', 409)
    }
    const read = await dockerRaw('GET', `/containers/${name}/archive?path=${encodeURIComponent(file)}`)
    const before = read.status === 200 ? textInTar(read.body) : ''
    if (before === content) return { ref, changed: false }
    const write = (text) =>
      putArchive(socketPath, name, path.dirname(SETTINGS_FOLDER), tarOf(`${path.basename(SETTINGS_FOLDER)}/storage.env`, text))
    const restart = async () => {
      await docker('POST', `/containers/${name}/restart?t=10`)
      await waitHealthy(name, 90)
    }
    await write(content)
    try {
      await restart()
    } catch (error) {
      await write(before ?? '')
      await restart().catch(() => {})
      throw new PlanError(`Storage did not start with these settings and has the ones from before. ${error.message}`, 502)
    }
    return { ref, changed: true }
  }

  /**
   * The keys the Data API checks tokens with. It has no file to read them from, so its container
   * is made again with everything else as it was, and with the keys from before if that fails.
   */
  async function saveSigningKeys(ref, body) {
    const info = await inspectContainer(containerName(ref, 'rest'))
    if (!info) throw new PlanError(`Project ${ref} has no rest container`, 404)
    const secret = String(body?.jwtSecret ?? '')
    if (!body?.signing && secret.length < 16) throw new PlanError('The signing secret is missing')
    const patch = envDifference(info, dataApiEnv(checkSigning(body?.signing), secret))
    if (!Object.keys(patch).length) return { ref, changed: false }
    const name = containerName(ref, 'rest')
    const copyOf = info.Config?.Labels?.[COPY_LABEL]
    const replace = async (values) => {
      // Through the same check as a plan, so that nothing gets in here that could not there
      const body = containerWithEnv(info, values, networkFor(ref, separate))
      const accepted = acceptContainer({ role: 'rest', body }, { ref, copyOf, allowedImages: images, network: await ensureNetwork(ref) })
      await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
      await docker('POST', `/containers/create?name=${name}`, accepted.body)
      if (!info.State.Running) return
      await docker('POST', `/containers/${name}/start`)
      if (!copyOf) await waitHealthy(name, 90)
    }
    try {
      await replace(patch)
    } catch (error) {
      await replace({}).catch(() => {})
      throw new PlanError(`The Data API did not start with the new keys and has the ones from before. ${error.message}`, 502)
    }
    return { ref, changed: true }
  }

  /** `handle` answers [status, body] for the main server's project requests. */
  async function handle(method, path, body) {
    const url = new URL(path, 'http://agent')
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'projects') return [404, { error: 'Not found' }]

    if (parts.length === 1 && method === 'GET') return [200, { projects: await existingRefs(), limit }]
    if (parts.length === 1 && method === 'POST') {
      const accepted = acceptPlan(body, { allowedImages: images, separate })
      const { ref } = accepted
      if (jobs.get(ref)?.state === 'running') throw new PlanError(`Project ${ref} is already being created`, 409)
      if (await inspectContainer(containerName(ref, 'db')))
        throw new PlanError(`Project ${ref} already has a stack on this server`, 409)
      const existing = await existingRefs()
      const beingCreated = [...jobs].filter(([other, job]) => job.state === 'running' && !existing.includes(other)).length
      if (existing.length + beingCreated >= limit) {
        throw new PlanError(
          limit === 0
            ? 'This server takes no projects (SOCKET_MAX_PROJECTS=0 on its socket-node container).'
            : `This server is set to hold at most ${limit} projects and read copies and has ${existing.length + beingCreated}. Delete a project or a read copy there, or start its socket-node container with a higher SOCKET_MAX_PROJECTS.`,
          409
        )
      }
      void create(accepted)
      return [202, { ref, started: true }]
    }

    const ref = assertRef(parts[1])
    if (parts.length === 2 && method === 'GET') return [200, await status(ref)]
    if (parts.length === 2 && method === 'DELETE') {
      if (jobs.get(ref)?.state === 'running') throw new PlanError(`Project ${ref} is still being created`, 409)
      await remove(ref, url.searchParams.get('data') === 'delete')
      jobs.delete(ref)
      return [200, { ref, removed: true }]
    }
    if (parts.length === 3 && method === 'POST' && (parts[2] === 'start' || parts[2] === 'stop')) {
      await setRunning(ref, parts[2] === 'start')
      return [200, { ref, running: parts[2] === 'start' }]
    }
    if (parts.length === 3 && method === 'GET' && parts[2] === 'secrets') return [200, await secrets(ref)]
    if (parts.length === 3 && method === 'POST' && parts[2] === 'limits') {
      const changed = []
      for (const role of ORDER) {
        const name = containerName(ref, role)
        const info = await inspectContainer(name)
        if (!info?.State.Running) continue
        const update = limitUpdate(body, role === 'db')
        if (!needsLimits(info, update)) continue
        await docker('POST', `/containers/${name}/update`, update)
        changed.push(name)
      }
      return [200, { ref, changed }]
    }
    if (parts.length === 3 && method === 'POST' && parts[2] === 'reload') {
      // The Data API reads the tables of its database again. A copy's cannot be told by SQL.
      await docker('POST', `/containers/${containerName(ref, 'rest')}/kill?signal=SIGUSR1`)
      return [200, { ref, reloaded: true }]
    }
    if (parts.length === 3 && method === 'POST' && parts[2] === 'auth-config') {
      // The Auth service watches this folder and takes the settings up by itself
      if (typeof body?.content !== 'string' || body.content.length > 262144)
        throw new PlanError('The settings are missing or too large')
      await putArchive(
        socketPath,
        containerName(ref, 'auth'),
        `/etc/auth-config/projects/${ref}`,
        tarOf(AUTH_ENV_FILE, body.content)
      )
      return [200, { ref, saved: true }]
    }
    if (parts.length === 3 && method === 'POST' && parts[2] === 'signing') {
      return [200, await saveSigningKeys(ref, body)]
    }
    if (parts.length === 3 && method === 'POST' && parts[2] === 'storage-settings') {
      return [200, await saveStorageSettings(ref, body?.content)]
    }
    return [404, { error: 'Not found' }]
  }

  /** Where each service answers on the project network, kept for a few seconds. */
  const addresses = new Map()

  /**
   * The service's address on the project network, from Docker and not from a name lookup:
   * a name can also be answered by another network this agent happens to be on.
   */
  async function addressOf(name, network) {
    const known = addresses.get(name)
    if (known && Date.now() - known.at < 5000) return known.ip
    const info = await inspectContainer(name)
    const ip = info?.State?.Running ? info.NetworkSettings?.Networks?.[network]?.IPAddress : null
    if (!ip) {
      addresses.delete(name)
      throw Object.assign(new Error('That service is not running on the joined server'), { status: 502 })
    }
    addresses.set(name, { ip, at: Date.now() })
    return ip
  }

  /** Opens the connection a tunnel asks for: only to a service of a project on this server. */
  async function connect(target) {
    const { ref, host: name, port } = tunnelTarget(target)
    const host = await addressOf(name, await ensureNetwork(ref))
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port })
      const timer = setTimeout(() => socket.destroy(new Error('timed out')), 8000)
      socket.once('connect', () => {
        clearTimeout(timer)
        socket.setNoDelay(true)
        resolve(socket)
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        addresses.delete(name)
        reject(Object.assign(new Error(`That service does not answer on the joined server (${error.code || error.message})`), { status: 502 }))
      })
    })
  }

  return { handle, connect, moveAll, separate }
}
