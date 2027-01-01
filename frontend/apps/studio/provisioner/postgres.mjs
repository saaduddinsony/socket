// Postgres versions of a project's database. Pure functions: no Docker, no network.
//
// A project's database runs one major version of Postgres. New projects start on the
// newest one. A project on an older one stays there until someone upgrades it from the
// dashboard: an update or a redeploy never changes the version of a database.

/** The image for each major version Socket knows. Both run on ARM and Intel/AMD. */
export const POSTGRES_IMAGES = {
  15: 'supabase/postgres:15.8.1.085',
  17: 'supabase/postgres:17.6.1.136',
}

export const POSTGRES_MAJORS = Object.keys(POSTGRES_IMAGES).map(Number)
export const NEWEST_POSTGRES = Math.max(...POSTGRES_MAJORS)

/**
 * Extensions the Postgres 15 image has and the Postgres 17 image does not. This list is
 * only for telling people early: the check before an upgrade reads the real list from the
 * new image.
 */
export const EXTENSIONS_GONE = {
  17: ['timescaledb', 'plv8', 'plls', 'plcoffee'],
}

const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/

export function assertPostgresMajor(value) {
  const major = Number(value)
  if (!POSTGRES_MAJORS.includes(major)) {
    throw new Error(`Postgres ${value} is not available. Choose one of: ${POSTGRES_MAJORS.join(', ')}`)
  }
  return major
}

/** The image of a major version. SOCKET_POSTGRES_<major>_IMAGE replaces the built-in one. */
export function postgresImage(major, env = {}) {
  const wanted = assertPostgresMajor(major)
  const override = String(env[`SOCKET_POSTGRES_${wanted}_IMAGE`] || '').trim()
  if (override) {
    if (!IMAGE_PATTERN.test(override)) {
      throw new Error(`SOCKET_POSTGRES_${wanted}_IMAGE is not an image name`)
    }
    return override
  }
  return POSTGRES_IMAGES[wanted]
}

/** 150008 -> 15. What `show server_version_num` answers. */
export function majorOfVersionNum(value) {
  const number = Number(String(value ?? '').trim())
  if (!Number.isInteger(number) || number < 90000) return null
  return Math.floor(number / 10000)
}

/** The major version in an image tag such as supabase/postgres:17.6.1.136, or null. */
export function majorOfImage(image) {
  const match = /:(\d{1,2})\./.exec(String(image || '').replace(/@sha256:.*$/, ''))
  return match ? Number(match[1]) : null
}

function envToMap(env = []) {
  const map = new Map()
  for (const line of env) {
    const at = line.indexOf('=')
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1))
  }
  return map
}

/**
 * The settings someone gave a container, without the ones its image brought along.
 * Docker reports both in one list. Carried over to another image, the old image's own
 * values (its PATH, its locale files) would break the new one.
 */
export function ownEnv(containerEnv = [], imageEnv = []) {
  const fromImage = envToMap(imageEnv)
  return (containerEnv || []).filter((line) => {
    const at = line.indexOf('=')
    if (at <= 0) return false
    return fromImage.get(line.slice(0, at)) !== line.slice(at + 1)
  })
}

const sameList = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * What to hand Docker so that a database container runs another image with the same
 * settings: the image's own entrypoint and environment are left to the new image.
 *
 * @param {object} config       `Config` of the container the settings come from
 * @param {object} imageConfig  `Config` of the image that container runs
 */
export function portableConfig(config, imageConfig = {}) {
  return {
    Env: ownEnv(config.Env, imageConfig.Env),
    Cmd: sameList(config.Cmd, imageConfig.Cmd) ? undefined : config.Cmd ?? undefined,
    Entrypoint: sameList(config.Entrypoint, imageConfig.Entrypoint)
      ? undefined
      : config.Entrypoint ?? undefined,
    Healthcheck: config.Healthcheck,
  }
}

// ---------------------------------------------------------------------------
// Upgrading a project's database
// ---------------------------------------------------------------------------

export const DATA_PATH = '/var/lib/postgresql/data'
export const CONFIG_PATH = '/etc/postgresql-custom'
export const WORK_PATH = '/socket-upgrade'

