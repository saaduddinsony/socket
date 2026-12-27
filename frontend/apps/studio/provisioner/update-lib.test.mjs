import { describe, expect, it } from 'vitest'

import { selectEntries, wrapRestore } from './restore-schemas.mjs'
import {
  assertBackupName,
  assertManifest,
  assertRepo,
  assertVersion,
  bundleName,
  compareVersions,
  composeArgs,
  isBundlePath,
  keptSettings,
  mountChanges,
  parseProgress,
  releaseSource,
  schemasToRestore,
  setEnvValue,
  splitList,
  updateStatus,
} from './update-lib.mjs'

const sha = 'a'.repeat(64)
const manifest = (extra = {}) => ({
  version: '1.2.3',
  bundle: { name: 'socket-stack-1.2.3.tar.gz', sha256: sha },
  ...extra,
})

describe('versions', () => {
  it('accepts only plain release numbers', () => {
    expect(assertVersion('1.2.3')).toBe('1.2.3')
    for (const bad of ['v1.2.3', '1.2', '1.2.3-rc1', '1.2.3/../x', '', undefined, 123]) {
      expect(() => assertVersion(bad)).toThrow()
    }
  })

  it('compares by number, not by text', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('v1.0.1', '1.0.2')).toBeLessThan(0)
  })

  it('treats a build with no version as older than any release', () => {
    expect(compareVersions('', '0.0.1')).toBeLessThan(0)
    expect(compareVersions('20261226-02b582e', '0.9.0')).toBeLessThan(0)
  })
})

describe('where releases come from', () => {
  it('reads from the GitHub releases of the repository', () => {
    const source = releaseSource({ repo: 'saaduddinsony/socket' })
    expect(source.latest).toBe(
      'https://github.com/saaduddinsony/socket/releases/latest/download/socket-release.json'
    )
    expect(source.file('1.2.3', bundleName('1.2.3'))).toBe(
      'https://github.com/saaduddinsony/socket/releases/download/v1.2.3/socket-stack-1.2.3.tar.gz'
    )
  })

  it('reads from a mirror when one is set', () => {
    const source = releaseSource({ mirror: 'https://updates.example.com/socket/' })
    expect(source.latest).toBe('https://updates.example.com/socket/latest/socket-release.json')
    expect(source.file('1.2.3', 'socket-release.json')).toBe(
      'https://updates.example.com/socket/v1.2.3/socket-release.json'
    )
  })

  it('refuses a source that is not a repository or a plain web address', () => {
    expect(() => assertRepo('owner/name/../../other')).toThrow()
    expect(() => assertRepo('https://evil.example/x')).toThrow()
    expect(() => releaseSource({ mirror: 'file:///etc' })).toThrow()
    expect(() => releaseSource({ mirror: 'https://user:pass@example.com' })).toThrow()
    expect(() => releaseSource({ repo: 'a/b' }).file('1.2.3/..', 'x')).toThrow()
  })
})

describe('the release file', () => {
  it('accepts a release for this updater', () => {
    expect(assertManifest(manifest(), '1.2.3').moved_mounts).toEqual([])
  })

  it('refuses another version, a missing checksum or another file name', () => {
    expect(() => assertManifest(manifest(), '1.2.4')).toThrow(/does not describe/)
    expect(() => assertManifest(manifest({ bundle: { name: 'x', sha256: sha } }), '1.2.3')).toThrow()
    expect(() =>
      assertManifest(manifest({ bundle: { name: 'socket-stack-1.2.3.tar.gz' } }), '1.2.3')
    ).toThrow(/checksum/)
  })

  it('refuses a release that needs a newer updater or a manual update', () => {
    expect(() => assertManifest(manifest({ requires: { updater: 3 } }), '1.2.3')).toThrow(
      /manual update steps/
    )
    expect(() => assertManifest(manifest({ requires: { manual: true } }), '1.2.3')).toThrow(
      /manual update/
    )
  })
})

