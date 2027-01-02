// What a project's own stack is made of. Pure functions: no Docker, no network.
//
// A project's containers are copies of the default stack's containers with other
// names, secrets and volumes. Copying keeps a project on the same versions and
// settings as the server it runs on, whatever release that server was installed from.

import { assertMajor, imageOf, majorOf, movedVolumes } from './postgres.mjs'
import { DATA_API_COMMAND, checkSigning, dataApiEnv } from './signing.mjs'

export const PROJECT_REF_PATTERN = /^[a-z][a-z0-9]{3,39}$/

export function assertProjectRef(ref) {
  if (typeof ref !== 'string' || !PROJECT_REF_PATTERN.test(ref) || ref === 'default') {
    throw new Error(
      'A project ref has 4 to 40 lowercase letters and digits and starts with a letter'
    )
  }
  return ref
}

export const PROJECT_ALIAS_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

/**
 * A project ID that people chose. It is only ever another path at the gateway: containers
 * and volumes are named with the ref, which never changes.
 */
export function assertProjectAlias(alias) {
  if (
    typeof alias !== 'string' ||
    alias.length < 3 ||
    alias.length > 40 ||
    !PROJECT_ALIAS_PATTERN.test(alias) ||
    alias === 'default'
  ) {
    throw new Error(
      'A project ID has 3 to 40 lowercase letters, digits and single hyphens and starts with a letter'
    )
  }
  return alias
}

export function projectNames(ref) {
  const prefix = `socket-${assertProjectRef(ref)}`
  return {
    db: `${prefix}-db`,
    auth: `${prefix}-auth`,
    rest: `${prefix}-rest`,
    storage: `${prefix}-storage`,
    dbData: `${prefix}-db-data`,
    dbConfig: `${prefix}-db-config`,
    storageData: `${prefix}-storage-data`,
    // Storage's settings saved in Studio, see storage-settings.mjs
    storageConfig: `${prefix}-storage-config`,
    // Only on a joined server, where the Auth settings cannot come from Studio's volume
    authConfig: `${prefix}-auth-config`,
    relay: `${prefix}-relay`,
  }
}

/** The name of anything that belongs to a project: a container or a volume. */
export function projectResource(ref, suffix) {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(String(suffix))) throw new Error('Not a resource name')
  return `socket-${assertProjectRef(ref)}-${suffix}`
}

export const PROJECT_ROLES = ['db', 'auth', 'rest', 'storage']
const VOLUME_KEYS = ['dbData', 'dbConfig', 'storageData', 'storageConfig']

/** The volumes a new project gets. */
export function projectVolumes(ref) {
  const names = projectNames(ref)
  return VOLUME_KEYS.map((key) => names[key])
}

/** Every volume a project's database, storage or an earlier version of its database can have. */
export const allProjectVolumes = (ref) => [...projectVolumes(ref), ...movedVolumes(ref)]

export function envToMap(env = []) {
  const map = new Map()
  for (const line of env) {
    const at = line.indexOf('=')
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1))
  }
  return map
}

export function mapToEnv(map) {
  return [...map.entries()].map(([key, value]) => `${key}=${value}`)
}

export function assertSecret(name, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{16,}$/.test(value)) {
    throw new Error(`${name} must have at least 16 characters from A-Z, a-z, 0-9, ".", "_" and "-"`)
  }
  return value
}

export function labels(ref, role) {
  return { 'socket.project': ref, 'socket.role': role }
}

export function networking(network, name) {
  return { EndpointsConfig: { [network]: { Aliases: [name] } } }
}

/**
 * What a database needs before Storage starts on it, run as supabase_admin. Vector and
 * analytics buckets keep their tables in schemas of their own, and Storage's background jobs
 * (clean-up rules) make one for their list, which needs the first statement: without it a
 * Storage with those jobs on stops again and again. So whatever creates or replaces a
 * project's Storage container runs prepareForStorage() before it. Every statement can run
 * again, and a failure of one must never keep Storage from starting. The service storage-prepare in docker-compose.yml runs
 * the same statements for the default project.
 */
export const STORAGE_PREPARE_SQL = [
  "DO 'BEGIN EXECUTE format(''GRANT CREATE ON DATABASE %I TO supabase_storage_admin'', current_database()); END'",
  'CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions',
  'GRANT USAGE ON SCHEMA extensions TO supabase_storage_admin',
  'CREATE SCHEMA IF NOT EXISTS storage_vectors AUTHORIZATION supabase_storage_admin',
  'CREATE SCHEMA IF NOT EXISTS storage_catalog AUTHORIZATION supabase_storage_admin',
]

