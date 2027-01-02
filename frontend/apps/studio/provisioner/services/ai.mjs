// AI: sources, knowledge bases, agents, workflows. The heavy one: an API and a worker of
// the project's own, with their own queue, working on the project's own database.

import crypto from 'node:crypto'

import { CODE_RUNNER_DIR, codeRunnerNames } from '../code-runner.mjs'
import { envToMap } from '../spec.mjs'

/** A Fernet key: 32 random bytes in URL-safe base64. */
const ENCRYPTION_KEY = /^[A-Za-z0-9_-]{43}=$/

const API_PORT = 5000

function encryptionKey(ctx) {
  const key = ctx.serviceSecrets.aiEncryptionKey
  if (typeof key !== 'string' || !ENCRYPTION_KEY.test(key)) {
    throw new Error('The AI service needs a key of its own for this project (aiEncryptionKey)')
  }
  return key
}

/**
 * The password of the project's queue, made from the project's own AI key. The queue is on
 * the network that every project's database shares, so it must not answer without one.
 */
function queuePassword(ctx) {
  return crypto.createHmac('sha256', encryptionKey(ctx)).update('ai-redis').digest('hex')
}

function queueContainer(ctx) {
  const source = ctx.base.redis
  const env = envToMap(source.Config.Env)
  // Read by redis-cli, which the health check of the default queue calls
  env.set('REDISCLI_AUTH', queuePassword(ctx))
  const queue = ctx.copy(
    'ai-redis',
    source,
    env,
    // The 8.x image bundles modules (RediSearch and the rest) and loads them at start-up; this
    // queue is only a broker and uses none, and they roughly treble its idle memory. An empty
    // mount over the module directory leaves the start-up nothing to load, without altering the
    // image, so its drop to the redis user is kept. Matches the default stack's redis service.
    { Tmpfs: { '/usr/local/lib/redis/modules': '' } },
    {
      // The default queue listens on a name of Socket's internal network. This one takes a password.
      Cmd: ['redis-server', '--requirepass', queuePassword(ctx)],
    }
  )
  // The queue's jobs live on an engine-named /data volume. This label tells the provisioner to
  // carry that volume across a recreate (and stop the container gently first) and to keep it when
  // the service is switched off, rather than start the project afresh with an empty queue.
  queue.body.Labels['socket.keep-data'] = 'true'
  return queue
}

/** The keys of providers that the server was given (OPENAI_API_KEY and so on). */
const isProviderKey = (name) => /_API_KEY$/.test(name) && name !== 'API_KEY_ENCRYPTION_KEY'

function serviceEnv(ctx, source) {
  const key = encryptionKey(ctx)
  const env = envToMap(source.Config.Env)
  const queue = `redis://:${queuePassword(ctx)}@${ctx.resource('ai-redis')}:6379/0`
  // With SOCKET_ASSISTANT=server a project brings keys of its own
  if (ctx.ownProviderKeys) for (const name of [...env.keys()].filter(isProviderKey)) env.delete(name)
  // The first project's keys can be in a file that only its own service has
  env.delete('SOCKET_KEYS_FILE')
  // The owner of the project, as for the first project: no superuser
  env.set('DATABASE_URL', ctx.dbUrl('postgres'))
  env.set('JWT_SECRET', ctx.keys.jwtSecret)
  env.set('SERVICE_ROLE_KEY', ctx.keys.serviceKey)
  if (ctx.keys.otherSecrets) env.set('OTHER_JWT_SECRETS', ctx.keys.otherSecrets)
  if (ctx.keys.otherServiceKeys) env.set('OTHER_SERVICE_ROLE_KEYS', ctx.keys.otherServiceKeys)
  if (ctx.keys.publicKeys) env.set('JWT_PUBLIC_KEYS', ctx.keys.publicKeys)
  // Files go through the gateway with this project's key, so they land in its storage
  env.set('SUPABASE_URL', ctx.gatewayUrl)
  if (env.get('STORAGE_PUBLIC_URL')) env.set('STORAGE_PUBLIC_URL', ctx.publicUrl)
  env.set('SOCKET_PUBLIC_URL', ctx.publicUrl)
  env.set('CELERY_BROKER_URL', queue)
  env.set('CELERY_RESULT_BACKEND', queue)
  // Provider keys saved in this project are locked with this project's key
  env.set('API_KEY_ENCRYPTION_KEY', key)
  // The dashboard signs the answers to workflow approvals with this one. The file is in a volume
  // that only the first project's service has.
  env.delete('APPROVAL_SIGNING_KEY_FILE')
  if (ctx.serviceSecrets.approvalKey) {
    env.set('APPROVAL_SIGNING_KEY', ctx.serviceSecrets.approvalKey)
  }
  env.set('PROJECT_ID', ctx.ref)
  // The default AI service waits at its start for a backup of its tables, made by a service
  // that only the default project has. A project's database is backed up by Studio before
  // its services move to a newer version, so its own AI service has nothing to wait for.
  env.set('SOCKET_AI_SKIP_BACKUP', 'yes')
  return env
}