describe('the files an update may write', () => {
  it('allows the compose file, the gateway file and the database scripts', () => {
    for (const file of [
      'docker-compose.yml',
      'volumes/api/kong.yml',
      'volumes/db/roles.sql',
      '.env.example',
      'restore-backup.sh',
      'repair-storage-files.sh',
    ]) {
      expect(isBundlePath(file)).toBe(true)
    }
  })

  it('never allows the secrets, the data folders or anything outside the install', () => {
    for (const file of [
      '.env',
      'volumes/storage/stub/file',
      'volumes/db/data/base',
      '../docker-compose.yml',
      'volumes/db/../../.env',
      '/etc/passwd',
      'gen-keys.py',
      'volumes/db/init.sh',
      '.hidden.sh',
      'scripts/run.sh',
    ]) {
      expect(isBundlePath(file)).toBe(false)
    }
  })
})

describe('the .env file', () => {
  it('pins the version and keeps every other line', () => {
    const text = 'JWT_SECRET=abc\nSOCKET_STUDIO_VERSION=latest\nPOSTGRES_PASSWORD=x\n'
    expect(setEnvValue(text, 'SOCKET_STUDIO_VERSION', '1.2.3')).toBe(
      'JWT_SECRET=abc\nPOSTGRES_PASSWORD=x\nSOCKET_STUDIO_VERSION=1.2.3\n'
    )
  })

  it('adds the line to a file that has none, also with no newline at the end', () => {
    expect(setEnvValue('A=1', 'SOCKET_STUDIO_VERSION', '1.2.3')).toBe(
      'A=1\nSOCKET_STUDIO_VERSION=1.2.3\n'
    )
    expect(setEnvValue('', 'SOCKET_STUDIO_VERSION', '1.2.3')).toBe('SOCKET_STUDIO_VERSION=1.2.3\n')
  })

  it('leaves keys that only start the same alone', () => {
    expect(setEnvValue('SOCKET_STUDIO_VERSION_OLD=1\n', 'SOCKET_STUDIO_VERSION', '2.0.0')).toBe(
      'SOCKET_STUDIO_VERSION_OLD=1\nSOCKET_STUDIO_VERSION=2.0.0\n'
    )
  })
})

describe('compose calls', () => {
  it('uses the project name, folder and files the install was started with', () => {
    expect(
      composeArgs({
        project: 'backend-abc123',
        workdir: '/srv/app/code',
        envFiles: ['/srv/app/code/.env'],
        configFiles: ['/srv/app/code/docker-compose.yml'],
        keepFile: '/srv/app/code/docker-compose.socket-keep.json',
      })
    ).toEqual([
      '-p',
      'backend-abc123',
      '--project-directory',
      '/srv/app/code',
      '--env-file',
      '/srv/app/code/.env',
      '-f',
      '/srv/app/code/docker-compose.yml',
      '-f',
      '/srv/app/code/docker-compose.socket-keep.json',
    ])
    expect(splitList('/a.yml, /b.yml,')).toEqual(['/a.yml', '/b.yml'])
  })
})

const config = {
  services: {
    kong: {
      labels: { 'com.example.release': 'new' },
      networks: { default: null },
      volumes: [{ type: 'bind', source: '/srv/app/code/volumes/api/kong.yml', target: '/home/kong/temp.yml' }],
    },
    db: {
      networks: { default: null },
      volumes: [{ type: 'volume', source: 'default_db-data', target: '/var/lib/postgresql/data' }],
    },
    storage: {
      networks: { default: null },
      volumes: [{ type: 'bind', source: '/srv/app/code/volumes/storage', target: '/var/lib/storage' }],
    },
  },
  networks: { default: { name: 'default-network' } },
  volumes: { 'default_db-data': { name: 'app_default_db-data' } },
}

describe('what a hosting panel added', () => {
  const kong = {
    service: 'kong',
    labels: {
      'com.docker.compose.project': 'app',
      'com.docker.compose.service': 'kong',
      'traefik.enable': 'true',
      'traefik.http.routers.app-1-web.rule': 'Host(`api.example.com`)',
      'org.opencontainers.image.title': 'kong',
      'com.example.release': 'old',
    },
    imageLabels: { 'org.opencontainers.image.title': 'kong' },
    networks: ['default-network', 'dokploy-network'],
  }

  it('keeps routing labels and extra networks, and nothing that compose or the image set', () => {
    expect(keptSettings({ containers: [kong], config })).toEqual({
      services: {
        kong: {
          labels: {
            'traefik.enable': 'true',
            'traefik.http.routers.app-1-web.rule': 'Host(`api.example.com`)',
          },
          networks: { default: {}, 'socket-kept-1': {} },
        },
      },
      networks: { 'socket-kept-1': { name: 'dokploy-network', external: true } },
    })
  })

  it('writes nothing for a plain install', () => {
    const plain = {
      service: 'kong',
      labels: { 'com.docker.compose.service': 'kong' },
      imageLabels: {},
      networks: ['default-network'],
    }
    expect(keptSettings({ containers: [plain], config })).toBeNull()
  })

  it('skips a service the new version no longer has', () => {
    expect(keptSettings({ containers: [{ ...kong, service: 'gone' }], config })).toBeNull()
  })
})

