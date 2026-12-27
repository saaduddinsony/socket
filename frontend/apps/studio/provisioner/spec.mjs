// What a project's own stack is made of. Pure functions: no Docker, no network.
//
// A project's containers are copies of the default stack's containers with other
// names, secrets and volumes. Copying keeps a project on the same versions and
// settings as the server it runs on, whatever release that server was installed from.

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
  }
}

export const PROJECT_ROLES = ['db', 'auth', 'rest', 'storage']
const VOLUME_KEYS = ['dbData', 'dbConfig', 'storageData']

export function projectVolumes(ref) {
  const names = projectNames(ref)
  return VOLUME_KEYS.map((key) => names[key])
}

/**
 * What a database needs before Storage starts on it, run as supabase_admin. Every statement
 * can run again. The service storage-prepare in docker-compose.yml runs the same statements
 * for the default project.
 *
 * Storage's settings are copied from the default stack, with its background jobs on. On a
 * database without the first statement such a container stops again and again, so whatever
 * creates or replaces a project's Storage container runs prepareForStorage() before it.
 */
export const STORAGE_PREPARE_SQL = [
  "DO 'BEGIN EXECUTE format(''GRANT CREATE ON DATABASE %I TO supabase_storage_admin'', current_database()); END'",
]

function envToMap(env = []) {
  const map = new Map()
  for (const line of env) {
    const at = line.indexOf('=')
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1))
  }
  return map
}

function mapToEnv(map) {
  return [...map.entries()].map(([key, value]) => `${key}=${value}`)
}

function assertSecret(name, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{16,}$/.test(value)) {
    throw new Error(`${name} must have at least 16 characters from A-Z, a-z, 0-9, ".", "_" and "-"`)
  }
  return value
}

function labels(ref, role) {
  return { 'socket.project': ref, 'socket.role': role }
}

function networking(network, name) {
  return { EndpointsConfig: { [network]: { Aliases: [name] } } }
}

/**
 * @param {object} input
 * @param {string} input.ref
 * @param {{db: object, auth: object, rest: object, storage: object}} input.base  `docker inspect` of the default containers
 * @param {string} input.network  the network the default stack shares
 * @param {{jwtSecret: string, anonKey: string, serviceKey: string, dbPassword: string}} input.secrets
 * @param {string} input.apiExternalUrl  the public address of the default API
 * @param {number} [input.dbMemoryMb]
 * @returns {{role: string, name: string, body: object}[]}  in the order they must start
 */
export function buildProjectContainers({
  ref,
  base,
  network,
  secrets,
  apiExternalUrl,
  dbMemoryMb = 512,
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
  const scripts = (base.db.Mounts || [])
    .filter(
      (mount) =>
        mount.Type === 'bind' &&
        mount.Destination.startsWith('/docker-entrypoint-initdb.d/') &&
        // The AI tables belong to the default project's AI services
        !mount.Destination.endsWith('ai-schema.sql')
    )
    .map((mount) => `${mount.Source}:${mount.Destination}:ro,z`)
  const db = common('db', base.db, dbEnv, {
    Binds: [
      ...scripts,
      `${names.dbData}:/var/lib/postgresql/data`,
      `${names.dbConfig}:/etc/postgresql-custom`,
    ],
    Memory: Math.round(dbMemoryMb) * 1024 * 1024,
  })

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
  // Studio writes a project's Auth settings into a folder of its own in the shared volume
  const authConfig = (base.auth.Mounts || []).find((mount) => mount.Destination === '/etc/auth.d')
  const auth = common('auth', base.auth, authEnv, {
    Binds: authConfig?.Name ? [`${authConfig.Name}:/etc/auth-config:ro`] : [],
  })
  if (authConfig?.Name) auth.body.Cmd = ['auth', '-d', `/etc/auth-config/projects/${ref}`]

  const restEnv = envToMap(base.rest.Config.Env)
  restEnv.set('PGRST_DB_URI', dbUrl('authenticator'))
  restEnv.set('PGRST_JWT_SECRET', jwtSecret)
  restEnv.set('PGRST_APP_SETTINGS_JWT_SECRET', jwtSecret)
  restEnv.set('PGRST_DB_SCHEMAS', 'public,storage,graphql_public')
  const rest = common('rest', base.rest, restEnv, {})

  const storageEnv = envToMap(base.storage.Config.Env)
  storageEnv.set('ANON_KEY', anonKey)
  storageEnv.set('SERVICE_KEY', serviceKey)
  storageEnv.set('POSTGREST_URL', `http://${names.rest}:3000`)
  storageEnv.set('PGRST_JWT_SECRET', jwtSecret)
  // Newer storage-api reads the signing secret from this name. Set both, so a
  // project never inherits the default project's secret from the copied settings.
  storageEnv.set('AUTH_JWT_SECRET', jwtSecret)
  storageEnv.set('DATABASE_URL', dbUrl('supabase_storage_admin'))
  // The image resizer reads the default project's files only
  storageEnv.set('ENABLE_IMAGE_TRANSFORMATION', 'false')
  const storagePath = storageEnv.get('FILE_STORAGE_BACKEND_PATH') || '/var/lib/storage'
  const storage = common('storage', base.storage, storageEnv, {
    Binds: [`${names.storageData}:${storagePath}`],
  })

  return [db, auth, rest, storage]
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
 */
export function buildStorageMoveContainer({ storage, program, pass, network }) {
  const mounts = storage.Mounts ?? []
  const config = mounts.find((mount) => mount.Destination === '/etc/socket-config')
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
    Labels: { 'socket.storage-move': pass },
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
