import { describe, expect, it } from 'vitest'

import { containerDiffers, stackUpdatePlan, versionReport, withEnv } from './stack-update.mjs'

const info = (image, env, extra = {}) => ({
  Config: { Image: image, Env: env, Cmd: null, Entrypoint: ['run'] },
  HostConfig: {},
  ...extra,
})
const body = (image, env) => ({ Image: image, Env: env, Cmd: null, Entrypoint: ['run'], HostConfig: {} })

describe('updating the containers of a project', () => {
  it('leaves a container alone that already is what the release creates', () => {
    expect(containerDiffers(info('auth:2', ['A=1', 'B=2']), body('auth:2', ['B=2', 'A=1']))).toBeNull()
    expect(containerDiffers(null, body('auth:2', []))).toBeNull()
  })

  it('tells a new version from changed settings', () => {
    expect(containerDiffers(info('auth:1', ['A=1']), body('auth:2', ['A=1']))).toBe('version')
    expect(containerDiffers(info('auth:2', ['A=1']), body('auth:2', ['A=1', 'ISSUER=x']))).toBe('settings')
    expect(containerDiffers(info('auth:2', ['A=1', 'OWN=1']), body('auth:2', ['A=1']))).toBeNull()
    expect(containerDiffers(info('auth:2', ['A=1', 'OLD=1']), body('auth:2', ['A=1']), ['OLD'])).toBe('settings')
    expect(containerDiffers(info('auth:2', ['A=1']), { ...body('auth:2', ['A=1']), Cmd: ['auth', '-d', '/x'] })).toBe('settings')
  })

  it('plans only what differs, database first, and keeps the settings of switched-on services', () => {
    const existing = {
      db: info('pg:15', ['P=1'], { HostConfig: { Memory: 1024 } }),
      auth: info('auth:1', ['A=1']),
      rest: info('rest:14', ['R=1']),
      storage: info('storage:1', ['S=1', 'ENABLE_IMAGE_TRANSFORMATION=true']),
    }
    const containers = [
      { role: 'db', name: 'p-db', body: { ...body('pg:15', ['P=1']), HostConfig: { Memory: 512 } } },
      { role: 'auth', name: 'p-auth', body: body('auth:2', ['A=1', 'ISSUER=x']) },
      { role: 'rest', name: 'p-rest', body: body('rest:14', ['R=1']) },
      { role: 'storage', name: 'p-storage', body: body('storage:1', ['S=1', 'ENABLE_IMAGE_TRANSFORMATION=false']) },
    ]
    const plan = stackUpdatePlan({
      existing,
      containers,
      coreEnv: { storage: { ENABLE_IMAGE_TRANSFORMATION: 'true' } },
    })
    expect(plan.map((step) => [step.role, step.reason, step.from, step.to])).toEqual([
      ['auth', 'version', 'auth:1', 'auth:2'],
    ])
    expect(plan[0].body.Env).toContain('ISSUER=x')
  })

  it('keeps the memory limit a database was given', () => {
    const plan = stackUpdatePlan({
      existing: { db: info('pg:15', ['P=1'], { HostConfig: { Memory: 1024 } }) },
      containers: [{ role: 'db', name: 'p-db', body: { ...body('pg:16', ['P=1']), HostConfig: { Memory: 512 } } }],
    })
    expect(plan[0].body.HostConfig.Memory).toBe(1024)
  })

  it('reports which containers run an older version than the server', () => {
    expect(
      versionReport(
        { auth: info('auth:1', []), rest: info('rest:14', []), storage: null },
        { auth: info('auth:2', []), rest: info('rest:14', []), storage: info('s:1', []) }
      )
    ).toEqual({
      auth: { current: 'auth:1', wanted: 'auth:2', outdated: true },
      rest: { current: 'rest:14', wanted: 'rest:14', outdated: false },
    })
  })

  it('changes and removes settings of a description', () => {
    expect(withEnv(body('a', ['A=1', 'B=2']), { A: '3', B: null }).Env).toEqual(['A=3'])
  })

  it('keeps what else was set on a container when only settings change, but not across versions', () => {
    const containers = [{ role: 'auth', name: 'p-auth', body: body('auth:2', ['A=1', 'ISSUER=x']) }]
    const kept = stackUpdatePlan({ existing: { auth: info('auth:2', ['A=1', 'OWN=1']) }, containers })
    expect(kept[0].reason).toBe('settings')
    expect(kept[0].body.Env.sort()).toEqual(['A=1', 'ISSUER=x', 'OWN=1'])
    const moved = stackUpdatePlan({ existing: { auth: info('auth:1', ['A=1', 'OWN=1']) }, containers })
    expect(moved[0].reason).toBe('version')
    expect(moved[0].body.Env.sort()).toEqual(['A=1', 'ISSUER=x'])
  })
})