/** Where Storage finds the catalog of analytics buckets, in a volume all projects share. */
const CATALOG_FOLDER = '/opt/socket'
/** Where Storage reads the settings saved in Studio when it starts. */
export const SETTINGS_FOLDER = '/etc/socket-config'

/**
 * @param {object} input
 * @param {string} input.ref
 * @param {{db: object, auth: object, rest: object, storage: object}} input.base  `docker inspect` of the default containers
 * @param {string} input.network  the network the default stack shares
 * @param {{jwtSecret: string, anonKey: string, serviceKey: string, dbPassword: string}} input.secrets
 * @param {string} input.apiExternalUrl  the public address of the default API
 * @param {object} [input.signing]  the signing keys in use, once the first secret was replaced
 * @param {number} [input.dbMemoryMb]
 * @param {boolean} [input.remote]  for a joined server: nothing may point at a folder or a
 *   volume of this server. The database's start scripts and the Auth settings are sent
 *   as files instead (see `/projects/plan` in server.mjs).
 * @param {number} [input.postgres]  the major version of its database; the default project's when left out
 * @param {{data: string, config: string}} [input.dbVolumes]  where its database is, when it is not where a new project has it
 * @returns {{role: string, name: string, body: object}[]}  in the order they must start
 */
export function buildProjectContainers({
  ref,
  base,
  network,
  secrets,
  apiExternalUrl,
  dbMemoryMb = 512,
  remote = false,
  postgres,
  dbVolumes,
  signing,
}) {
  const names = projectNames(ref)
  const jwtSecret = assertSecret('jwtSecret', secrets.jwtSecret)
  const dbPassword = assertSecret('dbPassword', secrets.dbPassword)
  const anonKey = assertSecret('anonKey', secrets.anonKey)
  const serviceKey = assertSecret('serviceKey', secrets.serviceKey)
  if (!Number.isFinite(dbMemoryMb) || dbMemoryMb < 256) {
    throw new Error('A project database needs at least 256 MB')
  }

  const dbName = envToMap(base.db.Config.Env).get('POSTGRES_DB') || 'postgres'
  const dbUrl = (user) => `postgres://${user}:${dbPassword}@${names.db}:5432/${dbName}`
  const publicUrl = `${String(apiExternalUrl || '').replace(/\/+$/, '')}/projects/${ref}`
  const restart = { RestartPolicy: { Name: 'unless-stopped' } }

  const common = (role, source, env, hostConfig) => ({
    role,
    name: names[role],
    body: {
      Image: source.Config.Image,
      Env: mapToEnv(env),
      Cmd: source.Config.Cmd,
      Entrypoint: source.Config.Entrypoint,
      Healthcheck: source.Config.Healthcheck,
      Labels: labels(ref, role),
      HostConfig: { ...restart, NetworkMode: network, ...hostConfig },
      NetworkingConfig: networking(network, names[role]),
    },
  })

  // Database: the same start scripts as the default database, its own data
  const dbEnv = envToMap(base.db.Config.Env)
  dbEnv.set('PGPASSWORD', dbPassword)
  dbEnv.set('POSTGRES_PASSWORD', dbPassword)
  dbEnv.set('JWT_SECRET', jwtSecret)
  // Only the default database service needs it, see postgres.mjs
  dbEnv.delete('SOCKET_DOOR')
  const scripts = remote
    ? []
    : startScripts(base.db).map((mount) => `${mount.Source}:${mount.Destination}:ro,z`)
  const db = common('db', base.db, dbEnv, {
    Binds: [
      ...scripts,
      `${dbVolumes?.data ?? names.dbData}:/var/lib/postgresql/data`,
      `${dbVolumes?.config ?? names.dbConfig}:/etc/postgresql-custom`,
    ],
    Memory: Math.round(dbMemoryMb) * 1024 * 1024,
  })
  // A project keeps its own version of Postgres, whatever the default project runs
  if (postgres !== undefined && assertMajor(postgres) !== majorOf(base.db.Config.Image)) {
    db.body.Image = imageOf(postgres, base.db.Config.Image)
  }
  db.body.Entrypoint = ['docker-entrypoint.sh']

  const authEnv = envToMap(base.auth.Config.Env)
  const defaultPublicUrl = authEnv.get('API_EXTERNAL_URL') || ''
  for (const [key, value] of authEnv) {
    if (key.endsWith('_REDIRECT_URI') && defaultPublicUrl && value.startsWith(defaultPublicUrl)) {
      authEnv.set(key, publicUrl + value.slice(defaultPublicUrl.length))
    }
  }
  authEnv.set('API_EXTERNAL_URL', publicUrl)
  authEnv.set('GOTRUE_DB_DATABASE_URL', dbUrl('supabase_auth_admin'))
  authEnv.set('GOTRUE_JWT_SECRET', jwtSecret)
  // Tokens, SAML and custom providers name the project's own address, not the default project's
  for (const key of [
    'GOTRUE_JWT_ISSUER',
    'GOTRUE_SAML_EXTERNAL_URL',
    'GOTRUE_CUSTOM_OAUTH_EXTERNAL_URL',
  ]) {
    authEnv.set(key, `${publicUrl}/auth/v1`)
  }
  // Studio writes a project's Auth settings into a folder of its own in the shared volume
  const authConfig = (base.auth.Mounts || []).find((mount) => mount.Destination === '/etc/auth.d')
  const auth = common('auth', base.auth, authEnv, {
    Binds: remote
      ? [`${names.authConfig}:/etc/auth-config/projects/${ref}`]
      : authConfig?.Name
        ? [`${authConfig.Name}:/etc/auth-config:ro`]
        : [],
  })
  if (remote || authConfig?.Name) auth.body.Cmd = ['auth', '-d', `/etc/auth-config/projects/${ref}`]

  const restEnv = envToMap(base.rest.Config.Env)
  restEnv.set('PGRST_DB_URI', dbUrl('authenticator'))
  for (const [key, value] of Object.entries(dataApiEnv(checkSigning(signing), jwtSecret))) {
    restEnv.set(key, value)
  }
  restEnv.set('PGRST_DB_SCHEMAS', 'public,storage,graphql_public')
  const rest = common('rest', base.rest, restEnv, {})
  rest.body.Cmd = DATA_API_COMMAND

  const storageEnv = envToMap(base.storage.Config.Env)
  storageEnv.set('ANON_KEY', anonKey)
  storageEnv.set('SERVICE_KEY', serviceKey)
  storageEnv.set('POSTGREST_URL', `http://${names.rest}:3000`)
  storageEnv.set('PGRST_JWT_SECRET', jwtSecret)
  // Newer storage-api reads the signing secret from this name. Set both, so a
  // project never inherits the default project's secret from the copied settings.
  storageEnv.set('AUTH_JWT_SECRET', jwtSecret)
  storageEnv.set('DATABASE_URL', dbUrl('supabase_storage_admin'))
  // Vector buckets live in the project's own database. Never the default project's: without
  // an address of its own the feature is left out.
  const vectorUrl = storageEnv.get('VECTOR_DATABASE_URL')
  if (vectorUrl) {
    const options = vectorUrl.includes('?') ? vectorUrl.slice(vectorUrl.indexOf('?')) : ''
    storageEnv.set('VECTOR_DATABASE_URL', dbUrl('supabase_storage_admin') + options)
  }
  // The image resizer reads the default project's files only
  storageEnv.set('ENABLE_IMAGE_TRANSFORMATION', 'false')
  const storagePath = storageEnv.get('FILE_STORAGE_BACKEND_PATH') || '/var/lib/storage'
  const catalog = (base.storage.Mounts || []).find((mount) => mount.Destination === CATALOG_FOLDER)
  // The catalog of analytics buckets is in a volume of this server
  if (remote) {
    for (const key of [...storageEnv.keys()]) {
      if (/^(ICEBERG|SOCKET_CATALOG)_/.test(key)) storageEnv.delete(key)
    }
    storageEnv.set('ICEBERG_ENABLED', 'false')
  }
  const storage = common('storage', base.storage, storageEnv, {
    Binds: [
      `${names.storageData}:${storagePath}`,
      ...(catalog?.Name && !remote ? [`${catalog.Name}:${CATALOG_FOLDER}:ro`] : []),
      // A joined server writes them into the container itself, see cluster/projects.mjs
      ...(remote ? [] : [`${names.storageConfig}:${SETTINGS_FOLDER}:ro`]),
    ],
  })

  return [db, auth, rest, storage]
}

