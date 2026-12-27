import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'
import handler from '@/pages/api/platform/projects/[ref]/services'

const getServices = vi.fn()
const setServices = vi.fn()
const updateStack = vi.fn()

vi.mock('@/lib/api/self-hosted/metadata', () => ({
  getSocketProjectServices: (...args: unknown[]) => getServices(...args),
  setSocketProjectServices: (...args: unknown[]) => setServices(...args),
  updateSocketProjectStack: (...args: unknown[]) => updateStack(...args),
  getProjectStack: async () => ({ kind: 'stack', ref: 'abcdefghij' }),
  isProjectStackPaused: () => false,
  resolveProjectRef: async (id: string) => id,
  ProjectRemovedError: class extends Error {},
}))

const call = async (method: string, body?: unknown) => {
  const { req, res } = createMocks({
    method: method as 'GET',
    url: '/api/platform/projects/abcdefghij/services',
    query: { ref: 'abcdefghij' },
    body: body as Record<string, unknown>,
  })
  await handler(req as any, res as any)
  return { status: res._getStatusCode(), body: res._getJSONData() }
}

describe('/api/platform/projects/[ref]/services', () => {
  beforeEach(() => {
    getServices.mockReset()
    setServices.mockReset()
    updateStack.mockReset()
  })

  it('lists the services of the project in the address', async () => {
    getServices.mockResolvedValue({ ref: 'abcdefghij', ownStack: true, services: [], job: null })
    const { status, body } = await call('GET')
    expect(status).toBe(200)
    expect(body.ref).toBe('abcdefghij')
    expect(getServices).toHaveBeenCalledWith('abcdefghij')
  })

  it('passes on the switches to change and answers that the change has started', async () => {
    setServices.mockResolvedValue({ ref: 'abcdefghij', ownStack: true, services: [], job: null })
    const { status } = await call('PATCH', { services: { ai: true } })
    expect(status).toBe(202)
    expect(setServices).toHaveBeenCalledWith('abcdefghij', { ai: true })
  })

  it('refuses a change without switches', async () => {
    for (const body of [undefined, {}, { services: ['ai'] }, { services: 'ai' }]) {
      const { status, body: answer } = await call('PATCH', body)
      expect(status).toBe(400)
      expect(answer.message).toContain('switches')
    }
    expect(setServices).not.toHaveBeenCalled()
  })

  it("answers with the helper's status and words, where Studio shows them", async () => {
    setServices.mockRejectedValue(new ProvisionerError(409, 'This project is paused.'))
    const { status, body } = await call('PATCH', { services: { ai: true } })
    expect(status).toBe(409)
    expect(body.message).toBe('This project is paused.')
    expect(body.error.message).toBe('This project is paused.')
  })

  it('takes no other method', async () => {
    for (const method of ['PUT', 'DELETE']) expect((await call(method)).status).toBe(405)
  })

  it('starts an update of the project to the server\'s versions only when asked to', async () => {
    updateStack.mockResolvedValue({ ref: 'abcdefghij', ownStack: true, services: [], job: null })
    expect((await call('POST', {})).status).toBe(400)
    expect(updateStack).not.toHaveBeenCalled()
    expect((await call('POST', { action: 'update' })).status).toBe(202)
    expect(updateStack).toHaveBeenCalledWith('abcdefghij')
  })

  it('passes on why an update was not started', async () => {
    updateStack.mockRejectedValue(new ProvisionerError(409, 'Nothing was changed, because the backup failed'))
    const { status, body } = await call('POST', { action: 'update' })
    expect(status).toBe(409)
    expect(body.message).toContain('Nothing was changed')
  })
})