describe('data that would move', () => {
  const db = (name) => ({
    service: 'db',
    mounts: [
      { Type: 'volume', Name: name, Destination: '/var/lib/postgresql/data' },
      { Type: 'volume', Name: 'f'.repeat(64), Destination: '/var/cache' },
      { Type: 'tmpfs', Destination: '/run' },
    ],
  })
  const storage = (source) => ({
    service: 'storage',
    mounts: [{ Type: 'bind', Source: source, Destination: '/var/lib/storage' }],
  })

  it('finds nothing when every data mount stays where it is', () => {
    const containers = [db('app_default_db-data'), storage('/srv/app/code/volumes/storage')]
    expect(mountChanges({ containers, config })).toEqual([])
  })

  it('finds a database volume that would get another name', () => {
    expect(mountChanges({ containers: [db('other_default_db-data')], config })).toEqual([
      {
        service: 'db',
        target: '/var/lib/postgresql/data',
        from: 'other_default_db-data',
        to: 'app_default_db-data',
      },
    ])
  })

  it('finds a folder that would move or lose its place', () => {
    expect(mountChanges({ containers: [storage('/data/uploads')], config })[0].to).toBe(
      '/srv/app/code/volumes/storage'
    )
    const dropped = { service: 'kong', mounts: [{ Type: 'bind', Source: '/x', Destination: '/y' }] }
    expect(mountChanges({ containers: [dropped], config })[0].to).toBeNull()
  })

  it('lets through only the moves a release lists', () => {
    const containers = [storage('/data/uploads'), db('other_default_db-data')]
    const changes = mountChanges({ containers, config, allowed: ['storage:/var/lib/storage'] })
    expect(changes.map((change) => change.service)).toEqual(['db'])
  })
})

describe('progress', () => {
  const line = (entry) => `2026-01-01T00:00:00Z ${JSON.stringify({ socketUpdate: entry })}`
  const log = [
    'noise',
    line({ step: 'Downloading the release', at: 't1' }),
    line({ step: 'Failed', at: 't2', error: 'no network', rolledBack: true }),
    '{"socketUpdate":{"step":"cut',
  ].join('\n')

  it('reads the steps the updater wrote', () => {
    expect(parseProgress(log).map((entry) => entry.step)).toEqual([
      'Downloading the release',
      'Failed',
    ])
  })

  it('reports no update, a running one, a finished one and a failed one', () => {
    expect(updateStatus(null)).toEqual({ state: 'idle' })
    const container = (state) => ({
      Config: { Env: ['SOCKET_UPDATE_VERSION=1.2.3', 'SOCKET_UPDATE_FROM=1.2.2'] },
      State: state,
    })
    expect(updateStatus(container({ Running: true }), '').state).toBe('running')
    expect(updateStatus(container({ Running: false, ExitCode: 0 }), '').state).toBe('done')
    const failed = updateStatus(container({ Running: false, ExitCode: 1 }), log)
    expect(failed).toMatchObject({
      state: 'failed',
      version: '1.2.3',
      from: '1.2.2',
      error: 'no network',
      rolledBack: true,
    })
  })

  it('says so when the updater died without a last word', () => {
    const status = updateStatus({ Config: { Env: [] }, State: { Running: false, ExitCode: 137 } }, '')
    expect(status.error).toMatch(/stopped before it finished/)
  })
})

