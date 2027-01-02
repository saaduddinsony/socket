import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { acceptPlan, PlanError } from '../cluster/projects.mjs'

import { FILE_CONTENT_POLICY, mergeKongConfig, readCorsOrigin, readSignInGuard, service } from './kong.mjs'
import {
  assertRestartableService,
  assertProjectRef,
  buildProjectContainers,
  initScriptsCommand,
  buildRelayContainer,
  maxProjects,
  projectNames,
  projectRefsFromContainerNames,
  projectVolumes,
  STORAGE_INIT_FILE,
  STORAGE_PREPARE_SQL,
  storageInitScript,
} from './spec.mjs'
import { limitUpdate, needsLimits } from './spec.mjs'

const container = (image, env, extra = {}) => ({
  Config: {
    Image: image,
    Env: env,
    Cmd: ['run'],
    Entrypoint: null,
    Healthcheck: { Test: ['CMD', 'ok'] },
  },
  Mounts: [],
  ...extra,
})

const base = {
  db: container(
    'supabase/postgres:15',
    [
      'POSTGRES_PASSWORD=default-password',
      'PGPASSWORD=default-password',
      'JWT_SECRET=default-secret',
      'POSTGRES_DB=postgres',
    ],
    {
      Mounts: [
        {
          Type: 'bind',
          Source: '/srv/socket/volumes/db/roles.sql',
          Destination: '/docker-entrypoint-initdb.d/init-scripts/099-roles.sql',
        },
        {
          Type: 'bind',
          Source: '/srv/socket/volumes/db/ai_schema.sql',
          Destination: '/docker-entrypoint-initdb.d/init-scripts/100-ai-schema.sql',
        },
        {
          Type: 'volume',
          Name: 'default_db-data',
          Destination: '/var/lib/postgresql/data',
        },
      ],
    }
  ),
  auth: container(
    'supabase/gotrue:v2',
    [
      'API_EXTERNAL_URL=https://api.example.com',
      'GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:default-password@db:5432/postgres',
      'GOTRUE_JWT_SECRET=default-secret',
      'GOTRUE_JWT_ISSUER=https://api.example.com/auth/v1',
      'GOTRUE_SAML_EXTERNAL_URL=https://api.example.com/auth/v1',
      'GOTRUE_EXTERNAL_GITHUB_REDIRECT_URI=https://api.example.com/auth/v1/callback',
      'GOTRUE_SITE_URL=https://app.example.com',
    ],
    {
      Mounts: [
        {
          Type: 'volume',
          Name: 'default_auth-config',
          Destination: '/etc/auth.d',
        },
      ],
    }
  ),
  rest: container('postgrest/postgrest:v14', [
    'PGRST_DB_URI=postgres://authenticator:default-password@db:5432/postgres',
    'PGRST_JWT_SECRET=default-secret',
    'PGRST_APP_SETTINGS_JWT_SECRET=default-secret',
    'PGRST_DB_SCHEMAS=public,storage,graphql_public,project_old',
  ]),
  storage: container('supabase/storage-api:v1', [
    'ANON_KEY=default-anon-key-000000',
    'SERVICE_KEY=default-service-key-0000',
    'POSTGREST_URL=http://rest:3000',
    'PGRST_JWT_SECRET=default-secret',
    'AUTH_JWT_SECRET=default-secret',
    'DATABASE_URL=postgres://supabase_storage_admin:default-password@db:5432/postgres',
    'ENABLE_IMAGE_TRANSFORMATION=true',
    'FILE_STORAGE_BACKEND_PATH=/var/lib/storage',
    'VECTOR_ENABLED=true',
    'VECTOR_DATABASE_URL=postgres://supabase_storage_admin:default-password@db:5432/postgres?options=-c%20search_path%3Dstorage,extensions,public',
    'ICEBERG_ENABLED=true',
  ]),
}

const secrets = {
  jwtSecret: 'a'.repeat(64),
  dbPassword: 'b'.repeat(48),
  anonKey: 'anon.key.of-the-project',
  serviceKey: 'service.key.of-the-project',
}

const build = (overrides = {}) =>
  buildProjectContainers({
    ref: 'acmeshop',
    base,
    network: 'default-network',
    secrets,
    apiExternalUrl: 'https://api.example.com/',
    ...overrides,
  })

const env = (item) =>
  Object.fromEntries(
    item.body.Env.map((line) => [
      line.slice(0, line.indexOf('=')),
      line.slice(line.indexOf('=') + 1),
    ])
  )

