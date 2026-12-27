// What a read copy of a project's database is made of. Pure functions: no Docker, no network.
//
// A copy is two containers: a PostgreSQL that follows the project's database (streaming
// replication) and refuses every write, and a Data API in front of it. Both are named after
// the copy's own ID, so they are handled like the containers of a small project.

import { copySlot, FEED_HOST, FEED_PORT, REPLICATION_LOGIN } from '../cluster/feeds.mjs'
import { DATA_API_COMMAND, checkSigning, dataApiEnv } from './signing.mjs'
import { assertProjectRef, projectNames } from './spec.mjs'

export const COPY_LABEL = 'socket.copy-of'
export const COPY_ROLES = ['db', 'rest']
export const COPY_ID = /^copy[a-z]{16}$/
const DATA = '/var/lib/postgresql/data'

export function assertCopyId(id) {
  if (typeof id !== 'string' || !COPY_ID.test(id)) throw new Error('Not the ID of a read copy')
  return id
}

/** A project, or the default one: only a copy on the same server can be of that. */
export function assertSource(ref, { remote = false } = {}) {
  if (ref === 'default' && remote) {
    throw new Error("The first project's database also holds Socket's own records, so a copy of it stays on the main server.")
  }
  return ref === 'default' ? ref : assertProjectRef(ref)
}

export function copyVolumes(id) {
  const names = projectNames(assertCopyId(id))
  return [names.dbData, names.dbConfig]
}

/**
 * Copies the database when there is no complete copy yet, then runs PostgreSQL as a
 * follower. A copy that was cut off starts over; one that is complete is never copied again
 * by itself. The password is in a file only PostgreSQL's user can read, not in a setting:
 * settings can be read with SQL.
 */
export const COPY_SCRIPT = `set -eu
data=${DATA}
pass=/tmp/socket-copy.pass
umask 077
printf '*:*:*:*:%s\\n' "$SOCKET_COPY_PASSWORD" >"$pass"
mkdir -p "$data"
chown postgres:postgres "$pass" "$data"
chmod 700 "$data"
from="host=$SOCKET_COPY_HOST port=$SOCKET_COPY_PORT user=${REPLICATION_LOGIN} application_name=$SOCKET_COPY_SLOT passfile=$pass sslmode=disable gssencmode=disable connect_timeout=30 keepalives_idle=30"
if [ ! -f "$data/copy/PG_VERSION" ]; then
  rm -rf "$data/copy.partial"
  echo "Copying the database"
  gosu postgres pg_basebackup -d "$from" -D "$data/copy.partial" -S "$SOCKET_COPY_SLOT" -X stream -c fast
  gosu postgres touch "$data/copy.partial/standby.signal"
  sync
  mv "$data/copy.partial" "$data/copy"
  echo "The database was copied"
fi
unset SOCKET_COPY_PASSWORD
exec gosu postgres "$@" -c "data_directory=$data/copy" -c hot_standby=on -c archive_mode=off -c "primary_conninfo=$from" -c "primary_slot_name=$SOCKET_COPY_SLOT"`

function envToMap(env = []) {
  const map = new Map()
  for (const line of env) {
    const at = line.indexOf('=')
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1))
  }
  return map
}

const mapToEnv = (map) => [...map.entries()].map(([key, value]) => `${key}=${value}`)

function assertSecret(name, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{16,}$/.test(value)) throw new Error(`${name} is not valid`)
  return value
}

/** The image of the database a copy follows. The copy needs the same PostgreSQL. */
function assertDatabaseImage(image) {
  if (!/^supabase\/postgres:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(String(image)))
    throw new Error('The image of the project\'s database is not one a copy can be made of')
  return image
}

