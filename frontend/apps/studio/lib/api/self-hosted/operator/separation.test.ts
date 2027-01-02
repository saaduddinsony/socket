import { beforeEach, describe, expect, it, vi } from 'vitest'

const { callProvisioner, callCluster } = vi.hoisted(() => ({ callProvisioner: vi.fn(), callCluster: vi.fn() }))
vi.mock('../project-stack', () => ({ callProvisioner }))
vi.mock('../cluster', () => ({ callCluster }))

import { separationOf } from './separation'

const here = (ref: string) => ({ ref, server_id: null })

describe('whether a project is separate', () => {
  beforeEach(() => vi.resetAllMocks())

  it('says what Docker has, and no for the first project', async () => {
    callProvisioner.mockResolvedValue({ projects: { a: 'own', b: 'partly', c: 'shared' } })
    const answer = await separationOf(['a', 'b', 'c', 'default', 'gone'].map(here))
    expect(Object.fromEntries(answer)).toEqual({ a: true, b: false, c: false, default: false, gone: null })
    expect(callCluster).not.toHaveBeenCalled()
  })

  it('says nothing when Docker could not be asked', async () => {
    callProvisioner.mockRejectedValue(new Error('no answer'))
    expect((await separationOf([here('a')])).get('a')).toBeNull()
  })

  it('asks the joined server too, and needs both', async () => {
    callProvisioner.mockResolvedValue({ projects: { a: 'own', b: 'own', c: 'own', d: 'own', e: 'partly' } })
    callCluster.mockImplementation(async (_method: string, path: string) => {
      if (path.endsWith('/a')) return { networks: 'own' }
      if (path.endsWith('/b')) return { networks: 'partly' }
      // A server with an older version says nothing about networks
      if (path.endsWith('/c')) return {}
      throw new Error('offline')
    })
    const answer = await separationOf(['a', 'b', 'c', 'd', 'e'].map((ref) => ({ ref, server_id: 's1' })))
    expect(Object.fromEntries(answer)).toEqual({ a: true, b: false, c: null, d: null, e: false })
  })
})
