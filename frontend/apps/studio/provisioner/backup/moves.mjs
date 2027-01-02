// Moving a project's database to a newer Postgres, and back.
//
// The new database is filled beside the old one, from a backup made at that moment, while
// nothing can write. It takes over only after every table was compared. The old data is not
// changed by any of this and stays until a person removes it, so there is a way back.
//
//   postgres-check    looks whether the project can move, changes nothing
//   postgres-move     the move itself
//   postgres-undo     back to the old database, as it was at the move
//   postgres-cleanup  removes the copy that is not in use
//
// Where a move is gets written to postgres.json in the project's backup folder before each
// step that changes something. The worker's container starts again after a crash or a restart
// of the server, reads it, and puts back what had begun.

import {
  chown,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'

import {
  demux,
  docker,
  dockerRaw,
  ensureImage,
  execIn,
  inspectContainer,
  inspectWithOwnEnv,
} from '../docker.mjs'
import { writeTar } from '../domains-lib.mjs'
import {
  assertMajor,
  CONTROL_FILE,
  CONTROL_FILE_KEPT,
  databaseBody,
  databaseVolumes,
  goneExtensions,
  goneMessage,
  imageOf,
  KEPT_SETTINGS,
  majorOf,
  MOVED_FILE,
  movedNote,
  moveNames,
  MOVING_SETTINGS,
  stackNetwork,
} from '../postgres.mjs'
import { filterToc, ident, literal, membersOfOwner, setClause, walSettings } from './lib.mjs'

export const MOVE_JOBS = ['postgres-check', 'postgres-move', 'postgres-undo', 'postgres-cleanup']
/** Jobs that must not stay half done when their container is stopped from outside. */
export const RESUMES = ['postgres-move', 'postgres-undo']

const FIRST_DATA = '/first-data'
const GB = 1024 ** 3
const MB = 1024 ** 2
/** The image of the new version, unpacked, when it is not on the server yet. */
const IMAGE_BYTES = 2 * GB
const MIN_FREE_MEMORY = 400 * MB
/** Above this size a table's rows are counted and not compared one by one. */
const COMPARE_BYTES = 4 * GB
/** The databases a restore keeps for its undo. They stay with the old version. */
const SIDE_DATABASE = /_(before|restoring|undone|replaced)_\d{8}_\d{6}$/

// ---------------------------------------------------------------------------
// Decisions that need nothing but their input
// ---------------------------------------------------------------------------

/** Roles of the database images. A person may use some of them and manages none. */
const IMAGE_ROLES = /^(supabase_|pgsodium_|pgtle_|pg_|dashboard_user$|pgbouncer$)/

/**
 * SQL that makes the logins and roles of one server the same on another: attributes,
 * passwords, memberships and settings. Roles the new server has on its own stay.
 * @param {object} input
 * @param {{name: string, options: string, password: string | null, until: string | null}[]} input.roles
 * @param {{role: string, member: string, admin: boolean}[]} input.members
 * @param {{role: string, setting: string}[]} input.settings   of roles, not of one database
 * @param {string[]} input.known                               roles the new server has
 * @param {{role: string, member: string}[]} input.knownMembers
 */
export function sameRolesSql({ roles, members, settings, known, knownMembers }) {
  const has = new Set(known)
  const lines = []
  const made = []
  for (const { name, options, password, until } of roles) {
    if (!/^[A-Z ]+(-?\d+)?$/.test(options)) throw new Error('Not role options')
    if (!has.has(name)) {
      lines.push(`create role ${ident(name)};`)
      made.push(name)
      has.add(name)
    }
    const valid = ` valid until ${literal(until ?? 'infinity')}`
    lines.push(
      `alter role ${ident(name)} with ${options} password ${password ? literal(password) : 'null'}${until ? valid : ''};`
    )
  }
  const memberOf = new Set(knownMembers.map(({ role, member }) => `${role}\0${member}`))
  for (const { role, member, admin } of members) {
    if (!has.has(role) || !has.has(member)) continue
    if (memberOf.has(`${role}\0${member}`)) continue
    memberOf.add(`${role}\0${member}`)
    lines.push(`grant ${ident(role)} to ${ident(member)}${admin ? ' with admin option' : ''};`)
  }
  // Since Postgres 16 a role with CREATEROLE manages only roles it was given the right to.
  // Before, `postgres` could change every ordinary role, so it gets that right for these.
  const ofOwner = membersOfOwner([...members, ...knownMembers])
  for (const role of made.filter((name) => !IMAGE_ROLES.test(name) && !ofOwner.has(name))) {
    lines.push(
      memberOf.has(`${role}\0postgres`)
        ? `grant ${ident(role)} to postgres with admin option;`
        : `grant ${ident(role)} to postgres with admin true, inherit false, set false;`
    )
  }
  for (const { role, setting } of settings) {
    if (!has.has(role)) continue
    // The new image sets this one itself, for the libraries it has
    if (/^session_preload_libraries=/i.test(setting) && !made.includes(role)) continue
    lines.push(`alter role ${ident(role)} ${setClause(setting)};`)
  }
  return lines.join('\n')
}

/** SQL that gives a database the settings, permissions and owner of another one. */
export function sameDatabaseSql({ database, settings, grants, limit = -1 }) {
  return [
    ...settings.map(({ role, setting }) =>
      role === null
        ? `alter database ${ident(database)} ${setClause(setting)};`
        : `alter role ${ident(role)} in database ${ident(database)} ${setClause(setting)};`
    ),
    ...grants.map(
      ({ privilege, grantee, option }) =>
        `grant ${privilege} on database ${ident(database)} to ${grantee === null ? 'public' : ident(grantee)}${option ? ' with grant option' : ''};`
    ),
    ...(limit >= 0 ? [`alter database ${ident(database)} connection limit ${Number(limit)};`] : []),
  ].join('\n')
}

/** Settings files of the old version that are the image's or Socket's own, not the operator's. */
const OWN_SETTINGS =
  /^(archive_|restore_command$|recovery_|cron\.launch_active_jobs$|cron\.database_name$|hot_standby$|primary_conninfo$|data_directory$|hba_file$|ident_file$|config_file$|include|supautils\.|pgsodium\.|vault\.|shared_preload_libraries$|session_preload_libraries$|default_transaction_read_only$)/

/**
 * What an operator changed in the settings of the old database: with ALTER SYSTEM, or in the
 * files of its settings volume. Names the new version does not know are left out and reported.
 */
export function keptSettings(rows, knownNames) {
  const known = new Set(knownNames)
  const kept = new Map()
  const lost = []
  for (const { name, value } of rows) {
    if (OWN_SETTINGS.test(name)) continue
    if (!known.has(name) && !name.includes('.')) {
      lost.push(name)
      continue
    }
    kept.set(name, value)
  }
  const lines = [...kept].map(([name, value]) => `${name} = ${literal(value)}`)
  return { text: lines.length ? `${lines.join('\n')}\n` : '', lost }
}

/**
 * Roles that the owner of a project may not make itself a member of. Socket adds to the list of
 * the database image, and the new version has a list of its own, so the new database gets both.
 * Null when there is nothing to add.
 */
export function reservedRoles(before, after) {
  const names = (text) =>
    String(text ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
  const all = [...new Set([...names(after), ...names(before)])]
  return all.length > names(after).length ? all.join(', ') : null
}

/** How much room a move needs while both databases and a backup are there. */
export function neededBytes({ databaseBytes, imageHere }) {
  return Math.ceil(databaseBytes * 2 + GB + (imageHere ? 0 : IMAGE_BYTES))
}

/** About how long the project is stopped: measured at 20 MB a second on a small server, and a minute. */
export const stopSeconds = (databaseBytes) => 60 + Math.ceil(databaseBytes / (20 * MB))

/** The first rows that are in one list and not in the other, for a message. */
export function missingFrom(before, after, limit = 5) {
  const there = new Set(after)
  const missing = before.filter((item) => !there.has(item))
  return {
    count: missing.length,
    text: missing.slice(0, limit).join(', ') + (missing.length > limit ? ', and more' : ''),
  }
}

/** Reads MemAvailable from /proc/meminfo. Null when it is not there. */
export function availableMemory(text) {
  const match = /^MemAvailable:\s+(\d+) kB/m.exec(String(text))
  return match ? Number(match[1]) * 1024 : null
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const NOT_SYSTEM = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'`
const NOT_OF_EXTENSION = (catalog, oid) =>
  `not exists (select from pg_depend d where d.classid = '${catalog}'::regclass and d.objid = ${oid}
     and d.deptype = 'e')`

const ROLES_QUERY = `select json_build_object(
  'roles', (select coalesce(json_agg(json_build_object('name', rolname,
      'password', rolpassword, 'until', nullif(rolvaliduntil, 'infinity')::text,
      'options', concat_ws(' ',
        case when rolsuper then 'SUPERUSER' else 'NOSUPERUSER' end,
        case when rolinherit then 'INHERIT' else 'NOINHERIT' end,
        case when rolcreaterole then 'CREATEROLE' else 'NOCREATEROLE' end,
        case when rolcreatedb then 'CREATEDB' else 'NOCREATEDB' end,
        case when rolreplication then 'REPLICATION' else 'NOREPLICATION' end,
        case when rolbypassrls then 'BYPASSRLS' else 'NOBYPASSRLS' end,
        case when rolcanlogin then 'LOGIN' else 'NOLOGIN' end,
        'CONNECTION LIMIT ' || rolconnlimit)) order by oid), '[]')
      from pg_authid where rolname !~ '^pg_'),
  'members', (select coalesce(json_agg(json_build_object('role', r.rolname, 'member', m.rolname,
      'admin', admin_option)), '[]')
      from pg_auth_members join pg_roles r on r.oid = roleid join pg_roles m on m.oid = member),
  'settings', (select coalesce(json_agg(json_build_object('role', r.rolname, 'setting', setting)), '[]')
      from pg_db_role_setting join pg_roles r on r.oid = setrole, unnest(setconfig) setting
      where setdatabase = 0))`

const databaseQuery = (name) => `select json_build_object(
  'owner', datdba::regrole::text, 'limit', datconnlimit,
  'settings', (select coalesce(json_agg(json_build_object('role', r.rolname, 'setting', setting)), '[]')
      from pg_db_role_setting left join pg_roles r on r.oid = setrole, unnest(setconfig) setting
      where setdatabase = d.oid),
  'grants', (select coalesce(json_agg(json_build_object('privilege', privilege_type,
      'grantee', case grantee when 0 then null else pg_get_userbyid(grantee) end, 'option', is_grantable)), '[]')
      from aclexplode(datacl)))
  from pg_database d where datname = ${literal(name)}`

/** Tables whose rows a backup holds: not those an extension fills itself. */
const TABLES_QUERY = `select json_build_object('s', n.nspname, 't', c.relname, 'b', pg_table_size(c.oid),
    'c', (select coalesce(json_agg(attname order by attnum), '[]') from pg_attribute
      where attrelid = c.oid and attnum > 0 and not attisdropped))
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and ${NOT_SYSTEM}
    and not exists (select from pg_depend d join pg_extension e on e.oid = d.refobjid
      where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
        and d.refclassid = 'pg_extension'::regclass
        and not coalesce(c.oid = any (e.extconfig), false))
  order by pg_table_size(c.oid)`

const OBJECTS_QUERY = `
  select 'extension ' || extname from pg_extension
  union all select 'table ' || c.oid::regclass from pg_class c join pg_namespace n on n.oid = relnamespace
    where relkind in ('r', 'p', 'f') and ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_class', 'c.oid')}
  union all select 'view ' || c.oid::regclass from pg_class c join pg_namespace n on n.oid = relnamespace
    where relkind in ('v', 'm') and ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_class', 'c.oid')}
  union all select 'index ' || c.oid::regclass from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join pg_index i on i.indexrelid = c.oid
    where ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_class', 'i.indrelid')}
  union all select 'sequence ' || c.oid::regclass || ' at ' || coalesce(pg_sequence_last_value(c.oid)::text, 'its start')
    from pg_class c join pg_namespace n on n.oid = relnamespace
    where relkind = 'S' and ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_class', 'c.oid')}
  union all select 'function ' || p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = pronamespace
    where ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_proc', 'p.oid')}
  union all select 'type ' || t.oid::regtype from pg_type t join pg_namespace n on n.oid = typnamespace
    where typtype in ('e', 'd', 'r') and ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_type', 't.oid')}
  union all select 'constraint ' || conname || ' on ' || conrelid::regclass from pg_constraint
      join pg_namespace n on n.oid = connamespace
    where conrelid <> 0 and contype <> 'n' and ${NOT_SYSTEM} and ${NOT_OF_EXTENSION('pg_class', 'conrelid')}
  union all select 'trigger ' || tgname || ' on ' || tgrelid::regclass from pg_trigger where not tgisinternal
  union all select 'policy ' || polname || ' on ' || polrelid::regclass from pg_policy
  union all select 'row level security on ' || c.oid::regclass from pg_class c where relrowsecurity
  union all select 'event trigger ' || evtname from pg_event_trigger
  union all select 'publication ' || pubname from pg_publication
  union all select 'published table ' || pubname || ' ' || schemaname || '.' || tablename from pg_publication_tables
  union all select 'foreign server ' || srvname from pg_foreign_server
  union all select 'large object ' || oid from pg_largeobject_metadata`

/** The same text for the same row on both servers, whatever their settings are. */
const SAME_TEXT = {
  PGOPTIONS:
    '-c timezone=UTC -c datestyle=ISO -c intervalstyle=postgres -c bytea_output=hex -c extra_float_digits=3 -c statement_timeout=0 -c search_path= -c default_transaction_read_only=on',
}
/** Lets the worker write while the database refuses it to everyone else. */
const MAY_WRITE = { PGOPTIONS: '-c default_transaction_read_only=off -c statement_timeout=0' }

/** Counts the rows of a table and adds up a number made of each. Named columns: the copy may have more. */
export const rowsQuery = (schema, table, columns, whole) =>
  `select count(*)${whole ? `, coalesce(sum(hashtextextended(row(${columns.map((name) => `t.${ident(name)}`).join(', ')})::text, 0)::numeric), 0)` : ''} from only ${ident(schema)}.${ident(table)} t`

/** Ends the connections that follow a database's changes. Runs inside its container. */
const END_READERS =
  "for p in /proc/[0-9]*; do grep -qs 'wal[s]ender' $p/cmdline && kill -TERM ${p#/proc/}; done; true"

// ---------------------------------------------------------------------------
// The jobs
// ---------------------------------------------------------------------------

/**
 * @param {object} tools  what the backup worker (job.mjs) lends: its database tools, its
 *   status file and the making and reading of backups
 */
export function createMoves(tools) {
  const {
    env,
    prefix,
    backupsRoot,
    afterRestore,
    beforeDump,
    dbConfig,
    exists,
    freeBytes,
    makeBackup,
    ownAs,
    pgTool,
    publicOwnerSql,
    readJson,
    restoreEntries,
    serverMajor,
    sleep,
    sql,
    sqlScript,
    status: createStatus,
    waitReady,
    writeJson,
  } = tools
  const main = env.PGDATABASE || 'postgres'
  const target = Number(env.SOCKET_JOB_POSTGRES || 17)

  const one = async (query, options) => JSON.parse((await sql(query, options))[0].join('\t'))
  const list = async (query, options) => (await sql(query, options)).map((row) => row.join('\t'))
  const recordFile = (dir) => path.join(dir, 'postgres.json')
  const remove = (name) =>
    docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  const stop = (name, seconds = 60) =>
    docker('POST', `/containers/${name}/stop?t=${seconds}`, undefined, { allow: [304, 404] })
  /**
   * Stops a database container. Realtime follows every project from outside, comes back within
   * seconds when it is sent away, and a database that stops waits until its last reader has
   * everything. So readers still there after a moment are ended. They go on from the place that
   * the database keeps for them, or from the start of the new one.
   */
  async function stopDatabase(name, seconds = 60) {
    let stopped = false
    const stopping = stop(name, seconds).finally(() => (stopped = true))
    const letGo = async () => {
      await sleep(3000)
      while (!stopped) {
        await execIn(name, ['sh', '-c', END_READERS], [], { user: '0' }).catch(() => {})
        await sleep(1000)
      }
    }
    await Promise.all([stopping, letGo()])
  }
  const start = (name) =>
    docker('POST', `/containers/${name}/start`, undefined, { allow: [304, 404] })
  const renameContainer = (name, to) => docker('POST', `/containers/${name}/rename?name=${to}`)

  async function create(name, body) {
    await docker('POST', `/containers/create?name=${name}`, body)
    await docker('POST', `/containers/${name}/start`)
  }

  async function waitAnswers(server, seconds = 300, name = server?.host) {
    const deadline = Date.now() + seconds * 1000
    for (;;) {
      const error = await sql('select 1', { database: 'template1', server }).then(
        () => null,
        (failure) => failure
      )
      if (!error) return
      const info = name ? await inspectContainer(name) : null
      if (name && info && !info.State.Running && !info.State.Restarting) {
        const { body } = await dockerRaw(
          'GET',
          `/containers/${name}/logs?stdout=true&stderr=true&tail=15`
        )
        const lines = demux(body).trim().split('\n')
        const reason = lines.filter((line) => /FATAL|ERROR|error:/.test(line)).at(-1)
        throw new Error(`The database did not start: ${reason ?? lines.at(-1)}`)
      }
      if (Date.now() > deadline) throw new Error(`The database did not answer: ${error.message}`)
      await sleep(1000)
    }
  }

  /** Puts text files into the settings folder of a database container, owned by its database. */
  async function putSettings(container, files) {
    const folder = '/etc/postgresql-custom'
    const { status, body } = await dockerRaw(
      'PUT',
      `/containers/${container}/archive?path=${encodeURIComponent(folder)}`,
      writeTar(files)
    )
    if (status >= 300) throw new Error(`Settings could not be written: ${body.toString('utf8')}`)
  }

  const inContainer = async (container, script, input = []) => {
    const result = await execIn(container, ['sh', '-c', script], input, { user: '0' })
    if (result.exitCode !== 0) throw new Error(result.output.trim().slice(-300))
    return result.output
  }

  // ---- What runs, and where

  async function look(ref) {
    const names = moveNames(ref, target, prefix)
    const moved = ref === 'default' ? await inspectWithOwnEnv(names.database) : null
    const info = moved ?? (await inspectWithOwnEnv(names.address))
    if (!info) throw new Error('The database container was not found')
    return { names, info, major: majorOf(info.Config.Image), volumes: databaseVolumes(info) }
  }

  /** Every running container that works with this project's database. */
  async function services(ref) {
    const fixed =
      ref === 'default'
        ? ['auth', 'rest', 'storage', 'meta', 'realtime', 'project-api', 'project-worker', 'functions'].map(
            (role) => `${prefix}${role}`
          )
        : []
    const filters = encodeURIComponent(JSON.stringify({ label: [`socket.project=${ref}`] }))
    const { data } = await docker('GET', `/containers/json?filters=${filters}`)
    const own = (data ?? [])
      .filter((item) => !item.Labels['socket.backup-job'] && !/^db(-|$)/.test(item.Labels['socket.role']))
      .map((item) => item.Names[0].replace(/^\//, ''))
    const running = []
    for (const name of [...new Set([...fixed, ...own])]) {
      if ((await inspectContainer(name))?.State?.Running) running.push(name)
    }
    return running
  }

  async function startServices(names) {
    for (const name of names) await start(name)
    for (const name of names) {
      // One that was removed meanwhile is not waited for
      if (await inspectContainer(name)) await waitReady(name, 240)
    }
  }

  /** The databases that move: all but the templates and what restores keep for their undo. */
  const databases = async (server) =>
    (
      await list(`select datname from pg_database where not datistemplate and datallowconn order by datname`, {
        database: 'template1',
        server,
      })
    ).filter((name) => !SIDE_DATABASE.test(name))

  // ---- Looking whether it can work

  async function inspectDatabase(ref) {
    const { info, major } = await look(ref)
    const problems = []
    const notes = []
    if (major === null) problems.push('This database does not run an image that Socket knows.')
    if (major !== null && major >= target) {
      return { ok: false, major, target, problems: [`This project already runs Postgres ${major}.`], notes }
    }
    const names = await databases()
    let extensions = []
    for (const database of names) {
      extensions.push(...(await list('select extname from pg_extension', { database })))
    }
    const gone = goneExtensions([...new Set(extensions)], target)
    if (gone.length) problems.push(goneMessage(gone, target))

    const [[encoding, prepared, spaces]] = await sql(
      `select (select string_agg(datname, ', ') from pg_database where pg_encoding_to_char(encoding) <> 'UTF8' and not datistemplate),
              (select count(*) from pg_prepared_xacts),
              (select string_agg(spcname, ', ') from pg_tablespace where spcname not in ('pg_default', 'pg_global'))`
    )
    if (encoding) problems.push(`Only databases in UTF8 can move. These are not: ${encoding}.`)
    if (Number(prepared)) {
      problems.push(`${prepared} prepared transactions are open. Finish them with COMMIT PREPARED or ROLLBACK PREPARED first.`)
    }
    if (spaces) problems.push(`Tables in other tablespaces cannot move: ${spaces}.`)

    const [[bytes]] = await sql(
      `select sum(pg_database_size(datname)) from pg_database where datname in (${names.map(literal).join(', ')})`,
      { database: 'template1' }
    )
    const databaseBytes = Number(bytes)
    const image = imageOf(target, info.Config.Image)
    const { status } = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, {
      allow: [404],
    })
    const needed = neededBytes({ databaseBytes, imageHere: status === 200 })
    const free = await freeBytes(backupsRoot)
    if (free < needed) {
      problems.push(
        `Not enough disk space: ${(free / GB).toFixed(1)} GB free, ${(needed / GB).toFixed(1)} GB needed while both databases are there.`
      )
    }
    const memory = availableMemory(await readFile('/proc/meminfo', 'utf8').catch(() => ''))
    if (memory !== null && memory < MIN_FREE_MEMORY) {
      problems.push(
        `Not enough free memory: ${Math.round(memory / MB)} MB, and two databases side by side need ${MIN_FREE_MEMORY / MB} MB. Pause another project for the move.`
      )
    }

    const slots = await list(
      `select slot_name from pg_replication_slots where slot_type = 'logical' and not temporary and slot_name !~ '^supabase_realtime'`
    )
    // Socket's own pipelines, see lib/api/self-hosted/pipelines/source.ts
    const pipelines = slots.filter((name) => /^socket_[0-9a-f]{32}$/.test(name))
    const others = slots.filter((name) => !pipelines.includes(name))
    if (pipelines.length) {
      const [some, them] =
        pipelines.length === 1 ? ['A pipeline', 'it'] : [`${pipelines.length} pipelines`, 'them']
      notes.push(
        `${some} of this project will stop. Start ${them} over afterwards, which copies the tables again.`
      )
    }
    if (others.length) {
      notes.push(`Programs that follow changes of this database have to start over afterwards: ${others.join(', ')}.`)
    }
    const [[subscriptions]] = await sql('select count(*) from pg_subscription', { database: 'template1' })
    if (Number(subscriptions)) {
      notes.push('Subscriptions to other databases are copied switched off. Switch them on again afterwards.')
    }
    const kept = await list(
      `select datname from pg_database where datname ~ '_(before|undone)_[0-9]{8}_[0-9]{6}$'`,
      { database: 'template1' }
    )
    if (kept.length) {
      notes.push('The data from before your last restore stays with the old version, so that restore can no longer be undone.')
    }
    if (names.length > 1) {
      notes.push(`All databases of this project move: ${names.join(', ')}.`)
    }
    return {
      ok: problems.length === 0,
      major,
      target,
      problems,
      notes,
      databaseBytes,
      freeBytes: free,
      neededBytes: needed,
      imageHere: status === 200,
      stopSeconds: stopSeconds(databaseBytes),
    }
  }

  async function runCheck({ ref, dir }) {
    const file = path.join(dir, 'postgres-check.json')
    const at = new Date().toISOString()
    try {
      const result = await inspectDatabase(ref)
      const record = await readJson(recordFile(dir))
      if (result.ok && record?.state === 'undone') {
        result.ok = false
        result.problems.push(
          `The Postgres ${record.to.major} copy from your last move is still kept. Remove it first, then move again.`
        )
      }
      await writeJson(file, { at, ...result })
    } catch (error) {
      await writeJson(file, { at, ok: false, problems: [error.message], notes: [], failed: true })
      throw error
    }
  }

  // ---- Holding the old database still

  async function freeze(record, save) {
    record.running = await services(record.ref)
    record.limits = Object.fromEntries(
      (
        await sql(`select datname, datconnlimit from pg_database where datallowconn and not datistemplate`, {
          database: 'template1',
        })
      ).map(([name, limit]) => [name, Number(limit)])
    )
    record.phase = 'stopping'
    await save()
    // The dashboard's own table service stays: it can still read, so the page keeps working
    for (const name of record.running.filter((item) => item !== `${prefix}meta`)) await stop(name, 20)
    // Calls that database webhooks have queued go out before nothing can be written any more
    for (let attempt = 0; attempt < 15; attempt++) {
      const waiting = await sql(
        `select case when to_regclass('net.http_request_queue') is null then 0
           else (xpath('/row/n/text()', query_to_xml('select count(*) as n from net.http_request_queue', false, true, '')))[1]::text::int end`
      ).catch(() => [[0]])
      if (!Number(waiting[0][0])) break
      await sleep(1000)
    }
    await sqlScript(
      [
        ...Object.keys(record.limits).map((name) => `alter database ${ident(name)} connection limit 0;`),
        // Nor may a scheduled job start now. It runs at its next time, on the new database
        `select 'alter system set cron.launch_active_jobs = off' from pg_settings where name = 'cron.launch_active_jobs' \\gexec`,
        'alter system set default_transaction_read_only = on;',
        'select pg_reload_conf();',
        'select pg_sleep(0.5);',
        'select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and backend_type in (\'client backend\', \'walsender\');',
      ].join('\n'),
      { database: 'template1', extra: MAY_WRITE }
    )
  }

  /** Lets everyone in again. Safe to run when nothing was held. */
  async function release(record) {
    await waitAnswers(undefined, 300, moveNames(record.ref, target, prefix).address)
    await sqlScript(
      [
        ...Object.entries(record.limits ?? {}).map(
          ([name, limit]) =>
            `select format('alter database %I connection limit %s', datname, ${Number(limit)}) from pg_database where datname = ${literal(name)} \\gexec`
        ),
        'alter system reset default_transaction_read_only;',
        `select 'alter system reset cron.launch_active_jobs' from pg_settings where name = 'cron.launch_active_jobs' \\gexec`,
        'select pg_reload_conf();',
      ].join('\n'),
      { database: 'template1', extra: MAY_WRITE }
    )
  }

  // ---- Filling the new database

  async function copyRoles(server) {
    const source = await one(ROLES_QUERY)
    const there = await one(ROLES_QUERY, { server, database: 'template1' })
    await sqlScript(
      `set password_encryption = 'scram-sha-256';\n${sameRolesSql({
        ...source,
        known: there.roles.map((role) => role.name).concat(
          await list(`select rolname from pg_roles where rolname ~ '^pg_'`, { server, database: 'template1' })
        ),
        knownMembers: there.members,
      })}`,
      { server, database: 'template1' }
    )
  }

  async function dumpTo(file, database, args, onLine) {
    const { createWriteStream } = await import('node:fs')
    const { pipeline } = await import('node:stream/promises')
    const dump = pgTool('pg_dump', ['--format=custom', ...args], { database, onStderrLine: onLine })
    dump.child.stdin.end()
    const results = await Promise.allSettled([
      pipeline(dump.child.stdout, createWriteStream(file, { mode: 0o600 })),
      dump.done,
    ])
    const failure = results.reverse().find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  async function readToc(dumpPath) {
    const reader = pgTool('pg_restore', ['--list', dumpPath])
    reader.child.stdin.end()
    let text = ''
    reader.child.stdout.on('data', (chunk) => (text += chunk))
    await reader.done
    return filterToc(text)
  }

  /** Reads a dump into a database of the new server, made for it. */
  async function fill({ server, dumpPath, database, from, onEntry, structureOnly = false }) {
    const tocPath = `/tmp/socket-move-${process.pid}.toc`
    const parts = await readToc(dumpPath)
    const settings = await one(databaseQuery(from), { database: 'template1' })
    await sqlScript(
      `create database ${ident(database)} template template0 owner ${settings.owner};\n${
        structureOnly ? '' : sameDatabaseSql({ ...settings, database, limit: 0 })
      }`,
      { database: 'template1', server }
    )
    await writeFile(tocPath, parts.toc)
    await restoreEntries({
      dumpPath,
      tocPath,
      database,
      server,
      onEntry,
      tail: (await publicOwnerSql(from)) + (await afterRestore(parts, dumpPath)),
    })
    await rm(tocPath, { force: true })
    return parts
  }

  async function rehearse(server, dir) {
    const file = path.join(dir, '.postgres-rehearsal.partial')
    const database = 'socket_rehearsal'
    try {
      await beforeDump()
      await dumpTo(file, main, ['--schema-only'])
      await sqlScript(`drop database if exists ${database} with (force);`, { server, database: 'template1' })
      await fill({ server, dumpPath: file, database, from: main, structureOnly: true })
    } catch (error) {
      throw new Error(
        `Postgres ${target} does not take something in this database, so nothing was moved: ${error.message}`
      )
    } finally {
      await rm(file, { force: true })
      await sqlScript(`drop database if exists ${database} with (force);`, {
        server,
        database: 'template1',
      }).catch(() => {})
    }
  }

  async function copyAll({ server, dir, backup, others, status }) {
    const dumpPath = path.join(dir, backup)
    const parts = await readToc(dumpPath)
    let done = 0
    status.progress('copy', { done: 0, total: parts.entries, unit: 'objects' })
    const filling = 'socket_filling'
    await fill({
      server,
      dumpPath,
      database: filling,
      from: main,
      onEntry: () => status.progress('copy', { done: Math.min(++done, parts.entries) }),
    })
    // The empty database the new server started with makes room. The workers of its
    // extensions come back by themselves, so this may take more than one try.
    for (let attempt = 0; ; attempt++) {
      try {
        await sqlScript(
          `drop database if exists ${ident(main)} with (force);
           select pg_terminate_backend(pid) from pg_stat_activity where datname = ${literal(filling)};
           alter database ${ident(filling)} rename to ${ident(main)};`,
          { server, database: 'template1' }
        )
        break
      } catch (error) {
        if (attempt > 10) throw error
        await sleep(500)
      }
    }
    // Scheduled jobs need the database under its final name
    if (parts.late) {
      const tocPath = `/tmp/socket-move-${process.pid}.toc`
      await writeFile(tocPath, parts.late)
      await restoreEntries({ dumpPath, tocPath, database: main, server })
      await rm(tocPath, { force: true })
    }
    for (const name of others) {
      const file = path.join(dir, '.postgres-other.partial')
      try {
        await beforeDump({ database: name })
        await dumpTo(file, name, [])
        await fill({ server, dumpPath: file, database: name, from: name })
      } finally {
        await rm(file, { force: true })
      }
    }
    for (const name of [main, ...others]) {
      await sqlScript('analyze;', { server, database: name }).catch(() => {})
    }
  }

  // ---- Comparing

  async function compare({ server, names, status }) {
    const report = { databases: names.length, tables: 0, rows: 0, countedOnly: [] }
    const tables = []
    for (const database of names) {
      for (const row of await list(TABLES_QUERY, { database })) tables.push({ database, ...JSON.parse(row) })
    }
    status.progress('compare', { done: 0, total: tables.length, unit: 'tables' })
    for (const { database, s, t, b, c } of tables) {
      const whole = b <= COMPARE_BYTES
      const query = rowsQuery(s, t, c, whole)
      const [before, after] = await Promise.all([
        sql(query, { database, extra: SAME_TEXT }),
        sql(query, { database, server, extra: SAME_TEXT }),
      ])
      if (before[0].join() !== after[0].join()) {
        throw new Error(
          before[0][0] === after[0][0]
            ? `The rows of ${s}.${t} are not the same in the copy`
            : `${s}.${t} has ${before[0][0]} rows, and the copy has ${after[0][0]}`
        )
      }
      if (!whole) report.countedOnly.push(`${s}.${t}`)
      report.rows += Number(before[0][0])
      status.progress('compare', { done: ++report.tables })
    }
    for (const database of names) {
      const options = { extra: SAME_TEXT, database }
      const [before, after] = await Promise.all([
        list(OBJECTS_QUERY, options),
        list(OBJECTS_QUERY, { ...options, server }),
      ])
      const missing = missingFrom(before, after)
      if (missing.count) throw new Error(`The copy lacks: ${missing.text}`)
      report.objects = (report.objects ?? 0) + before.length
    }
    const roles = `select rolname from pg_roles`
    const lost = missingFrom(await list(roles), await list(roles, { server }))
    if (lost.count) throw new Error(`The copy lacks these roles: ${lost.text}`)
    // Secrets are only worth something if the new server can open them
    const [[vault]] = await sql(`select to_regclass('vault.decrypted_secrets') is not null`)
    if (vault === 't') {
      const secrets = `select count(*), md5(coalesce(string_agg(id || coalesce(name, '') || coalesce(decrypted_secret, ''), ',' order by id), '')) from vault.decrypted_secrets`
      const [before, after] = await Promise.all([sql(secrets), sql(secrets, { server })])
      if (before[0].join() !== after[0].join()) throw new Error('The copy cannot open the secrets in Vault')
      report.secrets = Number(before[0][0])
    }
    return report
  }

  // ---- The switch

  const note = () => path.join(FIRST_DATA, MOVED_FILE)

  /** Tells the default database service that its data is elsewhere, or takes that back. */
  async function markMoved(text) {
    const control = path.join(FIRST_DATA, CONTROL_FILE)
    const kept = path.join(FIRST_DATA, CONTROL_FILE_KEPT)
    if (text) {
      const { uid, gid } = await stat(FIRST_DATA)
      await writeFile(`${note()}.new`, text, { mode: 0o644 })
      await chown(`${note()}.new`, uid, gid)
      await rename(`${note()}.new`, note())
      // An older Socket does not know the note. Without this file its Postgres does not start
      // on the old data either, instead of showing it as if nothing had happened since.
      if (await exists(control)) await rename(control, kept)
    } else {
      if (await exists(kept)) await rename(kept, control)
      await rm(note(), { force: true })
    }
  }

  /** Puts everything back to the old database. Safe to run at any point and more than once. */
  async function goBack(record) {
    const names = moveNames(record.ref, record.to.major, prefix)
    await remove(names.building)
    if (record.ref === 'default') {
      if (await exists(note())) {
        await stopDatabase(names.address)
        await markMoved(null)
      }
      await remove(names.database)
      await start(names.address)
    } else {
      // The old container has its name back before anything else happens to it
      if (await inspectContainer(names.before)) {
        await remove(names.address)
        await renameContainer(names.before, names.address)
      }
      await start(names.address)
    }
    await release(record)
    await startServices(record.running ?? [])
    if (record.ref === 'default') await restartTables()
    // What this attempt had copied. The data itself never left the old database.
    for (const volume of [record.to.data, record.to.config]) {
      await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404, 409] })
    }
  }

  /** Lets people into the new database and starts everything that works with it. */
  async function open(record, dir, status) {
    const names = moveNames(record.ref, record.to.major, prefix)
    await status.start('services')
    await release(record)
    await remove(names.before)
    let slow = null
    try {
      await startServices(record.running)
      if (record.ref === 'default') await restartTables()
    } catch (error) {
      slow = error
    }
    const opened = { ...record, phase: 'done' }
    await writeJson(recordFile(dir), opened)
    await rm(path.join(dir, 'postgres-check.json'), { force: true })
    if (slow) {
      throw new Error(
        `The database runs on Postgres ${record.to.major} with everything in it, but a service did not start again: ${slow.message}. Restart it, or go back to Postgres ${record.from.major}.`
      )
    }
    await status.done('services')
    return opened
  }

  /** The dashboard's own table service holds connections to the database that was replaced. */
  async function restartTables() {
    await docker('POST', `/containers/${prefix}meta/restart?t=10`, undefined, { allow: [404] })
    if (await inspectContainer(`${prefix}meta`)) await waitReady(`${prefix}meta`, 120)
  }

  /**
   * The record of a move, with everything in it checked again. The dashboard can write to the
   * folder it is in, and names of volumes or images from there must not reach Docker as they are.
   */
  async function readRecord(ref, dir) {
    const record = await readJson(recordFile(dir))
    if (!record) return null
    const to = moveNames(ref, assertMajor(record.to?.major), prefix)
    const original =
      ref === 'default'
        ? databaseVolumes(await inspectContainer(to.address))
        : { data: `socket-${ref}-db-data`, config: `socket-${ref}-db-config` }
    return {
      ...record,
      ref,
      from: { major: assertMajor(record.from?.major), ...original },
      to: { major: assertMajor(record.to.major), data: to.data, config: to.config },
      running: (Array.isArray(record.running) ? record.running : []).filter(
        (name) =>
          typeof name === 'string' &&
          /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) &&
          name.startsWith(ref === 'default' ? prefix : `socket-${ref}-`)
      ),
    }
  }

  async function runMove({ ref, dir }) {
    const status = createStatus({
      dir,
      type: 'postgres-move',
      ref,
      extra: { postgres: target },
      steps: [
        ['check', 'Check that this database can move'],
        ['image', `Download Postgres ${target}`],
        ['build', `Start an empty Postgres ${target} beside the current database`],
        ['rehearse', 'Try the structure of your database on it'],
        ['stop', 'Stop the services, so that nothing changes meanwhile'],
        ['backup', 'Make a backup'],
        ['copy', `Copy everything into Postgres ${target}`],
        ['compare', 'Compare every table with the original'],
        ['switch', `Switch to Postgres ${target}`],
        ['services', 'Start the services again'],
      ],
    })
    let record = await readRecord(ref, dir)
    const save = () => writeJson(recordFile(dir), record)

    if (record?.state === 'moved' && record.phase === 'opening') {
      // Cut off after the switch: the new database has everything, only the services are missing
      for (const { key } of status.job.steps.slice(0, -1)) await status.done(key)
      try {
        await open(record, dir, status)
        return await status.finish()
      } catch (error) {
        await status.finish(error)
        throw error
      }
    }
    if (record?.state === 'moving') {
      // This worker was cut off. What it had copied may be incomplete, so it starts from the
      // old database again, and leaves trying once more to a person.
      const error = new Error(
        'The move was interrupted, by a restart of the server for one. The project runs on its old database again, and nothing was lost. You can start the move again.'
      )
      await goBack(record).catch((failure) => (error.message += ` Going back failed: ${failure.message}`))
      await writeJson(recordFile(dir), { ...record, state: 'failed', error: error.message })
      await status.finish(error)
      throw error
    }

    let begun = false
    try {
      await status.start('check')
      if (record?.state === 'undone') {
        throw new Error(`The Postgres ${record.to.major} copy from your last move is still kept. Remove it first.`)
      }
      const found = await inspectDatabase(ref)
      if (!found.ok) throw new Error(found.problems.join(' '))
      const { names, info, major, volumes } = await look(ref)
      const network = stackNetwork((await inspectContainer(names.address)) ?? info)
      for (const volume of [names.data, names.config]) {
        const { status: code, data } = await docker('GET', `/volumes/${volume}`, undefined, { allow: [404] })
        if (code !== 200) continue
        // Left by an attempt that failed, never by a move that worked
        if (data.Labels?.['socket.postgres-move'] !== 'filling' || record?.state !== 'failed') {
          throw new Error(`The volume ${volume} is already on this server, and Socket did not expect it. Nothing was changed.`)
        }
        await remove(names.building)
        await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
      }
      await status.done('check')

      await status.start('image', { percent: 0 })
      const image = imageOf(target, info.Config.Image)
      await ensureImage(image, (percent) => status.progress('image', { percent }))
      await status.done('image', { percent: 100 })

      // ---- The new database. Nobody uses it yet, and the project runs on.
      await status.start('build')
      record = {
        ref,
        state: 'moving',
        phase: 'building',
        startedAt: new Date().toISOString(),
        from: { major, ...volumes },
        to: { major: target, data: names.data, config: names.config },
      }
      await save()
      begun = true
      for (const volume of [names.data, names.config]) {
        await docker('POST', '/volumes/create', {
          Name: volume,
          Labels: { 'socket.project': ref, 'socket.postgres-move': 'filling' },
        })
      }
      const labels = { 'socket.project': ref, 'socket.role': 'db' }
      const parts = { like: info, major: target, network, volumes: names, labels, scripts: ref !== 'default' }
      await docker(
        'POST',
        `/containers/create?name=${names.building}`,
        databaseBody({
          ...parts,
          name: names.building,
          labels: { ...labels, 'socket.role': 'db-next' },
          restart: false,
        })
      )
      const server = { host: names.building }
      const key = await readFile(path.join(dbConfig, 'pgsodium_root.key'), 'utf8').catch(() => null)
      const large = (info.HostConfig?.Memory || GB) >= GB
      await putSettings(names.building, {
        // Scheduled jobs wait: they would do the work of the project a second time. The worker of
        // pg_net looks at a database that stays, because it takes the server down with it when
        // its own one is dropped or renamed at the moment it connects.
        [MOVING_SETTINGS]: `cron.launch_active_jobs = off\npg_net.database_name = template1\nsynchronous_commit = off\nmax_wal_size = 2GB\nmaintenance_work_mem = ${large ? '128MB' : '64MB'}\n`,
        ...(key ? { 'pgsodium_root.key': key } : {}),
      })
      await start(names.building)
      await waitAnswers(server)
      await inContainer(
        names.building,
        `chown -R postgres:postgres /etc/postgresql-custom && chmod 600 /etc/postgresql-custom/pgsodium_root.key 2>/dev/null; touch /var/lib/postgresql/data/.init_complete && chown postgres:postgres /var/lib/postgresql/data/.init_complete`
      )
      // Settings someone changed on the old database, with ALTER SYSTEM or in its files
      const rows = await one(
        `select coalesce(json_agg(json_build_object('name', name, 'value', setting) order by seqno), '[]')
           from pg_file_settings where sourcefile ~ '(postgresql.auto.conf|/etc/postgresql-custom/.*)$' and error is null
            and sourcefile !~ 'supautils.conf$'`
      )
      const settings = keptSettings(rows, await list('select name from pg_settings', { server }))
      const reservedNow = `select coalesce(current_setting('supautils.reserved_memberships', true), '')`
      const reserved = reservedRoles(
        (await list(reservedNow))[0],
        (await list(reservedNow, { server }))[0]
      )
      if (reserved) settings.text += `supautils.reserved_memberships = ${literal(reserved)}\n`
      await copyRoles(server)
      await status.done('build')

      await status.start('rehearse')
      await rehearse(server, dir)
      await status.done('rehearse')

      // ---- From here on the project is stopped
      await status.start('stop')
      await freeze(record, save)
      await status.done('stop')

      await status.start('backup')
      const backup = await makeBackup({
        progress: (fields) => status.progress('backup', fields),
      })
      record.backup = backup
      record.phase = 'copying'
      await save()
      await status.done('backup')

      await status.start('copy')
      await copyRoles(server)
      const all = await databases()
      await copyAll({ server, dir, backup, others: all.filter((name) => name !== main), status })
      await status.done('copy')

      await status.start('compare')
      const report = await compare({ server, names: all, status })
      await status.done('compare', { done: report.tables, rows: report.rows })

      // ---- The switch
      await status.start('switch')
      record.phase = 'switching'
      await save()
      const pitr = await readJson(path.join(dir, 'pitr.json'))
      await putSettings(names.building, {
        [MOVING_SETTINGS]: '# Socket used this file while it moved the database here\n',
        ...(settings.text ? { [KEPT_SETTINGS]: settings.text } : {}),
        // Saving every change goes on from the first moment. What it needs besides these
        // lines is put there by the job that looks after the saved changes.
        ...(pitr?.enabled
          ? {
              'wal-g.conf': walSettings(
                await inContainer(names.building, 'cat /etc/postgresql-custom/wal-g.conf'),
                true
              ),
            }
          : {}),
      })
      await inContainer(names.building, 'chown -R postgres:postgres /etc/postgresql-custom')
      await sqlScript('checkpoint;', { server, database: 'template1' })
      await stop(names.building, 300)
      await remove(names.building)
      const body = databaseBody({ ...parts, name: names.database })
      if (ref === 'default') {
        await create(names.database, body)
        await waitReady(names.database, 300)
        await stopDatabase(names.address)
        await markMoved(movedNote({ ...names, major: target }))
        await start(names.address)
      } else {
        await stopDatabase(names.address)
        await renameContainer(names.address, names.before)
        await create(names.address, body)
      }
      await waitReady(names.address, 300)
      await waitAnswers(undefined, 120, names.address)
      const version = await serverMajor()
      if (version !== target) throw new Error(`The project still answers with Postgres ${version}`)
      // From here on there is no way back by itself: people may write, and the old database
      // would not have it. Until now nobody could, on either of the two.
      record = {
        ...record,
        state: 'moved',
        phase: 'opening',
        movedAt: new Date().toISOString(),
        report,
        notes: [
          ...found.notes,
          ...(settings.lost.length
            ? [`Postgres ${target} no longer has these settings, so they were left out: ${settings.lost.join(', ')}.`]
            : []),
          ...(report.countedOnly.length
            ? [`These tables are large, so their rows were counted and not compared one by one: ${report.countedOnly.join(', ')}.`]
            : []),
          ...(pitr?.enabled ? ['Going back to a minute starts over with the new database.'] : []),
        ],
      }
      await save()
      if (pitr?.enabled) {
        await writeJson(path.join(dir, 'pitr.json'), { ...pitr, from: null, fullCopies: 0, lastFullCopyAt: null })
      }
      await status.done('switch')
      record = await open(record, dir, status)
      await status.finish()
    } catch (error) {
      if (begun && record?.state === 'moving') {
        try {
          await goBack(record)
          error.message = `${error.message}. The project runs on its old database, as before.`
          await writeJson(recordFile(dir), { ...record, state: 'failed', error: error.message })
        } catch (failure) {
          error.message = `${error.message}. Going back to the old database also failed: ${failure.message}. Its data is unchanged in the volume ${record.from.data}.`
          await writeJson(recordFile(dir), { ...record, state: 'failed', error: error.message, stuck: true })
        }
      }
      await status.finish(error)
      throw error
    }
  }

  async function runUndo({ ref, dir }) {
    let record = await readRecord(ref, dir)
    const status = createStatus({
      dir,
      type: 'postgres-undo',
      ref,
      extra: { postgres: record?.from?.major ?? null },
      steps: [
        ['stop', 'Stop the services'],
        ['backup', 'Make a backup of the data as it is now'],
        ['switch', `Switch back to Postgres ${record?.from?.major ?? ''}`],
        ['services', 'Start the services again'],
      ],
    })
    const save = () => writeJson(recordFile(dir), record)
    try {
      if (!['moved', 'undoing'].includes(record?.state)) throw new Error('There is no move to undo.')
      if (record.oldRemovedAt) throw new Error('The old database was removed, so there is no way back to it.')
      const names = moveNames(ref, record.to.major, prefix)
      await status.start('stop')
      if (record.state === 'moved') {
        record = { ...record, state: 'undoing', running: await services(ref) }
        await save()
      }
      for (const name of record.running.filter((item) => item !== `${prefix}meta`)) await stop(name, 20)
      await status.done('stop')

      // The old database does not have what was written since the move. It stays in this backup,
      // which can be downloaded, or restored into a new project to look things up.
      if (record.backupAtUndo) {
        await status.done('backup')
      } else {
        await status.start('backup')
        try {
          record.backupAtUndo = await makeBackup({
            progress: (fields) => status.progress('backup', fields),
          })
          await save()
          await status.done('backup')
        } catch (error) {
          await status.skip('backup', `Not made: ${error.message}`)
        }
      }

      // Every step looks first whether it was done already: a worker that was cut off goes on here
      await status.start('switch')
      if (ref === 'default') {
        await stopDatabase(names.address)
        await stopDatabase(names.database, 120)
        await markMoved(null)
        await start(names.address)
      } else if (majorOf((await inspectContainer(names.address))?.Config?.Image) !== record.from.major) {
        const newer =
          (await inspectWithOwnEnv(names.before)) ?? (await inspectWithOwnEnv(names.address))
        const body = databaseBody({
          like: newer,
          major: record.from.major,
          name: names.address,
          network: stackNetwork(newer) ?? newer.HostConfig.NetworkMode,
          volumes: record.from,
          labels: { 'socket.project': ref, 'socket.role': 'db' },
        })
        if (!(await inspectContainer(names.before))) {
          await stopDatabase(names.address, 120)
          await renameContainer(names.address, names.before)
        }
        await remove(names.address)
        await create(names.address, body)
      }
      if (ref === 'default') {
        // Socket's own records in it are older than the last ones it sealed, so it looks at
        // them again when it sees this file (see restore-backup.sh)
        const file = path.join(backupsRoot, 'database-replaced')
        await writeFile(file, `${new Date().toISOString()}\n`)
        await ownAs(backupsRoot, file)
      }
      await release(record)
      await waitReady(names.address, 300)
      await status.done('switch')

      await status.start('services')
      await startServices(record.running)
      if (ref === 'default') {
        await restartTables()
        await remove(names.database)
      } else {
        await remove(names.before)
      }
      record = { ...record, state: 'undone', undoneAt: new Date().toISOString() }
      await save()
      await status.done('services')
      await status.finish()
    } catch (error) {
      await status.finish(error)
      throw error
    }
  }

  /** Removes the database that is not in use: the old one after a move, the new one after an undo. */
  async function runCleanup({ ref, dir }) {
    const record = await readRecord(ref, dir)
    if (record?.state === 'undone') {
      for (const volume of [record.to.data, record.to.config]) {
        await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
      }
      await rm(recordFile(dir), { force: true })
      return
    }
    if (record?.state !== 'moved' || record.oldRemovedAt) throw new Error('There is no old database to remove.')
    const { volumes } = await look(ref)
    if (volumes.data === record.from.data) throw new Error('That database is in use.')
    if (ref === 'default') {
      if (!(await exists(note()))) throw new Error('That database is in use.')
      // The volume belongs to the compose file, so it stays, with what says where the data is
      const keep = new Set([MOVED_FILE, 'PG_VERSION', '.init_complete'])
      for (const entry of await readdir(FIRST_DATA)) {
        if (!keep.has(entry)) await rm(path.join(FIRST_DATA, entry), { recursive: true, force: true })
      }
    } else {
      for (const volume of [record.from.data, record.from.config]) {
        await docker('DELETE', `/volumes/${volume}`, undefined, { allow: [404] })
      }
    }
    await writeJson(recordFile(dir), { ...record, oldRemovedAt: new Date().toISOString() })
  }

  return async function run(type, ref, dir) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await ownAs(backupsRoot, dir, path.dirname(dir))
    const jobs = {
      'postgres-check': runCheck,
      'postgres-move': runMove,
      'postgres-undo': runUndo,
      'postgres-cleanup': runCleanup,
    }
    try {
      await jobs[type]({ ref, dir })
    } finally {
      // It has ended one way or the other: nothing is left for a restart to finish
      if (RESUMES.includes(type)) {
        await docker('POST', `/containers/${prefix}backup-job-${ref}/update`, {
          RestartPolicy: { Name: 'no' },
        }).catch(() => {})
      }
    }
  }
}
