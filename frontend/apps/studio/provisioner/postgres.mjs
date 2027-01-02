// Which Postgres versions Socket runs, and where the database of a project is after it moved
// from one to another. Pure functions: no Docker, no network.
//
// The files of one major version cannot be opened by another, so a move copies the data into
// a second database beside the first (backup/moves.mjs). Both keep volumes of their own:
//
//   a project     socket-<ref>-db-data      15        its container keeps its name, socket-<ref>-db,
//                 socket-<ref>-db-data-17   17        and is made again on the new volumes
//   the default   <app>_default_db-data     15        the compose service default-db stays and
//   project       default-db-data-17        17        passes connections on to default-db-17
//
// The default project is different because its container belongs to Docker Compose: whatever
// redeploys the compose file makes default-db again as version 15. The file socket-moved-to in
// its data volume tells it that the data has moved (see the db service in docker-compose.yml).

import { ownMain } from './networks.mjs'

/** The images, by major version. The same tags as the db service of docker-compose.yml. */
export const POSTGRES_TAGS = { 15: '15.8.1.085', 17: '17.6.1.136' }
/** What a new project gets, and what an older one can move to. */
export const NEWEST_POSTGRES = 17

/** In the data folder: tells the default database service that the data has moved. */
export const MOVED_FILE = 'socket-moved-to'
/** Without this file Postgres does not start on a data folder. It is renamed after a move. */
export const CONTROL_FILE = 'global/pg_control'
export const CONTROL_FILE_KEPT = 'global/pg_control.socket-moved'
/** Beside the database's own settings, while a copy is being filled. */
export const MOVING_SETTINGS = 'conf.d/socket-moving.conf'
/** Settings an operator had made in the files of the old version. */
export const KEPT_SETTINGS = 'conf.d/socket-kept.conf'

/** The major version an image name stands for, or null. */
export function majorOf(image) {
  const match = /:v?(\d{2})\./.exec(String(image ?? ''))
  return match ? Number(match[1]) : null
}

export function assertMajor(value) {
  const major = Number(value)
  if (!Object.hasOwn(POSTGRES_TAGS, major)) {
    throw new Error(`Socket runs Postgres ${Object.keys(POSTGRES_TAGS).join(' and ')}`)
  }
  return major
}

/**
 * The image of a major version, from the same registry as another one: a server that takes
 * its images from a mirror takes this one from there too.
 */
export function imageOf(major, like = 'supabase/postgres') {
  const name = String(like).split('@')[0]
  const at = name.lastIndexOf(':')
  const repository = at > name.lastIndexOf('/') ? name.slice(0, at) : name
  return `${repository}:${POSTGRES_TAGS[assertMajor(major)]}`
}

/** The names a move of one project uses. `prefix` is that of the default stack's containers. */
export function moveNames(ref, major, prefix = 'default-') {
  const base = ref === 'default' ? `${prefix}db` : `socket-${ref}-db`
  return {
    /** What apps and services connect to, before and after */
    address: base,
    /** The container the new database runs in once the move is done */
    database: ref === 'default' ? `${base}-${assertMajor(major)}` : base,
    /** The new database while it is being filled */
    building: `${base}-next`,
    /** The old database's container, between the switch and the end of the move */
    before: `${base}-before`,
    data: `${base}-data-${assertMajor(major)}`,
    config: `${base}-config-${assertMajor(major)}`,
  }
}

/** Volumes a project can have besides the ones it was created with. */
export const movedVolumes = (ref) =>
  Object.keys(POSTGRES_TAGS).flatMap((major) => {
    const names = moveNames(ref, major)
    return [names.data, names.config]
  })

/** Where a container keeps its data and its settings. */
export function databaseVolumes(info) {
  const at = (destination) =>
    (info?.Mounts ?? []).find(
      (mount) => mount.Type === 'volume' && mount.Destination === destination
    )?.Name ?? null
  return { data: at('/var/lib/postgresql/data'), config: at('/etc/postgresql-custom') }
}