describe('project refs', () => {
  it('accepts lowercase letters and digits only', () => {
    expect(assertProjectRef('acmeshop')).toBe('acmeshop')
    for (const bad of ['default', 'Acme', 'a-b-c-d', 'abc', '1abcd', '../etc', 'a b c d', '']) {
      expect(() => assertProjectRef(bad)).toThrow()
    }
  })

  it('names every container and volume after the project', () => {
    expect(projectNames('acmeshop').db).toBe('socket-acmeshop-db')
    expect(projectVolumes('acmeshop')).toEqual([
      'socket-acmeshop-db-data',
      'socket-acmeshop-db-config',
      'socket-acmeshop-storage-data',
      'socket-acmeshop-storage-config',
    ])
  })
})

describe('buildProjectContainers', () => {
  it('starts the database first and gives every container its own name on the shared network', () => {
    const containers = build()
    expect(containers.map((item) => item.role)).toEqual(['db', 'auth', 'rest', 'storage'])
    for (const item of containers) {
      expect(item.name).toBe(`socket-acmeshop-${item.role}`)
      expect(item.body.Labels).toEqual({
        'socket.project': 'acmeshop',
        'socket.role': item.role,
      })
      expect(item.body.HostConfig.NetworkMode).toBe('default-network')
      expect(item.body.NetworkingConfig.EndpointsConfig['default-network'].Aliases).toEqual([
        item.name,
      ])
    }
  })

  it('leaves none of the default secrets or hosts in a project container', () => {
    const all = JSON.stringify(build())
    expect(all).not.toContain('default-password')
    expect(all).not.toContain('default-secret')
    expect(all).not.toContain('default-anon-key')
    expect(all).not.toContain('default-service-key')
    expect(all).not.toContain('@db:')
    expect(all).not.toContain('http://rest:3000')
  })

  it('gives the database its own data, the start scripts without the AI tables, and a memory limit', () => {
    const [db] = build({ dbMemoryMb: 768 })
    expect(db.body.HostConfig.Binds).toEqual([
      '/srv/socket/volumes/db/roles.sql:/docker-entrypoint-initdb.d/init-scripts/099-roles.sql:ro,z',
      'socket-acmeshop-db-data:/var/lib/postgresql/data',
      'socket-acmeshop-db-config:/etc/postgresql-custom',
    ])
    expect(db.body.HostConfig.Memory).toBe(768 * 1024 * 1024)
    expect(env(db).POSTGRES_PASSWORD).toBe(secrets.dbPassword)
    expect(env(db).JWT_SECRET).toBe(secrets.jwtSecret)
  })

  it('points Auth at the project database, its public address and its own settings folder', () => {
    const auth = build()[1]
    expect(env(auth).GOTRUE_DB_DATABASE_URL).toBe(
      `postgres://supabase_auth_admin:${secrets.dbPassword}@socket-acmeshop-db:5432/postgres`
    )
    expect(env(auth).API_EXTERNAL_URL).toBe('https://api.example.com/projects/acmeshop')
    // even when the default Auth names its own address in them
    for (const key of [
      'GOTRUE_JWT_ISSUER',
      'GOTRUE_SAML_EXTERNAL_URL',
      'GOTRUE_CUSTOM_OAUTH_EXTERNAL_URL',
    ]) {
      expect(env(auth)[key], key).toBe('https://api.example.com/projects/acmeshop/auth/v1')
    }
    expect(env(auth).GOTRUE_EXTERNAL_GITHUB_REDIRECT_URI).toBe(
      'https://api.example.com/projects/acmeshop/auth/v1/callback'
    )
    expect(env(auth).GOTRUE_SITE_URL).toBe('https://app.example.com')
    expect(auth.body.HostConfig.Binds).toEqual(['default_auth-config:/etc/auth-config:ro'])
    expect(auth.body.Cmd).toEqual(['auth', '-d', '/etc/auth-config/projects/acmeshop'])
  })

  it('exposes only the standard schemas and keeps files in the project volume', () => {
    const [, , rest, storage] = build()
    expect(env(rest).PGRST_DB_SCHEMAS).toBe('public,storage,graphql_public')
    expect(env(storage).POSTGREST_URL).toBe('http://socket-acmeshop-rest:3000')
    expect(env(storage).AUTH_JWT_SECRET).toBe(secrets.jwtSecret)
    expect(env(storage).ENABLE_IMAGE_TRANSFORMATION).toBe('false')
    expect(storage.body.HostConfig.Binds).toEqual([
      'socket-acmeshop-storage-data:/var/lib/storage',
      'socket-acmeshop-storage-config:/etc/socket-config:ro',
    ])
  })

  it("keeps vector buckets in the project's own database", () => {
    const storage = build()[3]
    expect(env(storage).VECTOR_DATABASE_URL).toBe(
      `postgres://supabase_storage_admin:${secrets.dbPassword}@socket-acmeshop-db:5432/postgres?options=-c%20search_path%3Dstorage,extensions,public`
    )
    expect(JSON.stringify(storage.body)).not.toContain('default-password')
  })

  it('gives Storage the catalog of analytics buckets to read, and the start command that loads it', () => {
    const cmd = ['node', '--import', 'data:text/javascript,1', 'dist/start/server.js']
    const storage = build({
      base: {
        ...base,
        storage: {
          ...base.storage,
          Config: { ...base.storage.Config, Cmd: cmd },
          Mounts: [
            {
              Type: 'volume',
              Name: 'socket-storage',
              Destination: '/var/lib/storage',
            },
            {
              Type: 'volume',
              Name: 'default_default_storage-catalog',
              Destination: '/opt/socket',
            },
          ],
        },
      },
    })[3]
    expect(storage.body.HostConfig.Binds).toEqual([
      'socket-acmeshop-storage-data:/var/lib/storage',
      'default_default_storage-catalog:/opt/socket:ro',
      'socket-acmeshop-storage-config:/etc/socket-config:ro',
    ])
    expect(storage.body.Cmd).toEqual(cmd)
  })

  it('prepares a database for Storage with statements that can run again', () => {
    for (const sql of STORAGE_PREPARE_SQL) expect(sql).toMatch(/^CREATE \w+ IF NOT EXISTS |^GRANT |GRANT CREATE ON DATABASE %I/)
  })

  it('refuses weak secrets and a database too small to start', () => {
    expect(() => build({ secrets: { ...secrets, dbPassword: 'short' } })).toThrow(/dbPassword/)
    expect(() =>
      build({
        secrets: { ...secrets, jwtSecret: 'has spaces and "quotes" in it' },
      })
    ).toThrow(/jwtSecret/)
    expect(() => build({ dbMemoryMb: 64 })).toThrow(/256 MB/)
  })
})

