// A network of its own for each project, so that what runs in one project cannot reach the
// database or the services of another. Everything here is a pure function but reconnectNetworks
// at the end, which is for containers of every project.
//
// Only Socket's own services that have work in every project are on all of them: the gateway,
// Studio, the table service, Realtime and the link to joined servers. They have the names there that they
// have on the stack's own network.

import { projectResource } from './spec.mjs'

/** The label that says what a network is for. Only networks with it are ever changed or removed. */
export const NETWORK_LABEL = 'socket.network'

/**
 * Whether new projects get networks of their own, and the ones that are there move to them.
 * A server that says nothing stays as it is.
 */
export const ownNetworks = (value) => /^own$/i.test(String(value ?? '').trim())

/**
 * The networks of a project.
 *   main       its database and everything that asks it
 *   functions  its functions service and the gateway. Code that people wrote runs there
 *   images     its image resizer and its Storage, without a way out
 */
export function projectNetworks(ref) {
  return {
    main: projectResource(ref, 'network'),
    functions: projectResource(ref, 'functions-net'),
    images: projectResource(ref, 'images-net'),
  }
}

/** Which of the default stack's services are on a network of a project, by the kind of network. */
export const GUESTS = { main: ['kong', 'studio', 'meta', 'realtime', 'cluster'], functions: ['kong'], images: [] }

export const POOL = '10.213.0.0/16'
/** 29 addresses: a project's own containers with every service, its poolers, its read copies and the guests */
const SIZE = 27

const toNumber = (address) => address.split('.').reduce((all, part) => all * 256 + Number(part), 0)
const toText = (number) => [24, 16, 8, 0].map((shift) => Math.floor(number / 2 ** shift) % 256).join('.')

/** The first and last address of "10.0.0.0/24", or null for anything that is not one */
export function range(subnet) {
  const match = /^((?:\d{1,3}\.){3}\d{1,3})\/(\d{1,2})$/.exec(String(subnet ?? '').trim())
  if (!match || Number(match[2]) > 32 || match[1].split('.').some((part) => Number(part) > 255)) return null
  const size = 2 ** (32 - Number(match[2]))
  const first = Math.floor(toNumber(match[1]) / size) * size
  return { first, last: first + size - 1 }
}

/** Where networks of projects take their addresses from. Anything that is no range gives the usual one. */
export function addressPool(value) {
  const text = String(value ?? '').trim()
  const found = range(text)
  return found && found.last - found.first + 1 >= 2 ** (32 - SIZE) ? text : POOL
}

/**
 * The next free pieces of the pool. Docker's own pools end after about 30 networks.
 * @param {string} pool
 * @param {string[]} taken  the subnets of every network that Docker has
 * @param {number} [count]
 */
export function freeSubnets(pool, taken, count = 1) {
  const all = range(pool)
  const used = taken.map(range).filter(Boolean)
  const step = 2 ** (32 - SIZE)
  const found = []
  for (let first = all.first; first + step - 1 <= all.last && found.length < count; first += step) {
    const clash = used.find((one) => one.first <= first + step - 1 && one.last >= first)
    if (!clash) found.push(`${toText(first)}/${SIZE}`)
  }
  return found
}

export const subnetsOf = (networks) =>
  (networks ?? []).flatMap((network) => (network?.IPAM?.Config ?? []).map((config) => config.Subnet))

/** What Docker is asked for. */
export function networkBody(ref, kind, subnet) {
  return {
    Name: projectNetworks(ref)[kind],
    Driver: 'bridge',
    Internal: kind === 'images',
    IPAM: { Config: [{ Subnet: subnet }] },
    Labels: { [NETWORK_LABEL]: `project-${kind}`, 'socket.project': ref },
  }
}

/** The project and the kind of a network that this file made, or null. */
export function readNetwork(network) {
  const kind = /^project-(main|functions|images)$/.exec(network?.Labels?.[NETWORK_LABEL] ?? '')?.[1]
  const ref = network?.Labels?.['socket.project']
  if (!kind || !ref) return null
  try {
    return projectNetworks(ref)[kind] === network.Name ? { ref, kind } : null
  } catch {
    return null
  }
}

/** The main network that a container of a project is on, when it is one of a project's own. */
export function ownMain(info) {
  return (
    Object.keys(info?.NetworkSettings?.Networks ?? {}).find((name) => /^socket-[a-z][a-z0-9]{3,39}-network$/.test(name)) ??
    null
  )
}

/**
 * The containers of each project, from Docker's list of those with the label `socket.project`.
 * A read copy belongs to the project that it follows. A backup, a restore and a move of a
 * database are no part of a project: some of them work for two at once.
 * @returns {Map<string, {name: string, networks: string[]}[]>}
 */
