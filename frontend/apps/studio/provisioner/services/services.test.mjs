import { describe, expect, it, vi } from 'vitest'

import { mergeKongConfig } from '../kong.mjs'
import { containerWithEnv, envDifference, envToMap } from '../spec.mjs'
import {
  allServiceVolumes,
  coreEnvFor,
  coreOnKeylessNetwork,
  describeServices,
  enabledServices,
  missingFor,
  normalizeServices,
  SERVICE_ROLES,
  serviceContext,
  SERVICES,
} from './index.mjs'
import { tenantBody } from './realtime.mjs'

const container = (image, env, extra = {}) => ({
  Config: { Image: image, Env: env, Cmd: ['run'], Entrypoint: null, Healthcheck: { Test: ['ok'] } },
  Mounts: [],
  ...extra,
})

const aiEnv = [
  'DATABASE_URL=postgres://supabase_admin:default-password@db:5432/postgres',
  'JWT_SECRET=default-secret',
  'SERVICE_ROLE_KEY=default-service-key-0000',
  'SUPABASE_URL=http://kong:8000',
  'STORAGE_PUBLIC_URL=',
  'CELERY_BROKER_URL=redis://redis:6379/0',
  'CELERY_RESULT_BACKEND=redis://redis:6379/0',
  'SPARSE_INDEX_PATH=/data/sparse_indexes',
  'OPENAI_API_KEY=server-wide-model-key',
  'API_KEY_ENCRYPTION_KEY=default-encryption-key',
  'PROJECT_ID=default',
]

const base = {
  db: container('supabase/postgres:15', ['POSTGRES_PASSWORD=default-password', 'POSTGRES_DB=postgres'], {
    Mounts: [
      {
        Type: 'bind',
        Source: '/srv/socket/volumes/db/ai_schema.sql',
        Destination: '/docker-entrypoint-initdb.d/init-scripts/100-ai-schema.sql',
      },
    ],
  }),
  storage: container('supabase/storage-api:v1', [
    'ENABLE_IMAGE_TRANSFORMATION=false',
    'IMGPROXY_URL=http://imgproxy:5001',
    'FILE_STORAGE_BACKEND_PATH=/var/lib/storage',
  ]),
  realtime: container('supabase/realtime:v2', ['PORT=4000', 'API_JWT_SECRET=default-secret']),
  imgproxy: container('darthsim/imgproxy:v3', ['IMGPROXY_BIND=imgproxy-internal:5001', 'IMGPROXY_LOCAL_FILESYSTEM_ROOT=/']),
  'project-api': container('powabase-ai:0.4.0', aiEnv),
  'project-worker': container('powabase-ai:0.4.0', aiEnv, { Config: { Image: 'powabase-ai:0.4.0', Env: aiEnv, Cmd: ['celery'], Entrypoint: null, Healthcheck: null } }),
  redis: container('redis:8.4-alpine', []),
  functions: container(
    'supabase/edge-runtime:v1',
    [
      'SOCKET_PROJECT_REF=default',
      'SOCKET_API_URL=http://kong:8000',
      'SOCKET_PUBLIC_URL=https://api.example.com',
      'SOCKET_ANON_KEY=default-anon-key',
      'SOCKET_SERVICE_KEY=default-service-key-0000',
      'SOCKET_JWT_SECRET=default-secret',
      'SOCKET_FUNCTIONS_TIMEOUT_SECONDS=150',
    ],
    {
      Mounts: [
        { Type: 'volume', Name: 'app_functions-runtime', Destination: '/runtime' },
        { Type: 'volume', Name: 'app_functions-cache', Destination: '/var/lib/socket-functions' },
      ],
      HostConfig: { Memory: 512 * 1024 * 1024, PidsLimit: 256 },
      NetworkSettings: { Networks: { 'default-functions-network': {} } },
    }
  ),
}

const secrets = {
  jwtSecret: 'a'.repeat(64),
  dbPassword: 'b'.repeat(48),
  anonKey: 'anon.key.of-the-project',
  serviceKey: 'service.key.of-the-project',
}
const aiEncryptionKey = `${'k'.repeat(43)}=`

