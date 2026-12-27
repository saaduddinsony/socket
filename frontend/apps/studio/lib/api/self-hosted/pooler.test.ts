import { describe, expect, it } from 'vitest'

import { describePooler, POOLER_DEFAULTS } from './pooler'

const settings = { ...POOLER_DEFAULTS, outside: true, allowed: ['203.0.113.7/32'] }

describe('what the dashboard says about the pooler', () => {
  it('is off when the helper finds no pooler', () => {
    const status = describePooler(
      { enabled: false, state: 'off', health: null, settings: null, published: null },
      'db.example.com'
    )
    expect(status).toMatchObject({ enabled: false, state: 'off', inside: null, outside: null })
    expect(status.settings.outside).toBe(false)
  })

  it('shows outside access only when Docker really publishes the ports', () => {
    const closed = describePooler(
      {
        enabled: true,
        state: 'running',
        health: 'healthy',
        settings,
        published: { transaction: null, session: null },
        host: 'socket-default-pooler',
      },
      'db.example.com'
    )
    expect(closed.outside).toBeNull()
    expect(closed.settings.outside).toBe(false)
    expect(closed.inside).toEqual({
      host: 'socket-default-pooler',
      transactionPort: 6543,
      sessionPort: 5432,
    })

    const open = describePooler(
      {
        enabled: true,
        state: 'running',
        health: 'healthy',
        settings,
        published: { transaction: 7001, session: 7002 },
        host: 'socket-default-pooler',
      },
      'db.example.com'
    )
    expect(open.outside).toEqual({
      host: 'db.example.com',
      transactionPort: 7001,
      sessionPort: 7002,
    })
    expect(open.settings.outside).toBe(true)
  })

  it('tells a starting or failing pooler from a running one', () => {
    const state = (state: string, health: string | null) =>
      describePooler({ enabled: true, state, health, settings, published: null }).state
    expect(state('running', 'healthy')).toBe('running')
    expect(state('running', 'starting')).toBe('starting')
    expect(state('running', 'unhealthy')).toBe('unhealthy')
    expect(state('restarting', null)).toBe('starting')
    expect(state('exited', null)).toBe('stopped')
  })
})
