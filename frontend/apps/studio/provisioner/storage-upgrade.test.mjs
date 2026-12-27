import { describe, expect, it } from 'vitest'

import { storageUpgrade } from './storage-upgrade.mjs'

const base = {
  Name: '/default-storage',
  Config: {
    Image: 'supabase/storage-api:v2',
    Cmd: ['node', '--import', 'catalog', 'dist/start/server.js'],
    Entrypoint: ['sh', '-c', 'start'],
    Healthcheck: { Test: ['CMD', 'check'] },
    Env: [
      'DATABASE_URL=postgres://supabase_storage_admin:default-password@db:5432/postgres',
      'VECTOR_ENABLED=true',
      'VECTOR_DATABASE_URL=postgres://supabase_storage_admin:default-password@db:5432/postgres?options=-c%20x',
      'ICEBERG_ENABLED=true',
      'SOCKET_CATALOG_IN_STORAGE=true',
      'SERVICE_KEY=the-default-key',
      'FILE_SIZE_LIMIT=1',
    ],
  },
  Mounts: [{ Type: 'volume', Name: 'default_storage-catalog', Destination: '/opt/socket' }],
}
const older = {
  Name: '/socket-shop-storage',
  Config: {
    Image: 'supabase/storage-api:v1',
    Cmd: ['node', 'dist/start/server.js'],
    Entrypoint: ['docker-entrypoint.sh'],
    Labels: { 'socket.project': 'shop', 'socket.role': 'storage' },
    Env: [
      'DATABASE_URL=postgres://supabase_storage_admin:shop-password@socket-shop-db:5432/postgres',
      'SERVICE_KEY=the-shop-key',
      'FILE_SIZE_LIMIT=99',
      'SET_BY_HAND=yes',
    ],
  },
  HostConfig: {
    Binds: ['socket-shop-storage-data:/var/lib/storage'],
    NetworkMode: 'socket',
    RestartPolicy: { Name: 'unless-stopped' },
  },
  Mounts: [{ Type: 'volume', Name: 'socket-shop-storage-data', Destination: '/var/lib/storage' }],
  NetworkSettings: { Networks: { socket: {}, 'socket-images': {} } },
}
const plan = (existing = older, from = base) =>
  storageUpgrade({ existing, base: from, network: 'socket' })

describe('giving an older project vector and analytics buckets', () => {
  it('keeps the files, the keys and every setting the project has', () => {
    const { body } = plan()
    expect(body.HostConfig.Binds).toEqual([
      'socket-shop-storage-data:/var/lib/storage',
      'default_storage-catalog:/opt/socket:ro',
    ])
    for (const line of older.Config.Env) expect(body.Env).toContain(line)
    expect(body.Labels).toEqual(older.Config.Labels)
    expect(body.HostConfig.RestartPolicy).toEqual(older.HostConfig.RestartPolicy)
  })

  it('takes over nothing of the default project but what the buckets need', () => {
    const { body } = plan()
    expect(JSON.stringify(body)).not.toMatch(/default-password|the-default-key/)
    expect(body.Env).toContain('ICEBERG_ENABLED=true')
    expect(body.Env).toContain(
      'VECTOR_DATABASE_URL=postgres://supabase_storage_admin:shop-password@socket-shop-db:5432/postgres?options=-c%20x'
    )
    expect(body.Cmd).toEqual(base.Config.Cmd)
    expect(body.Entrypoint).toEqual(base.Config.Entrypoint)
    expect(body.Image).toBe(base.Config.Image)
  })

  it('stays reachable under its name, on every network it was on', () => {
    const { body, networks } = plan()
    expect(body.NetworkingConfig.EndpointsConfig).toEqual({
      socket: { Aliases: ['socket-shop-storage'] },
    })
    expect(networks).toEqual(['socket-images'])
  })

  it('has nothing to do for a project that has both, or on a server without them', () => {
    const { body } = plan()
    const upgraded = {
      ...older,
      Config: { ...older.Config, Env: body.Env },
      Mounts: [...older.Mounts, ...base.Mounts],
    }
    expect(plan(upgraded)).toBeNull()
    expect(plan(older, { ...base, Mounts: [] })).toBeNull()
  })
})
