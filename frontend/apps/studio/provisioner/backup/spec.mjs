// What a backup worker container is made of. Pure functions: no Docker, no network.

import { assertMajor, NEWEST_POSTGRES } from '../postgres.mjs'
import { MOVE_JOBS, RESUMES } from './moves.mjs'
import { assertBackupName, assertDroppableSchemas, assertMoment, assertRef } from './lib.mjs'

const TYPES = [
  'backup',
  'delete',
  'offsite-test',
  'offsite-list',
  'restore',
  'undo',
  'pitr-on',
  'pitr-off',
  'pitr-tick',
  ...MOVE_JOBS,
]
/** Jobs that reach into the database container or restart it, which takes the Docker socket. */
const WITH_DOCKER = ['restore', 'undo', 'pitr-on', 'pitr-off', 'pitr-tick', ...MOVE_JOBS]
/** Settings of Studio that the worker follows too. */
const PASSED_ON =
  /^(SOCKET_BACKUP_[A-Z_]+|SOCKET_RESTORE_[A-Z_]+|SOCKET_PITR_[A-Z_]+|SOCKET_VERSION)$/

export const backupJobName = (prefix, ref) => `${prefix}backup-job-${assertRef(ref)}`

/** Checks a request and returns only what it may carry. Throws with a message for a person. */
export function checkBackupJobRequest(input) {
  const type = String(input?.type ?? '')
  if (!TYPES.includes(type)) throw new Error('Unknown backup job')
  const ref = assertRef(input?.ref ?? 'default')
  const job = {
    type,
    ref,
    usesDocker: WITH_DOCKER.includes(type),
    // Jobs that report through a file of their own and not as steps on the page
    quiet: [
      'offsite-test',
      'offsite-list',
      'delete',
      'pitr-off',
      'pitr-tick',
      'postgres-check',
      'postgres-cleanup',
    ].includes(type),
  }
  if (type === 'postgres-check' || type === 'postgres-move') {
    job.postgres = assertMajor(input?.postgres ?? NEWEST_POSTGRES)
  }
  if (type === 'backup') {
    job.kind = input?.kind === 'scheduled' ? 'scheduled' : 'manual'
    // A backup that is only a step of something else is not worth sending off the server
    if (input?.offsite === false) job.offsite = false
  }
  // A restore names a backup, or a moment that is rebuilt into one first
  if (type === 'restore' && input?.moment !== undefined) {
    job.moment = assertMoment(input.moment).toISOString()
  } else if (type === 'delete' || type === 'restore') {
    job.backup = assertBackupName(input?.backup)
  }
  if (type === 'restore') {
    job.source = input?.source === 'offsite' ? 'offsite' : 'local'
    job.fromRef = assertRef(input?.fromRef ?? ref)
    // A whole project under another ID, and not one of its backups looked at beside it
    if (input?.copy === true) {
      if (job.fromRef === ref || ref === 'default' || job.source !== 'local' || job.moment) {
        throw new Error('A copy goes from a project of this server into a new project')
      }
      job.copy = true
      job.dropSchemas = assertDroppableSchemas(input?.dropSchemas ?? [])
    }
  }
  return job
}

function envToMap(env = []) {
  const map = new Map()
  for (const line of env) {
    const at = line.indexOf('=')
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1))
  }
  return map
}

/** What the worker can do for a project whose containers are on a joined server. */
const FOR_REMOTE = ['backup', 'delete', 'offsite-test', 'offsite-list']

/**
 * A project on a joined server, written like `docker inspect` of its containers would be.
 * Its database and Storage answer on this network under their usual names, through the
 * project's stand-in. Its volumes are out of reach.
 */
export function remoteTarget({ names, secrets }) {
  for (const [name, value] of Object.entries(secrets ?? {})) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{16,2000}$/.test(value)) throw new Error(`${name} is not valid`)
  }
  const { dbPassword, jwtSecret, anonKey, serviceRoleKey } = secrets ?? {}
  if (!dbPassword || !jwtSecret || !anonKey || !serviceRoleKey) {
    throw new Error('The passwords of the project on the joined server are missing')
  }
  return {
    remote: { storage: `http://${names.storage}:5000` },
    db: {
      Name: `/${names.db}`,
      Config: { Env: [`POSTGRES_PASSWORD=${dbPassword}`, 'POSTGRES_DB=postgres'] },
      State: { Running: true },
      Mounts: [],
    },
    storage: {
      Config: {
        Env: [`AUTH_JWT_SECRET=${jwtSecret}`, `ANON_KEY=${anonKey}`, `SERVICE_KEY=${serviceRoleKey}`],
      },
      Mounts: [],
    },
  }
}

