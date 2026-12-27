import { describe, expect, it, vi } from 'vitest'

import { containerHealth, listContainerHealth } from './container-health.mjs'

const info = (name, state = {}, extra = {}) => ({
  Name: `/${name}`,
  State: { Status: 'running', ExitCode: 0, StartedAt: '2026-12-27T00:00:00Z', ...state },
  RestartCount: 0,
  HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
  ...extra,
})

describe('container health', () => {
  it('reads state, health and restarts', () => {
    expect(
      containerHealth(
        info(
          'default-auth',
          { Health: { Status: 'unhealthy' }, OOMKilled: true },
          { RestartCount: 4 }
        )
      )
    ).toEqual({
      name: 'default-auth',
      project: 'default',
      service: 'auth',
      state: 'running',
      health: 'unhealthy',
      exitCode: 0,
      restartCount: 4,
      startedAt: '2026-12-27T00:00:00Z',
      runsOnce: false,
      outOfMemory: true,
    })
  })

  it('files a project container under its project and knows a one-time service', () => {
    const once = containerHealth(
      info(
        'socket-abcdefghijklmnopqrst-db',
        { Status: 'exited' },
        { HostConfig: { RestartPolicy: { Name: 'no' } } }
      )
    )
    expect(once).toMatchObject({ project: 'abcdefghijklmnopqrst', service: 'db', runsOnce: true })
    expect(once.health).toBeNull()
  })

  it("leaves out containers that are not Socket's", async () => {
    expect(containerHealth(info('traefik'))).toBeNull()
    const docker = vi.fn().mockResolvedValue({
      data: [
        { Id: 'a', Names: ['/traefik'] },
        { Id: 'b', Names: ['/default-db'] },
      ],
    })
    const inspectContainer = vi.fn().mockResolvedValue(info('default-db'))
    const list = await listContainerHealth({ docker, inspectContainer })
    expect(list.map((container) => container.name)).toEqual(['default-db'])
    expect(inspectContainer).toHaveBeenCalledTimes(1)
    expect(docker).toHaveBeenCalledWith('GET', '/containers/json?all=true')
  })
})