// The gateway file of this repository, which has the sign-in limit
const REAL_KONG = readFileSync(resolve(process.cwd(), '../../../volumes/api/kong.yml'), 'utf8')

const KONG = `_format_version: '2.1'

consumers:
  - username: anon
    keyauth_credentials:
      - key: default-anon

acls:
  - consumer: anon
    group: anon

services:
  - name: rest-v1
    url: http://rest:3000
    routes:
      - name: rest-v1-route
        paths:
          - /rest/v1
    plugins:
      - name: cors
        config:
          origins:
            - 'https://app.example.com'
`

describe('a route of a project', () => {
  it('waits as long as Kong does unless it asks for longer', () => {
    const plain = service('abcdefghijklmnopqrst', [], 'rest', 'http://x:3000', '/rest/v1', [])
    expect(plain).not.toContain('read_timeout')
    const slow = service('abcdefghijklmnopqrst', [], 'functions', 'http://x:9000', '/functions/v1/', [], {
      readTimeoutSeconds: 160,
    })
    expect(slow).toContain('    url: http://x:9000\n    read_timeout: 160000\n    routes:')
    for (const bad of [0, -5, 1.5, 'abc', 99999]) {
      expect(
        service('abcdefghijklmnopqrst', [], 'x', 'http://x', '/x', [], { readTimeoutSeconds: bad })
      ).not.toContain('read_timeout')
    }
  })
})

describe('an upload from a page on another address', () => {
  it('may bring every header that storage-js sends, in the first project and in every other', () => {
    const first = REAL_KONG.slice(REAL_KONG.indexOf('- name: storage-v1'))
    const others = mergeKongConfig(KONG, [{ ref: 'acmeshop', anonKey: secrets.anonKey, serviceKey: secrets.serviceKey }])
    const other = others.slice(others.indexOf('- name: p-acmeshop-storage'))
    for (const part of [first, other]) {
      const allowed = part.slice(part.indexOf('headers:'), part.indexOf('exposed_headers:'))
      for (const name of ['cache-control', 'x-metadata', 'x-upsert', 'x-client-info', 'apikey']) {
        expect(allowed).toMatch(new RegExp(`- '?${name}'?\\n`))
      }
    }
  })
})

