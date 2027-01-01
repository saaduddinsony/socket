import { describe, expect, it } from 'vitest'

import {
  BundleError,
  conditionsOfRule,
  dollarQuote,
  grantsSql,
  importSql,
  insertRowsSql,
  isReservedSchema,
  neutralType,
  parseBundle,
  policySql,
  readManifest,
  rowsOfExpression,
  ruleOfPolicy,
  seedSql,
  tablesSql,
  writeManifest,
  type BundlePolicy,
  type BundleSchema,
  type BundleTable,
  type NeutralType,
} from './bundle'
import { withoutNoise } from './bundle-export'
import { parseExact, parseForUse } from './exact-json'
import { argumentsOf, mayHoldKey } from './webhook-keys'

const column = (name: string, type: NeutralType, extra: Partial<BundleTable['columns'][number]> = {}) => ({
  name,
  type,
  native_type: '',
  nullable: true,
  default: null,
  identity: null,
  generated: false,
  portable: true,
  ...extra,
})

const notes: BundleTable = {
  schema: 'app',
  name: 'notes',
  columns: [
    column('id', 'bigint', { nullable: false, identity: 'by default' }),
    column('owner', 'uuid', { nullable: false }),
    column('body', 'text'),
    column('shout', 'text', { generated: true, default: 'upper(body)' }),
  ],
  primary_key: ['id'],
  foreign_keys: [],
  unique: [],
  checks: [],
  indexes: [],
  row_security: true,
}

const policy = (extra: Partial<BundlePolicy>): BundlePolicy => ({
  schema: 'app',
  table: 'notes',
  name: 'p',
  action: 'select',
  roles: [],
  permissive: true,
  using: null,
  check: null,
  rule: null,
  postgres_only: false,
  ...extra,
})

const manifest = (engine = 'postgres') =>
  `format = 1\n\n[project]\nname = "x"\n\n[source]\nengine = "${engine}"\n`

describe('neutral types', () => {
  it.each([
    ['text', 'text'],
    ['character varying(255)', 'text'],
    ['integer', 'integer'],
    ['smallint', 'integer'],
    ['bigint', 'bigint'],
    ['numeric(10,2)', 'decimal'],
    ['double precision', 'float'],
    ['boolean', 'boolean'],
    ['uuid', 'uuid'],
    ['jsonb', 'json'],
    ['date', 'date'],
    ['time without time zone', 'time'],
    ['timestamp with time zone', 'datetime'],
    ['timestamp(3) without time zone', 'datetime'],
    ['bytea', 'bytes'],
    ['text[]', 'other'],
    ['vector(1536)', 'other'],
    ['tsvector', 'other'],
  ])('%s is %s', (native, neutral) => {
    expect(neutralType(native)).toBe(neutral)
  })

  it('an enum is an enum whatever it is called', () => {
    expect(neutralType('app.mood', true)).toBe('enum')
  })
})