/** The names an upgrade of one database container uses. `live` is that container's name. */
export function upgradeNames(live, from, to) {
  if (!/^[a-z0-9][a-z0-9_.-]{2,80}$/.test(String(live))) throw new Error('Not a container name')
  assertPostgresMajor(to)
  return {
    live,
    // The new database while it is built. Its existence means: not switched for good yet.
    next: `${live}-next`,
    // The old database after the switch, stopped, until someone removes it
    parked: `${live}-pg${Number(from)}`,
    data: `${live}-data-pg${Number(to)}`,
    config: `${live}-config-pg${Number(to)}`,
    work: `${live}-upgrade`,
  }
}

/** The volume a container has at a path, or null. Reads `docker inspect`. */
export function volumeAt(inspect, destination) {
  const mount = (inspect?.Mounts || []).find(
    (item) => item.Type === 'volume' && item.Destination === destination
  )
  return mount?.Name ?? null
}

function replaceBinds(binds = [], replacements) {
  const kept = binds.filter((bind) => {
    const destination = bind.split(':')[1]
    return !(destination in replacements)
  })
  const added = Object.entries(replacements)
    .filter(([, source]) => source)
    .map(([destination, source]) => `${source}:${destination}`)
  return [...kept, ...added]
}

/**
 * The create request for a copy of a database container on another image and other
 * volumes. Everything else (memory limit, published ports, start scripts, restart rule,
 * networks) is taken over as it is.
 *
 * @param {object} input
 * @param {object} input.inspect        `docker inspect` of the container to copy
 * @param {object} input.imageConfig    `Config` of the image that container runs
 * @param {string} input.image          the image the copy runs
 * @param {string} input.name           the copy's container name
 * @param {Record<string, string|null>} input.volumes  path in the container -> volume (null: none)
 * @param {Record<string, string>} [input.labels]      added to the container's labels
 * @param {boolean} [input.keepAliases] true for the container that takes over the name
 * @param {boolean} [input.publish]     false for a copy that runs beside the original: two
 *                                      containers cannot have the same port of the server
 * @returns {{body: object, moreNetworks: {name: string, config: object}[]}}
 */
export function databaseCopy({
  inspect,
  imageConfig,
  image,
  name,
  volumes,
  labels = {},
  keepAliases = false,
  publish = true,
}) {
  const host = inspect.HostConfig || {}
  // Volumes given as mounts (Docker Compose does that) are turned into binds, so that one
  // list holds them all
  const mountBinds = (host.Mounts || [])
    .filter((mount) => mount.Type === 'volume' || mount.Type === 'bind')
    .map((mount) => `${mount.Source}:${mount.Target}${mount.ReadOnly ? ':ro' : ''}`)
  const binds = replaceBinds([...(host.Binds || []), ...mountBinds], volumes)

  const networks = Object.entries(inspect.NetworkSettings?.Networks || {})
  const shortId = String(inspect.Id || '').slice(0, 12)
  const endpoint = ([network, settings]) => {
    const aliases = keepAliases
      ? (settings.Aliases || []).filter((alias) => alias !== shortId && alias !== inspect.Config?.Hostname)
      : []
    return { name: network, config: { Aliases: [...new Set([...aliases, name])] } }
  }
  const primaryName = networks.some(([network]) => network === host.NetworkMode)
    ? host.NetworkMode
    : networks[0]?.[0]
  const all = networks.map(endpoint)
  const primary = all.find((item) => item.name === primaryName)

  const { Mounts: _mounts, ...hostRest } = host
  const body = {
    Image: image,
    ...portableConfig(inspect.Config || {}, imageConfig),
    ExposedPorts: inspect.Config?.ExposedPorts,
    Labels: { ...(inspect.Config?.Labels || {}), ...labels },
    HostConfig: {
      ...hostRest,
      Binds: binds,
      ...(publish ? {} : { PortBindings: {}, PublishAllPorts: false }),
    },
    NetworkingConfig: primary ? { EndpointsConfig: { [primary.name]: primary.config } } : undefined,
  }
  return { body, moreNetworks: all.filter((item) => item !== primary) }
}

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`
const quoteLiteral = (text) => `'${String(text).replace(/'/g, "''")}'`

/**
 * `create database` for the copy of a database, with the same text order and character
 * set as the old one. A new Postgres 17 cluster sorts text by other rules (ICU) than the
 * Postgres 15 image did, and an upgrade must not change the order an app gets its rows in.
 */