describe('mergeKongConfig', () => {
  const project = {
    ref: 'acmeshop',
    anonKey: secrets.anonKey,
    serviceKey: secrets.serviceKey,
  }

  it('returns the configuration unchanged when there are no projects', () => {
    expect(mergeKongConfig(KONG, [])).toBe(KONG)
  })

  it('adds keys, groups and routes of a project and keeps the default ones', () => {
    const merged = mergeKongConfig(KONG, [project])
    expect(merged).toContain('  - username: anon\n')
    expect(merged).toContain('          - /rest/v1\n')
    expect(merged).toContain(
      `  - username: p_acmeshop_anon\n    keyauth_credentials:\n      - key: ${secrets.anonKey}`
    )
    expect(merged).toContain('  - consumer: p_acmeshop_service\n    group: p_acmeshop_admin')
    expect(merged).toContain('    url: http://socket-acmeshop-rest:3000\n')
    expect(merged).toContain('          - /projects/acmeshop/rest/v1\n')
    expect(merged).toContain('          - /projects/acmeshop/auth/v1/verify\n')
    expect(merged).toContain('          - /projects/acmeshop/storage/v1\n')
    // GraphQL goes to the project's own PostgREST, with the schema header and the key check
    const graphql = merged.slice(merged.indexOf('- name: p-acmeshop-graphql'))
    expect(graphql).toContain('    url: http://socket-acmeshop-rest:3000/rpc/graphql\n')
    expect(graphql).toContain('          - /projects/acmeshop/graphql/v1\n')
    expect(graphql.slice(0, graphql.indexOf('- name: p-acmeshop-storage'))).toContain('name: key-auth')
    // each top-level section still appears once
    for (const key of ['consumers', 'acls', 'services']) {
      expect(merged.match(new RegExp(`^${key}:`, 'gm'))).toHaveLength(1)
    }
  })

  it('lets only the project groups through the project routes', () => {
    const merged = mergeKongConfig(KONG, [project])
    const rest = merged.slice(
      merged.indexOf('- name: p-acmeshop-rest'),
      merged.indexOf('- name: p-acmeshop-storage')
    )
    expect(rest).toContain('            - p_acmeshop_admin\n            - p_acmeshop_anon')
    expect(rest).not.toMatch(/^\s+- (admin|anon)$/m)
  })

  it('copies the sign-in limit of the default Auth route onto a project', () => {
    const guard = readSignInGuard(REAL_KONG)
    expect(guard).toContain('- name: pre-function')
    expect(guard).toContain('socket_signin_keys')
    const merged = mergeKongConfig(REAL_KONG, [project])
    const auth = merged.slice(
      merged.indexOf('- name: p-acmeshop-auth\n'),
      merged.indexOf('- name: p-acmeshop-rest')
    )
    expect(auth).toContain(guard)
    // the copy is a plugin of the service, not of the one before it
    expect(auth.indexOf(guard)).toBeGreaterThan(auth.indexOf('- p_acmeshop_anon'))
  })

  it('adds no sign-in limit when the gateway file has none', () => {
    expect(readSignInGuard(KONG)).toBe('')
    expect(mergeKongConfig(KONG, [project])).not.toContain('socket_signin_keys')
  })

  it('gives the list of tables and functions of a project to its service key only', () => {
    const merged = mergeKongConfig(KONG, [project])
    const root = merged.slice(
      merged.indexOf('- name: p-acmeshop-rest-root\n'),
      merged.indexOf('- name: p-acmeshop-rest\n')
    )
    expect(root).toContain("          - '/projects/acmeshop/rest/v1/?$'\n")
    expect(root).toContain('            - p_acmeshop_admin')
    expect(root).not.toContain('p_acmeshop_anon')
  })

  it('tells browsers not to run scripts in files from a project', () => {
    const merged = mergeKongConfig(KONG, [project])
    const storage = merged.slice(merged.indexOf('- name: p-acmeshop-storage'))
    expect(storage).toContain(
      `kong.response.set_header('Content-Security-Policy', [[${FILE_CONTENT_POLICY}]])`
    )
    expect(storage).toContain("kong.response.set_header('X-Content-Type-Options', 'nosniff')")
    expect(FILE_CONTENT_POLICY).toContain("script-src 'none'")
    expect(FILE_CONTENT_POLICY).toContain("form-action 'none'")
    // only the storage route gets them
    expect(merged.match(/Content-Security-Policy/g)).toHaveLength(1)
  })

  it('opens the Auth addresses that providers and other apps call without a key', () => {
    const merged = mergeKongConfig(KONG, [project])
    for (const [name, path] of [
      ['callback', '/auth/v1/callback'],
      ['sso-acs', '/auth/v1/sso/saml/acs'],
      ['well-known-oauth', '/auth/v1/.well-known/oauth-authorization-server'],
      ['oauth-token', '/auth/v1/oauth/token$'],
    ]) {
      const start = merged.indexOf(`- name: p-acmeshop-auth-${name}\n`)
      expect(start, name).toBeGreaterThan(-1)
      const route = merged.slice(start, merged.indexOf('\n  - name: p-acmeshop-', start + 1))
      // A path that ends in a dollar sign is a pattern, and is quoted
      const full = `/projects/acmeshop${path}`
      expect(route).toContain(`- ${full.endsWith('$') ? `'${full}'` : full}\n`)
      expect(route).not.toContain('key-auth')
    }
    // Consent is given by a signed-in user, so it stays behind the key
    expect(merged).not.toContain('/oauth/authorizations')
  })

  it('uses the cross-origin setting of the default routes', () => {
    expect(readCorsOrigin(KONG)).toBe('https://app.example.com')
    expect(mergeKongConfig(KONG, [project])).toContain(
      "            - 'https://app.example.com'\n          methods:"
    )
  })

  it('answers under the IDs people gave a project too, with the same services and keys', () => {
    const merged = mergeKongConfig(KONG, [{ ...project, aliases: ['acme-shop', 'old-shop'] }])
    for (const path of ['/rest/v1', '/auth/v1', '/auth/v1/verify', '/storage/v1']) {
      expect(merged).toContain(
        `          - /projects/acmeshop${path}\n          - /projects/acme-shop${path}\n          - /projects/old-shop${path}\n`
      )
    }
    // Nothing on the server is named after an ID that can change
    expect(merged).not.toMatch(/socket-acme-shop|p-acme-shop|p_acme-shop/)
    expect(merged.match(/- name: p-acmeshop-rest$/gm)).toHaveLength(1)
  })

  it('refuses IDs that could change the configuration or lead to two projects', () => {
    const other = { ...project, ref: 'blogblog' }
    for (const alias of ['x\n  - evil', 'a b', '../up', 'ab', 'default', 'Shop', 'a/b', 'a--b']) {
      expect(() => mergeKongConfig(KONG, [{ ...project, aliases: [alias] }])).toThrow()
    }
    expect(() => mergeKongConfig(KONG, [project, { ...other, aliases: ['acmeshop'] }])).toThrow(
      /twice/
    )
    expect(() =>
      mergeKongConfig(KONG, [
        { ...project, aliases: ['shop'] },
        { ...other, aliases: ['shop'] },
      ])
    ).toThrow(/twice/)
  })

  it('refuses refs and keys that could change the configuration', () => {
    expect(() => mergeKongConfig(KONG, [{ ...project, ref: 'x\n  - evil' }])).toThrow()
    expect(() => mergeKongConfig(KONG, [{ ...project, anonKey: 'key\n      - other' }])).toThrow()
    expect(() => mergeKongConfig(KONG, [project, project])).toThrow(/twice/)
    expect(() => mergeKongConfig('nothing here', [project])).toThrow(/consumers/)
  })
})