describe('policies as rules', () => {
  it.each([
    ['true', 'all'],
    ['(true)', 'all'],
    ['false', 'none'],
    ['(owner = auth.uid())', { own: 'owner' }],
    ['(auth.uid() = owner)', { own: 'owner' }],
    ['(( SELECT auth.uid() AS uid) = user_id)', { own: 'user_id' }],
    ['("Owner_id" = auth.uid())', { own: 'Owner_id' }],
  ])('reads %s', (expression, rows) => {
    expect(rowsOfExpression(expression)).toEqual(rows)
  })

  it.each([
    ["((bucket_id = 'a'::text) AND (owner = auth.uid()))"],
    ['(owner = auth.uid()) OR is_public'],
    ['(team_id IN ( SELECT team_id FROM members))'],
    ['(true) AND (false)'],
  ])('does not pretend to understand %s', (expression) => {
    expect(rowsOfExpression(expression)).toBeNull()
  })

  it('turns an owner policy into a rule', () => {
    expect(
      ruleOfPolicy({
        action: 'all',
        roles: ['authenticated'],
        permissive: true,
        using: '(owner = auth.uid())',
        check: '(owner = auth.uid())',
      })
    ).toEqual({ who: ['authenticated'], action: 'all', rows: { own: 'owner' } })
  })

  it('keeps a different condition for new rows', () => {
    expect(
      ruleOfPolicy({ action: 'update', roles: [], permissive: true, using: 'true', check: 'false' })
    ).toEqual({ who: ['public'], action: 'update', rows: 'all', accepts: 'none' })
  })

  it('reads an insert policy from its check', () => {
    expect(
      ruleOfPolicy({
        action: 'insert',
        roles: ['authenticated'],
        permissive: true,
        using: null,
        check: '(owner = auth.uid())',
      })
    ).toEqual({ who: ['authenticated'], action: 'insert', rows: { own: 'owner' } })
  })

  it('has no rule for a restrictive policy or for SQL it cannot read', () => {
    const base = { action: 'select' as const, roles: [], using: 'true', check: null }
    expect(ruleOfPolicy({ ...base, permissive: false })).toBeNull()
    expect(ruleOfPolicy({ ...base, permissive: true, using: 'is_public' })).toBeNull()
  })

  it('a rule and the conditions it compiles to agree', () => {
    for (const rule of [
      { who: ['public'], action: 'select' as const, rows: 'all' as const },
      { who: ['authenticated'], action: 'all' as const, rows: { own: 'owner' } },
      { who: ['authenticated'], action: 'insert' as const, rows: { own: 'owner' } },
      { who: ['authenticated'], action: 'update' as const, rows: 'all' as const, accepts: 'none' as const },
    ]) {
      const { using, check } = conditionsOfRule(rule)
      expect(
        ruleOfPolicy({ action: rule.action, roles: rule.who, permissive: true, using, check })
      ).toEqual({ ...rule, who: [...rule.who].sort() })
    }
  })

  it('writes create policy from a rule', () => {
    const sql = policySql(
      policy({
        name: 'own notes',
        rule: { who: ['authenticated'], action: 'all', rows: { own: 'owner' } },
      })
    )
    expect(sql).toContain('drop policy if exists "own notes" on "app"."notes";')
    expect(sql).toContain('as permissive for all to "authenticated"')
    expect(sql).toContain('using (("owner" = auth.uid()))')
    expect(sql).toContain('with check (("owner" = auth.uid()))')
  })

  it('prefers the SQL of a policy over its rule', () => {
    const sql = policySql(
      policy({
        using: '(owner = auth.uid() AND NOT archived)',
        rule: { who: ['public'], action: 'select', rows: 'all' },
      })
    )
    expect(sql).toContain('using ((owner = auth.uid() AND NOT archived))')
    expect(sql).toContain('to public')
  })

  it('refuses a policy with nothing in it, and a role that is not a name', () => {
    expect(() => policySql(policy({}))).toThrow(BundleError)
    expect(() =>
      policySql(policy({ using: 'true', roles: ['anon; drop table x'] }))
    ).toThrow(/invalid role/)
  })
})