/**
 * A copy of a running container with some settings changed, from its `docker inspect`.
 * Image, volumes, limits and everything else stay as they are, so changing a setting never
 * moves a project to another version. A value of null removes the setting.
 * @param {object} info  `docker inspect` of the container
 * @param {Record<string, string | null>} envPatch
 * @param {string} network
 */
export function containerWithEnv(info, envPatch, network) {
  const name = String(info.Name || '').replace(/^\//, '')
  const env = envToMap(info.Config.Env)
  for (const [key, value] of Object.entries(envPatch)) {
    if (value === null) env.delete(key)
    else env.set(key, String(value))
  }
  const host = info.HostConfig || {}
  return {
    Image: info.Config.Image,
    Env: mapToEnv(env),
    Cmd: info.Config.Cmd,
    Entrypoint: info.Config.Entrypoint,
    Healthcheck: info.Config.Healthcheck,
    Labels: info.Config.Labels || {},
    HostConfig: {
      RestartPolicy: host.RestartPolicy || { Name: 'unless-stopped' },
      NetworkMode: network,
      Binds: host.Binds || [],
      ...(host.Memory ? { Memory: host.Memory } : {}),
    },
    NetworkingConfig: networking(network, name),
  }
}

/** Which of the wanted settings a container does not have yet. Empty: nothing to change. */
export function envDifference(info, wanted) {
  const env = envToMap(info?.Config?.Env)
  const patch = {}
  for (const [key, value] of Object.entries(wanted)) {
    const now = env.has(key) ? env.get(key) : null
    const want = value === null ? null : String(value)
    if (now !== want) patch[key] = want
  }
  return patch
}

const INIT_FOLDER = '/docker-entrypoint-initdb.d/'

/**
 * Socket's own start scripts for a database: the files of volumes/db in the database container.
 * The others come with its image, and each version of Postgres has its own.
 */
export const startScripts = (db) =>
  (db.Mounts || []).filter(
    (mount) =>
      mount.Type === 'bind' &&
      mount.Destination.startsWith(INIT_FOLDER) &&
      // The AI tables belong to the default project's AI services
      !mount.Destination.endsWith('ai-schema.sql')
  )

/**
 * STORAGE_PREPARE_SQL as a start script. On a joined server nobody runs it from outside before
 * Storage starts. As with those statements, one that fails must not stop the database.
 */
export const STORAGE_INIT_FILE = 'migrations/99-z-socket-storage.sql'
export const storageInitScript = () => `\\set ON_ERROR_STOP off\n${STORAGE_PREPARE_SQL.map((sql) => `${sql};\n`).join('')}`

/** The command that packs those scripts, for the database of a project on a joined server. */
export function initScriptsCommand(db) {
  const files = startScripts(db).map(({ Destination }) => Destination.slice(INIT_FOLDER.length))
  if (!files.length) throw new Error('The database container has no start scripts')
  if (files.some((file) => !/^[\w-][\w./-]*$/.test(file))) throw new Error('Not a start script')
  return ['sh', '-c', `tar -c -C ${INIT_FOLDER} ${files.join(' ')} | base64 | tr -d '\\n'`]
}

/**
 * What Docker is asked for to keep the containers of a project within limits.
 * The database gets `memoryMb`, every other service half of it.
 * @param {{cpus?: number | null, memoryMb?: number | null}} limits  null lifts a limit
 * @param {boolean} isDatabase
 */
export function limitUpdate({ cpus, memoryMb } = {}, isDatabase = false) {
  const update = {}
  if (cpus !== undefined) {
    if (cpus !== null && !(cpus >= 0.1 && cpus <= 256)) throw new Error('cpus must be null or from 0.1 to 256')
    update.NanoCpus = cpus === null ? 0 : Math.round(cpus * 1e9)
  }
  if (memoryMb) {
    if (!(memoryMb >= 256 && memoryMb <= 4_000_000)) throw new Error('memoryMb must be null or 256 or more')
    const megabytes = isDatabase ? memoryMb : Math.max(256, Math.round(memoryMb / 2))
    update.Memory = megabytes * 1024 * 1024
    // Docker refuses a limit that is above the one with swap, so both are always given
    update.MemorySwap = update.Memory * 2
  }
  return update
}

/** Whether a container (`docker inspect`) has to be told. */
export const needsLimits = (info, update) =>
  Object.entries(update).some(([key, value]) => (info?.HostConfig?.[key] ?? 0) !== value)

/** What the relay container of a project on a joined server looks like. */
export function buildRelayContainer({ ref, serverId, token, image, network, hub = 'cluster:3005' }) {
  const names = projectNames(ref)
  if (!/^srv_[a-f0-9]{12}$/.test(String(serverId))) throw new Error('Not a server id')
  if (!/^[a-f0-9]{64}$/.test(String(token))) throw new Error('Not a relay token')
  return {
    name: names.relay,
    body: {
      Image: image,
      User: 'nextjs',
      WorkingDir: '/app',
      Entrypoint: ['node'],
      Cmd: ['apps/studio/cluster/relay.mjs'],
      Env: [
        `SOCKET_RELAY_HUB=${hub}`,
        `SOCKET_RELAY_SERVER=${serverId}`,
        `SOCKET_RELAY_REF=${ref}`,
        `SOCKET_RELAY_TOKEN=${token}`,
      ],
      Healthcheck: { Test: ['NONE'] },
      Labels: { 'socket.project': ref, 'socket.role': 'relay', 'socket.server': serverId },
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped' },
        NetworkMode: network,
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        Memory: 128 * 1024 * 1024,
      },
      // The names the project's own containers would have had on this server
      NetworkingConfig: {
        EndpointsConfig: {
          [network]: { Aliases: PROJECT_ROLES.map((role) => names[role]) },
        },
      },
    },
  }
}