describe('the limit on the number of projects', () => {
  it('is 5 unless the operator sets a whole number', () => {
    expect(maxProjects(undefined)).toBe(5)
    expect(maxProjects('')).toBe(5)
    expect(maxProjects('12')).toBe(12)
    expect(maxProjects(' 3 ')).toBe(3)
    expect(maxProjects('0')).toBe(0)
  })

  it('never becomes "no limit" through a wrong value', () => {
    for (const value of ['-1', 'many', '2.5', '1e9', 'Infinity', '99999']) {
      expect(maxProjects(value), value).toBe(5)
    }
  })

  it('counts a project once, by its database container, and nothing else on the server', () => {
    expect(
      projectRefsFromContainerNames([
        '/socket-bbbbbbbb-db',
        '/socket-bbbbbbbb-auth',
        '/socket-aaaaaaaa-db',
        '/default-db',
        '/socket-proxy',
        '/my-socket-aaaaaaaa-db',
        '/socket-UPPER-db',
      ])
    ).toEqual(['aaaaaaaa', 'bbbbbbbb'])
  })
})

describe('starting a service again', () => {
  it('takes a service of the default stack from a fixed list', () => {
    expect(assertRestartableService('storage')).toBe('storage')
    expect(assertRestartableService('realtime')).toBe('realtime')
  })

  it('refuses everything else, so a request can never name a container', () => {
    for (const name of ['db', 'provisioner', 'default-storage', '../storage', '', undefined]) {
      expect(() => assertRestartableService(name), String(name)).toThrow(/Only these services/)
    }
  })
})

