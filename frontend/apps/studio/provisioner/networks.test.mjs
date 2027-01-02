import { describe, expect, it, vi } from 'vitest'

import {
  addressPool,
  containersByProject,
  freeSubnets,
  GUESTS,
  guardContainer,
  missingGuests,
  movePlan,
  namesOn,
  networkBody,
  networksToReconnect,
  ownMain,
  ownNetworks,
  POOL,
  projectNetworks,
  readNetwork,
  reconnectNetworks,
  standing,
} from './networks.mjs'

const container = (name, networks) => ({
  Id: 'a'.repeat(64),
  Name: `/${name}`,
  NetworkSettings: {
    Networks: Object.fromEntries(Object.entries(networks).map(([key, Aliases]) => [key, { Aliases }])),
  },
})
const network = (ref, kind) => ({ ...networkBody(ref, kind, '10.213.0.0/27'), Id: `${ref}-${kind}` })

describe('networks of projects', () => {
  it('leaves a server that says nothing as it is', () => {
    expect([undefined, '', 'shared', 'yes', 'own', ' OWN '].map(ownNetworks)).toEqual([false, false, false, false, true, true])
  })

  it('takes addresses that no other network has', () => {
    expect(freeSubnets('10.213.0.0/16', ['10.213.0.0/27', '10.213.0.64/26', '172.17.0.0/16'], 3)).toEqual([
      '10.213.0.32/27',
      '10.213.0.128/27',
      '10.213.0.160/27',
    ])
    expect(freeSubnets('10.0.0.0/26', ['10.0.0.0/8'], 1)).toEqual([])
    expect(freeSubnets('10.0.0.0/26', [], 9)).toHaveLength(2)
  })

  it('falls back to the usual range when the setting is none', () => {
    expect(['', 'x', '10.0.0.0', '10.0.0.0/30', '300.0.0.0/16'].map(addressPool)).toEqual(Array(5).fill(POOL))
    expect(addressPool('192.168.64.0/18')).toBe('192.168.64.0/18')
  })

  it('gives image resizers a network without a way out', () => {
    expect(network('alpha1', 'images').Internal).toBe(true)
    expect(network('alpha1', 'main').Internal).toBe(false)
  })

  it('touches only networks that it made', () => {
    expect(readNetwork(network('alpha1', 'main'))).toEqual({ ref: 'alpha1', kind: 'main' })
    expect(readNetwork({ Name: 'socket-alpha1-network', Labels: {} })).toBeNull()
    expect(readNetwork({ ...network('alpha1', 'main'), Name: 'somebody-else' })).toBeNull()
    expect(readNetwork({ Name: 'x', Labels: { 'socket.network': 'project-main', 'socket.project': '../x' } })).toBeNull()
  })

  it('puts a service that was made again back under the names it has', () => {
    const networks = [network('alpha1', 'main'), network('alpha1', 'functions'), network('alpha1', 'images'), { Name: 'bridge' }]
    const guests = {
      kong: container('default-kong', { 'default-network': ['default-kong', 'kong', 'a'.repeat(12)] }),
      studio: container('default-studio', { 'default-network': ['studio'], 'socket-alpha1-network': ['studio'] }),
      cluster: null,
    }
    expect(missingGuests(networks, guests, 'default-network')).toEqual([
      { network: 'socket-alpha1-network', container: 'default-kong', aliases: ['default-kong', 'kong'] },
      { network: 'socket-alpha1-functions-net', container: 'default-kong', aliases: ['default-kong', 'kong'] },
    ])
  })

  it('never lets the default database or its services that ask for no key near a project', () => {
    const all = Object.values(GUESTS).flat()
    for (const name of ['db', 'auth', 'rest', 'redis', 'imgproxy', 'provisioner', 'logs', 'project-api']) expect(all).not.toContain(name)
    expect(GUESTS.functions).toEqual(['kong'])
  })

  it('moves every container of a project off every network that it shares', () => {
    const from = { shared: 'default-network', functions: 'default-functions-network', images: 'default-project-images' }
    const own = projectNetworks('alpha1')
    const plan = movePlan(
      'alpha1',
      [
        container('socket-alpha1-db', { 'default-network': ['socket-alpha1-db'] }),
        container('socket-alpha1-storage', { 'default-network': ['socket-alpha1-storage'], 'default-project-images': ['socket-alpha1-storage'] }),
        container('socket-alpha1-functions', { 'default-functions-network': ['socket-alpha1-functions'] }),
        container('socket-alpha1-rest', { [own.main]: [] }),
      ],
      from
    )
    expect(plan.map(({ container: name, old, next }) => [name, old, next])).toEqual([
      ['socket-alpha1-db', 'default-network', own.main],
      ['socket-alpha1-storage', 'default-network', own.main],
      ['socket-alpha1-storage', 'default-project-images', own.images],
      ['socket-alpha1-functions', 'default-functions-network', own.functions],
    ])
    // The stand-in of a project on a joined server answers to the names of its containers
    const relay = container('socket-alpha1-relay', { 'default-network': ['socket-alpha1-db', 'socket-alpha1-rest'] })
    expect(namesOn(relay, 'default-network')).toEqual(['socket-alpha1-relay', 'socket-alpha1-db', 'socket-alpha1-rest'])
  })

  it('knows which network of its own a container is on', () => {
    expect(ownMain(container('x', { 'socket-alpha1-images-net': [], 'socket-alpha1-network': [] }))).toBe('socket-alpha1-network')
    expect(ownMain(container('x', { 'default-network': [] }))).toBeNull()
  })

  const listed = (name, networks, labels = {}) => ({
    Names: [`/${name}`],
    Labels: { 'socket.project': 'alpha1', 'socket.role': name.split('-').at(-1), ...labels },
    NetworkSettings: { Networks: Object.fromEntries(networks.map((network) => [network, {}])) },
  })
  const at = (list, ref = 'alpha1') => standing(ref, containersByProject(list).get(ref) ?? [])

  it('counts a project as separate only when all of it is on its own networks', () => {
    const own = projectNetworks('alpha1')
    const db = listed('socket-alpha1-db', [own.main])
    const storage = listed('socket-alpha1-storage', [own.main, own.images])
    expect(at([db, storage, listed('socket-alpha1-runner', ['none'])])).toEqual({ state: 'own', elsewhere: [] })
    // On both: it is reached from its own network and from the shared one
    expect(at([listed('socket-alpha1-db', ['default-network', own.main]), storage])).toEqual({
      state: 'partly',
      elsewhere: [{ container: 'socket-alpha1-db', network: 'default-network' }],
    })
    // Every one on both
    expect(at([listed('socket-alpha1-db', ['default-network', own.main])]).state).toBe('partly')
    // One that was made again on the shared network, and one on the shared network for images
    expect(at([db, listed('socket-alpha1-rest', ['default-network'])]).state).toBe('partly')
    expect(at([db, listed('socket-alpha1-storage', [own.main, 'default-project-images'])]).state).toBe('partly')
    // A network that somebody else gave it, and one of another project
    expect(at([listed('socket-alpha1-db', [own.main, 'my-app'])]).state).toBe('partly')
    expect(at([listed('socket-alpha1-db', [own.main, projectNetworks('beta22').main])]).state).toBe('partly')
    expect(at([listed('socket-alpha1-db', ['default-network'])]).state).toBe('shared')
  })

  it('looks at read copies with the project that they follow, and leaves jobs and the first project out', () => {
    const own = projectNetworks('alpha1')
    const db = listed('socket-alpha1-db', [own.main])
    const copy = listed('socket-copy1-db', ['default-network'], { 'socket.project': 'copy1', 'socket.copy-of': 'alpha1' })
    const backup = listed('socket-backup', ['default-network'], { 'socket.backup-job': 'x' })
    const first = listed('default-db', ['default-network'], { 'socket.project': 'default' })
    const left = listed('socket-beta22-pooler', ['default-network'], { 'socket.project': 'beta22' })
    expect([...containersByProject([db, copy, backup, first, left]).keys()]).toEqual(['alpha1'])
    expect(at([db, copy, backup]).elsewhere).toEqual([{ container: 'socket-copy1-db', network: 'default-network' }])
    expect(at([db, backup]).state).toBe('own')
  })

  it('leaves a shared network also where a container is on its own one already', () => {
    const own = projectNetworks('alpha1')
    const from = { shared: 'default-network', functions: null, images: 'default-project-images' }
    const both = container('socket-alpha1-db', { 'default-network': ['socket-alpha1-db'], [own.main]: ['socket-alpha1-db'] })
    expect(movePlan('alpha1', [both], from)).toEqual([
      { container: 'socket-alpha1-db', old: 'default-network', next: own.main, aliases: ['socket-alpha1-db'], joined: true },
    ])
  })

  it('asks the firewall with no more rights than that takes', () => {
    const { HostConfig } = guardContainer('image')
    expect(HostConfig.Privileged).toBeUndefined()
    expect(HostConfig.Binds).toEqual(['/:/host:ro'])
  })
})