describe('tables from a neutral description', () => {
  const schema: BundleSchema = {
    schemas: ['app'],
    enums: [{ schema: 'app', name: 'mood', values: ['ok', "it's fine"] }],
    tables: [
      notes,
      {
        ...notes,
        name: 'replies',
        columns: [
          column('id', 'bigint', { nullable: false, native_type: 'bigint(20)' }),
          column('note_id', 'bigint', { nullable: false }),
          column('at', 'datetime', { native_type: 'datetime' }),
        ],
        foreign_keys: [
          {
            name: 'replies_note_fk',
            columns: ['note_id'],
            references: { schema: 'app', table: 'notes', columns: ['id'] },
            on_delete: 'cascade',
            on_update: 'no action',
          },
        ],
        unique: [{ name: 'replies_at_key', columns: ['at'] }],
        checks: [{ name: 'c', expression: 'CHECK (id > 0)' }],
        row_security: false,
      },
    ],
  }

  it('uses Postgres types for a bundle from another engine', () => {
    const sql = tablesSql(schema, { fromPostgres: false })
    expect(sql).toContain('create schema if not exists "app";')
    expect(sql).toContain(`create type "app"."mood" as enum ('ok', 'it''s fine');`)
    expect(sql).toContain('"id" bigint generated by default as identity not null')
    expect(sql).toContain('"at" timestamp with time zone')
    expect(sql).not.toContain('bigint(20)')
    expect(sql).not.toContain('CHECK (id > 0)')
    expect(sql).toContain('"shout" text generated always as (upper(body)) stored')
    expect(sql).toContain('alter table "app"."notes" enable row level security;')
    expect(sql).not.toContain('alter table "app"."replies" enable row level security;')
  })

  it('adds keys between tables after every table exists', () => {
    const sql = tablesSql(schema, { fromPostgres: false })
    expect(sql.indexOf('add constraint "replies_note_fk"')).toBeGreaterThan(
      sql.indexOf('create table "app"."replies"')
    )
    expect(sql).toContain('references "app"."notes" ("id") on delete cascade on update no action;')
  })

  it('refuses a key action it does not know', () => {
    const broken = structuredClone(schema)
    broken.tables[1].foreign_keys[0].on_delete = 'cascade; drop table x'
    expect(() => tablesSql(broken, { fromPostgres: false })).toThrow(BundleError)
  })

  it('grants a role only what a policy names for it', () => {
    const sql = grantsSql(schema, [
      policy({ rule: { who: ['public'], action: 'select', rows: 'all' } }),
      policy({ table: 'replies', rule: { who: ['authenticated'], action: 'all', rows: 'all' } }),
      policy({ schema: 'storage', table: 'objects', using: 'true' }),
    ])
    expect(sql).toContain('revoke all on "app"."notes" from anon, authenticated;')
    expect(sql).toContain('grant select on "app"."notes" to anon, authenticated;')
    expect(sql).toContain('grant select, insert, update, delete on "app"."replies" to authenticated;')
    expect(sql).not.toContain('storage')
  })
})

describe('tables in parts', () => {
  const table = {
    schema: 'public',
    columns: [{ name: 'id', type: 'integer', native_type: 'integer', nullable: false, default: null, identity: null, generated: false, portable: true }],
    primary_key: [],
    foreign_keys: [],
    unique: [],
    checks: [],
    indexes: [],
    row_security: true,
  } as const
  const schema = {
    schemas: ['public'],
    enums: [],
    tables: [
      { ...table, name: 'sales' },
      { ...table, name: 'sales_old', part_of: 'public.sales' },
    ],
  } as unknown as Parameters<typeof tablesSql>[0]

  it('come as one table from a folder without SQL', () => {
    const sql = tablesSql(schema, { fromPostgres: false }) + grantsSql(schema, [])
    expect(sql).toContain('create table "public"."sales"')
    expect(sql).not.toContain('sales_old')
  })
})

describe('rows', () => {
  it('inserts seed rows without the computed columns and moves the counter', () => {
    const sql = seedSql(notes, '{"id":5,"owner":"u","body":"a $seed$ b"}\n\n{"id":6,"owner":"u","body":null}\n')
    expect(sql).toContain('insert into "app"."notes" ("id", "owner", "body") overriding system value')
    expect(sql).not.toContain('"shout"')
    // The text itself holds the usual quote tag, so another one wraps it
    expect(sql).toContain('$seed1$[{"id":5')
    expect(sql).toContain(`pg_get_serial_sequence('"app"."notes"', 'id')`)
  })

  it('names the line of a seed file that is not a row', () => {
    expect(() => seedSql(notes, '{"id":1}\n[1,2]\n')).toThrow(/line 2/)
    expect(seedSql(notes, '\n')).toBe('')
  })

  it('writes only the columns the rows name', () => {
    const sql = insertRowsSql(notes, [{ owner: 'u' }, { body: 'x' }], 'skip')
    expect(sql).toContain('insert into "app"."notes" ("owner", "body")')
    expect(sql).toContain('on conflict do nothing')
    expect(insertRowsSql(notes, [{ id: 1 }], 'error')).not.toContain('on conflict')
  })

  it('refuses a column the table does not have, and a computed one', () => {
    expect(() => insertRowsSql(notes, [{ nope: 1 }], 'error')).toThrow(/no column "nope"/)
    expect(() => insertRowsSql(notes, [{ shout: 'X' }], 'error')).toThrow(/computed/)
  })

  it('picks a quote tag the text does not hold', () => {
    expect(dollarQuote('plain')).toBe('$socket$plain$socket$')
    expect(dollarQuote('a $socket$ b $socket1$')).toBe('$socket2$a $socket$ b $socket1$$socket2$')
  })
})