describe('mergeKongConfig with API keys made in the dashboard', () => {
  const project = { ref: 'acmeshop', anonKey: secrets.anonKey, serviceKey: secrets.serviceKey }
  const publishable = `sb_publishable_${'a'.repeat(32)}`
  const secret = `sb_secret_${'b'.repeat(32)}`
  const WITH_PLUGIN = `${KONG}
plugins:
  - name: post-function
    config:
      access:
        - |
          -- socket-keys-begin
          local P = { default = { anon = 'default-anon-key.x', service = 'default-service-key.y', legacy = ('' ~= 'off'), keys = {} } }
          -- socket-keys-end
          local p = P['default']
  - name: prometheus
`

  it('lets a default project key into the group of the key it stands for', () => {
    const merged = mergeKongConfig(WITH_PLUGIN, [], {
      keys: [
        { key: publishable, role: 'anon' },
        { key: secret, role: 'service' },
      ],
    })
    expect(merged).toContain(
      `  - username: socket_keys_anon\n    keyauth_credentials:\n      - key: ${publishable}\n`
    )
    expect(merged).toContain('  - consumer: socket_keys_anon\n    group: anon')
    // Only the secret key reaches the routes that take the service key only
    expect(merged).toContain('  - consumer: socket_keys_service\n    group: admin')
    expect(merged).not.toContain(`socket_keys_anon\n    group: admin`)
  })

  it('writes the key table between the markers and keeps the code after it', () => {
    const merged = mergeKongConfig(
      WITH_PLUGIN,
      [{ ...project, legacy: false, keys: [{ key: secret, role: 'service' }] }],
      { legacy: true, keys: [{ key: publishable, role: 'anon' }] }
    )
    const table = merged.slice(
      merged.indexOf('-- socket-keys-begin'),
      merged.indexOf('-- socket-keys-end')
    )
    expect(table).toContain(
      `P['default'] = { anon = 'default-anon-key.x', service = 'default-service-key.y', legacy = true, keys = { ['${publishable}'] = 'anon' } }`
    )
    expect(table).toContain(
      `P['acmeshop'] = { anon = '${secrets.anonKey}', service = '${secrets.serviceKey}', legacy = false, keys = { ['${secret}'] = 'service' } }`
    )
    expect(merged).toContain("          -- socket-keys-end\n          local p = P['default']\n")
    expect(merged.trimEnd().endsWith('- name: prometheus')).toBe(true)
    // The project's own key joins the project's own consumer, never a default one
    expect(merged).toContain(`      - key: ${secrets.serviceKey}\n      - key: ${secret}\n`)
    expect(merged).not.toContain('socket_keys_service')
  })

  it('records that the first keys of the default project were turned off', () => {
    const merged = mergeKongConfig(WITH_PLUGIN, [], {
      legacy: false,
      keys: [{ key: publishable, role: 'anon' }],
    })
    expect(merged).toContain("P['default'] = { anon = 'default-anon-key.x'")
    expect(merged).toContain('legacy = false')
  })

  it('refuses a key that could break out of the configuration', () => {
    for (const key of ["sb_secret_abc' or 1", 'sb_secret_short', 'header.payload.signature-of-a-signed-token']) {
      expect(() => mergeKongConfig(WITH_PLUGIN, [], { keys: [{ key, role: 'service' }] })).toThrow()
    }
    expect(() =>
      mergeKongConfig(WITH_PLUGIN, [], { keys: [{ key: secret, role: 'admin' }] })
    ).toThrow()
  })

  it('knows a project by the IDs people gave it too', () => {
    const merged = mergeKongConfig(
      WITH_PLUGIN,
      [{ ...project, aliases: ['acme-shop'], keys: [{ key: publishable, role: 'anon' }] }],
      {}
    )
    expect(merged).toContain("P['acme-shop'] = P['acmeshop']")
    expect(merged).toContain('/projects/acme-shop/graphql/v1')
  })

  it('says so when the gateway file is from before dashboard keys', () => {
    expect(() =>
      mergeKongConfig(KONG, [], { keys: [{ key: publishable, role: 'anon' }] })
    ).toThrow(/before API keys/)
    // Project routes alone still work on such a file
    expect(mergeKongConfig(KONG, [project])).toContain('/projects/acmeshop/rest/v1')
  })
})

