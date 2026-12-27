import { describe, expect, it } from 'vitest'

import { describeCodeRunner } from './code-runner'

const limits = { seconds: 30, memoryMb: 640, atOnce: 1, perHour: 200, image: 'x' } as any
const helper = {
  enabled: false,
  state: 'off',
  health: null,
  job: null,
  limits,
  ai: 'connected',
} as const

describe('describeCodeRunner', () => {
  it('is off until someone switches it on', () => {
    expect(describeCodeRunner(helper)).toMatchObject({ available: true, enabled: false, state: 'off' })
  })

  it('says what it is doing while it starts, and why it did not', () => {
    const job = { state: 'running', step: 'Downloading the code runner, 40%' } as const
    expect(describeCodeRunner({ ...helper, job })).toMatchObject({
      enabled: true,
      state: 'starting',
      step: 'Downloading the code runner, 40%',
    })
    const failed = { state: 'failed', step: 'x', error: 'no such image' } as const
    expect(describeCodeRunner({ ...helper, job: failed })).toMatchObject({
      enabled: false,
      state: 'failed',
      error: 'no such image',
    })
  })

  it('never says running for a container that is not', () => {
    const on = { ...helper, enabled: true }
    expect(describeCodeRunner({ ...on, state: 'running', health: 'healthy' }).state).toBe('running')
    expect(describeCodeRunner({ ...on, state: 'running', health: 'unhealthy' }).state).toBe('unhealthy')
    expect(describeCodeRunner({ ...on, state: 'restarting' }).state).toBe('unhealthy')
    expect(describeCodeRunner({ ...on, state: 'exited' }).state).toBe('stopped')
  })

  it('asks for the AI service first, and says when that one is too old', () => {
    expect(describeCodeRunner({ ...helper, ai: 'missing' })).toMatchObject({
      available: false,
      reason: 'Switch on the AI service of this project first.',
    })
    expect(describeCodeRunner({ ...helper, ai: 'outdated' }).aiOutdated).toBe(true)
  })

  it('passes on the limits and nothing else of the helper', () => {
    expect(describeCodeRunner(helper).limits).toEqual({
      seconds: 30,
      memoryMb: 640,
      atOnce: 1,
      perHour: 200,
    })
  })
})
