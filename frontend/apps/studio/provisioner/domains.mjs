// Runs the container that answers for the projects' own domains (see domains-lib.mjs).

import crypto from 'node:crypto'

import { docker, DockerError, dockerRaw, execIn, inspectContainer } from './docker.mjs'
import {
  CADDY_IMAGE,
  caddyConfig,
  checkDomains,
  CONFIG_DIR,
  CONFIG_FILE,
  domainsContainer,
  flattenArguments,
  flattenYaml,
  hostsInRules,
  readTar,
  readTraefik,
  ROOTS_FILE,
  traefikLabels,
  writeTar,
} from './domains-lib.mjs'

const PREFIX = process.env.SOCKET_DEFAULT_PREFIX || 'default-'
const NAME = `${PREFIX}domains`
const VOLUME = `${PREFIX.replace(/-$/, '_')}domains-data`
const KONG = process.env.KONG_CONTAINER || `${PREFIX}kong`
/** Shapes of the container. Another one means that it has to be made again. */
const SHAPE = 'socket.domains.shape'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Another certificate authority than Let's Encrypt, for a company that runs its own
const acme = () => ({
  acmeCa: process.env.SOCKET_DOMAINS_ACME_CA || undefined,
  acmeEmail: process.env.SOCKET_DOMAINS_ACME_EMAIL || undefined,
  roots: process.env.SOCKET_DOMAINS_ACME_CA_ROOT
    ? Buffer.from(process.env.SOCKET_DOMAINS_ACME_CA_ROOT, 'base64').toString('utf8')
    : undefined,
})