describe('a plan for a joined server', () => {
  const initFiles = Buffer.from('tar').toString('base64')

  it('is accepted by the joined server as built', () => {
    const containers = build({ remote: true, network: 'unused' })
    const accepted = acceptPlan({ ref: 'acmeshop', containers, initFiles })
    expect(accepted.containers.map((item) => item.role).sort()).toEqual(['auth', 'db', 'rest', 'storage'])
  })

  it('names no folder of the main server', () => {
    const containers = build({ remote: true, network: 'unused' })
    for (const item of containers) {
      for (const bind of item.body.HostConfig?.Binds ?? []) {
        expect(bind.startsWith('socket-acmeshop-')).toBe(true)
      }
    }
    expect(JSON.stringify(containers)).not.toContain('/srv/socket')
  })

  it('runs Storage without the catalog of analytics buckets, which is on the main server', () => {
    const storage = build({
      remote: true,
      network: 'unused',
      base: {
        ...base,
        storage: {
          ...base.storage,
          Mounts: [
            ...(base.storage.Mounts ?? []),
            { Type: 'volume', Name: 'default_storage-catalog', Destination: '/opt/socket' },
          ],
        },
      },
    }).find((item) => item.role === 'storage')
    expect(storage.body.HostConfig.Binds.join()).not.toContain('/opt/socket')
    expect(storage.body.Env).toContain('ICEBERG_ENABLED=false')
  })

  it('prepares the database for Storage with statements that cannot stop its start', () => {
    const [first, ...rest] = storageInitScript().trim().split('\n')
    expect(first).toBe('\\set ON_ERROR_STOP off')
    expect(rest).toEqual(STORAGE_PREPARE_SQL.map((sql) => `${sql};`))
    expect(STORAGE_INIT_FILE).toMatch(/^migrations\/[^/]+\.sql$/)
  })

  it('is refused when a host folder is added to it', () => {
    const containers = build({ remote: true, network: 'unused' })
    containers[0].body.HostConfig.Binds = [...(containers[0].body.HostConfig.Binds ?? []), '/:/host']
    expect(() => acceptPlan({ ref: 'acmeshop', containers, initFiles })).toThrow(PlanError)
  })
})

describe('the stand-in for a project on a joined server', () => {
  const relay = () =>
    buildRelayContainer({
      ref: 'acmeshop',
      serverId: 'srv_0123456789ab',
      token: 'a'.repeat(64),
      image: 'studio:1',
      network: 'default-network',
    })

  it('answers under the names of the project services and holds no privileges', () => {
    const { name, body } = relay()
    expect(name).toBe('socket-acmeshop-relay')
    expect(body.NetworkingConfig.EndpointsConfig['default-network'].Aliases).toEqual([
      'socket-acmeshop-db',
      'socket-acmeshop-auth',
      'socket-acmeshop-rest',
      'socket-acmeshop-storage',
    ])
    expect(body.HostConfig.CapDrop).toEqual(['ALL'])
    expect(body.HostConfig.ReadonlyRootfs).toBe(true)
    expect(body.HostConfig.Binds).toBeUndefined()
  })

  it('refuses a server id or token of the wrong shape', () => {
    expect(() => buildRelayContainer({ ref: 'acmeshop', serverId: 'main; rm', token: 'a'.repeat(64) })).toThrow()
    expect(() => buildRelayContainer({ ref: 'acmeshop', serverId: 'srv_0123456789ab', token: 'x' })).toThrow()
  })
})

describe('the start scripts of a database on a joined server', () => {
  const bind = (Destination, Type = 'bind') => ({ Type, Source: '/somewhere', Destination })
  const folder = '/docker-entrypoint-initdb.d'
  const db = {
    Mounts: [
      bind(`${folder}/init-scripts/099-jwt.sql`),
      bind(`${folder}/init-scripts/100-ai-schema.sql`),
      bind(`${folder}/migrations/99-realtime.sql`),
      bind('/var/lib/postgresql/data', 'volume'),
    ],
  }

  it("are Socket's own only: the others come with the image, which can be another version", () => {
    const [, , command] = initScriptsCommand(db)
    expect(command).toContain(
      'tar -c -C /docker-entrypoint-initdb.d/ init-scripts/099-jwt.sql migrations/99-realtime.sql |'
    )
    expect(() => initScriptsCommand({ Mounts: [] })).toThrow('no start scripts')
    const odd = { Mounts: [bind(`${folder}/a b;c.sql`)] }
    expect(() => initScriptsCommand(odd)).toThrow('Not a start script')
  })
})

describe('network bans', () => {
  const project = { ref: 'acmeshop', anonKey: secrets.anonKey, serviceKey: secrets.serviceKey }

  it('denies banned addresses on the project public routes, IPv4 and IPv6', () => {
    const merged = mergeKongConfig(KONG, [
      { ...project, networkBans: ['203.0.113.5', '2001:db8::/48'] },
    ])
    const rest = merged.slice(
      merged.indexOf('- name: p-acmeshop-rest'),
      merged.indexOf('- name: p-acmeshop-graphql')
    )
    expect(rest).toContain('name: ip-restriction')
    expect(rest).toContain("- '203.0.113.5'")
    expect(rest).toContain("- '2001:db8::/48'")
    // On the auth and storage routes too
    expect(merged.slice(merged.indexOf('- name: p-acmeshop-auth\n'))).toContain('name: ip-restriction')
    expect(merged.slice(merged.indexOf('- name: p-acmeshop-storage'))).toContain('name: ip-restriction')
  })

  it('adds no restriction when a project has no bans', () => {
    expect(mergeKongConfig(KONG, [project])).not.toContain('name: ip-restriction')
    expect(mergeKongConfig(KONG, [{ ...project, networkBans: [] }])).not.toContain('name: ip-restriction')
  })

  it('leaves a malformed entry out instead of writing it into the gateway', () => {
    const merged = mergeKongConfig(KONG, [{ ...project, networkBans: ['not an ip', '203.0.113.9'] }])
    expect(merged).toContain("- '203.0.113.9'")
    expect(merged).not.toContain('not an ip')
  })
})