export function assertRemoteCan(type) {
  if (FOR_REMOTE.includes(type)) return
  throw new Error(
    type === 'restore' || type === 'undo'
      ? 'A project on a joined server cannot be restored in place. Restore the backup into a new project.'
      : 'Going back to any minute works for projects on the main server only.'
  )
}

/** Where the files brought from a joined server are kept: see remote-files.mjs. */
const broughtFiles = (ref) => `/backups/projects/${assertRef(ref)}/files`

const volumeAt = (container, destination) =>
  (container?.Mounts || []).find(
    (mount) => mount.Type === 'volume' && mount.Destination === destination
  )?.Name

/**
 * @param {object} input
 * @param {ReturnType<typeof checkBackupJobRequest>} input.job
 * @param {string} input.prefix   the prefix of the default stack's container names
 * @param {object} input.self     `docker inspect` of the helper: the image to run
 * @param {object} input.studio   `docker inspect` of Studio: where backups are kept
 * @param {{db: object, storage: object | null}} input.target  the project's containers
 * @param {{db: object, storage: object | null} | null} input.source  the project a backup comes from, when it is another one
 * @param {string} input.network  the network the stack shares
 * @param {string | null} [input.firstData]  the data volume of the default database service, for a move of the default project
 */
export function buildBackupJob({
  job,
  prefix,
  self,
  studio,
  target,
  source,
  network,
  firstData = null,
}) {
  const studioEnv = envToMap(studio.Config?.Env)
  const backupDir = studioEnv.get('SOCKET_BACKUP_DIR') || '/app/backups'
  const backups = volumeAt(studio, backupDir)
  if (!backups) {
    throw new Error(
      'Backups need the backups volume from the current docker-compose.yml. Update it and restart Socket.'
    )
  }
  const authConfig = volumeAt(studio, studioEnv.get('AUTH_CONFIG_DIR') || '/app/auth-config')
  const dbEnv = envToMap(target.db.Config?.Env)
  const dbConfig = volumeAt(target.db, '/etc/postgresql-custom')
  const storageEnv = envToMap(target.storage?.Config?.Env)
  const storagePath = storageEnv.get('FILE_STORAGE_BACKEND_PATH') || '/var/lib/storage'
  const storage = volumeAt(target.storage, storagePath)
  const sourceStorage = source
    ? volumeAt(
        source.storage,
        envToMap(source.storage?.Config?.Env).get('FILE_STORAGE_BACKEND_PATH') || '/var/lib/storage'
      )
    : null
  // The key of the other project's Vault, without which its secrets cannot be read
  const sourceDbConfig = source ? volumeAt(source.db, '/etc/postgresql-custom') : null
  const writes = WITH_DOCKER.includes(job.type)
  const moves = MOVE_JOBS.includes(job.type)

  const binds = [`${backups}:/backups`]
  // A backup adds second names for files inside the storage volume, so it writes there too
  if (storage) binds.push(`${storage}:/storage`)
  if (sourceStorage) binds.push(`${sourceStorage}:/source-storage:ro`)
  // Says whether the files are on this server at all (storage-move.mjs)
  const place = volumeAt(target.storage, '/etc/socket-config')
  if (place) binds.push(`${place}:/service-config:ro`)
  if (sourceDbConfig) binds.push(`${sourceDbConfig}:/source-db-config:ro`)
  if (dbConfig) binds.push(`${dbConfig}:/db-config${writes ? '' : ':ro'}`)
  if (authConfig) binds.push(`${authConfig}:/auth-config${writes ? '' : ':ro'}`)
  // The note that the default project's data has moved is a file in its first data volume
  if (moves && firstData) binds.push(`${firstData}:/first-data`)
  if (job.usesDocker) {
    const socket =
      (self.HostConfig?.Binds ?? [])
        .map((bind) => bind.split(':'))
        .find((parts) => parts[1] === '/var/run/docker.sock')?.[0] ?? '/var/run/docker.sock'
    binds.push(`${socket}:/var/run/docker.sock`)
  }

  const env = [
    `SOCKET_JOB_TYPE=${job.type}`,
    `SOCKET_JOB_REF=${job.ref}`,
    `SOCKET_DEFAULT_PREFIX=${prefix}`,
    // The name every service of the project uses, whichever container its database is in
    `PGHOST=${job.ref === 'default' ? `${prefix}db` : `socket-${job.ref}-db`}`,
    `SOCKET_JOB_DB=${target.db.Name.replace(/^\//, '')}`,
    ...(source ? [`SOCKET_JOB_SOURCE_DB=${source.db.Name.replace(/^\//, '')}`] : []),
    'PGPORT=5432',
    'PGUSER=supabase_admin',
    `PGPASSWORD=${dbEnv.get('POSTGRES_PASSWORD') || ''}`,
    `PGDATABASE=${dbEnv.get('POSTGRES_DB') || 'postgres'}`,
    `SOCKET_JOB_STORAGE_SUB=${storageEnv.get('TENANT_ID') || 'stub'}/${storageEnv.get('GLOBAL_S3_BUCKET') || 'stub'}`,
    // What a restore on another server needs and no volume holds
    `SOCKET_SECRET_JWT=${storageEnv.get('AUTH_JWT_SECRET') || storageEnv.get('PGRST_JWT_SECRET') || dbEnv.get('JWT_SECRET') || ''}`,
    `SOCKET_SECRET_ANON=${storageEnv.get('ANON_KEY') || ''}`,
    `SOCKET_SECRET_SERVICE=${storageEnv.get('SERVICE_KEY') || ''}`,
  ]
  for (const [key, value] of studioEnv) {
    if (PASSED_ON.test(key) && key !== 'SOCKET_BACKUP_DIR') env.push(`${key}=${value}`)
  }
  if (target.remote) {
    env.push(`SOCKET_JOB_REMOTE_STORAGE=${target.remote.storage}`)
    env.push(`SOCKET_JOB_STORAGE=${broughtFiles(job.ref)}`)
  }
  if (source?.remote) env.push(`SOCKET_JOB_SOURCE_STORAGE=${broughtFiles(job.fromRef)}`)
  if (job.postgres) env.push(`SOCKET_JOB_POSTGRES=${job.postgres}`)
  if (job.kind) env.push(`SOCKET_JOB_KIND=${job.kind}`)
  if (job.backup) env.push(`SOCKET_JOB_BACKUP=${job.backup}`)
  if (job.source) env.push(`SOCKET_JOB_SOURCE=${job.source}`)
  if (job.fromRef) env.push(`SOCKET_JOB_FROM_REF=${job.fromRef}`)
  if (job.offsite === false) env.push('SOCKET_JOB_OFFSITE=off')
  if (job.copy) {
    env.push('SOCKET_JOB_COPY=true')
    env.push(`SOCKET_JOB_DROP_SCHEMAS=${JSON.stringify(job.dropSchemas)}`)
  }
  if (job.moment) {
    env.push(`SOCKET_JOB_MOMENT=${job.moment}`)
    // The rebuilt copy of another project's database asks for that project's password
    const sourcePassword = envToMap(source?.db?.Config?.Env).get('POSTGRES_PASSWORD')
    if (sourcePassword) env.push(`SOCKET_JOB_SOURCE_PGPASSWORD=${sourcePassword}`)
  }

  return {
    Image: self.Image,
    User: '0',
    WorkingDir: '/app',
    Entrypoint: ['node'],
    Cmd: ['apps/studio/provisioner/backup/job.mjs'],
    Env: env,
    Labels: {
      'socket.backup-job': job.type,
      'socket.project': job.ref,
      ...(moves ? { 'socket.postgres-move': job.type } : {}),
    },
    HostConfig: {
      Binds: binds,
      NetworkMode: network,
      // A move that is cut off, by a restart of the server for one, starts again by itself and
      // puts back what it had begun. It ends that when it is done (see moves.mjs).
      RestartPolicy: { Name: RESUMES.includes(job.type) ? 'unless-stopped' : 'no' },
      SecurityOpt: ['no-new-privileges:true'],
      // Root inside, to read and keep files of any owner, and nothing beyond that
      CapDrop: ['ALL'],
      CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,nosuid,size=64m' },
    },
  }
}