const stopped = {
  State: { Running: false },
  NetworkSettings: {
    Networks: {
      'default-network': { NetworkID: 'old', Aliases: ['socket-abc-db'] },
      'same-network': { NetworkID: 'same', Aliases: null },
      'gone-network': { NetworkID: 'gone', Aliases: null },
    },
  },
}
const engine = () =>
  vi.fn(async (method, path) => {
    if (method === 'POST') return { status: 200 }
    if (path === '/networks/default-network') return { status: 200, data: { Id: 'new' } }
    if (path === '/networks/same-network') return { status: 200, data: { Id: 'same' } }
    return { status: 404 }
  })

describe('networks of a stopped project', () => {
  it('names only a network that was made again', () => {
    expect(
      networksToReconnect(stopped.NetworkSettings.Networks, {
        'default-network': 'new',
        'same-network': 'same',
      })
    ).toEqual([{ network: 'default-network', aliases: ['socket-abc-db'] }])
    expect(networksToReconnect(undefined, {})).toEqual([])
  })

  it('connects it again under the names it had', async () => {
    const docker = engine()
    await reconnectNetworks(docker, 'socket-abc-db', stopped)
    expect(docker.mock.calls.filter(([method]) => method === 'POST')).toEqual([
      [
        'POST',
        '/networks/default-network/disconnect',
        { Container: 'socket-abc-db', Force: true },
      ],
      [
        'POST',
        '/networks/default-network/connect',
        { Container: 'socket-abc-db', EndpointConfig: { Aliases: ['socket-abc-db'] } },
      ],
    ])
  })

  it('leaves a running container, and one that is not there, alone', async () => {
    const docker = engine()
    await reconnectNetworks(docker, 'x', { ...stopped, State: { Running: true } })
    await reconnectNetworks(docker, 'x', null)
    expect(docker).not.toHaveBeenCalled()
  })
})