describe('socket.toml', () => {
  const written = writeManifest({
    format: 1,
    project: { name: 'Shop "one"', ref: 'default' },
    source: {
      edition: 'full',
      version: '0.8.0',
      engine: 'postgres',
      engine_version: '15.8',
      exported_at: '2026-01-01T00:00:00.000Z',
    },
    contents: {
      schemas: ['public', 'app'],
      tables: 3,
      policies: 2,
      functions: 1,
      buckets: 0,
      server_functions: 2,
      server_functions_left_out: ['old'],
      seed: true,
      seed_skipped: ['public.big'],
      webhooks_that_may_hold_keys: ['public.orders.tell'],
    },
  })

  it('reads back what it wrote', () => {
    const read = readManifest(written)
    expect(read[''].format).toBe(1)
    expect(read.project).toEqual({ name: 'Shop "one"', ref: 'default' })
    expect(read.source.engine).toBe('postgres')
    expect(read.contents).toMatchObject({
      schemas: ['public', 'app'],
      seed: true,
      tables: 3,
      server_functions: 2,
      server_functions_left_out: ['old'],
    })
  })

  it('says which line it cannot read', () => {
    expect(() => readManifest('format = 1\nthis is not toml\n')).toThrow(/line 2/)
    expect(() => readManifest('format = one\n')).toThrow(/value of format/)
  })
})

describe('reading a bundle that arrives', () => {
  const tables = JSON.stringify({ schemas: ['app'], enums: [], tables: [notes] })

  it('refuses what is not a bundle', () => {
    expect(() => parseBundle(null)).toThrow(BundleError)
    expect(() => parseBundle({ files: [] })).toThrow(BundleError)
    expect(() => parseBundle({ files: {} })).toThrow(/socket.toml/)
    expect(() => parseBundle({ files: { 'socket.toml': 'x = 1\n' } })).toThrow(/format/)
    expect(() => parseBundle({ files: { 'socket.toml': 5 } })).toThrow(/not text/)
  })

  it('refuses a path that leaves the bundle', () => {
    for (const path of ['../etc/passwd', '/etc/passwd', 'schema/../../x', 'seed/a\\b']) {
      expect(() => parseBundle({ files: { 'socket.toml': manifest(), [path]: '' } })).toThrow(
        /Not a valid path/
      )
    }
  })

  it('refuses a newer format and names both', () => {
    expect(() => parseBundle({ files: { 'socket.toml': 'format = 7\n' } })).toThrow(
      /format 7.*up to format 1/
    )
  })

  it('refuses rows for a table it was not told about', () => {
    expect(() =>
      parseBundle({
        files: {
          'socket.toml': manifest(),
          'schema/tables.json': tables,
          'seed/app.other.ndjson': '{}\n',
        },
      })
    ).toThrow(/does not list/)
  })

  it('refuses a file that is not JSON', () => {
    expect(() =>
      parseBundle({ files: { 'socket.toml': manifest(), 'policies/policies.json': '{' } })
    ).toThrow(/policies\/policies.json is not valid JSON/)
  })

  it('reads a bundle with nothing but a manifest', () => {
    const bundle = parseBundle({ files: { 'socket.toml': manifest() } })
    expect(bundle).toMatchObject({ format: 1, sourceEngine: 'postgres', postgresSql: null })
    expect(importSql(bundle, 'create')).toContain("notify pgrst, 'reload schema';")
  })
})