const context = (overrides = {}) =>
  serviceContext({
    ref: 'acmeshop',
    base,
    network: 'default-network',
    secrets,
    serviceSecrets: { aiEncryptionKey },
    apiExternalUrl: 'https://api.example.com/',
    ...overrides,
  })

const service = (name) => SERVICES.find((item) => item.name === name)
const env = (item) =>
  Object.fromEntries(
    item.body.Env.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  )

describe('the switches', () => {
  it('lists every service, off unless switched on', () => {
    expect(normalizeServices(undefined)).toEqual({
      realtime: false,
      functions: false,
      images: false,
      ai: false,
    })
    expect(normalizeServices({ ai: true })).toEqual({
      realtime: false,
      functions: false,
      images: false,
      ai: true,
    })
  })

  it('refuses a service that does not exist and a value that is not on or off', () => {
    expect(() => normalizeServices({ shell: true })).toThrow('no service named "shell"')
    expect(() => normalizeServices({ ai: 'yes' })).toThrow('true or false')
    expect(() => normalizeServices(['ai'])).toThrow()
  })

  it('reads stored switches without failing on a name it does not know', () => {
    expect(enabledServices({ ai: true, gone: true }).map((item) => item.name)).toEqual(['ai'])
    expect(enabledServices(null)).toEqual([])
  })

  it('says what each service costs and whether this server can run it', () => {
    const listed = describeServices({ ...base, 'project-worker': null })
    expect(listed.map((item) => [item.name, item.available])).toEqual([
      ['realtime', true],
      ['functions', true],
      ['images', true],
      ['ai', false],
    ])
    expect(listed[3].missing).toEqual(['project-worker'])
    expect(listed[0].memoryMb).toBe(0)
    expect(listed[3].memoryMb).toBeGreaterThanOrEqual(900)
    expect(missingFor(service('images'), { ...base, imgproxy: null })).toEqual(['imgproxy'])
  })

  it('names every container and volume of a service after the project', () => {
    expect(SERVICE_ROLES).toEqual(['functions', 'imgproxy', 'ai-redis', 'ai-api', 'ai-worker'])
    expect(allServiceVolumes('acmeshop')).toEqual([
      'socket-acmeshop-functions-cache',
      'socket-acmeshop-ai-indexes',
    ])
  })
})

describe('image resizing', () => {
  it('gets a resizer that can read this project\'s files only, with a memory limit', () => {
    const [imgproxy] = service('images').containers(context())
    expect(imgproxy.name).toBe('socket-acmeshop-imgproxy')
    expect(imgproxy.body.Image).toBe('darthsim/imgproxy:v3')
    expect(imgproxy.body.HostConfig.Binds).toEqual(['socket-acmeshop-storage-data:/var/lib/storage:ro'])
    expect(imgproxy.body.HostConfig.Memory).toBe(256 * 1024 * 1024)
    // It asks for no key: no network that a project's database is on
    expect(imgproxy.body.HostConfig.NetworkMode).toBe('default-project-images')
    expect(Object.keys(imgproxy.body.NetworkingConfig.EndpointsConfig)).toEqual([
      'default-project-images',
    ])
    expect(envToMap(imgproxy.body.Env).get('IMGPROXY_BIND')).toBe(':5001')
    expect(coreOnKeylessNetwork({ images: true })).toEqual({ storage: true })
    expect(coreOnKeylessNetwork({ images: false, ai: true })).toEqual({ storage: false })
    expect(imgproxy.body.Labels).toEqual({ 'socket.project': 'acmeshop', 'socket.role': 'imgproxy' })
  })

  it('points the project\'s storage at its own resizer, never at the default one', () => {
    const on = coreEnvFor(context(), { realtime: false, images: true, ai: false })
    expect(on.storage).toEqual({
      ENABLE_IMAGE_TRANSFORMATION: 'true',
      IMGPROXY_URL: 'http://socket-acmeshop-imgproxy:5001',
    })
    const off = coreEnvFor(context(), { realtime: false, images: false, ai: false })
    expect(off.storage).toEqual({ ENABLE_IMAGE_TRANSFORMATION: 'false' })
  })
})

