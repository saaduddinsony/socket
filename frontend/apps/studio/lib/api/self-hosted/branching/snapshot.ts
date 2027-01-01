// What a database's structure looks like at one moment, as a flat list of named objects.
//
// A branch keeps the snapshot taken when it was made. A merge compares three of them:
// that one, the branch now and production now. Everything is read with an empty
// search_path, so every name in a definition carries its schema and two databases
// describe the same object with the same text.

import { startPgTool } from '../pg-tools'

export type SnapshotKind =
  | 'schema'
  | 'extension'
  | 'enum'
  | 'composite'
  | 'domain'
  | 'sequence'
  | 'table'
  | 'column'
  | 'constraint'
  | 'index'
  | 'view'
  | 'matview'
  | 'function'
  | 'aggregate'
  | 'trigger'
  | 'policy'
  | 'grant'
  | 'publication_table'
  | 'bucket'

export type SnapshotObject = {
  kind: SnapshotKind
  /** Schema of the object, or of its table */
  schema?: string
  /** Table the object belongs to, for columns, constraints, indexes, triggers, policies and grants */
  table?: string
  name: string
  /** Order the objects were made in, where it matters for making them again */
  order?: number
  /** An extension that makes the schema it lives in, such as `tiger` */
  makesSchema?: boolean
  /** Everything that makes two objects of this kind the same or different */
  def: Record<string, any>
}

export type SchemaSnapshot = {
  version: 1
  takenAt: string
  objects: Record<string, SnapshotObject>
}

/**
 * Schemas that belong to Socket's own services. Their tables are made by the services
 * themselves; only what a person adds to them (triggers, storage policies, buckets) is tracked.
 */
export const SERVICE_SCHEMAS = [
  'auth',
  'storage',
  'realtime',
  '_realtime',
  'extensions',
  'graphql',
  'graphql_public',
  'pgsodium',
  'pgsodium_masks',
  'vault',
  'net',
  'supabase_functions',
  'supabase_migrations',
  '_socket_metadata',
  // The keys of third-party sign-in providers, kept by Socket in each project
  '_socket_auth',
  // What keeps the tables of the services to themselves. Every database is given its own.
  '_socket_guard',
  // The tables behind vector and analytics buckets, which Storage makes
  'storage_vectors',
  'storage_catalog',
  'pgboss_v12',
  'pgbouncer',
  'cron',
  '_analytics',
  '_supavisor',
  'pgtle',
  'repack',
  'topology',
  'tiger',
  'tiger_data',
]

export const emptySnapshot = (): SchemaSnapshot => ({
  version: 1,
  takenAt: new Date(0).toISOString(),
  objects: {},
})

const literal = (value: string) => `'${value.replace(/'/g, "''")}'`

