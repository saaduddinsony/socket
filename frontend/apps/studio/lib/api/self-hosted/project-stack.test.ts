import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  currentStack,
  defaultStack,
  hasOwnStack,
  provisionerSecret,
  provisionerToken,
  runWithDefaultStack,
  runWithProjectStack,
  stackConnectionString,
  stackEnv,
  stackOfProject,
} from './project-stack'

const project = {
  ref: 'acmeshop',
  stack_kind: 'stack',
  db_password: 'project-password',
  jwt_secret: 'project-secret',
  anon_key: 'project-anon',
  service_role_key: 'project-service',
}

describe('project stacks', () => {
  beforeEach(() => {
    vi.stubEnv('SUPABASE_URL', 'http://kong:8000')
    vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://api.example.com/')
    vi.stubEnv('SUPABASE_ANON_KEY', 'default-anon')
    vi.stubEnv('SUPABASE_SERVICE_KEY', 'default-service')
    vi.stubEnv('AUTH_JWT_SECRET', 'default-secret')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('treats the default project and projects of the old kind as the default stack', () => {
    expect(hasOwnStack({ ...project, ref: 'default' })).toBe(false)
    expect(hasOwnStack({ ...project, stack_kind: null })).toBe(false)
    expect(hasOwnStack({ ...project, db_password: null })).toBe(false)
    expect(hasOwnStack(null)).toBe(false)
    expect(stackOfProject({ ...project, stack_kind: null })).toEqual(defaultStack())
  })

  it('gives a project with a stack its own database, addresses and keys', () => {
    expect(hasOwnStack(project)).toBe(true)
    expect(stackOfProject(project)).toMatchObject({
      ref: 'acmeshop',
      kind: 'stack',
      postgresHost: 'socket-acmeshop-db',
      postgresPassword: 'project-password',
      apiUrl: 'http://kong:8000/projects/acmeshop',
      publicUrl: 'https://api.example.com/projects/acmeshop',
      anonKey: 'project-anon',
      serviceKey: 'project-service',
      jwtSecret: 'project-secret',
    })
  })

  it('answers with the default stack outside a request and with the project inside one', async () => {
    expect(currentStack().kind).toBe('default')
    expect(stackEnv().SUPABASE_SERVICE_KEY).toBe('default-service')

    await runWithProjectStack(stackOfProject(project), async () => {
      await Promise.resolve()
      expect(stackEnv()).toMatchObject({
        SUPABASE_URL: 'http://kong:8000/projects/acmeshop',
        SUPABASE_SERVICE_KEY: 'project-service',
        AUTH_JWT_SECRET: 'project-secret',
      })
      expect(stackConnectionString('supabase_admin')).toBe(
        'postgresql://supabase_admin:project-password@socket-acmeshop-db:5432/postgres'
      )
      // Socket's own tables stay in the default database
      expect(runWithDefaultStack(() => currentStack().kind)).toBe('default')
    })

    expect(currentStack().kind).toBe('default')
  })

  it('keeps two requests for different projects apart', async () => {
    const other = stackOfProject({
      ...project,
      ref: 'othershop',
      service_role_key: 'other-service',
    })
    const seen = await Promise.all([
      runWithProjectStack(stackOfProject(project), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return stackEnv().SUPABASE_SERVICE_KEY
      }),
      runWithProjectStack(other, async () => stackEnv().SUPABASE_SERVICE_KEY),
    ])
    expect(seen).toEqual(['project-service', 'other-service'])
  })

  it('derives the helper token from the JWT secret without revealing it', () => {
    expect(provisionerToken('secret')).toMatch(/^[0-9a-f]{64}$/)
    expect(provisionerToken('secret')).not.toBe(provisionerToken('other'))
    expect(provisionerToken('secret')).not.toContain('secret')
  })

  it('shows the helper its own secret when the server has one, never the JWT one', () => {
    const folder = mkdtempSync(join(tmpdir(), 'socket-helper-'))
    const file = join(folder, 'token')
    const env = { SOCKET_PROVISIONER_TOKEN_FILE: file, AUTH_JWT_SECRET: 'secret' }
    // The helper has not written it yet: nothing to show, and no falling back
    expect(provisionerSecret(env)).toBeUndefined()
    writeFileSync(file, `${'ab'.repeat(32)}\n`)
    expect(provisionerSecret(env)).toBe('ab'.repeat(32))
    writeFileSync(file, 'something else')
    expect(provisionerSecret(env)).toBeUndefined()
  })

  it('keeps the old token on a server whose compose file has no secret volume yet', () => {
    expect(provisionerSecret({ AUTH_JWT_SECRET: 'secret' })).toBe(provisionerToken('secret'))
    expect(provisionerSecret({})).toBeUndefined()
  })

  it('leaves an unset value undefined, so fallbacks written with ?? still apply', () => {
    vi.stubEnv('AUTH_JWT_SECRET', '')
    expect(stackEnv().AUTH_JWT_SECRET).toBeUndefined()
    expect(stackEnv().AUTH_JWT_SECRET ?? 'fallback').toBe('fallback')
  })
})