const nameOf = (container) => String(container.Names?.[0] ?? '').replace(/^\//, '')
const isOwn = (container) => container.Labels?.['socket.role'] === 'domains'

/** The files at a path of a container, or none when there is no such path. */
async function filesOf(container, path) {
  const { status, body } = await dockerRaw(
    'GET',
    `/containers/${container}/archive?path=${encodeURIComponent(path)}`
  )
  return status === 200 ? [...readTar(body)] : []
}

async function traefikSettings(info) {
  const given = flattenArguments(
    [...(info.Config.Entrypoint ?? []), ...(info.Config.Cmd ?? [])],
    info.Config.Env ?? []
  )
  const paths = given.configfile
    ? [given.configfile]
    : ['/etc/traefik/traefik.yml', '/etc/traefik/traefik.yaml']
  for (const path of paths) {
    const [file] = await filesOf(info.Id, path)
    if (file) return { ...flattenYaml(file.body.toString('utf8')), ...given }
  }
  return given
}

/**
 * How this server can answer for a domain, and the names that other programs behind the
 * same proxy already answer for.
 */
export async function detectServer() {
  const { data: containers } = await docker('GET', '/containers/json')
  const others = containers.filter((container) => !isOwn(container))
  const holds = (port) =>
    others.find((container) =>
      (container.Ports ?? []).some((entry) => entry.PublicPort === port && entry.Type === 'tcp')
    )

  // A name that another container asked its proxy for belongs to that container
  const taken = new Map()
  for (const container of others) {
    for (const [label, value] of Object.entries(container.Labels ?? {})) {
      const names = /^traefik\./.test(label)
        ? hostsInRules(value)
        : /^caddy(_\d+)?$/.test(label)
          ? value.toLowerCase().split(/[\s,]+/).map((name) => name.replace(/^https?:\/\//, ''))
          : []
      for (const name of names) if (name) taken.set(name, nameOf(container))
    }
  }

  const proxy = holds(443)
  if (!proxy) {
    const http = holds(80)
    if (!http) return { mode: 'caddy', taken }
    return {
      mode: 'manual',
      reason: `${nameOf(http)} answers on port 80 of this server`,
      taken,
    }
  }

  const info = await inspectContainer(proxy.Id)
  const looksLikeTraefik =
    /traefik/i.test(info.Config.Image) ||
    /traefik/i.test([info.Path, ...(info.Args ?? [])].join(' '))
  if (!looksLikeTraefik) {
    return {
      mode: 'manual',
      reason: `${nameOf(proxy)} answers on port 443 of this server`,
      taken,
    }
  }

  const settings = await traefikSettings(info)
  // Dokploy writes the domains of its apps into files, and only there
  const folder = settings['providers.file.directory'] || settings['providers.file.filename']
  if (folder) {
    for (const { name, body } of await filesOf(info.Id, folder)) {
      if (!/\.(ya?ml|toml)$/.test(name)) continue
      for (const host of hostsInRules(body.toString('utf8'))) {
        if (!taken.has(host)) taken.set(host, name.split('/').at(-1).replace(/\.\w+$/, ''))
      }
    }
  }
  const traefik = readTraefik(settings, Object.keys(info.NetworkSettings?.Networks ?? {}))
  return traefik.problem
    ? { mode: 'manual', reason: traefik.problem, taken }
    : { mode: 'traefik', traefik, proxy: nameOf(proxy), taken }
}

async function socketNetwork() {
  const [kong, database] = await Promise.all([
    inspectContainer(KONG),
    inspectContainer(`${PREFIX}db`),
  ])
  const ofGateway = kong?.NetworkSettings?.Networks ?? {}
  const ofDatabase = database?.NetworkSettings?.Networks ?? {}
  // The gateway is on several networks. This is the one of the stack itself, which the
  // database is on too: from there the domains leave for the certificate authority.
  const name = Object.keys(ofGateway).find(
    (network) =>
      (ofGateway[network].Aliases ?? []).includes('kong') &&
      (ofDatabase[network]?.Aliases ?? []).includes('db')
  )
  if (!name) throw new DockerError(503, 'The network of the gateway was not found')
  return name
}

async function pullImage() {
  const { status } = await docker('GET', `/images/${CADDY_IMAGE}/json`, undefined, { allow: [404] })
  if (status === 200) return
  const [image, tag] = CADDY_IMAGE.split(':')
  // The answer ends when the image is there. A failure is a line in it, not a status.
  const { status: pulled, body } = await dockerRaw(
    'POST',
    `/images/create?fromImage=${image}&tag=${tag}`
  )
  const failure = /"error":"([^"]+)"/.exec(body.toString('utf8'))
  if (pulled >= 400 || failure) {
    throw new DockerError(
      502,
      `The program that answers for domains could not be downloaded: ${failure?.[1] ?? pulled}`
    )
  }
}

const remove = (name) =>
  docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })

const putConfig = (name, files) =>
  docker('PUT', `/containers/${name}/archive?path=${encodeURIComponent(CONFIG_DIR)}`, writeTar(files))

async function isAnswering(name) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const info = await inspectContainer(name)
    if (!info?.State.Running || info.State.Restarting) return false
    const { exitCode } = await execIn(name, [
      'wget',
      '-qO',
      '/dev/null',
      'http://localhost:2019/config/',
    ]).catch(() => ({ exitCode: 1 }))
    if (exitCode === 0) return true
    await sleep(500)
  }
  return false
}

async function start({ name, mode, network, labels, traefikNetwork, files }) {
  await remove(name)
  await docker(
    'POST',
    `/containers/create?name=${name}`,
    domainsContainer({ mode, network, labels, volume: VOLUME })
  )
  try {
    await putConfig(name, files)
    if (traefikNetwork && traefikNetwork !== network) {
      await docker('POST', `/networks/${encodeURIComponent(traefikNetwork)}/connect`, {
        Container: name,
      })
    }
    await docker('POST', `/containers/${name}/start`)
    if (!(await isAnswering(name))) {
      const { body } = await dockerRaw('GET', `/containers/${name}/logs?stdout=1&stderr=1&tail=3`)
      throw new DockerError(
        502,
        `The program that answers for domains did not start: ${body.toString('utf8').replace(/[^\x20-\x7e]+/g, ' ').slice(-300)}`
      )
    }
  } catch (error) {
    await remove(name).catch(() => {})
    throw error
  }
}