/** The query that describes every tracked object as one JSON document. */
export function snapshotQuery(excludedSchemas: string[] = []): string {
  const excluded = [...new Set([...SERVICE_SCHEMAS, ...excludedSchemas])].map(literal).join(', ')
  return `
with ns as (
  select n.oid, n.nspname, n.nspowner
  from pg_namespace n
  where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and n.nspname <> all (array[${excluded}]::text[])
    and not exists (select 1 from pg_depend d where d.classid = 'pg_namespace'::regclass and d.objid = n.oid and d.deptype = 'e')
),
rel as (
  select c.oid, c.relname, c.relkind, n.nspname, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity,
         c.relispartition, c.reloptions, c.relacl, c.relowner
  from pg_class c join ns n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'S')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
),
tbl as (select * from rel where relkind in ('r', 'p')),
-- Tables of Auth and Storage that people hang their own triggers and policies on
service_tbl as (
  select c.oid, c.relname, n.nspname
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('auth', 'storage') and c.relkind in ('r', 'p')
),
schemas as (
  select jsonb_build_object('kind', 'schema', 'name', nspname,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(nspowner)))) as o from ns
),
extensions as (
  select jsonb_build_object('kind', 'extension', 'name', e.extname, 'order', e.oid::bigint,
    'makesSchema', exists (select 1 from pg_depend d where d.classid = 'pg_namespace'::regclass and d.objid = e.extnamespace
      and d.refclassid = 'pg_extension'::regclass and d.refobjid = e.oid and d.deptype = 'e'),
    'def', jsonb_build_object('schema', e.extnamespace::regnamespace::text)) as o
  from pg_extension e where e.extname <> 'plpgsql'
),
types as (
  select t.oid, t.typname, t.typtype, n.nspname, t.typbasetype, t.typtypmod, t.typnotnull, t.typdefault, t.typrelid, t.typowner
  from pg_type t join ns n on n.oid = t.typnamespace
  where t.typtype in ('e', 'd', 'c')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e')
),
enums as (
  select jsonb_build_object('kind', 'enum', 'schema', t.nspname, 'name', t.typname, 'order', t.oid::bigint,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(t.typowner)), 'labels',
      (select coalesce(jsonb_agg(e.enumlabel order by e.enumsortorder), '[]') from pg_enum e where e.enumtypid = t.oid))) as o
  from types t where t.typtype = 'e'
),
domains as (
  select jsonb_build_object('kind', 'domain', 'schema', t.nspname, 'name', t.typname, 'order', t.oid::bigint,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(t.typowner)),
      'type', format_type(t.typbasetype, t.typtypmod), 'notnull', t.typnotnull, 'default', t.typdefault,
      'checks', (select coalesce(jsonb_agg(jsonb_build_object('name', c.conname, 'def', pg_get_constraintdef(c.oid, true)) order by c.conname), '[]')
                 from pg_constraint c where c.contypid = t.oid))) as o
  from types t where t.typtype = 'd'
),
composites as (
  select jsonb_build_object('kind', 'composite', 'schema', t.nspname, 'name', t.typname, 'order', t.oid::bigint,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(t.typowner)), 'attributes',
      (select coalesce(jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) order by a.attnum), '[]')
       from pg_attribute a where a.attrelid = t.typrelid and a.attnum > 0 and not a.attisdropped))) as o
  from types t join pg_class c on c.oid = t.typrelid and c.relkind = 'c'
  where t.typtype = 'c'
),
sequences as (
  select jsonb_build_object('kind', 'sequence', 'schema', r.nspname, 'name', r.relname, 'order', r.oid::bigint,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(r.relowner)),
      'type', format_type(s.seqtypid, null), 'start', s.seqstart::text, 'increment', s.seqincrement::text,
      'min', s.seqmin::text, 'max', s.seqmax::text, 'cache', s.seqcache::text, 'cycle', s.seqcycle,
      'ownedBy', (select jsonb_build_object('schema', tn.nspname, 'table', tc.relname, 'column', ta.attname)
                  from pg_depend d
                  join pg_class tc on tc.oid = d.refobjid
                  join pg_namespace tn on tn.oid = tc.relnamespace
                  join pg_attribute ta on ta.attrelid = tc.oid and ta.attnum = d.refobjsubid
                  where d.classid = 'pg_class'::regclass and d.objid = r.oid and d.deptype = 'a' limit 1))) as o
  from rel r join pg_sequence s on s.seqrelid = r.oid
  where r.relkind = 'S'
    -- The sequence behind an identity column is made and removed with its column
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = r.oid and d.deptype = 'i')
),
tables as (
  select jsonb_build_object('kind', 'table', 'schema', t.nspname, 'name', t.relname, 'order', t.oid::bigint,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(t.relowner)),
      'unlogged', t.relpersistence = 'u', 'rls', t.relrowsecurity, 'forceRls', t.relforcerowsecurity,
      'partitioned', t.relkind = 'p', 'partition', t.relispartition,
      'inherits', exists (select 1 from pg_inherits i where i.inhrelid = t.oid))) as o
  from tbl t
),
columns as (
  select jsonb_build_object('kind', 'column', 'schema', t.nspname, 'table', t.relname, 'name', a.attname, 'order', a.attnum,
    'def', jsonb_build_object(
      'type', format_type(a.atttypid, a.atttypmod),
      'notnull', a.attnotnull,
      'default', case when a.attgenerated = '' then pg_get_expr(d.adbin, d.adrelid) end,
      'generated', case when a.attgenerated <> '' then pg_get_expr(d.adbin, d.adrelid) end,
      'identity', a.attidentity,
      'collation', (select quote_ident(cn.nspname) || '.' || quote_ident(co.collname)
                    from pg_collation co join pg_namespace cn on cn.oid = co.collnamespace
                    join pg_type ty on ty.oid = a.atttypid
                    where co.oid = a.attcollation and a.attcollation <> ty.typcollation))) as o
  from tbl t
  join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
),
constraints as (
  select jsonb_build_object('kind', 'constraint', 'schema', t.nspname, 'table', t.relname, 'name', c.conname,
    'def', jsonb_build_object('type', c.contype, 'def', pg_get_constraintdef(c.oid, true))) as o
  from pg_constraint c join tbl t on t.oid = c.conrelid
  where c.contype in ('p', 'u', 'c', 'f', 'x') and c.conislocal
),
indexes as (
  select jsonb_build_object('kind', 'index', 'schema', r.nspname, 'table', r.relname, 'name', ic.relname,
    'def', jsonb_build_object('def', pg_get_indexdef(i.indexrelid))) as o
  from pg_index i
  join rel r on r.oid = i.indrelid and r.relkind in ('r', 'p', 'm')
  join pg_class ic on ic.oid = i.indexrelid
  where not exists (select 1 from pg_constraint c where c.conindid = i.indexrelid)
),
views as (
  select jsonb_build_object('kind', case r.relkind when 'v' then 'view' else 'matview' end,
    'schema', r.nspname, 'name', r.relname, 'order', r.oid::bigint,
    'def', jsonb_build_object('owner', quote_ident(pg_get_userbyid(r.relowner)), 'def', pg_get_viewdef(r.oid, true), 'options', coalesce(to_jsonb(r.reloptions), '[]'))) as o
  from rel r where r.relkind in ('v', 'm')
),
procs as (
  select p.oid, p.proname, n.nspname, p.prokind, p.proowner, p.proacl, pg_get_function_identity_arguments(p.oid) as args
  from pg_proc p join ns n on n.oid = p.pronamespace
  where not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
),
functions as (
  select jsonb_build_object('kind', case when p.prokind = 'a' then 'aggregate' else 'function' end,
    'schema', p.nspname, 'name', p.proname || '(' || p.args || ')', 'order', p.oid::bigint,
    'def', case when p.prokind = 'a'
      then jsonb_build_object('args', p.args)
      else jsonb_build_object('owner', quote_ident(pg_get_userbyid(p.proowner)),
        'def', pg_get_functiondef(p.oid), 'procedure', p.prokind = 'p',
        'result', pg_get_function_result(p.oid), 'routine', p.proname, 'args', p.args) end) as o
  from procs p
),
triggers as (
  select jsonb_build_object('kind', 'trigger', 'schema', n.nspname, 'table', c.relname, 'name', tg.tgname,
    'def', jsonb_build_object('def', pg_get_triggerdef(tg.oid, true), 'enabled', tg.tgenabled)) as o
  from pg_trigger tg
  join pg_class c on c.oid = tg.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_proc p on p.oid = tg.tgfoid
  where not tg.tgisinternal
    and (
      exists (select 1 from rel r where r.oid = c.oid)
      or (exists (select 1 from service_tbl s where s.oid = c.oid) and exists (select 1 from ns where ns.oid = p.pronamespace))
    )
),
policies as (
  select jsonb_build_object('kind', 'policy', 'schema', n.nspname, 'table', c.relname, 'name', pol.polname,
    'def', jsonb_build_object(
      'command', pol.polcmd, 'permissive', pol.polpermissive,
      'roles', (select coalesce(jsonb_agg(case when r = 0 then 'public' else quote_ident(pg_get_userbyid(r)) end order by 1), '[]')
                from unnest(pol.polroles) r),
      'using', pg_get_expr(pol.polqual, pol.polrelid),
      'check', pg_get_expr(pol.polwithcheck, pol.polrelid))) as o
  from pg_policy pol
  join pg_class c on c.oid = pol.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  where exists (select 1 from tbl t where t.oid = c.oid)
     or (n.nspname = 'storage' and c.relname in ('objects', 'buckets'))
),
-- The AI service gives the logins of its agents their rights, in each database by itself
agents as (
  select oid from pg_roles where rolname ~ '^powabase_agent_([0-9a-f]{32}|user)$'
),
table_grants as (
  select jsonb_build_object('kind', 'grant', 'schema', r.nspname, 'name', r.relname,
    'def', jsonb_build_object('on', case r.relkind when 'S' then 'SEQUENCE' else 'TABLE' end, 'privileges',
      (select coalesce(jsonb_agg(g.item order by g.item), '[]') from (
        select (case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end)
               || ':' || a.privilege_type as item
        from aclexplode(r.relacl) a where a.grantee <> r.relowner and a.grantee not in (select oid from agents)) g))) as o
  from rel r where r.relacl is not null
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = r.oid and d.deptype = 'i')
),
schema_grants as (
  select jsonb_build_object('kind', 'grant', 'schema', n.nspname, 'name', '',
    'def', jsonb_build_object('on', 'SCHEMA', 'privileges',
      (select coalesce(jsonb_agg(g.item order by g.item), '[]') from (
        select (case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end)
               || ':' || a.privilege_type as item
        from aclexplode(pn.nspacl) a where a.grantee <> pn.nspowner and a.grantee not in (select oid from agents)) g))) as o
  from ns n join pg_namespace pn on pn.oid = n.oid
  where pn.nspacl is not null and n.nspname <> 'public'
),
-- Who may execute each routine, as the effective grants (its own ACL, or the built-in default when
-- it has none, so PUBLIC's default EXECUTE is stated too). The owner is left out. Aggregates are not
-- merged, so they are left out. This is its own object because pg_proc has no relacl to read with the
-- relations, and a merge has to set a new routine's grants, not inherit the target's defaults.
routine_grants as (
  select jsonb_build_object('kind', 'grant', 'schema', p.nspname, 'name', p.proname || '(' || p.args || ')',
    'def', jsonb_build_object('on', 'ROUTINE', 'routine', p.proname, 'args', p.args, 'privileges',
      (select coalesce(jsonb_agg(g.item order by g.item), '[]') from (
        select (case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end)
               || ':' || a.privilege_type as item
        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where a.grantee <> p.proowner and a.grantee not in (select oid from agents)) g))) as o
  from procs p where p.prokind <> 'a'
),
publication_tables as (
  select jsonb_build_object('kind', 'publication_table', 'schema', t.nspname, 'table', t.relname, 'name', p.pubname,
    'def', '{}'::jsonb) as o
  from pg_publication_rel pr
  -- Every database has this one, for live updates. Others feed a tool outside, and a branch
  -- must not do that a second time.
  join pg_publication p on p.oid = pr.prpubid and p.pubname = 'supabase_realtime'
  join tbl t on t.oid = pr.prrelid
),
everything as (
  select o from schemas union all select o from extensions union all select o from enums
  union all select o from domains union all select o from composites union all select o from sequences
  union all select o from tables union all select o from columns union all select o from constraints
  union all select o from indexes union all select o from views union all select o from functions
  union all select o from triggers union all select o from policies union all select o from table_grants
  union all select o from schema_grants union all select o from routine_grants union all select o from publication_tables
)
select jsonb_build_object(
  'objects', coalesce((select jsonb_agg(o) from everything), '[]'),
  -- The Storage service adds these columns when it first starts
  'hasBuckets', exists (select 1 from pg_attribute a where a.attrelid = to_regclass('storage.buckets')
    and a.attname = 'allowed_mime_types' and not a.attisdropped)
)::text`
}