/** How many projects with a stack of their own a server may hold, when the operator sets nothing. */
export const DEFAULT_MAX_PROJECTS = 5

/**
 * The limit from SOCKET_MAX_PROJECTS. Every project costs memory, so there is always a limit:
 * anything that is not a whole number of 0 or more falls back to the default. 0 turns creation off.
 */
export function maxProjects(value) {
  const text = String(value ?? '').trim()
  if (!/^\d{1,4}$/.test(text)) return DEFAULT_MAX_PROJECTS
  return Number(text)
}

/** The refs of the projects whose database container exists, from Docker's container names. */
export function projectRefsFromContainerNames(names) {
  const refs = new Set()
  for (const name of names) {
    const match = /^\/?socket-([a-z][a-z0-9]{3,39})-db$/.exec(String(name))
    if (match) refs.add(match[1])
  }
  return [...refs].sort()
}

/**
 * The default stack's services that Studio may ask to start again, so that they read the
 * settings saved for them. A fixed list: a request never names a container.
 */
export const RESTARTABLE_SERVICES = ['storage', 'realtime']

export function assertRestartableService(name) {
  if (!RESTARTABLE_SERVICES.includes(name)) {
    throw new Error(`Only these services can be started again: ${RESTARTABLE_SERVICES.join(', ')}`)
  }
  return name
}