export function createDatabaseSql(database) {
  const { name, owner, encoding, provider, collate, ctype, icuLocale } = database
  const parts = [
    `create database ${quoteIdent(name)} template template0`,
    `owner ${quoteIdent(owner)}`,
    `encoding ${quoteLiteral(encoding)}`,
  ]
  if (provider === 'i' && icuLocale) {
    parts.push(`locale_provider icu icu_locale ${quoteLiteral(icuLocale)}`)
  } else {
    parts.push('locale_provider libc')
  }
  parts.push(`lc_collate ${quoteLiteral(collate)} lc_ctype ${quoteLiteral(ctype)}`)
  return parts.join(' ')
}

/**
 * Entries of a dump's table of contents that cannot be restored as they are, and are
 * taken care of after the restore instead.
 *  - The pg_graphql extension makes graphql_public.graphql() itself, through an event
 *    trigger that a restore adds last, so grants on that function come too early.
 *  - pg_stat_statements_reset takes other arguments from Postgres 17 on.
 *  - The public schema exists in every new database.
 */
const SKIPPED_ENTRIES = [
  / (ACL|FUNCTION|COMMENT) graphql_public (FUNCTION )?graphql\(/,
  / ACL extensions (FUNCTION )?pg_stat_statements_reset\(/,
  / SCHEMA - public /,
]

/** The table of contents of `pg_restore --list` without the entries above. */
export function restoreList(list) {
  return String(list)
    .split('\n')
    .filter((line) => !SKIPPED_ENTRIES.some((pattern) => pattern.test(line)))
    .join('\n')
}

/**
 * What stands in the way of an upgrade, and what the person should know before it.
 *
 * @param {object} facts
 * @param {number} facts.major                       the version the database runs now
 * @param {number} facts.target
 * @param {{name: string, extensions: string[], readOnly: boolean}[]} facts.databases
 * @param {string[] | null} facts.available          extensions the new image has; null when not known yet
 * @param {number} facts.sizeBytes                   all databases together
 * @param {number | null} facts.freeBytes            free space where Docker keeps volumes
 * @param {string[]} [facts.tablespaces]             tablespaces besides the built-in ones
 * @param {number} [facts.preparedTransactions]
 * @param {string[]} [facts.logicalSlots]
 * @param {string[]} [facts.subscriptions]
 * @param {boolean} [facts.archiving]
 */
export function upgradeChecks(facts) {
  const blockers = []
  const notes = []
  const target = facts.target

  if (facts.major === target) {
    blockers.push({ code: 'already', message: `This database already runs Postgres ${target}.` })
    return { blockers, notes }
  }
  if (facts.major > target) {
    blockers.push({ code: 'newer', message: `This database runs Postgres ${facts.major}, which is newer.` })
    return { blockers, notes }
  }

  const gone = new Set()
  const known = facts.available ? new Set(facts.available) : null
  for (const database of facts.databases || []) {
    for (const extension of database.extensions || []) {
      const missing = known ? !known.has(extension) : (EXTENSIONS_GONE[target] || []).includes(extension)
      if (missing) gone.add(extension)
    }
    if (database.readOnly) {
      blockers.push({
        code: 'read_only',
        message: `The database "${database.name}" is set to read-only (default_transaction_read_only). Turn that off first: an upgrade uses the same setting to hold changes back while it copies.`,
      })
    }
  }
  if (gone.size) {
    const names = [...gone].sort()
    blockers.push({
      code: 'extensions',
      extensions: names,
      message: `Postgres ${target} no longer has ${names.length === 1 ? 'the extension' : 'the extensions'} ${names.join(', ')}. Remove ${names.length === 1 ? 'it' : 'them'} from this database first (drop extension), or stay on Postgres ${facts.major}.`,
    })
  }
  if ((facts.tablespaces || []).length) {
    blockers.push({
      code: 'tablespaces',
      message: `This database keeps data in its own tablespaces (${facts.tablespaces.join(', ')}), which an upgrade does not carry over.`,
    })
  }
  if (facts.preparedTransactions) {
    blockers.push({
      code: 'prepared',
      message: `${facts.preparedTransactions} prepared transaction(s) are waiting. Commit or roll them back first.`,
    })
  }

  // The copy needs room for a compressed dump and for the new database with its indexes
  const needed = Math.ceil(facts.sizeBytes * 2.2) + 1024 ** 3
  if (facts.freeBytes !== null && facts.freeBytes !== undefined && facts.freeBytes < needed) {
    blockers.push({
      code: 'disk',
      neededBytes: needed,
      freeBytes: facts.freeBytes,
      message: `The server needs about ${formatBytes(needed)} of free disk for the upgrade and has ${formatBytes(facts.freeBytes)}. The old database stays beside the new one until you remove it.`,
    })
  }

  if ((facts.logicalSlots || []).length) {
    notes.push({
      code: 'slots',
      message: `Replication slots are not carried over (${facts.logicalSlots.join(', ')}). Realtime makes its own again. Anything else that reads changes from this database has to be set up again afterwards.`,
    })
  }
  if ((facts.subscriptions || []).length) {
    notes.push({
      code: 'subscriptions',
      message: `Subscriptions to other databases (${facts.subscriptions.join(', ')}) are copied switched off. Turn them on again afterwards.`,
    })
  }
  if (facts.archiving) {
    notes.push({
      code: 'archiving',
      message:
        'Going back to any minute is on for this database. Its saved changes belong to the old version: after the upgrade, turn it on again to start a new history.',
    })
  }
  return { blockers, notes }
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`
  return `${Math.max(1, Math.round(value / 1024))} KB`
}

// ---------------------------------------------------------------------------
// Comparing the old database with its copy
// ---------------------------------------------------------------------------

/**
 * One row per thing in a database that an upgrade must carry over: `kind`, `name`,
 * `detail`, separated by tabs. Run on both sides, the two answers must be equal.
 *
 * Left out on purpose: what extensions own (their versions differ between the images),
 * text that Postgres writes out again in its own words (view bodies, default values,
 * which can read differently from one version to the next without meaning something
 * else), and the MAINTAIN right, which only Postgres 17 has.
 */
export const INVENTORY_SQL = `
with ext as (
  select classid, objid from pg_depend where deptype = 'e'
), spaces as (
  select n.oid, n.nspname from pg_namespace n
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'
), rels as (
  select c.oid, s.nspname, c.relname, c.relkind, c.relowner, c.relrowsecurity, c.relforcerowsecurity, c.relacl
  from pg_class c join spaces s on s.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
    and not exists (select from ext where classid = 'pg_class'::regclass and objid = c.oid)
), rights as (
  -- An owner's rights on its own things are the same whether Postgres wrote them down or not
  select 'relation' as kind, format('%I.%I', nspname, relname) as name, a.grantee, a.privilege_type, a.is_grantable
  from rels, aclexplode(relacl) a
  where a.grantee <> relowner
  union all
  select 'schema', format('%I', n.nspname), a.grantee, a.privilege_type, a.is_grantable
  from pg_namespace n join spaces s on s.oid = n.oid, aclexplode(n.nspacl) a
  where a.grantee <> n.nspowner
  union all
  select 'function', p.oid::regprocedure::text, a.grantee, a.privilege_type, a.is_grantable
  from pg_proc p join spaces s on s.oid = p.pronamespace, aclexplode(p.proacl) a
  where a.grantee <> p.proowner
    and not exists (select from ext where classid = 'pg_proc'::regclass and objid = p.oid)
  union all
  select 'new ' || case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
                        when 'T' then 'types' else 'schemas' end,
         format('made by %s in %s', d.defaclrole::regrole,
                case when d.defaclnamespace = 0 then 'any schema' else d.defaclnamespace::regnamespace::text end),
         a.grantee, a.privilege_type, a.is_grantable
  from pg_default_acl d, aclexplode(d.defaclacl) a
)
select 'schema', format('%I', n.nspname), 'owner ' || n.nspowner::regrole
from pg_namespace n join spaces s on s.oid = n.oid
where not exists (select from ext where classid = 'pg_namespace'::regclass and objid = n.oid)
union all
select 'extension', extname, ''
from pg_extension
union all
select case relkind when 'r' then 'table' when 'p' then 'table' when 'v' then 'view'
         when 'm' then 'materialized view' when 'S' then 'sequence' else 'foreign table' end,
       format('%I.%I', nspname, relname),
       'owner ' || relowner::regrole
         || case when relrowsecurity then ', row level security on' else '' end
         || case when relforcerowsecurity then ', forced' else '' end
from rels
union all
select 'column', format('%I.%I.%I', r.nspname, r.relname, a.attname),
       format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end
         || case when a.attidentity <> '' then ' identity' else '' end
         || case when a.attgenerated <> '' then ' generated' else '' end
from rels r join pg_attribute a on a.attrelid = r.oid
where a.attnum > 0 and not a.attisdropped and r.relkind <> 'S'
union all
select 'constraint', format('%I.%I.%I', r.nspname, r.relname, c.conname), c.contype::text
from rels r join pg_constraint c on c.conrelid = r.oid
union all
select 'index', format('%I.%I', s.nspname, i.relname),
       format('on %I, %s%s%s', t.relname, am.amname,
              case when x.indisunique then ', unique' else '' end,
              case when x.indisvalid then '' else ', not valid' end)
from pg_index x
join pg_class i on i.oid = x.indexrelid
join pg_class t on t.oid = x.indrelid
join spaces s on s.oid = i.relnamespace
join pg_am am on am.oid = i.relam
where not exists (select from ext where classid = 'pg_class'::regclass and objid in (i.oid, t.oid))
union all
select 'trigger', format('%I.%I.%I', r.nspname, r.relname, t.tgname),
       format('%s, type %s, state %s', t.tgfoid::regprocedure, t.tgtype, t.tgenabled)
from rels r join pg_trigger t on t.tgrelid = r.oid
where not t.tgisinternal
union all
select 'policy', format('%I.%I.%I', r.nspname, r.relname, p.polname),
       format('%s, %s, for %s', p.polcmd, case when p.polpermissive then 'permissive' else 'restrictive' end,
              coalesce((select string_agg(case when role = 0 then 'public' else role::regrole::text end, ',' order by 1)
                        from unnest(p.polroles) role), ''))
from rels r join pg_policy p on p.polrelid = r.oid
union all
select 'function', p.oid::regprocedure::text,
       format('%s, %s%s, body %s', l.lanname, p.prokind,
              case when p.prosecdef then ', security definer' else '' end,
              case when p.prosqlbody is null then md5(p.prosrc) else 'in sql' end)
from pg_proc p join spaces s on s.oid = p.pronamespace join pg_language l on l.oid = p.prolang
where not exists (select from ext where classid = 'pg_proc'::regclass and objid = p.oid)
union all
select 'type', format('%I.%I', s.nspname, t.typname),
       t.typtype::text || coalesce(' ' || (select string_agg(e.enumlabel, ',' order by e.enumsortorder)
                                     from pg_enum e where e.enumtypid = t.oid), '')
from pg_type t join spaces s on s.oid = t.typnamespace
where t.typtype in ('e', 'd', 'r', 'm')
  and not exists (select from ext where classid = 'pg_type'::regclass and objid = t.oid)
union all
select 'type', format('%I.%I', s.nspname, t.typname), 'c'
from pg_type t join spaces s on s.oid = t.typnamespace join pg_class c on c.oid = t.typrelid
where t.typtype = 'c' and c.relkind = 'c'
  and not exists (select from ext where classid = 'pg_type'::regclass and objid = t.oid)
union all
select 'publication', p.pubname,
       coalesce((select string_agg(format('%I.%I', schemaname, tablename), ',' order by 1)
                 from pg_publication_tables where pubname = p.pubname), '')
         || case when p.puballtables then ' all tables' else '' end
from pg_publication p
union all
select 'event trigger', evtname, format('%s, state %s', evtfoid::regprocedure, evtenabled)
from pg_event_trigger e
where not exists (select from ext where classid = 'pg_event_trigger'::regclass and objid = e.oid)
union all
select 'sequence value', format('%I.%I', schemaname, sequencename), coalesce(last_value::text, 'not used yet')
from pg_sequences
where exists (select from rels where nspname = schemaname and relname = sequencename)
union all
select 'right on ' || kind, name,
       string_agg(distinct format('%s %s%s', case when grantee = 0 then 'public' else grantee::regrole::text end,
                                  privilege_type, case when is_grantable then ' (may grant)' else '' end), ', ')
from rights
where privilege_type <> 'MAINTAIN'
group by kind, name
union all
select 'large objects', '', count(*)::text from pg_largeobject_metadata
order by 1, 2, 3
`

/** Session settings that make both versions write values out the same way. */
export const COMPARE_SETTINGS = [
  "set search_path = ''",
  "set timezone = 'UTC'",
  "set datestyle = 'ISO, MDY'",
  "set intervalstyle = 'postgres'",
  "set bytea_output = 'hex'",
  'set extra_float_digits = 1',
  'set statement_timeout = 0',
  'set lock_timeout = 0',
].join('; ')

/**
 * One row per table that holds rows the upgrade copies: `rows`, `schema.table`, and the
 * number of rows with a checksum over every row, separated by tabs. Tables of an
 * extension are only part of it when the extension says their rows are the user's
 * (pg_dump copies exactly those). A table bigger than `maxBytes` is counted without a
 * checksum, because reading every value of a very large table twice takes long.
 */
export function rowsSql(maxBytes) {
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0))
  return `
with configured as (
  select unnest(extconfig) as oid from pg_extension
), tables as (
  select c.oid, n.nspname, c.relname, pg_table_size(c.oid) as bytes
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and c.relpersistence = 'p'
    and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'
    and (not exists (select from pg_depend d where d.deptype = 'e' and d.classid = 'pg_class'::regclass and d.objid = c.oid)
         or c.oid in (select oid from configured))
), counted as (
  select nspname, relname, bytes <= ${limit} as checked,
         query_to_xml(format(
           case when bytes <= ${limit}
             then 'select count(*) as c, coalesce(sum(hashtextextended(t::text, 0)), 0) as h from %I.%I t'
             else 'select count(*) as c, 0 as h from %I.%I t' end,
           nspname, relname), false, true, '') as answer
  from tables
)
select 'rows', format('%I.%I', nspname, relname),
       (xpath('/row/c/text()', answer))[1]::text || ' rows'
         || case when checked then ', checksum ' || (xpath('/row/h/text()', answer))[1]::text
                 else ', counted only' end
from counted
order by 2
`
}

function parseRows(text) {
  const map = new Map()
  for (const line of String(text).split('\n')) {
    if (!line) continue
    const cells = line.split('\t')
    map.set(`${cells[0]}\t${cells[1]}`, cells.slice(2).join('\t'))
  }
  return map
}

/**
 * The differences between two answers to INVENTORY_SQL or rowsSql()
 * column). An empty list means the copy matches.
 *
 * @returns {{kind: string, name: string, old: string | null, new: string | null}[]}
 */
export function compareInventories(oldText, newText) {
  const before = parseRows(oldText)
  const after = parseRows(newText)
  const differences = []
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.has(key) ? before.get(key) : null
    const b = after.has(key) ? after.get(key) : null
    if (a === b) continue
    const [kind, name] = key.split('\t')
    differences.push({ kind, name, old: a, new: b })
  }
  return differences.sort((x, y) => `${x.kind}\t${x.name}`.localeCompare(`${y.kind}\t${y.name}`))
}

/** A sentence a person can act on, for one difference. */
export function describeDifference({ kind, name, old, new: now }) {
  const what = name ? `${kind} ${name}` : kind
  if (old === null) return `The copy has ${what}, which the old database does not have.`
  if (now === null) return `The copy lacks ${what}.`
  return `${what} differs: "${old}" in the old database, "${now}" in the copy.`
}

/**
 * Lines of `pg_db_role_setting` and database rights, as SQL for the new cluster. The
 * setting that holds changes back during the copy is never carried over.
 */
export const DATABASE_SETTINGS_SQL = `
select case setrole when 0 then format('alter database %I', d.datname)
         else format('alter role %I in database %I', r.rolname, d.datname) end
       || format(' set %s = %L;', split_part(setting, '=', 1), substr(setting, strpos(setting, '=') + 1))
from pg_db_role_setting s
join pg_database d on d.oid = s.setdatabase
left join pg_roles r on r.oid = s.setrole, unnest(s.setconfig) setting
where not d.datistemplate and split_part(setting, '=', 1) <> 'default_transaction_read_only'
union all
select format('grant %s on database %I to %s%s;', a.privilege_type, d.datname,
              case a.grantee when 0 then 'public' else a.grantee::regrole::text end,
              case when a.is_grantable then ' with grant option' else '' end)
from pg_database d, aclexplode(d.datacl) a
where not d.datistemplate and a.grantee <> d.datdba
`