let applied = null

async function apply(domains) {
  const server = await detectServer()
  const hosts = domains.map((domain) => domain.host)
  const conflicts = hosts
    .filter((host) => server.taken.has(host))
    .map((host) => ({ host, by: server.taken.get(host) }))
  const served = domains.filter((domain) => !server.taken.has(domain.host))
  const answer = {
    mode: server.mode,
    reason: server.reason ?? null,
    conflicts,
    served: server.mode === 'manual' ? [] : served.map((domain) => domain.host),
    // Where Studio can look for the domains when the way over the internet and back is
    // closed, as it is in some data centres
    reachableAt: server.mode === 'caddy' ? NAME : server.mode === 'traefik' ? server.proxy : null,
  }

  if (server.mode === 'manual' || served.length === 0) {
    // The certificates stay in their volume, for when a domain comes back
    if (await inspectContainer(NAME)) await remove(NAME)
    applied = null
    return answer
  }

  const network = await socketNetwork()
  const { roots, ...issuer } = acme()
  const config = caddyConfig(served, {
    mode: server.mode,
    ...issuer,
    acmeRoots: !!roots,
  })
  const files = {
    [CONFIG_FILE]: JSON.stringify(config, null, 2),
    ...(roots && { [ROOTS_FILE]: roots }),
  }
  const labels =
    server.mode === 'traefik'
      ? traefikLabels(
          served.map((domain) => domain.host),
          server.traefik
        )
      : {}
  const digest = (value) =>
    crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
  const shape = digest([
    server.mode,
    server.traefik?.network,
    labels,
    domainsContainer({ mode: server.mode, network, volume: VOLUME }),
  ])
  const current = await inspectContainer(NAME)
  const contents = digest(files)

  if (current?.State.Running && current.Config.Labels?.[SHAPE] === shape) {
    if (applied === `${current.Id}:${contents}`) return answer
    await putConfig(NAME, files)
    const { exitCode, output } = await execIn(NAME, [
      'caddy',
      'reload',
      '--config',
      `${CONFIG_DIR}/${CONFIG_FILE}`,
    ])
    if (exitCode !== 0) {
      throw new DockerError(502, `The domains could not be applied: ${output.trim().slice(-300)}`)
    }
    applied = `${current.Id}:${contents}`
    return answer
  }

  await pullImage()
  const container = {
    mode: server.mode,
    network,
    labels: { ...labels, [SHAPE]: shape },
    traefikNetwork: server.traefik?.network,
    files,
  }
  if (server.mode === 'traefik' && current?.State.Running) {
    // The new one answers before the old one goes, so no domain is away in between
    const next = `${NAME}-next`
    await start({ ...container, name: next })
    await sleep(3000)
    await remove(NAME)
    await docker('POST', `/containers/${next}/rename?name=${NAME}`)
  } else {
    // Both would need the same ports of the server
    await remove(NAME)
    try {
      await start({ ...container, name: NAME })
    } catch (error) {
      if (!/address already in use|port is already allocated/i.test(error.message)) throw error
      return {
        ...answer,
        mode: 'manual',
        reason: 'A program outside Docker answers on port 80 or 443 of this server',
        served: [],
        reachableAt: null,
      }
    }
  }
  applied = `${(await inspectContainer(NAME)).Id}:${contents}`
  return answer
}

let queue = Promise.resolve()

/** Makes the server answer for exactly these domains. Calls wait for each other. */
export function applyDomains(input) {
  const domains = checkDomains(input)
  const result = queue.then(() => apply(domains))
  queue = result.catch(() => {})
  return result
}

/** How domains would work here, without changing anything. */
export async function describeServer() {
  const { mode, reason } = await detectServer()
  return { mode, reason: reason ?? null }
}