const indexPath = (source) =>
  envToMap(source.Config.Env).get('SPARSE_INDEX_PATH') || '/data/sparse_indexes'

export default {
  name: 'ai',
  label: 'AI',
  description: 'Sources, knowledge bases, agents and workflows, with their own worker.',
  // Measured idle on the 0.4.0 image: API about 620 MB, worker about 360 MB, queue 5 MB
  memoryMb: 1000,
  needs: ['project-api', 'project-worker', 'redis'],
  roles: ['ai-redis', 'ai-api', 'ai-worker'],
  // Roles whose data must be kept: stopped, not removed, when the service is switched off.
  keepData: ['ai-redis'],
  volumes: ['ai-indexes'],

  containers(ctx) {
    const api = ctx.base['project-api']
    const worker = ctx.base['project-worker']
    const folders = (source) => ({
      Binds: [
        `${ctx.resource('ai-indexes')}:${indexPath(source)}`,
        // Empty until the project's code runner is switched on, which is a container of its own
        `${codeRunnerNames(ctx.ref).volume}:${CODE_RUNNER_DIR}:ro`,
      ],
    })
    return [
      // A queue of its own: a job of one project is never handed to another project's worker
      queueContainer(ctx),
      ctx.copy('ai-api', api, serviceEnv(ctx, api), folders(api)),
      ctx.copy('ai-worker', worker, serviceEnv(ctx, worker), folders(worker)),
    ]
  },

  gateway({ ref, route, cors, keyAuth }) {
    const upstream = `http://socket-${ref}-ai-api:${API_PORT}`
    return [
      // Workflow triggers from outside and the health check carry no key, as on the default project
      route('ai-webhooks', `${upstream}/api/webhooks`, '/api/webhooks', [cors()]),
      route('ai-health', `${upstream}/health`, '/api/health', [cors()]),
      // Everything else is for the dashboard and for server code: the service key only
      route('ai', `${upstream}/api`, '/api', [
        cors(),
        keyAuth({ serviceKeyOnly: true, hideKey: false }),
      ]),
    ]
  },

  hooks: {
    /** The AI tables, made once. They stay when the service is switched off. */
    async before(ctx, tools) {
      const script = (ctx.base.db.Mounts || []).find((mount) =>
        String(mount.Destination).endsWith('ai-schema.sql')
      )?.Destination
      if (!script) throw new Error('The default database has no AI schema script to copy')
      const psql = [
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-qAt',
        '-h',
        ctx.dbHost,
        '-p',
        String(ctx.dbPort),
        '-U',
        'postgres',
        '-d',
        ctx.dbName,
      ]
      const env = [`PGPASSWORD=${ctx.secrets.dbPassword}`]
      const database = tools.defaultContainer('db')
      const has = await tools.execIn(
        database,
        [...psql, '-c', "select to_regclass('ai.sources') is not null"],
        env
      )
      if (has.exitCode !== 0) throw new Error('The project database could not be reached')
      if (has.output.trim().split('\n').pop() === 't') return
      const made = await tools.execIn(database, [...psql, '-f', script], env)
      if (made.exitCode !== 0) {
        const reason = made.output
          .split('\n')
          .filter((line) => /ERROR|FATAL/.test(line))
          .slice(0, 2)
          .join(' ')
        throw new Error(`The AI tables could not be made: ${reason.slice(0, 300)}`)
      }
    },
  },
}
