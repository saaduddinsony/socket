// Rules shared by the backup job and its tests. Pure functions: no Docker, no network, no disk.

import crypto from 'node:crypto'
import path from 'node:path'

import { DATA_BUCKET } from '../iceberg-catalog.mjs'

import { goneExtensions, goneMessage } from '../postgres.mjs'

export const BACKUP_NAME =
  /^socket-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-(scheduled|manual|moment)\.dump$/
export const PROJECT_REF = /^[a-z][a-z0-9]{3,39}$/
const DAY = 24 * 60 * 60 * 1000

export function parseBackupName(name) {
  const match = BACKUP_NAME.exec(String(name))
  if (!match) return null
  const [, year, month, day, hour, minute, second, kind] = match
  return { kind, createdAt: `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z` }
}

export function assertBackupName(name) {
  if (!parseBackupName(name)) throw new Error('This is not the name of a Socket backup')
  return String(name)
}

export function toBackupName(date, kind) {
  const stamp = date.toISOString().replace(/[-:]|\.\d{3}/g, '')
  return `socket-${stamp}-${kind}.dump`
}

/** `default`, or the ID of a project with a stack of its own. */
export function assertRef(ref) {
  if (ref !== 'default' && !PROJECT_REF.test(String(ref)))
    throw new Error('This is not a project ID')
  return String(ref)
}

/** The files that make up one backup, from the name of its database part. */
export function backupParts(name) {
  const base = assertBackupName(name).slice(0, -'.dump'.length)
  return { dump: name, manifest: `${base}.json`, files: `${base}.files` }
}

/** Where a project's backups are, under the folder that holds every backup. */
export function backupDirOf(ref) {
  return assertRef(ref) === 'default' ? '' : `projects/${ref}`
}

/** The folder of a project in the off-server storage. */
export function offsiteScope(ref) {
  return assertRef(ref) === 'default' ? 'default' : `projects/${ref}`
}

/** Under which name an uploaded file is kept off the server. It gives nothing of the file's own name away. */
export function offsiteFileKey(scope, relativePath) {
  return `${scope}/files/${crypto.createHash('sha256').update(relativePath).digest('hex')}`
}

/**
 * Scheduled backups past their retention, oldest first, and with them the copies that going
 * back to a minute made. Backups a person made are kept until a person removes them, and the
 * newest backup is never up for deletion.
 * @param {{name: string, kind: string, createdAt: string}[]} backups
 */
export function expiredBackups(backups, retentionDays, now) {
  const newestFirst = [...backups].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return newestFirst
    .slice(1)
    .filter(
      (backup) =>
        (backup.kind === 'scheduled' || backup.kind === 'moment') &&
        now.getTime() - new Date(backup.createdAt).getTime() > retentionDays * DAY
    )
    .reverse()
}

export function numberSetting(value, fallback, { min = 0 } = {}) {
  const parsed = Number(value)
  return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed >= min
    ? parsed
    : fallback
}

/** Where a storage container has the uploaded files, from `docker inspect` of it. */
export function storageRootOf(container) {
  const setting = (container?.Config?.Env ?? []).find((line) =>
    line.startsWith('FILE_STORAGE_BACKEND_PATH=')
  )
  return setting?.slice(setting.indexOf('=') + 1) || '/var/lib/storage'
}

/**
 * Tables of analytics buckets are files of the storage volume too, in a folder beside the
 * uploads. In the list of a backup their paths start with this word. No upload can have such
 * a path, because it starts with a bucket's name and Storage takes no # in one.
 */
export const ANALYTICS_FILES = '#analytics'

/** Where a file that a backup lists is, below the storage folder `root`. */
export function storedFile(root, uploads, listed) {
  return listed.startsWith(`${ANALYTICS_FILES}/`)
    ? path.join(root, DATA_BUCKET, listed.slice(ANALYTICS_FILES.length + 1))
    : path.join(root, uploads, listed)
}