describe('server functions', () => {
  const runtime = (overrides) => service('functions').containers(context(overrides))[0]

  it('runs a runtime of the project\'s own, with the project\'s keys and address', () => {
    const container = runtime()
    expect(container.name).toBe('socket-acmeshop-functions')
    expect(env(container)).toMatchObject({
      SOCKET_PROJECT_REF: 'acmeshop',
      SOCKET_API_URL: 'http://kong:8000/projects/acmeshop',
      SOCKET_PUBLIC_URL: 'https://api.example.com/projects/acmeshop',
      SOCKET_ANON_KEY: secrets.anonKey,
      SOCKET_SERVICE_KEY: secrets.serviceKey,
      SOCKET_JWT_SECRET: secrets.jwtSecret,
      SOCKET_FUNCTIONS_TIMEOUT_SECONDS: '150',
    })
    const text = JSON.stringify(container.body)
    for (const leak of ['default-secret', 'default-service-key', 'default-anon-key', secrets.dbPassword]) {
      expect(text).not.toContain(leak)
    }
  })

  it('keeps people\'s code apart: no stack network, no privileges, nothing to write but its cache', () => {
    const { HostConfig, NetworkingConfig } = runtime().body
    expect(HostConfig).toMatchObject({
      NetworkMode: 'default-functions-network',
      Binds: [
        'app_functions-runtime:/runtime:ro',
        'socket-acmeshop-functions-cache:/var/lib/socket-functions',
      ],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
      Memory: 512 * 1024 * 1024,
      PidsLimit: 256,
    })
    expect(Object.keys(NetworkingConfig.EndpointsConfig)).toEqual(['default-functions-network'])
  })

  it('does not start where the default service shares the stack\'s network or has no scripts', () => {
    const changed = (extra) => ({ base: { ...base, functions: { ...base.functions, ...extra } } })
    expect(() =>
      runtime(changed({ NetworkSettings: { Networks: { 'default-network': {} } } }))
    ).toThrow('network')
    expect(() => runtime(changed({ Mounts: [] }))).toThrow('scripts')
  })

  it('has an address that asks for no key, only while it is on', () => {
    const project = { ref: 'acmeshop', anonKey: secrets.anonKey, serviceKey: secrets.serviceKey }
    const yaml = 'consumers:\nacls:\nservices:\n'
    const on = mergeKongConfig(yaml, [{ ...project, services: { functions: true } }])
    const route = on.slice(on.indexOf('- name: p-acmeshop-functions'))
    expect(route).toContain('url: http://socket-acmeshop-functions:9000/')
    expect(route).toContain('read_timeout: 160000')
    expect(route).toContain('- /projects/acmeshop/functions/v1/')
    expect(route.split('\n\n')[0]).not.toContain('plugins:')
    expect(mergeKongConfig(yaml, [project])).not.toContain('p-acmeshop-functions')
  })
})

