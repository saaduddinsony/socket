import { describe, expect, it, vi } from 'vitest'

import { networksToReconnect, reconnectNetworks } from './networks.mjs'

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