export function containersByProject(list) {
  const projects = new Map()
  const there = new Set()
  for (const { Names, Labels = {}, NetworkSettings } of list ?? []) {
    const ref = Labels['socket.copy-of'] ?? Labels['socket.project']
    if (!ref || ref === 'default' || 'socket.backup-job' in Labels) continue
    // With a database here, or with a stand-in for one on a joined server
    if (['db', 'relay'].includes(Labels['socket.role']) && !Labels['socket.copy-of']) there.add(ref)
    if (!projects.has(ref)) projects.set(ref, [])
    projects.get(ref).push({
      name: String(Names?.[0] ?? '').replace(/^\//, ''),
      networks: Object.keys(NetworkSettings?.Networks ?? {}),
    })
  }
  for (const ref of projects.keys()) if (!there.has(ref)) projects.delete(ref)
  return projects
}

/**
 * Where the containers of a project are, as Docker has them and whatever the setting says.
 *   own     every one is on the project's networks and on no other
 *   partly  some are, and something is still on another one
 *   shared  none is
 * @param {string} ref
 * @param {{name: string, networks: string[]}[]} containers
 * @returns {{state: 'own' | 'partly' | 'shared', elsewhere: {container: string, network: string}[]}}
 */
export function standing(ref, containers) {
  const own = Object.values(projectNetworks(ref))
  const elsewhere = containers.flatMap(({ name, networks }) =>
    networks.filter((network) => network !== 'none' && !own.includes(network)).map((network) => ({ container: name, network }))
  )
  const begun = containers.some(({ networks }) => networks.some((network) => own.includes(network)))
  return { state: !begun ? 'shared' : elsewhere.length ? 'partly' : 'own', elsewhere }
}

/** The names a container answers to on a network, without the ones that Docker makes from its id. */
export function namesOn(info, network) {
  const id = String(info?.Id ?? '').slice(0, 12)
  const own = String(info?.Name ?? '').replace(/^\//, '')
  const aliases = info?.NetworkSettings?.Networks?.[network]?.Aliases ?? []
  return [...new Set([own, ...aliases])].filter((name) => name && name !== id)
}

/**
 * What has to change so that every guest is on the networks it belongs to.
 * @param {object[]} networks  Docker's list of networks
 * @param {Record<string, object | null>} guests  `docker inspect` of the services, by name
 * @param {string} shared  the stack's own network
 * @returns {{network: string, container: string, aliases: string[]}[]}
 */
export function missingGuests(networks, guests, shared) {
  return (networks ?? []).flatMap((network) => {
    const found = readNetwork(network)
    if (!found) return []
    return GUESTS[found.kind]
      .map((name) => guests[name])
      .filter((info) => info && !info.NetworkSettings?.Networks?.[network.Name])
      .map((info) => ({
        network: network.Name,
        container: info.Name.replace(/^\//, ''),
        aliases: namesOn(info, shared),
      }))
  })
}

/**
 * How a running project leaves the networks that it shares. Each container is put on the new one
 * first and keeps its names, so nothing is stopped.
 * @param {string} ref
 * @param {object[]} containers  `docker inspect` of everything that belongs to the project
 * @param {{shared: string, functions: string | null, images: string}} from  the shared networks
 */
export function movePlan(ref, containers, from) {
  const to = projectNetworks(ref)
  const steps = []
  for (const info of containers) {
    const on = info.NetworkSettings?.Networks ?? {}
    const container = info.Name.replace(/^\//, '')
    for (const [old, next] of [
      [from.shared, to.main],
      [from.functions, to.functions],
      [from.images, to.images],
    ]) {
      if (old && on[old]) steps.push({ container, old, next, aliases: namesOn(info, old), joined: Boolean(on[next]) })
    }
  }
  return steps
}

/**
 * The rule that keeps containers from the addresses at which a cloud provider tells a server
 * about itself, its passwords included. Docker asks this chain before every other one and never
 * changes it. Docker itself has no setting for it, so a container without rights to anything but
 * the network runs the server's own iptables once.
 */
export const LINK_LOCAL = '169.254.0.0/16'
export function guardContainer(image) {
  const rule = `DOCKER-USER -d ${LINK_LOCAL} -j DROP`
  return {
    Image: image,
    User: 'root',
    Entrypoint: ['chroot', '/host', '/bin/sh', '-c'],
    Cmd: [
      `PATH=/usr/sbin:/usr/bin:/sbin:/bin; export XTABLES_LOCKFILE=/dev/null; iptables -w -C ${rule} 2>/dev/null || iptables -w -I ${rule}`,
    ],
    Healthcheck: { Test: ['NONE'] },
    Labels: { 'socket.guard': 'link-local' },
    HostConfig: {
      NetworkMode: 'host',
      Binds: ['/:/host:ro'],
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      CapAdd: ['NET_ADMIN', 'NET_RAW', 'SYS_CHROOT'],
      SecurityOpt: ['no-new-privileges:true'],
      RestartPolicy: { Name: 'no' },
    },
  }
}

/**
 * A container remembers its networks by id. When a network is removed and made again under the
 * same name, as `docker compose down` and `up` do, a container that was stopped at that time
 * still asks for the old id and can't start. Its files and volumes are as they were.
 *
 * @param {Record<string, {NetworkID?: string, Aliases?: string[] | null}> | undefined} networks
 *   what the container remembers, by name
 * @param {Record<string, string | undefined>} ids the networks there are now, by name
 * @returns {{network: string, aliases: string[]}[]} the ones to connect again
 */
export function networksToReconnect(networks, ids) {
  return Object.entries(networks ?? {})
    .filter(([name, { NetworkID }]) => NetworkID && ids[name] && ids[name] !== NetworkID)
    .map(([network, { Aliases }]) => ({ network, aliases: Aliases ?? [] }))
}

/**
 * Connects a stopped container to the networks that carry the names of the ones it had.
 * @param {(method: string, path: string, body?: object, options?: object) => Promise<any>} docker
 * @param {string} name
 * @param {any} info what the engine says about the container; nothing to do without it
 */
export async function reconnectNetworks(docker, name, info) {
  if (!info || info.State?.Running) return
  const networks = info.NetworkSettings?.Networks
  const ids = {}
  for (const network of Object.keys(networks ?? {})) {
    const { status, data } = await docker('GET', `/networks/${encodeURIComponent(network)}`, undefined, {
      allow: [404],
    })
    if (status !== 404) ids[network] = data?.Id
  }
  for (const { network, aliases } of networksToReconnect(networks, ids)) {
    const path = `/networks/${encodeURIComponent(network)}`
    await docker('POST', `${path}/disconnect`, { Container: name, Force: true })
    await docker('POST', `${path}/connect`, {
      Container: name,
      EndpointConfig: { Aliases: aliases },
    })
  }
}
