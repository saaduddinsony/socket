import { describe, expect, it } from 'vitest'

import { statusFromHelper } from './metadata'

const running = { state: 'running', health: 'healthy' }
const all = (container: { state: string; health: string | null } | null) => ({
  db: container,
  auth: container,
  rest: container,
  storage: container,
})

describe('statusFromHelper', () => {
  it('follows the helper while a stack is being created', () => {
    const job = { state: 'running' as const, step: 'Starting db' }
    expect(statusFromHelper('COMING_UP', { containers: all(null), job })).toBe('COMING_UP')
  })

  it('reports a failed creation, also when the helper has forgotten it', () => {
    const job = { state: 'failed' as const, step: 'Starting db', error: 'no space left' }
    expect(statusFromHelper('COMING_UP', { containers: all(null), job })).toBe('INIT_FAILED')
    expect(statusFromHelper('COMING_UP', { containers: all(null), job: null })).toBe('INIT_FAILED')
  })

  it('is healthy only when every container runs and answers', () => {
    expect(statusFromHelper('COMING_UP', { containers: all(running), job: null })).toBe(
      'ACTIVE_HEALTHY'
    )
    const starting = { ...all(running), storage: { state: 'running', health: 'starting' } }
    expect(statusFromHelper('COMING_UP', { containers: starting, job: null })).toBe('COMING_UP')
    expect(statusFromHelper('ACTIVE_HEALTHY', { containers: starting, job: null })).toBe('UNKNOWN')
  })

  it('shows a stopped stack as paused and a missing container as unknown', () => {
    const stopped = { state: 'exited', health: 'unhealthy' }
    expect(statusFromHelper('ACTIVE_HEALTHY', { containers: all(stopped), job: null })).toBe(
      'INACTIVE'
    )
    const broken = { ...all(running), auth: null }
    expect(statusFromHelper('ACTIVE_HEALTHY', { containers: broken, job: null })).toBe('UNKNOWN')
  })
})