/** Buckets are rows, but they are part of how a project is set up, like tables are. */
export const BUCKETS_QUERY = `
select coalesce(jsonb_agg(jsonb_build_object('kind', 'bucket', 'name', b.id,
  'def', jsonb_build_object('name', b.name, 'public', b.public, 'fileSizeLimit', b.file_size_limit,
    'allowedMimeTypes', to_jsonb(b.allowed_mime_types)))), '[]')::text
from storage.buckets b`

const quotedName = (name: string) => `"${name.replace(/"/g, '""')}"`

/** The name an object goes by in the snapshot and in every message about it. */
export function objectKey(object: Pick<SnapshotObject, 'kind' | 'schema' | 'table' | 'name'>) {
  const parts = [object.schema, object.table, object.name].filter(
    (part): part is string => typeof part === 'string' && part !== ''
  )
  return `${object.kind}:${parts.map(quotedName).join('.')}`
}

export function buildSnapshot(objects: SnapshotObject[], takenAt = new Date()): SchemaSnapshot {
  const snapshot: SchemaSnapshot = { version: 1, takenAt: takenAt.toISOString(), objects: {} }
  for (const object of objects) snapshot.objects[objectKey(object)] = object
  return snapshot
}

async function queryText(sql: string): Promise<string> {
  const psql = startPgTool('psql', [
    '--no-psqlrc',
    '--tuples-only',
    '--no-align',
    '--quiet',
    '--set=ON_ERROR_STOP=1',
    // Read-only, and every name in a definition comes back with its schema
    '--command=set default_transaction_read_only = on',
    "--command=set search_path = ''",
    `--command=${sql}`,
  ])
  psql.process.stdin?.end()
  const chunks: Buffer[] = []
  psql.process.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
  await psql.done
  return Buffer.concat(chunks).toString('utf8').trim()
}

/** Describes the database of the current request's project. */
export async function takeSnapshot(excludedSchemas: string[] = []): Promise<SchemaSnapshot> {
  const main = JSON.parse(await queryText(snapshotQuery(excludedSchemas))) as {
    objects: SnapshotObject[]
    hasBuckets: boolean
  }
  const buckets = main.hasBuckets
    ? (JSON.parse(await queryText(BUCKETS_QUERY)) as SnapshotObject[])
    : []
  return buildSnapshot([...main.objects, ...buckets])
}