describe('AI', () => {
  const containers = () => service('ai').containers(context())

  it('starts a queue, an API and a worker of the project\'s own', () => {
    expect(containers().map((item) => item.name)).toEqual([
      'socket-acmeshop-ai-redis',
      'socket-acmeshop-ai-api',
      'socket-acmeshop-ai-worker',
    ])
  })

  it('leaves none of the default project\'s secrets, database or queue in them', () => {
    for (const item of containers()) {
      const text = JSON.stringify(item.body)
      for (const leak of ['default-password', 'default-secret', 'default-service-key', 'default-encryption-key', '@db:5432', 'redis://redis:']) {
        expect(text).not.toContain(leak)
      }
    }
  })

  it('gives the queue a password, because every project\'s database can reach its network', () => {
    const [queue] = containers()
    const password = env(queue).REDISCLI_AUTH
    expect(password).toMatch(/^[0-9a-f]{64}$/)
    expect(queue.body.Cmd).toEqual(['redis-server', '--requirepass', password])
    expect(password).not.toContain(aiEncryptionKey)
  })

  it('leaves the image\'s bundled modules unloaded, which the queue does not use', () => {
    const [queue] = containers()
    expect(queue.body.HostConfig.Tmpfs).toEqual({ '/usr/local/lib/redis/modules': '' })
  })

  it('marks the queue as data-keeping, so its volume is carried and kept, and marks nothing else', () => {
    const [queue, api, worker] = containers()
    expect(queue.body.Labels['socket.keep-data']).toBe('true')
    expect(api.body.Labels['socket.keep-data']).toBeUndefined()
    expect(worker.body.Labels['socket.keep-data']).toBeUndefined()
  })

  it('works on the project database, through the project\'s gateway address, with its own keys', () => {
    const [, api, worker] = containers()
    for (const item of [api, worker]) {
      const values = env(item)
      expect(values.DATABASE_URL).toBe(`postgres://postgres:${secrets.dbPassword}@socket-acmeshop-db:5432/postgres`)
      expect(values.JWT_SECRET).toBe(secrets.jwtSecret)
      expect(values.SERVICE_ROLE_KEY).toBe(secrets.serviceKey)
      expect(values.SUPABASE_URL).toBe('http://kong:8000/projects/acmeshop')
      expect(values.CELERY_BROKER_URL).toMatch(
        /^redis:\/\/:[0-9a-f]{64}@socket-acmeshop-ai-redis:6379\/0$/
      )
      expect(values.API_KEY_ENCRYPTION_KEY).toBe(aiEncryptionKey)
      expect(values.PROJECT_ID).toBe('acmeshop')
      expect(values.SOCKET_AI_SKIP_BACKUP).toBe('yes')
      expect(item.body.HostConfig.Binds).toEqual([
        'socket-acmeshop-ai-indexes:/data/sparse_indexes',
        'socket-acmeshop-code-runner:/run/code-runner:ro',
      ])
    }
    expect(worker.body.Cmd).toEqual(['celery'])
  })

  it('starts without the keys of the server where projects bring their own', () => {
    for (const { role, body } of service('ai').containers(context({ ownProviderKeys: true }))) {
      if (role === 'ai-redis') continue
      const text = body.Env.join('\n')
      expect(text).not.toContain('server-wide-model-key')
      expect(text).toMatch(/^API_KEY_ENCRYPTION_KEY=.+/m)
    }
  })

  it('refuses to start without an encryption key of the project\'s own', () => {
    expect(() => service('ai').containers(context({ serviceSecrets: {} }))).toThrow('aiEncryptionKey')
    expect(() => service('ai').containers(context({ serviceSecrets: { aiEncryptionKey: 'short' } }))).toThrow()
  })

  it('makes the AI tables once, in the project database', async () => {
    const calls = []
    const tools = {
      defaultContainer: (role) => `default-${role}`,
      execIn: async (name, cmd, environment) => {
        calls.push({ name, cmd, environment })
        return { exitCode: 0, output: cmd.includes('-c') ? 'f\n' : '' }
      },
    }
    await service('ai').hooks.before(context(), tools)
    expect(calls).toHaveLength(2)
    expect(calls[1].name).toBe('default-db')
    expect(calls[1].cmd).toContain('socket-acmeshop-db')
    expect(calls[1].cmd.slice(-2)).toEqual(['-f', '/docker-entrypoint-initdb.d/init-scripts/100-ai-schema.sql'])
    // The password travels in the environment of the command, not on its command line
    expect(calls[1].cmd.join(' ')).not.toContain(secrets.dbPassword)
    expect(calls[1].environment).toEqual([`PGPASSWORD=${secrets.dbPassword}`])

    calls.length = 0
    tools.execIn = async (name, cmd) => (calls.push(cmd), { exitCode: 0, output: 't\n' })
    await service('ai').hooks.before(context(), tools)
    expect(calls).toHaveLength(1)
  })
})

