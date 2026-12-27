// Puts whole schemas of the default database back from one of Studio's backups:
//
//   node restore-schemas.mjs <backup file> <schema> [<schema> ...]
//
// The updater runs this in the Studio container when it goes back from a failed update.
// Storage and Realtime change their own schemas when a newer version starts, and their
// older versions do not run on the newer schema, so the schemas have to go back with them.
//
// Everything happens in one transaction: either the schemas are as they were in the
// backup, or nothing changed. It also refuses to finish if anything outside these schemas
// would be lost (a view or a function of yours that builds on them), instead of dropping it.

import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/

function tool(command, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: {
        PATH: process.env.PATH,
        HOME: '/tmp',
        PGHOST: process.env.POSTGRES_TOOLS_HOST || process.env.POSTGRES_HOST || 'db',
        PGPORT: process.env.POSTGRES_PORT_INTERNAL || '5432',
        PGUSER: 'supabase_admin',
        PGPASSWORD: process.env.POSTGRES_PASSWORD,
        PGDATABASE: process.env.POSTGRES_DB || 'postgres',
        PGCONNECT_TIMEOUT: '15',
        // Never a function that somebody made in the database by the name of one of PostgreSQL
        PGOPTIONS: '-c search_path=pg_catalog',
      },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    const out = []
    let stderr = ''
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-3000)))
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0
        ? resolve(Buffer.concat(out))
        : reject(new Error(`${command} failed: ${stderr.trim() || `exit ${code}`}`))
    )
    if (input !== undefined) {
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }
  })
}

/**
 * The entries of a backup's table of contents that belong to the schemas: everything in
 * them, and the schemas themselves with their grants. In the order of the backup.
 * @param all `pg_restore --list` of the whole backup
 * @param inside `pg_restore --list -n ...` of the same backup
 */
export function selectEntries(all, inside, schemas) {
  const id = (line) => /^(\d+);/.exec(line)?.[1]
  const wanted = new Set(inside.split('\n').map(id).filter(Boolean))
  const names = schemas.join('|')
  const itself = new RegExp(
    `^\\d+; \\d+ \\d+ (SCHEMA - (${names})|(ACL|COMMENT) - SCHEMA (${names})) `
  )
  return all
    .split('\n')
    .filter((line) => id(line) && (wanted.has(id(line)) || itself.test(line)))
}

const list = (schemas) => `array[${schemas.map((schema) => `'${schema}'`).join(',')}]::text[]`

// Everything that lives outside the schemas, counted by kind. Compared before and after.
// Not pg_toast: it holds the overflow storage of the schemas' own tables.
const outside = (schemas) => `
  select 'tables and views' as kind, count(*) as n from pg_class
    where relnamespace::regnamespace::text <> all(${list(schemas)})
      and relnamespace::regnamespace::text !~ '^pg_(toast|temp|toast_temp)'
  union all select 'functions', count(*) from pg_proc
    where pronamespace::regnamespace::text <> all(${list(schemas)})
  union all select 'constraints', count(*) from pg_constraint
    where connamespace::regnamespace::text <> all(${list(schemas)})
  union all select 'types', count(*) from pg_type
    where typnamespace::regnamespace::text <> all(${list(schemas)})
      and typnamespace::regnamespace::text !~ '^pg_(toast|temp|toast_temp)'
  union all select 'policies', count(*) from pg_policy p join pg_class c on c.oid = p.polrelid
    where c.relnamespace::regnamespace::text <> all(${list(schemas)})
  union all select 'triggers', count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where not t.tgisinternal and c.relnamespace::regnamespace::text <> all(${list(schemas)})
  union all select 'published tables', count(*) from pg_publication_rel`

/** The SQL around the backup's own statements. */
export function wrapRestore(schemas, dumpSql) {
  const before = `
create temp table _socket_outside (kind text, n bigint) on commit drop;
create temp table _socket_fks (tbl text, name text, def text) on commit drop;
insert into _socket_outside ${outside(schemas)};
-- Foreign keys from other schemas into these ones are dropped with them, so keep them
insert into _socket_fks
  select c.conrelid::regclass::text, c.conname, pg_get_constraintdef(c.oid)
  from pg_constraint c join pg_class target on target.oid = c.confrelid
  where c.contype = 'f'
    and target.relnamespace::regnamespace::text = any(${list(schemas)})
    and c.connamespace::regnamespace::text <> all(${list(schemas)});
${schemas.map((schema) => `drop schema if exists "${schema}" cascade;`).join('\n')}
`
  const after = `
set search_path = public;
do $socket$
declare
  fk record;
  lost text;
begin
  for fk in select * from _socket_fks loop
    execute format('alter table %s add constraint %I %s', fk.tbl, fk.name, fk.def);
  end loop;
  select string_agg(format('%s (%s before, %s after)', b.kind, b.n, a.n), ', ') into lost
  from _socket_outside b join (${outside(schemas)}) a using (kind)
  where a.n <> b.n;
  if lost is not null then
    raise exception 'Restoring would change things outside these schemas: %. Nothing was changed.', lost;
  end if;
end
$socket$;
`
  // Statements only newer servers and tools know
  const sql = dumpSql
    .split('\n')
    .filter((line) => !/^(SET transaction_timeout = |\\(un)?restrict )/.test(line))
    .join('\n')
  return `${before}\n${sql}\n${after}`
}

export async function restoreSchemas(backup, schemas) {
  if (!schemas.length || !schemas.every((schema) => SCHEMA.test(schema))) {
    throw new Error('Name the schemas to restore')
  }
  await stat(backup)
  const all = (await tool('pg_restore', ['--list', backup])).toString('utf8')
  const inside = (
    await tool('pg_restore', ['--list', ...schemas.flatMap((schema) => ['-n', schema]), backup])
  ).toString('utf8')
  const entries = selectEntries(all, inside, schemas)
  if (!entries.some((line) => / SCHEMA - /.test(line))) {
    throw new Error(`The backup does not hold the schemas ${schemas.join(', ')}`)
  }
  if (schemas.includes('realtime')) {
    // Left behind by the newer Realtime, which is stopped now. The older one makes its own.
    await tool('psql', ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-o', '/dev/null', '-c',
      "select pg_drop_replication_slot(slot_name) from pg_replication_slots where not active and slot_name like 'supabase_realtime%'",
    ])
  }
  const listFile = `/tmp/socket-restore-${process.pid}.list`
  const { writeFile, rm } = await import('node:fs/promises')
  await writeFile(listFile, `${entries.join('\n')}\n`)
  try {
    const dumpSql = (
      await tool('pg_restore', [`--use-list=${listFile}`, '--file=-', backup])
    ).toString('utf8')
    await tool(
      'psql',
      ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-o', '/dev/null'],
      { input: wrapRestore(schemas, dumpSql) }
    )
  } finally {
    await rm(listFile, { force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [backup, ...schemas] = process.argv.slice(2)
  restoreSchemas(backup, schemas).then(
    () => console.log(`Restored ${schemas.join(', ')} from ${backup}`),
    (error) => {
      console.error(error.message)
      process.exit(1)
    }
  )
}