describe('the import script', () => {
  const tables = JSON.stringify({ schemas: ['app'], enums: [], tables: [notes] })
  const filesPolicy = policy({
    schema: 'storage',
    table: 'objects',
    name: 'files',
    using: "(bucket_id = 'a'::text)",
  })
  const files = {
    'socket.toml': manifest(),
    'schema/tables.json': tables,
    'schema/postgres.sql': 'CREATE TABLE app.notes ();\n',
    'schema/postgres-only.json': JSON.stringify({
      extensions: [
        { name: 'pg_trgm', schema: 'app' },
        { name: 'vector', schema: 'extensions' },
        { name: 'supabase_vault', schema: 'vault' },
      ],
    }),
    'policies/policies.json': JSON.stringify([
      policy({ name: 'in_dump', using: 'true' }),
      filesPolicy,
    ]),
    'storage/buckets.json': JSON.stringify([
      { id: "o'brien", name: "o'brien", public: true, file_size_limit: 10, allowed_mime_types: ['image/png'] },
    ]),
    'realtime/tables.json': JSON.stringify([{ schema: 'app', table: 'notes' }]),
    'seed/app.notes.ndjson': '{"id":1,"owner":"u","body":"b"}\n',
  }

  it('uses the Postgres dump when the bundle came from Postgres', () => {
    const sql = importSql(parseBundle({ files }), 'create')
    expect(sql).toContain('CREATE TABLE app.notes ();')
    expect(sql).toContain('reset search_path;')
    expect(sql).not.toContain('drop schema')
    // What is closed where the dump comes from stays closed: nothing gets a right by being new
    expect(sql.indexOf('revoke all on')).toBeGreaterThan(-1)
    expect(sql.indexOf('revoke all on')).toBeLessThan(sql.indexOf('CREATE TABLE app.notes ();'))
    expect(sql.lastIndexOf('alter default privileges in schema %I grant')).toBeGreaterThan(
      sql.indexOf('CREATE TABLE app.notes ();')
    )
    // The dump made this one already
    expect(sql).not.toContain('"in_dump"')
    // Policies on files live outside the dump
    expect(sql).toContain('create policy "files" on "storage"."objects"')
  })

  it('puts back who may use later things, unless the bundle replaces that', () => {
    const back = (bundle: Record<string, string>, mode: 'create' | 'replace') =>
      importSql(parseBundle({ files: bundle }), mode).includes('schema %I grant %s')
    const from = (edition: string, dump: string) => ({
      ...files,
      'socket.toml': `${files['socket.toml']}edition = "${edition}"\n`,
      'schema/postgres.sql': dump,
    })
    const says = 'ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT ALL ON TABLES TO anon;\n'
    for (const edition of ['full', 'php']) {
      for (const dump of ['', says]) expect(back(from(edition, dump), 'create')).toBe(true)
      expect(back(from(edition, says), 'replace')).toBe(false)
    }
    expect(back(from('full', ''), 'replace')).toBe(false)
    expect(back(from('php', ''), 'replace')).toBe(true)
  })

  it('installs the extensions of the project, not those of the install', () => {
    const sql = importSql(parseBundle({ files }), 'create')
    expect(sql).toContain('create extension if not exists "pg_trgm" with schema "app";')
    expect(sql).toContain('create extension if not exists "vector" with schema "extensions";')
    expect(sql).not.toContain('supabase_vault')
  })

  it('writes buckets, realtime tables and rows', () => {
    const sql = importSql(parseBundle({ files }), 'create')
    expect(sql).toContain(`values ('o''brien', 'o''brien', true, 10, array['image/png']::text[])`)
    expect(sql).toContain('alter publication supabase_realtime add table "app"."notes";')
    expect(sql.indexOf(`session_replication_role = 'replica'`)).toBeLessThan(
      sql.indexOf('insert into "app"."notes"')
    )
    expect(sql.trim().endsWith("notify pgrst, 'reload schema';")).toBe(true)
  })

  it('drops only the schemas of the bundle when replacing', () => {
    const sql = importSql(parseBundle({ files }), 'replace')
    expect(sql).toContain("foreach place in array array['app']::text[]")
    // An extension that lives in the schema stays, and so do columns elsewhere that use its types
    expect(sql).toContain('select 1 from pg_extension')
    expect(sql).toContain('These columns in other schemas use types')
    expect(sql.indexOf('drop schema')).toBeLessThan(sql.indexOf('CREATE TABLE app.notes ();'))
  })

  it('builds the tables itself when the bundle came from another engine', () => {
    const other = { ...files, 'socket.toml': manifest('mysql') }
    const sql = importSql(parseBundle({ files: other }), 'create')
    expect(sql).not.toContain('CREATE TABLE app.notes ();')
    expect(sql).toContain('create table "app"."notes"')
    expect(sql).toContain('create policy "in_dump" on "app"."notes"')
    expect(sql).not.toContain('create extension')
  })

  it.each(['auth', 'storage', '_socket_metadata', 'pg_catalog', 'pg_temp_1', 'vault'])(
    'refuses a bundle that brings the schema %s',
    (schema) => {
      expect(isReservedSchema(schema)).toBe(true)
      const hostile = {
        'socket.toml': manifest(),
        'schema/tables.json': JSON.stringify({ schemas: [schema], enums: [], tables: [] }),
      }
      expect(() => importSql(parseBundle({ files: hostile }), 'replace')).toThrow(
        /belongs to Socket|Not a valid schema/
      )
    }
  )

  it('refuses a schema name that is not a name', () => {
    const hostile = {
      'socket.toml': manifest(),
      'schema/tables.json': JSON.stringify({ schemas: ['a"; drop'], enums: [], tables: [] }),
    }
    expect(() => importSql(parseBundle({ files: hostile }), 'replace')).toThrow(/Not a valid schema/)
  })

  it('refuses a table outside the schemas the bundle lists, and a policy on Socket’s tables', () => {
    const stray = {
      'socket.toml': manifest('mysql'),
      'schema/tables.json': JSON.stringify({
        schemas: ['app'],
        enums: [],
        tables: [{ ...notes, schema: 'auth', name: 'users' }],
      }),
    }
    expect(() => importSql(parseBundle({ files: stray }), 'create')).toThrow(/does not list/)

    const policyOnAuth = {
      'socket.toml': manifest(),
      'policies/policies.json': JSON.stringify([
        policy({ schema: 'auth', table: 'users', using: 'true' }),
      ]),
    }
    expect(() => importSql(parseBundle({ files: policyOnAuth }), 'create')).toThrow(/cannot change/)
  })
})

