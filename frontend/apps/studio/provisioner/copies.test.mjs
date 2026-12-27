import { describe, expect, it } from 'vitest'

import { acceptPlan } from '../cluster/projects.mjs'
import { assertCopyId, assertSource, buildCopyContainers, copyVolumes, FEED_SOURCE } from './copies.mjs'
import { mergeKongConfig } from './kong.mjs'

const id = `copy${'a'.repeat(16)}`
const base = {
  db: { Config: { Env: ['POSTGRES_DB=postgres', 'POSTGRES_PASSWORD=default-password'], Cmd: ['postgres', '-c', 'x=1'] } },
  rest: {
    Config: {
      Image: 'postgrest/postgrest:v14.1',
      Env: [
        'PGRST_DB_URI=postgres://authenticator:default-password@db:5432/postgres',
        'PGRST_JWT_SECRET=default-secret-default-secret',
      ],
      Cmd: ['postgrest'],
      Entrypoint: null,
      Healthcheck: null,
    },
  },
}
const secrets = {
  password: 'copy-password-0123456789',
  dbPassword: 'project-password-0123456789',
  jwtSecret: 'project-jwt-0123456789',
}
const build = (input = {}) =>
  buildCopyContainers({
    id,
    ref: 'abcdef',
    base,
    network: 'net',
    source: { host: 'socket-abcdef-db', port: 5432 },
    dbImage: 'supabase/postgres:15.8.1.085',
    secrets,
    ...input,
  })

describe('the containers of a read copy', () => {
  it('are a database that follows and a Data API, with the keys of the project', () => {
    const [db, rest] = build()
    expect(db.name).toBe(`socket-${id}-db`)
    expect(db.body.Env).toContain('SOCKET_COPY_HOST=socket-abcdef-db')
    expect(db.body.HostConfig.PortBindings).toBeUndefined()
    expect(rest.body.Env).toContain(
      `PGRST_DB_URI=postgres://authenticator:project-password-0123456789@socket-${id}-db:5432/postgres`
    )
    expect(rest.body.Env).toContain('PGRST_JWT_SECRET=project-jwt-0123456789')
    expect(rest.body.Env).toContain('PGRST_DB_CHANNEL_ENABLED=false')
    expect(JSON.stringify([db, rest])).not.toContain('default-')
    expect(copyVolumes(id)).toHaveLength(2)
  })

  it('of the first project use what its own Data API already has', () => {
    const [, rest] = build({
      ref: 'default',
      secrets: { password: secrets.password, jwtSecret: secrets.jwtSecret },
    })
    // Its Data API reads keys and settings from a volume that a copy does not have
    expect(rest.body.Cmd).toEqual(['postgrest'])
    expect(rest.body.Env).toContain(`PGRST_JWT_SECRET=${secrets.jwtSecret}`)
    expect(rest.body.Env).toContain(
      `PGRST_DB_URI=postgres://authenticator:default-password@socket-${id}-db:5432/postgres`
    )
  })

  it('never put the first project, which holds the records of Socket, on another server', () => {
    expect(() => assertSource('default', { remote: true })).toThrow(/stays on the main server/)
    expect(assertSource('default')).toBe('default')
  })

  it('are what a joined server accepts', () => {
    const containers = build({ network: 'unused', source: FEED_SOURCE })
    const plan = JSON.parse(JSON.stringify({ ref: id, copyOf: 'abcdef', containers }))
    const accepted = acceptPlan(plan, {
      allowedImages: ['supabase/postgres', 'postgrest/postgrest'],
    })
    expect(accepted.copyOf).toBe('abcdef')
    expect(accepted.containers.map((container) => container.role)).toEqual(['db', 'rest'])
  })

  it('refuse other names, images and passwords', () => {
    expect(() => assertCopyId('copy-x')).toThrow()
    expect(() => build({ dbImage: 'evil/postgres:15' })).toThrow()
    expect(() => build({ secrets: { ...secrets, password: "x'; rm -rf /" } })).toThrow()
  })
})

describe("a read copy's address", () => {
  const KONG = `_format_version: '2.1'
consumers:
  - username: anon
acls:
  - consumer: anon
    group: anon
services:
  - name: rest
    routes: []
`
  const project = { ref: 'abcdef', anonKey: 'anon-key-0123456789', serviceKey: 'service-key-0123456789', aliases: ['shop'] }

  it('leads to the copy, asks for the keys of its project and answers reads only', () => {
    const merged = mergeKongConfig(KONG, [project], {}, [{ ref: id, of: 'abcdef' }])
    expect(merged).toContain(`http://socket-${id}-rest:3000`)
    expect(merged).toContain(`/projects/${id}/rest/v1`)
    expect(merged).toContain('p_abcdef_anon')
    expect(merged).toContain("code = 'read_copy'")
    expect(merged).toContain('/projects/shop/rest/v1')
    expect(merged).not.toContain(`socket-${id}-auth`)
    expect(merged).not.toContain(`socket-${id}-storage`)
  })

  it('is there for the first project too, and is gone with the copy', () => {
    const merged = mergeKongConfig(KONG, [], {}, [{ ref: id, of: 'default' }])
    expect(merged).toContain(`/projects/${id}/rest/v1`)
    expect(mergeKongConfig(KONG, [], {}, [])).toBe(KONG)
  })
})