/** What a request may ask the helper to do with Storage's files. */
export const STORAGE_MOVE_STARTS = ['check', 'move', 'clear']

/**
 * The container that works on Storage's files: Storage's own image, volumes, network and
 * database access, with the program storage-move.mjs instead of the service.
 * @param {object} storage  `docker inspect` of the Storage container
 * @param {string} program  the text of storage-move.mjs
 * @param {string} pass     what to do, see storage-move.mjs
 * @param {string} network  the network with the database and a way out, for the S3 service
 * @param {string} [ref]    the project, when it is not the default one
 */
export function buildStorageMoveContainer({ storage, program, pass, network, ref }) {
  const mounts = storage.Mounts ?? []
  const config = mounts.find((mount) => mount.Destination === SETTINGS_FOLDER)
  if (!config) {
    throw new Error(
      'This server cannot move files yet. Update docker-compose.yml to the current release and run docker compose up -d.'
    )
  }
  return {
    Image: storage.Image,
    WorkingDir: storage.Config.WorkingDir || '/app',
    Entrypoint: ['node'],
    Cmd: ['--input-type=module', '-e', program],
    Env: [
      // Without NODE_OPTIONS: those are for the service
      ...(storage.Config.Env ?? []).filter((line) => !line.startsWith('NODE_OPTIONS=')),
      'SOCKET_CONFIG_DIR=/etc/socket-config',
      `SOCKET_STORAGE_PASS=${pass}`,
    ],
    Labels: { 'socket.storage-move': pass, ...(ref ? { 'socket.project': ref } : {}) },
    HostConfig: {
      Binds: mounts.map((mount) => `${mount.Name ?? mount.Source}:${mount.Destination}`),
      NetworkMode: network,
      RestartPolicy: { Name: 'no' },
      SecurityOpt: ['no-new-privileges:true'],
      LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
    },
  }
}

/** The last thing the program said, from the container's log. */
export function readMoveLog(log) {
  const lines = log.split('\n').reverse()
  for (const line of lines) {
    if (!line.startsWith('{')) continue
    try {
      return JSON.parse(line)
    } catch {
      // cut off, or not from the program
    }
  }
  return null
}