/** The folder of an analytics table as a backup lists it, or null for a location that is none. */
export function analyticsFolder(location) {
  const match = /^s3:\/\/([a-z0-9-]+)\/([0-9a-f-]{36}\/[0-9a-f-]{36})$/.exec(String(location))
  return match?.[1] === DATA_BUCKET ? `${ANALYTICS_FILES}/${match[2]}` : null
}

/** A database name made of another, a word and the time. It stays inside PostgreSQL's 63 bytes. */
export function sideDatabaseName(database, word, date) {
  const stamp = date
    .toISOString()
    .replace(/[-:]|\.\d{3}/g, '')
    .replace('T', '_')
    .replace('Z', '')
  return `${String(database).slice(0, 30)}_${word}_${stamp}`
}

/** A name for use inside double quotes in SQL. */
export function ident(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) throw new Error('Not a name')
  return `"${name.replace(/"/g, '""')}"`
}

export function literal(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

const NEEDS_SUPERUSER_OWNER =
  /^\d+; \d+ \d+ (COMMENT - )?(EVENT TRIGGER|PUBLICATION|PUBLICATION TABLE|PUBLICATION TABLES IN SCHEMA) /

/**
 * Event triggers and publications of a project's owner. The database lets that role make them,
 * but PostgreSQL gives an existing one to a superuser only. So the role makes its event
 * triggers itself, and the owner of a publication, whose tables can belong to others, is
 * written down directly. The role never becomes a superuser, because its code would then too.
 */
export function withOwners(sql) {
  return sql
    .replace(
      /^CREATE EVENT TRIGGER [^]*?^ALTER EVENT TRIGGER .+ OWNER TO (.+);$/gm,
      (statements, owner) =>
        owner === 'supabase_admin'
          ? statements
          : `SET ROLE ${owner};\n${statements.slice(0, statements.lastIndexOf('\n'))}\nRESET ROLE;`
    )
    .replace(
      /^(ALTER PUBLICATION (.+) OWNER TO (.+);)$/gm,
      (_, statement, name, owner) => `do $socket$
declare
  item pg_catalog.oid := (select oid from pg_catalog.pg_publication
    where pubname = (pg_catalog.parse_ident(${literal(name)}))[1]);
  owner pg_catalog.oid := ${literal(owner)}::pg_catalog.regrole;
begin
  if (select rolsuper from pg_catalog.pg_roles where oid = owner) then
    ${statement}
  else
    update pg_catalog.pg_publication set pubowner = owner where oid = item;
    insert into pg_catalog.pg_shdepend (dbid, classid, objid, objsubid, refclassid, refobjid, deptype)
    select oid, 'pg_catalog.pg_publication'::pg_catalog.regclass, item, 0, 'pg_catalog.pg_authid'::pg_catalog.regclass, owner, 'o'
    from pg_catalog.pg_database where datname = pg_catalog.current_database();
  end if;
end $socket$;`
    )
}

/**
 * The lines of `pg_restore --list`, split for a restore into a fresh database.
 *
 * Left out: graphql_public.graphql(), which pg_graphql makes itself through an event trigger
 * that a restore adds last, and the public schema, which a fresh database has already.
 *
 * `late` is pg_cron with its jobs. PostgreSQL has it in one database only, the one named in
 * its settings, so it is restored after the new database has taken that name.
 *
 * `owned` is what `withOwners` has to look at: event triggers and publications of the project's
 * owner. They come after everything else, because the triggers would react to it.
 */
export function filterToc(toc) {
  const skip =
    / (ACL|FUNCTION) graphql_public FUNCTION graphql\(| (ACL|FUNCTION) graphql_public graphql\(| SCHEMA - public /
  const cron =
    / EXTENSION - pg_cron | COMMENT - EXTENSION pg_cron | (ACL|COMMENT) - SCHEMA cron | (DEFAULT ACL|ACL|COMMENT|POLICY|ROW SECURITY|TABLE DATA|SEQUENCE SET) cron /
  // The permissions of a message queue whose table is not in the backup, which backups made
  // before Socket kept queues have. Restoring those needs the queue, so it is made again, empty.
  const queue = / (ACL|SEQUENCE SET) pgmq (?:TABLE |SEQUENCE )?([qa]_[a-z0-9_]+?)(_msg_id_seq)? /
  const queueTables = new Set(
    [...toc.matchAll(/ TABLE pgmq ([qa]_[a-z0-9_]+) /g)].map(([, name]) => name)
  )
  const emptyQueues = new Set()
  // Permissions on functions that the backup does not define: they belong to an extension, and
  // another version of it may have them with other arguments. They are restored one by one.
  const defined = new Set(
    [...toc.matchAll(/^\d+; \d+ \d+ (?:FUNCTION|PROCEDURE|AGGREGATE) (\S+) ([^(]+)\(/gm)].map(
      ([, schema, name]) => `${schema} ${name}`
    )
  )
  const ofExtension = []
  const lines = toc.split('\n').filter((line) => {
    if (skip.test(line)) return false
    const [, , name] = queue.exec(line) ?? []
    if (!name || queueTables.has(name)) return true
    emptyQueues.add(name.slice(2))
    return false
  }).filter((line) => {
    const [, schema, name] = / ACL (\S+) (?:FUNCTION|PROCEDURE|AGGREGATE) ([^(]+)\(/.exec(line) ?? []
    if (!name || schema === 'cron' || defined.has(`${schema} ${name}`)) return true
    ofExtension.push(line)
    return false
  })
  const hasCron = lines.some((line) => / EXTENSION - pg_cron /.test(line))
  const isLate = (line) => hasCron && !line.startsWith(';') && cron.test(line)
  // Those of the database image have to be there earlier: some extensions rely on them
  const isOwned = (line) =>
    !line.startsWith(';') &&
    NEEDS_SUPERUSER_OWNER.test(line) &&
    !/ EVENT TRIGGER .* supabase_admin *$/.test(line)
  return {
    toc: lines.filter((line) => !isLate(line) && !isOwned(line)).join('\n'),
    owned: lines.some(isOwned) ? lines.filter(isOwned).join('\n') + '\n' : null,
    late: hasCron ? lines.filter(isLate).join('\n') + '\n' : null,
    hasGraphql: lines.some((line) => / EXTENSION - pg_graphql /.test(line)),
    /** What a restore ends with for GraphQL, or nothing without it */
    graphql: lines.some((line) => / EXTENSION - pg_graphql /.test(line)) ? GRAPHQL_TAIL : '',
    /** What was changed of the right to use its public schema */
    graphqlRights: lines.find((line) => / ACL - SCHEMA graphql_public /.test(line)) ?? null,
    entries: lines.filter((line) => line && !line.startsWith(';') && !isLate(line)).length,
    /** The Postgres version the backup is from, or null when it does not say */
    major: Number(/^;\s+Dumped from database version: (\d+)/m.exec(toc)?.[1]) || null,
    extensions: [...toc.matchAll(/ EXTENSION - (\S+) *$/gm)].map(([, name]) => name),
    emptyQueues: [...emptyQueues],
    ofExtension: ofExtension.length ? ofExtension.join('\n') + '\n' : null,
  }
}

/**
 * Permissions as pg_restore writes them, each on its own: one on a function that is not there
 * is left out, and the others are kept. Only for text that holds nothing but permissions.
 */
export const eachPermission = (text) =>
  String(text).replace(
    /^(GRANT|REVOKE) .* ON (FUNCTION|PROCEDURE) .*;$/gm,
    (statement) =>
      `do $socket$ begin ${statement} exception when undefined_function or undefined_object or invalid_schema_name then null; end $socket$;`
  )

/**
 * SQL that follows a restore, in the same transaction.
 * @param {ReturnType<typeof filterToc>} parts
 * @param {object} read
 * @param {string} read.script                          the text of after-restore.sql
 * @param {(toc: string) => Promise<string>} read.entries  some entries of the backup, as SQL
 */
export async function tailSql(parts, { script, entries }) {
  const lines = []
  if (parts.ofExtension) lines.push(eachPermission(await entries(parts.ofExtension)))
  lines.push(script, parts.graphql)
  if (parts.graphql && parts.graphqlRights) lines.push(await entries(`${parts.graphqlRights}\n`))
  // Backups from before Socket kept queues name them and do not hold their messages
  for (const queue of parts.emptyQueues) {
    lines.push(`set role postgres; select pgmq.create(${literal(queue)}); reset role;`)
  }
  if (parts.owned) lines.push(withOwners(await entries(parts.owned)))
  return lines.join('\n')
}

/** Why a backup cannot be read by the database it is for, or null. */
export function whyNotHere({ major, extensions, here, available }) {
  if (major && major > here) {
    return `This backup is from Postgres ${major}, and this project runs Postgres ${here}, which cannot read it. Move the project to Postgres ${major} first, or restore the backup into a new project.`
  }
  const has = new Set(available)
  const gone = extensions.filter((name) => !has.has(name))
  if (!gone.length) return null
  return goneExtensions(gone, here).length === gone.length
    ? goneMessage(gone, here)
    : `This database cannot have these extensions, which the backup needs: ${gone.join(', ')}.`
}

/** Schemas a project cannot run without. */
const NEEDED_SCHEMAS =
  /^(public|auth|storage|realtime|extensions|vault|graphql|graphql_public|net|supabase_functions|_socket_guard|pg_.*|information_schema)$/

/** Which schemas a copy leaves behind, checked: names only, and none a project needs. */
export function assertDroppableSchemas(input) {
  if (!Array.isArray(input) || input.length > 500) throw new Error('dropSchemas must be a list')
  for (const name of input) {
    if (typeof name !== 'string' || !name || name.length > 63 || /[\0-\x1f]/.test(name)) {
      throw new Error('dropSchemas has something that is not a schema name')
    }
    if (NEEDED_SCHEMAS.test(name)) throw new Error(`A copy cannot leave the schema ${name} behind`)
  }
  return [...new Set(input)]
}

/** Settings whose value is a list. PostgreSQL keeps those quoted already. */
const LIST_SETTINGS =
  /^(search_path|temp_tablespaces|(session|shared|local)_preload_libraries|unix_socket_directories)$/i

/** `set name = value`, for a setting as PostgreSQL keeps it: `name=value` in one text. */
export function setClause(setting) {
  const at = String(setting).indexOf('=')
  if (at < 1) throw new Error('Not a setting')
  const name = setting.slice(0, at)
  const value = setting.slice(at + 1)
  const quoted = name.split('.').map(ident).join('.')
  if (value === '') return `set ${quoted} = ''`
  return `set ${quoted} = ${LIST_SETTINGS.test(name) ? value : literal(value)}`
}

/** Settings that hold a key, or that Socket gives each project itself. */
const OWN_SETTINGS = /jwt|secret|^app\.settings\.|^pgrst\./i

/** The roles that are members of `postgres`, also through others. They can't be given to it. */
export function membersOfOwner(members) {
  const found = new Set(['postgres'])
  let size = 0
  while (size !== found.size) {
    size = found.size
    for (const { role, member } of members) if (found.has(role)) found.add(member)
  }
  found.delete('postgres')
  return found
}

/**
 * SQL that gives one database server the roles of another that it does not have, and the
 * settings of its roles. Passwords do not come along.
 * @param {object} input
 * @param {{name: string, options: string}[]} input.roles       of the project that is copied
 * @param {string[]} input.known                                roles the new project has
 * @param {{role: string, member: string, admin: boolean}[]} input.members
 * @param {{role: string | null, inDatabase: boolean, setting: string}[]} input.settings
 * @param {string} input.database                               the database that is being filled
 */
export function rolesSql({ roles, known, members, settings = [], database }) {
  const has = new Set(known)
  const made = new Set()
  const lines = []
  for (const { name, options } of roles) {
    if (has.has(name)) continue
    if (!/^[A-Z ]+(-?\d+)?$/.test(options)) throw new Error('Not role options')
    made.add(name)
    lines.push(`create role ${ident(name)} with ${options};`)
  }
  for (const { role, member, admin } of members) {
    if (!made.has(role) && !made.has(member)) continue
    if (![role, member].every((name) => has.has(name) || made.has(name))) continue
    lines.push(`grant ${ident(role)} to ${ident(member)}${admin ? ' with admin option' : ''};`)
  }
  // Since Postgres 16 `postgres` may change only the roles it was given the right to
  const ofOwner = membersOfOwner(members)
  for (const name of made) {
    if (ofOwner.has(name)) continue
    const grant = `grant ${ident(name)} to postgres with admin true, inherit false, set false`
    lines.push(
      `do $socket$ begin if current_setting('server_version_num')::int >= 160000 then execute ${literal(grant)}; end if; end $socket$;`
    )
  }
  for (const { role, inDatabase, setting } of settings) {
    if (OWN_SETTINGS.test(setting.slice(0, setting.indexOf('=')))) continue
    if (role !== null && !has.has(role) && !made.has(role)) continue
    if (role === null && !inDatabase) continue
    const what =
      role === null
        ? `alter database ${ident(database)}`
        : `alter role ${ident(role)}${inDatabase ? ` in database ${ident(database)}` : ''}`
    lines.push(`${what} ${setClause(setting)};`)
  }
  return lines.join('\n')
}

// Names in quotes, and what can hold anything: bodies of functions, texts and comments
const TEXTS = /"(?:[^"]|"")*"|(\$\w*\$)[\s\S]*?\1|'(?:[^']|'')*'|--.*$/gm
const ROLE = '(?:"(?:[^"]|"")+"|[a-z_][\\w$]*)'
const NAMED_ROLES = [
  `^ALTER [A-Z ]+ .* OWNER TO (${ROLE});$`,
  `^GRANT .* TO (${ROLE})(?: WITH GRANT OPTION)?;$`,
  `^REVOKE .* FROM (${ROLE});$`,
  `^ALTER DEFAULT PRIVILEGES FOR ROLE (${ROLE}) `,
  `^ALTER DEFAULT PRIVILEGES .* (?:TO|FROM) (${ROLE})(?: WITH GRANT OPTION)?;$`,
  `^SET SESSION AUTHORIZATION (${ROLE});$`,
  `^CREATE POLICY .*? ON .*? TO (${ROLE}(?:, ${ROLE})*)(?: USING | WITH CHECK |;$)`,
].map((pattern) => new RegExp(pattern, 'gm'))

/**
 * The roles that the statements of a backup name: owners, and who may use what. A backup does
 * not hold the roles themselves. `sql` is the backup as pg_restore writes it, without the data.
 */
export function namedRoles(sql) {
  const statements = sql.replace(TEXTS, (found) => (found.startsWith('"') ? found : ''))
  const names = NAMED_ROLES.flatMap((pattern) =>
    [...statements.matchAll(pattern)].flatMap(([, list]) => list.match(new RegExp(ROLE, 'g')))
  ).map((name) => (name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name))
  return [...new Set(names)].filter((name) => !/^pg_/.test(name)).sort()
}

/**
 * SQL that makes the roles of a backup that this server does not have, before the statements that
 * name them: on a new server, or when a role was deleted after the backup. They cannot sign in.
 * The AI service gives those of its agents their rights and password when it starts.
 */
export const missingRolesSql = (names) =>
  names.length
    ? `do $socket$ declare missing text; begin
  for missing in select unnest(array[${names.map(literal).join(', ')}]::text[])
    except select rolname::text from pg_catalog.pg_roles
  loop
    execute format('create role %I nologin', missing);
    if current_setting('server_version_num')::int >= 160000 then
      execute format('grant %I to postgres with admin true, inherit false, set false', missing);
    end if;
  end loop;
end $socket$;
`
    : ''

/**
 * What brings pg_graphql to work in a restored database. The extension makes its functions
 * when it is created, and that has to be last. The right to use its public schema counts as
 * part of the extension, so a backup holds only what was changed of it. That follows after this.
 */
export const GRAPHQL_TAIL = `drop extension if exists pg_graphql; create extension pg_graphql with schema graphql;
do $$ begin
  if to_regnamespace('graphql_public') is not null then
    grant usage on schema graphql_public to anon, authenticated, service_role;
  end if;
end $$;`

/**
 * The entry of fuzzystrmatch in a backup that also holds the geocoder of PostGIS, which needs it
 * while it is made.
 */
export function fuzzyForGeocoder(toc) {
  const entry = (name) =>
    toc.split('\n').find((line) => new RegExp(`^\\d+; \\d+ \\d+ EXTENSION - ${name}( |$)`).test(line))
  return entry('postgis_tiger_geocoder') && entry('fuzzystrmatch')
}

/**
 * The schema that a statement of a backup makes an extension in. Only a plain name: it goes into
 * the options of a connection, where a quoted one could stand for more.
 */
export const extensionSchema = (sql) =>
  /^CREATE EXTENSION IF NOT EXISTS .* WITH SCHEMA ([a-z_][a-z0-9_]*);$/m.exec(sql)?.[1]

/** Statements that only a newer server or tool understands. They are dropped from a restore. */
export const UNKNOWN_TO_OLDER_SERVERS = /^(SET transaction_timeout = |\\(un)?restrict )/

/** What changes in the list of steps when a step moves on. */
export function advance(steps, key, change) {
  return steps.map((step) => (step.key === key ? { ...step, ...change } : step))
}

/** A job whose container died stops saying that it runs. */
export function jobIsAlive(job, now, staleAfterMs = 90_000) {
  return (
    !!job &&
    job.state === 'running' &&
    now.getTime() - new Date(job.updatedAt || job.startedAt).getTime() < staleAfterMs
  )
}

// ---------------------------------------------------------------------------
// Going back to a minute
// ---------------------------------------------------------------------------

/** Inside the database's settings volume, which is the only place both it and the worker see. */
export const WAL_FOLDER = 'socket-wal'
export const WAL_FOLDER_IN_DB = `/etc/postgresql-custom/${WAL_FOLDER}`
/**
 * Shell text that runs WAL-G: the image's own, or the copy Socket put into the folder. The
 * copy comes with its libraries, because the image may be of another kind of Linux.
 */
export const walgCommand = (folder = WAL_FOLDER_IN_DB) =>
  `$(command -v wal-g || echo ${folder}/bin/lib/loader --library-path ${folder}/bin/lib ${folder}/bin/wal-g)`
const BLOCK_BEGIN = '# socket-pitr begin (written by Socket, do not edit)'
const BLOCK_END = '# socket-pitr end'

/**
 * The settings file of the database with Socket's lines replaced. Everything else in the
 * file stays as it is. Off keeps `archive_mode` until the next restart, so the command
 * becomes one that does nothing.
 */
export function walSettings(text, enabled) {
  const lines = String(text ?? '').split('\n')
  const begin = lines.findIndex((line) => line.startsWith('# socket-pitr begin'))
  const end = lines.findIndex((line) => line.startsWith(BLOCK_END))
  const rest =
    begin >= 0 && end > begin ? [...lines.slice(0, begin), ...lines.slice(end + 1)] : lines
  while (rest.length && rest.at(-1).trim() === '') rest.pop()
  const block = enabled
    ? [
        BLOCK_BEGIN,
        'archive_mode = on',
        // Before the script is there, as after a move, the pieces wait
        `archive_command = 'test -x ${WAL_FOLDER_IN_DB}/archive.sh && ${WAL_FOLDER_IN_DB}/archive.sh %p'`,
        'archive_timeout = 60',
        BLOCK_END,
      ]
    : [BLOCK_BEGIN, 'archive_mode = off', "archive_command = '/bin/true'", BLOCK_END]
  return [...rest, ...block, ''].join('\n')
}

/**
 * The command PostgreSQL runs for every finished piece of its change log. It must never fail
 * for good: PostgreSQL keeps every piece it could not hand over, and that fills the disk.
 * So when the space for saved changes is used up, or the disk is nearly full, the piece is
 * dropped and the time is noted. Going back then starts again from the next full copy.
 */
export function archiveScript() {
  return `#!/bin/bash
# Written by Socket. Saves one finished piece of the change log (WAL).
D=${WAL_FOLDER_IN_DB}
MAX_KB=10485760
MIN_FREE_KB=2097152
[ -f "$D/settings" ] && . "$D/settings"
[ -f "$D/gap" ] && exit 0
used=$(du -sk "$D/archive" 2>/dev/null | cut -f1)
free=$(df -Pk "$D" | awk 'NR==2 {print $4}')
if [ "\${used:-0}" -ge "$MAX_KB" ] || [ "\${free:-0}" -le "$MIN_FREE_KB" ]; then
  date -u +%Y-%m-%dT%H:%M:%SZ > "$D/gap"
  exit 0
fi
WALG_FILE_PREFIX="$D/archive" ${walgCommand()} wal-push "$1" >> "$D/push.log" 2>&1
code=$?
# The log of this command itself may not grow without end either
[ "$(stat -c %s "$D/push.log" 2>/dev/null || echo 0)" -gt 1048576 ] && : > "$D/push.log"
exit $code
`
}

/** What `wal-g backup-list --detail --json` printed, oldest first. */
export function parseFullCopies(output) {
  // WAL-G writes what it is doing around the list, and that may hold brackets too
  const line = String(output)
    .split('\n')
    .find((item) => item.trimStart().startsWith('[{'))
  if (!line) return []
  let list
  try {
    list = JSON.parse(line)
  } catch {
    return []
  }
  return list
    .filter((item) => /^base_[0-9A-F]{24}$/.test(item?.backup_name) && item.finish_time)
    .map((item) => ({
      name: item.backup_name,
      startedAt: new Date(item.start_time).toISOString(),
      finishedAt: new Date(item.finish_time).toISOString(),
      bytes: Number(item.compressed_size) || 0,
    }))
    .sort((a, b) => a.finishedAt.localeCompare(b.finishedAt))
}

/** The newest full copy that was finished at the wanted moment, or null when there is none. */
export function pickFullCopy(copies, moment) {
  const at = moment.toISOString()
  return [...copies].reverse().find((copy) => copy.finishedAt <= at) ?? null
}

/** A moment a person asked for: a full time with its zone, cut to the second. */
export function assertMoment(value, now = new Date()) {
  const text = String(value ?? '')
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    throw new Error('This is not a point in time')
  }
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) throw new Error('This is not a point in time')
  date.setUTCMilliseconds(0)
  if (date.getTime() > now.getTime()) throw new Error('This point in time has not come yet')
  return date
}

/** A time in the form PostgreSQL's settings file reads whatever its date style. */
export function settingsTime(date) {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '+00')
}

/** Libraries that would act on the world from a copy that only exists to be read. */
export function quietLibraries(list) {
  return String(list ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item && !['pg_cron', 'pg_net'].includes(item))
    .join(',')
}

/** Whether a new full copy is due: none yet, a gap in the saved changes, or the last one is a day old. */
export function fullCopyIsDue({ copies, gapAt, now, everyHours = 24 }) {
  if (!copies.length || gapAt) return true
  return now.getTime() - new Date(copies.at(-1).finishedAt).getTime() > everyHours * 60 * 60 * 1000
}

/** Puts today's roles in place of those of a backup. `members` is a JSON list of the rows. */
export function membersScript(members) {
  return `begin;
delete from _socket_metadata.organization_members;
insert into _socket_metadata.organization_members
select m.* from json_populate_recordset(null::_socket_metadata.organization_members, ${literal(members)}::json) m
 where m.organization_id in (select id from _socket_metadata.organizations);
select setval(pg_get_serial_sequence('_socket_metadata.organization_members', 'id'),
              coalesce((select max(id) from _socket_metadata.organization_members), 1));
delete from _socket_metadata.organization_invitations;
commit;
`
}