describe('the dump of an export', () => {
  it('loses lines of its own, and never one that stands in a function', () => {
    const inside = 'SET transaction_timeout = 0;\n\\restrict abc\n-- Dumped by pg_dump version 17'
    const dump = [
      '\\restrict abc',
      '-- Dumped by pg_dump version 17.2',
      'SET transaction_timeout = 0;',
      `CREATE FUNCTION a.f() RETURNS void LANGUAGE sql AS $_$\n${inside}\n$_$;`,
      `COMMENT ON TABLE a.t IS 'it''s\n${inside}\n';`,
      '\\unrestrict abc',
      '',
    ].join('\n')
    expect(withoutNoise(dump)).toBe(
      `CREATE FUNCTION a.f() RETURNS void LANGUAGE sql AS $_$\n${inside}\n$_$;\nCOMMENT ON TABLE a.t IS 'it''s\n${inside}\n';\n`
    )
  })
})

describe('webhooks that may hold a key', () => {
  const sends = (...args: string[]) => mayHoldKey(argumentsOf(Buffer.from(args.map((one) => `${one}\0`).join('')).toString('hex')))

  it('are named by their headers, never by what is in them', () => {
    expect(sends('https://a.example/x', 'POST', '{"Content-type":"application/json"}', '{}', '1000')).toBeNull()
    expect(sends('https://a.example/x', 'POST')).toBeNull()
    expect(sends('https://a.example/x', 'POST', '{"Authorization":"Bearer x","content-type":"a"}', '{}', '1000')).toEqual({ headers: ['Authorization'], address: false })
    expect(sends('https://a:b@a.example/x', 'POST', '{}', '{}', '1000')).toEqual({ headers: [], address: true })
    expect(sends('https://a.example/x', 'POST', '', '{"key":"x"}', '1000')).toEqual({ headers: [], address: true })
    // What cannot be read is worth a look
    expect(sends('https://a.example/x', 'POST', 'Authorization: x', '', '1000')).toEqual({ headers: ['?'], address: false })
  })
})

describe('numbers in JSON', () => {
  it('keep the digits that JavaScript has no room for', () => {
    const text = '{"a":9007199254740993,"b":[0.12345678901234567890,1.5],"c":"9007199254740993","d":1e3}'
    expect(JSON.stringify(parseExact(text))).toBe(text)
    expect(parseForUse(text)).toEqual({ a: '9007199254740993', b: ['0.12345678901234567890', 1.5], c: '9007199254740993', d: '1e3' })
  })
})