describe('going back after services changed the database', () => {
  const containers = [
    { service: 'storage', imageRef: 'supabase/storage-api:v1.33.0' },
    { service: 'realtime', imageRef: 'supabase/realtime:v2.65.3' },
    { service: 'auth', imageRef: 'supabase/gotrue:v2.184.0' },
  ]
  const next = (storage, realtime) => ({
    services: {
      storage: { image: storage },
      realtime: { image: realtime },
      auth: { image: 'supabase/gotrue:v2.999.0' },
    },
  })

  it('restores nothing when their versions stay the same', () => {
    const config = next('supabase/storage-api:v1.33.0', 'supabase/realtime:v2.65.3')
    expect(schemasToRestore({ containers, config })).toEqual({ services: [], schemas: [] })
  })

  it('restores the schemas of each service that got a new version', () => {
    const config = next('supabase/storage-api:v1.112.8', 'supabase/realtime:v2.65.3')
    expect(schemasToRestore({ containers, config })).toEqual({
      services: ['storage'],
      schemas: ['storage', 'storage_vectors', 'storage_catalog'],
    })
    const both = next('supabase/storage-api:v1.112.8', 'supabase/realtime:v2.190.20')
    expect(schemasToRestore({ containers, config: both }).schemas).toEqual([
      'storage',
      'storage_vectors',
      'storage_catalog',
      'realtime',
      '_realtime',
    ])
  })

  it('restores the ai schema once when the AI service and its worker get a new version', () => {
    const ai = [
      { service: 'project-api', imageRef: 'ghcr.io/powabase-ai/powabase-ai:0.4.0' },
      { service: 'project-worker', imageRef: 'ghcr.io/powabase-ai/powabase-ai:0.4.0' },
      { service: 'storage', imageRef: 'supabase/storage-api:v1.112.8' },
    ]
    const image = (tag) => ({ image: `ghcr.io/powabase-ai/powabase-ai:${tag}` })
    const config = (tag) => ({
      services: {
        'project-api': image(tag),
        'project-worker': image(tag),
        storage: { image: 'supabase/storage-api:v1.112.8' },
      },
    })
    expect(schemasToRestore({ containers: ai, config: config('0.15.0') })).toEqual({
      services: ['project-api', 'project-worker'],
      schemas: ['ai'],
    })
    expect(schemasToRestore({ containers: ai, config: config('0.4.0') })).toEqual({
      services: [],
      schemas: [],
    })
  })

  it('accepts only the names of backups Studio writes', () => {
    expect(assertBackupName('socket-20270102T030405Z-manual.dump')).toBe(
      'socket-20270102T030405Z-manual.dump'
    )
    expect(assertBackupName('')).toBe('')
    expect(assertBackupName(undefined)).toBe('')
    for (const bad of ['../../etc/passwd', 'x.dump; rm -rf /', 'socket-1-manual.dump', 5]) {
      expect(() => assertBackupName(bad)).toThrow()
    }
  })
})

describe('restoring schemas from a backup', () => {
  const all = [
    ';',
    '; Archive created at 2027-01-01',
    '10; 2615 100 SCHEMA - storage supabase_admin',
    '11; 2615 101 SCHEMA - public pg_database_owner',
    '300; 1259 200 TABLE storage objects supabase_storage_admin',
    '301; 1259 201 TABLE public notes postgres',
    '4000; 0 0 ACL - SCHEMA storage supabase_admin',
    '4001; 0 0 ACL - SCHEMA storage_archive postgres',
    '4002; 0 200 ACL storage TABLE objects supabase_storage_admin',
  ].join('\n')
  const inside = [
    '300; 1259 200 TABLE storage objects supabase_storage_admin',
    '4002; 0 200 ACL storage TABLE objects supabase_storage_admin',
  ].join('\n')

  it('takes everything in the schema, the schema itself and its grants, in backup order', () => {
    expect(selectEntries(all, inside, ['storage']).map((line) => line.split(';')[0])).toEqual([
      '10',
      '300',
      '4000',
      '4002',
    ])
  })

  it('does everything in between a check of what lives outside the schemas', () => {
    const sql = wrapRestore(['realtime', '_realtime'], 'SET transaction_timeout = 0;\nCREATE SCHEMA realtime;')
    expect(sql).toContain('drop schema if exists "realtime" cascade;')
    expect(sql).toContain('drop schema if exists "_realtime" cascade;')
    expect(sql).not.toContain('transaction_timeout')
    expect(sql.indexOf('insert into _socket_outside')).toBeLessThan(sql.indexOf('drop schema'))
    expect(sql.indexOf('CREATE SCHEMA realtime;')).toBeLessThan(sql.indexOf('raise exception'))
  })
})