describe('Realtime', () => {
  it('adds no container', () => {
    expect(service('realtime').containers(context())).toEqual([])
    expect(service('realtime').memoryMb).toBe(0)
  })

  it('describes the project to the shared service with the project\'s own secret and database', () => {
    const { tenant } = tenantBody(context())
    expect(tenant.external_id).toBe('acmeshop')
    expect(tenant.jwt_secret).toBe(secrets.jwtSecret)
    expect(tenant.extensions[0].settings).toMatchObject({
      db_host: 'socket-acmeshop-db',
      db_port: '5432',
      db_user: 'supabase_admin',
      db_password: secrets.dbPassword,
      publication: 'supabase_realtime',
    })
  })

  it('takes the limits of the default project and never its secret or database', () => {
    const template = {
      external_id: 'realtime-dev',
      jwt_secret: 'encrypted-default-secret',
      max_concurrent_users: 500,
      extensions: [
        { type: 'postgres_cdc_rls', settings: { db_host: 'encrypted', db_password: 'encrypted', region: 'eu-west-1', poll_interval_ms: 250 } },
      ],
    }
    const { tenant } = tenantBody(context(), template)
    expect(tenant.max_concurrent_users).toBe(500)
    expect(tenant.extensions[0].settings.region).toBe('eu-west-1')
    expect(tenant.extensions[0].settings.poll_interval_ms).toBe(250)
    expect(JSON.stringify(tenant)).not.toContain('encrypted')
  })

  it('reaches a database on another server when told where it is', () => {
    const { tenant } = tenantBody(context({ database: { host: '10.0.0.7', port: 6543 } }))
    expect(tenant.extensions[0].settings).toMatchObject({ db_host: '10.0.0.7', db_port: '6543' })
  })

  it('adds, removes and looks up the project in the shared service with a token of the default stack', async () => {
    const calls = []
    const tools = {
      defaultContainer: (role) => `default-${role}`,
      defaultToken: () => 'signed-token',
      fetchJson: async (method, url, body, headers) => {
        calls.push({ method, url, body, headers })
        return { status: method === 'GET' ? 404 : 200, body: null }
      },
    }
    await service('realtime').hooks.after(context(), tools)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET http://default-realtime:4000/api/tenants/realtime-dev',
      'PUT http://default-realtime:4000/api/tenants/acmeshop',
    ])
    expect(calls[1].headers.Authorization).toBe('Bearer signed-token')
    expect(await service('realtime').hooks.status({ ref: 'acmeshop', base }, tools)).toEqual({ state: 'off' })
    await service('realtime').hooks.disable({ ref: 'acmeshop', base }, tools)
    expect(calls.at(-1).method).toBe('DELETE')

    tools.fetchJson = async () => ({ status: 500, body: null })
    await expect(service('realtime').hooks.after(context(), tools)).rejects.toThrow('did not take the project')
  })

  it('waits for Realtime when that is just starting again', async () => {
    vi.useFakeTimers()
    try {
      let asked = 0
      const tools = {
        defaultContainer: (role) => `default-${role}`,
        defaultToken: async () => 'token',
        fetchJson: async (method) => {
          if (++asked < 4) throw new TypeError('fetch failed')
          return { status: 200, body: { data: { max_concurrent_users: 500 }, method } }
        },
      }
      const done = service('realtime').hooks.after(context(), tools)
      await vi.advanceTimersByTimeAsync(5000)
      await done
      expect(asked).toBe(5)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('gateway routes of the services', () => {
  const baseYaml = `_format_version: '2.1'
consumers:
  - username: anon
acls:
  - consumer: anon
    group: anon
services:
  - name: rest-v1
    plugins:
      - name: cors
        config:
          origins:
            - 'https://app.example.com'
`
  const project = (services) => ({
    ref: 'acmeshop',
    anonKey: 'anon.key.of-the-project',
    serviceKey: 'service.key.of-the-project',
    services,
  })
  const block = (yaml, name) => {
    const start = yaml.indexOf(`  - name: p-acmeshop-${name}\n`)
    expect(start).toBeGreaterThan(-1)
    const next = yaml.indexOf('\n  - name: ', start + 1)
    return yaml.slice(start, next === -1 ? undefined : next)
  }

  it('adds no route for a service that is switched off', () => {
    const merged = mergeKongConfig(baseYaml, [project({ realtime: false, images: true, ai: false })])
    expect(merged).not.toContain('realtime')
    expect(merged).not.toContain('/projects/acmeshop/api')
    expect(mergeKongConfig(baseYaml, [project(undefined)])).toBe(
      mergeKongConfig(baseYaml, [project({})])
    )
  })

  it('sends a project\'s Realtime address to the shared service under the project\'s own name', () => {
    const merged = mergeKongConfig(baseYaml, [project({ realtime: true })])
    const socket = block(merged, 'realtime-ws')
    expect(socket).toContain('url: http://realtime-dev.supabase-realtime:4000/socket')
    expect(socket).toContain('- /projects/acmeshop/realtime/v1/')
    expect(socket).toContain("- 'Host:acmeshop.supabase-realtime'")
    expect(socket).toContain('- p_acmeshop_anon')
    expect(socket).not.toMatch(/- (admin|anon)\n/)
    expect(block(merged, 'realtime-broadcast')).toContain('url: http://realtime-dev.supabase-realtime:4000/api/broadcast')
    // Realtime's management API lists every project: no route of a project leads there
    expect(merged).not.toMatch(/url: http:\/\/realtime-dev\.supabase-realtime:4000\/api\n/)
    expect(merged).not.toContain('/api/tenants')
  })

  it('lets only the project\'s service key reach its AI routes', () => {
    const merged = mergeKongConfig(baseYaml, [project({ ai: true })])
    const ai = block(merged, 'ai')
    expect(ai).toContain('url: http://socket-acmeshop-ai-api:5000/api')
    expect(ai).toContain('- /projects/acmeshop/api')
    expect(ai).toContain('- p_acmeshop_admin')
    expect(ai).not.toContain('p_acmeshop_anon')
    expect(block(merged, 'ai-webhooks')).not.toContain('key-auth')
    expect(block(merged, 'ai-health')).toContain('url: http://socket-acmeshop-ai-api:5000/health')
  })

  it('keeps the routes of two projects apart', () => {
    const other = { ...project({ realtime: true, ai: true }), ref: 'otherapp' }
    const merged = mergeKongConfig(baseYaml, [project({ realtime: true, ai: true }), other])
    const mine = block(merged, 'ai')
    expect(mine).not.toContain('otherapp')
    expect(merged).toContain("- 'Host:otherapp.supabase-realtime'")
    expect(merged).toContain('url: http://socket-otherapp-ai-api:5000/api')
  })
})

describe('changing a setting of a running container', () => {
  const info = {
    Name: '/socket-acmeshop-storage',
    Config: {
      Image: 'supabase/storage-api:v1.33.0',
      Env: ['ENABLE_IMAGE_TRANSFORMATION=false', 'IMGPROXY_URL=http://imgproxy:5001', 'ANON_KEY=k'],
      Cmd: null,
      Entrypoint: ['docker-entrypoint.sh'],
      Healthcheck: { Test: ['ok'] },
      Labels: { 'socket.project': 'acmeshop', 'socket.role': 'storage' },
    },
    HostConfig: {
      Binds: ['socket-acmeshop-storage-data:/var/lib/storage'],
      RestartPolicy: { Name: 'unless-stopped' },
      Memory: 0,
    },
  }

  it('finds only what differs', () => {
    expect(envDifference(info, { ENABLE_IMAGE_TRANSFORMATION: 'false' })).toEqual({})
    expect(envDifference(info, { ENABLE_IMAGE_TRANSFORMATION: 'true', ANON_KEY: 'k' })).toEqual({
      ENABLE_IMAGE_TRANSFORMATION: 'true',
    })
    expect(envDifference(info, { MISSING: null, ANON_KEY: null })).toEqual({ ANON_KEY: null })
  })

  it('keeps the image, the volumes and every other setting', () => {
    const body = containerWithEnv(info, { ENABLE_IMAGE_TRANSFORMATION: 'true', ANON_KEY: null }, 'default-network')
    expect(body.Image).toBe('supabase/storage-api:v1.33.0')
    expect(body.HostConfig.Binds).toEqual(['socket-acmeshop-storage-data:/var/lib/storage'])
    expect(body.Env).toEqual(['ENABLE_IMAGE_TRANSFORMATION=true', 'IMGPROXY_URL=http://imgproxy:5001'])
    expect(body.Labels).toEqual(info.Config.Labels)
    expect(body.NetworkingConfig.EndpointsConfig['default-network'].Aliases).toEqual(['socket-acmeshop-storage'])
    expect(body.HostConfig.Memory).toBeUndefined()
  })
})
