import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  assertMajor,
  databaseBody,
  databaseVolumes,
  goneExtensions,
  goneMessage,
  imageOf,
  majorOf,
  movedNote,
  movedVolumes,
  moveNames,
  NEWEST_POSTGRES,
  POSTGRES_TAGS,
  readMovedNote,
  stackNetwork,
} from './postgres.mjs'
import * as studio from '../lib/postgres-versions'

const compose = readFileSync(path.resolve(__dirname, '../../../../docker-compose.yml'), 'utf8')

const like = {
  Name: '/socket-abcdefgh-db',
  Config: {
    Image: 'supabase/postgres:15.8.1.085',
    Env: ['POSTGRES_PASSWORD=pw', 'SOCKET_DOOR=import socket'],
    Cmd: ['postgres', '-c', 'wal_level=logical'],
    Entrypoint: ['docker-entrypoint.sh'],
    Healthcheck: { Test: ['CMD', 'true'] },
  },
  HostConfig: {
    Binds: [
      '/srv/socket/volumes/db/roles.sql:/docker-entrypoint-initdb.d/init-scripts/099-roles.sql:ro,z',
      'socket-abcdefgh-db-data:/var/lib/postgresql/data',
    ],
    Memory: 512,
    NanoCpus: 1e9,
  },
}
const body = (options = {}) =>
  databaseBody({
    like,
    major: 17,
    name: 'socket-abcdefgh-db',
    network: 'app_default',
    volumes: { data: 'new-data', config: 'new-config' },
    labels: { 'socket.role': 'db' },
    ...options,
  })

describe('the Postgres versions Socket runs', () => {
  it('are the same for the dashboard, the helper and the compose file', () => {
    expect(studio.POSTGRES_MAJORS.map(String)).toEqual(Object.keys(POSTGRES_TAGS))
    expect(studio.NEWEST_POSTGRES).toBe(NEWEST_POSTGRES)
    const [, first, minor] =
      /image: supabase\/postgres:\$\{SOCKET_POSTGRES:-([\d.]+)\}\$\{SOCKET_POSTGRES:\+([\d.]+)\}/.exec(
        compose
      )
    expect(first).toBe(POSTGRES_TAGS[15])
    expect(`17${minor}`).toBe(POSTGRES_TAGS[17])
  })

  it('takes only versions there are', () => {
    expect(studio.postgresMajorFrom('17')).toBe(17)
    for (const other of [undefined, null, '', '16', 'latest', '17; rm']) {
      expect(studio.postgresMajorFrom(other)).toBeUndefined()
    }
    expect(assertMajor('15')).toBe(15)
    expect(() => assertMajor(16)).toThrow('Socket runs Postgres 15 and 17')
    expect(() => assertMajor('constructor')).toThrow()
  })

  it('reads the version from an image and keeps the registry it came from', () => {
    expect(majorOf('supabase/postgres:15.8.1.085')).toBe(15)
    expect(majorOf('mirror.example:5000/supabase/postgres:17.6.1.136')).toBe(17)
    expect(majorOf('sha256:abc')).toBeNull()
    expect(imageOf(17, 'mirror.example:5000/supabase/postgres:15.8.1.085')).toBe(
      `mirror.example:5000/supabase/postgres:${POSTGRES_TAGS[17]}`
    )
    expect(imageOf(17, 'mirror.example:5000/supabase/postgres')).toBe(
      `mirror.example:5000/supabase/postgres:${POSTGRES_TAGS[17]}`
    )
    expect(imageOf(15, 'supabase/postgres:17.6.1.136@sha256:abc')).toBe(
      `supabase/postgres:${POSTGRES_TAGS[15]}`
    )
  })
})

describe('where a database is after a move', () => {
  it('keeps the address, in a project and in the first one', () => {
    expect(moveNames('abcdefgh', 17)).toMatchObject({
      address: 'socket-abcdefgh-db',
      database: 'socket-abcdefgh-db',
      data: 'socket-abcdefgh-db-data-17',
    })
    expect(moveNames('default', 17)).toMatchObject({
      address: 'default-db',
      database: 'default-db-17',
      data: 'default-db-data-17',
    })
    // Never a volume a project was created with
    expect(movedVolumes('abcdefgh')).not.toContain('socket-abcdefgh-db-data')
  })

  it('makes the new database like the old one, on its own volumes', () => {
    const made = body()
    expect(made.Image).toBe(imageOf(17))
    expect(made.Env).toEqual(['POSTGRES_PASSWORD=pw'])
    expect(made.Cmd).toEqual(like.Config.Cmd)
    expect(made.HostConfig).toMatchObject({
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: 'app_default',
      Memory: 512,
      Binds: [
        like.HostConfig.Binds[0],
        'new-data:/var/lib/postgresql/data',
        'new-config:/etc/postgresql-custom',
      ],
    })
    expect(made.Labels).toEqual({
      'socket.role': 'db',
      'socket.postgres': '17',
    })
    expect(body({ scripts: false, restart: false }).HostConfig).toMatchObject({
      RestartPolicy: { Name: 'no' },
      Binds: ['new-data:/var/lib/postgresql/data', 'new-config:/etc/postgresql-custom'],
    })
  })

  it('reads back the note it leaves for the database service, and nothing else', () => {
    const note = {
      database: 'default-db-17',
      major: 17,
      data: 'd-17',
      config: 'c-17',
    }
    expect(readMovedNote(movedNote(note))).toEqual({
      host: 'default-db-17',
      port: 5432,
      major: 17,
      data: 'd-17',
      config: 'c-17',
    })
    for (const bad of [
      '',
      'default-db-17',
      movedNote({ ...note, data: '../../etc' }),
      movedNote({ ...note, major: 99 }),
    ]) {
      expect(readMovedNote(bad)).toBeNull()
    }
  })

  it('finds the volumes and the network of a container', () => {
    expect(
      databaseVolumes({
        Mounts: [
          {
            Type: 'volume',
            Name: 'data',
            Destination: '/var/lib/postgresql/data',
          },
          { Type: 'bind', Name: 'no', Destination: '/etc/postgresql-custom' },
        ],
      })
    ).toEqual({ data: 'data', config: null })
    expect(
      stackNetwork({
        NetworkSettings: {
          Networks: {
            dokploy: { Aliases: ['x'] },
            app_default: { Aliases: ['db', 'default-db'] },
          },
        },
      })
    ).toBe('app_default')
  })
})

describe('extensions that Postgres 17 does not have', () => {
  it('are named with what to do about them', () => {
    expect(goneExtensions(['vector', 'timescaledb', 'plv8'], 17)).toEqual(['timescaledb', 'plv8'])
    expect(goneExtensions(['timescaledb'], 15)).toEqual([])
    expect(goneMessage(['timescaledb'], 17)).toBe(
      'Postgres 17 does not have this extension: timescaledb (its tables have to be turned into ordinary ones first).'
    )
    expect(goneMessage(['plv8', 'adminpack'], 17)).toContain('these extensions: plv8 (')
  })
})