/**
 * @param {object} input
 * @param {string} input.id     the copy
 * @param {string} input.ref    the project it is a copy of
 * @param {{db: object, rest: object}} input.base  `docker inspect` of the default containers
 * @param {string} input.network
 * @param {{host: string, port: number}} input.source  where the copy asks for its data
 * @param {string} input.dbImage
 * @param {{password: string, dbPassword: string | null, jwtSecret: string}} input.secrets
 *   `password` is for the login copies use. `dbPassword` is null for the default project,
 *   whose Data API settings already hold it.
 * @param {object} [input.signing]  the signing keys in use, once the first secret was replaced
 */
export function buildCopyContainers({ id, ref, base, network, source, dbImage, secrets, signing, dbMemoryMb = 512 }) {
  const names = projectNames(assertCopyId(id))
  assertSource(ref)
  if (!Number.isFinite(dbMemoryMb) || dbMemoryMb < 256) throw new Error('A copy needs at least 256 MB')
  const isDefault = ref === 'default'
  const dbName = envToMap(base.db.Config.Env).get('POSTGRES_DB') || 'postgres'
  const common = (role, body, hostConfig) => ({
    role,
    name: names[role],
    body: {
      ...body,
      Labels: { 'socket.project': id, 'socket.role': role, [COPY_LABEL]: ref },
      HostConfig: { RestartPolicy: { Name: 'unless-stopped' }, NetworkMode: network, ...hostConfig },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [names[role]] } } },
    },
  })

  const db = common(
    'db',
    {
      Image: assertDatabaseImage(dbImage),
      Env: [
        `SOCKET_COPY_HOST=${source.host}`,
        `SOCKET_COPY_PORT=${source.port}`,
        `SOCKET_COPY_SLOT=${copySlot(id)}`,
        `SOCKET_COPY_PASSWORD=${assertSecret('password', secrets.password)}`,
      ],
      Entrypoint: ['sh', '-c', COPY_SCRIPT, 'sh'],
      Cmd: base.db.Config.Cmd,
      Healthcheck: {
        Test: ['CMD-SHELL', `test -f ${DATA}/copy/PG_VERSION && pg_isready -U postgres -h localhost`],
        Interval: 10_000_000_000,
        Timeout: 5_000_000_000,
        Retries: 5,
        // The first copy of a large database takes long and is not a fault
        StartPeriod: 86_400_000_000_000,
      },
    },
    {
      Binds: [`${names.dbData}:${DATA}`, `${names.dbConfig}:/etc/postgresql-custom`],
      Memory: Math.round(dbMemoryMb) * 1024 * 1024,
    }
  )

  const restEnv = envToMap(base.rest.Config.Env)
  const password = isDefault
    ? new URL(restEnv.get('PGRST_DB_URI') || '').password
    : assertSecret('dbPassword', secrets.dbPassword)
  restEnv.set('PGRST_DB_URI', `postgres://authenticator:${password}@${names.db}:5432/${dbName}`)
  // The default project's Data API reads its keys from a file that a copy does not have
  const jwtSecret = isDefault ? secrets.jwtSecret : assertSecret('jwtSecret', secrets.jwtSecret)
  if (!jwtSecret) throw new Error('A copy needs the secret that its project signs tokens with')
  for (const [key, value] of Object.entries(dataApiEnv(checkSigning(signing), jwtSecret))) {
    restEnv.set(key, value)
  }
  if (!isDefault) restEnv.set('PGRST_DB_SCHEMAS', 'public,storage,graphql_public')
  // A follower cannot be listened to. Studio asks for a reload when the tables changed.
  restEnv.set('PGRST_DB_CHANNEL_ENABLED', 'false')
  const rest = common(
    'rest',
    {
      Image: base.rest.Config.Image,
      Env: mapToEnv(restEnv),
      Cmd: DATA_API_COMMAND,
      Entrypoint: base.rest.Config.Entrypoint,
      Healthcheck: base.rest.Config.Healthcheck,
    },
    {}
  )
  return [db, rest]
}

/** Where a copy on a joined server asks for its data: that server's own agent. */
export const FEED_SOURCE = { host: FEED_HOST, port: FEED_PORT }
