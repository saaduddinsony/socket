import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProjectStack } from '../project-stack'
import { functionsStatus } from './runner'

vi.mock('./store', () => ({}))
vi.mock('../metadata', () => ({}))

const stack = (values: Partial<ProjectStack> = {}) =>
  ({
    ref: 'acmeshop',
    kind: 'stack',
    apiUrl: 'http://kong:8000/projects/acmeshop',
    publicUrl: 'https://api.example.com/projects/acmeshop',
    anonKey: 'anon',
    services: { functions: true },
    serverId: null,
    ...values,
  }) as ProjectStack

const answers = (status: number, body: unknown) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => vi.unstubAllGlobals())

describe('whether a project can run functions', () => {
  it('says that they are switched off without asking the gateway', async () => {
    const fetch = answers(200, {})
    expect((await functionsStatus(stack({ services: {} }))).reason).toBe('switched_off')
    expect((await functionsStatus(stack({ services: {}, serverId: 'abc' }))).reason).toBe(
      'joined_server'
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('is running once the service of this very project answers', async () => {
    answers(200, { status: 'ok', project: 'acmeshop', loaded: true })
    expect(await functionsStatus(stack())).toMatchObject({
      running: true,
      loaded: true,
      url: 'https://api.example.com/projects/acmeshop/functions/v1',
    })
    answers(200, { status: 'ok', project: 'default', loaded: true })
    expect(await functionsStatus(stack())).toMatchObject({
      running: false,
      reason: 'other_project',
    })
  })

  it('tells a service that is starting from one that has no address', async () => {
    answers(503, {})
    expect((await functionsStatus(stack())).reason).toBe('not_running')
    answers(401, {})
    expect((await functionsStatus(stack())).reason).toBe('not_installed')
  })

  it('never asks the first project for a switch', async () => {
    answers(200, { status: 'ok', project: 'default', loaded: false })
    const status = await functionsStatus(stack({ ref: 'default', kind: 'default', services: {} }))
    expect(status.running).toBe(true)
  })
})