describe('network bans on the first project', () => {
  const BASE = `_format_version: '2.1'

consumers:
  - username: anon
    keyauth_credentials:
      - key: default-anon

acls:
  - consumer: anon
    group: anon

services:
  - name: rest-v1
    url: http://rest:3000
    routes:
      - name: rest-v1-route
        paths:
          - /rest/v1
    plugins:
      - name: cors
        config:
          origins:
            - '*'
  - name: dashboard
    url: http://studio:3000
    routes:
      - name: dashboard-route
        paths:
          - /

plugins:
  - name: post-function
    config:
      access: []
`

  it('attaches ip-restriction to the default public services, not the dashboard', () => {
    const merged = mergeKongConfig(BASE, [], { networkBans: ['203.0.113.5'] })
    expect(merged).toContain('  - name: ip-restriction\n    service: rest-v1')
    expect(merged).not.toContain('service: dashboard')
    expect(merged).toContain("- '203.0.113.5'")
  })

  it('covers the IPv4-mapped form as pure hex, so a ::ffff client is caught', () => {
    const merged = mergeKongConfig(BASE, [], { networkBans: ['203.0.113.5'] })
    expect(merged).toContain("- '::ffff:cb00:7105/128'")
    expect(merged).not.toContain('::ffff:203.0.113.5')
    // a range keeps its prefix, mapped into the v6 space
    const ranged = mergeKongConfig(BASE, [], { networkBans: ['203.0.113.0/24'] })
    expect(ranged).toContain("- '::ffff:cb00:7100/120'")
  })

  it('adds nothing when the default project has no bans', () => {
    expect(mergeKongConfig(BASE, [], { networkBans: [] })).not.toContain('ip-restriction')
    expect(mergeKongConfig(BASE, [])).toBe(BASE)
  })

  it('maps the IPv4 form for a non-default project too', () => {
    const merged = mergeKongConfig(KONG, [
      { ref: 'acmeshop', anonKey: secrets.anonKey, serviceKey: secrets.serviceKey, networkBans: ['203.0.113.5'] },
    ])
    expect(merged).toContain("- '::ffff:cb00:7105/128'")
  })

  it('strips the start-time ban plugin from the real base and pushes ip-restriction instead', () => {
    // The real base file carries the socket-default-bans pre-function (enforced only until the
    // first push); the pushed config must drop it and carry the live ip-restriction.
    expect(REAL_KONG).toContain('# socket-default-bans:start')
    const banned = mergeKongConfig(REAL_KONG, [], { networkBans: ['203.0.113.5'] })
    expect(banned).not.toContain('socket-default-bans')
    expect(banned).not.toContain("[[${SOCKET_DEFAULT_BANS}]]")
    expect(banned).toContain('name: ip-restriction')
    // and with no bans the block is still gone, so a lifted ban cannot linger
    const none = mergeKongConfig(REAL_KONG, [])
    expect(none).not.toContain('socket-default-bans')
  })
})

describe('limits of a project', () => {
  it('gives the database all of it and every other service half', () => {
    const MB = 1024 * 1024
    expect(limitUpdate({ cpus: 0.5, memoryMb: 1024 }, true)).toEqual({ NanoCpus: 5e8, Memory: 1024 * MB, MemorySwap: 2048 * MB })
    expect(limitUpdate({ cpus: null, memoryMb: 300 })).toEqual({ NanoCpus: 0, Memory: 256 * MB, MemorySwap: 512 * MB })
    expect(limitUpdate({ memoryMb: null })).toEqual({})
    expect(() => limitUpdate({ cpus: 0 })).toThrow()
    expect(() => limitUpdate({ memoryMb: 8 })).toThrow()
  })

  it('leaves a container alone that has them', () => {
    const update = limitUpdate({ cpus: 1 })
    expect(needsLimits({ HostConfig: { NanoCpus: 1e9 } }, update)).toBe(false)
    expect(needsLimits({ HostConfig: {} }, update)).toBe(true)
    expect(needsLimits({ HostConfig: {} }, limitUpdate({ cpus: null }))).toBe(false)
  })
})