const withoutDoor = (env = []) => env.filter((line) => !line.startsWith('SOCKET_DOOR='))

/**
 * A database container like another one, on other volumes and of another version. Used for the
 * new database of a move, for going back to the old one, and for making the default project's
 * database again when its container is gone.
 * @param {object} input
 * @param {object} input.like       `docker inspect` of the container whose settings it gets
 * @param {number} input.major
 * @param {string} input.name
 * @param {string} input.network
 * @param {{data: string, config: string}} input.volumes
 * @param {Record<string, string>} input.labels
 * @param {boolean} [input.scripts]  mount the start scripts too. The default project's database
 *   goes without: they are files of the compose folder, which a redeploy may replace.
 * @param {boolean} [input.restart]
 */
export function databaseBody({
  like,
  major,
  name,
  network,
  volumes,
  labels,
  scripts = true,
  restart = true,
}) {
  const binds = scripts
    ? (like.HostConfig?.Binds ?? []).filter((bind) =>
        bind.split(':')[1]?.startsWith('/docker-entrypoint-initdb.d/')
      )
    : []
  return {
    Image: imageOf(major, like.Config.Image),
    Env: withoutDoor(like.Config.Env),
    Cmd: like.Config.Cmd,
    Entrypoint: ['docker-entrypoint.sh'],
    Healthcheck: like.Config.Healthcheck,
    Labels: { ...labels, 'socket.postgres': String(major) },
    HostConfig: {
      RestartPolicy: { Name: restart ? 'unless-stopped' : 'no' },
      NetworkMode: network,
      Binds: [
        ...binds,
        `${volumes.data}:/var/lib/postgresql/data`,
        `${volumes.config}:/etc/postgresql-custom`,
      ],
      ...(like.HostConfig?.Memory ? { Memory: like.HostConfig.Memory } : {}),
      ...(like.HostConfig?.NanoCpus ? { NanoCpus: like.HostConfig.NanoCpus } : {}),
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [name] } } },
  }
}

/** The text of socket-moved-to. */
export const movedNote = ({ database, major, data, config }) =>
  `${JSON.stringify({ host: database, port: 5432, major, data, config })}\n`

/** Reads socket-moved-to. Null when it is not one. */
export function readMovedNote(text) {
  try {
    const note = JSON.parse(text)
    const name = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
    if (![note.host, note.data, note.config].every((value) => name.test(value))) return null
    return { ...note, major: assertMajor(note.major) }
  } catch {
    return null
  }
}

/** The network a stack's containers find each other on, from its database's container. */
export function stackNetwork(info) {
  const networks = info?.NetworkSettings?.Networks ?? {}
  return (
    ownMain(info) ??
    Object.keys(networks).find((name) => (networks[name].Aliases ?? []).includes('db')) ??
    Object.keys(networks)[0] ??
    null
  )
}

/**
 * Extensions that Postgres 17 does not have, with what to say about them. A move with one of
 * them is refused before anything changes.
 */
export const GONE_IN_17 = {
  timescaledb: 'its tables have to be turned into ordinary ones first',
  plv8: 'functions written in JavaScript have to be written in PL/pgSQL or SQL first',
  plcoffee: 'functions written in CoffeeScript have to be written in PL/pgSQL or SQL first',
  plls: 'functions written in LiveScript have to be written in PL/pgSQL or SQL first',
  adminpack: 'it can be removed: nothing in Socket uses it',
  old_snapshot: 'it can be removed: nothing in Socket uses it',
}

/** The extensions of a list that a major version does not have. */
export const goneExtensions = (names, major) =>
  major >= 17 ? names.filter((name) => Object.hasOwn(GONE_IN_17, name)) : []

/** One sentence about extensions that stand in the way. */
export function goneMessage(names, major) {
  const parts = names.map((name) => `${name} (${GONE_IN_17[name] ?? 'it is not part of it'})`)
  return `Postgres ${major} does not have ${names.length > 1 ? 'these extensions' : 'this extension'}: ${parts.join('; ')}.`
}
