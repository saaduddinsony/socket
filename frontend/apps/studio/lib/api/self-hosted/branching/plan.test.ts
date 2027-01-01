import { describe, expect, it } from 'vitest'

import { buildPlan, isSafeTypeChange } from './plan'
import { buildSnapshot, objectKey, type SchemaSnapshot, type SnapshotObject } from './snapshot'

const table = (name: string, def: Record<string, unknown> = {}): SnapshotObject => ({
  kind: 'table',
  schema: 'public',
  name,
  def: { owner: 'postgres', rls: false, ...def },
})

const column = (
  tableName: string,
  name: string,
  type = 'text',
  def: Record<string, unknown> = {},
  order = 1
): SnapshotObject => ({
  kind: 'column',
  schema: 'public',
  table: tableName,
  name,
  order,
  def: { type, notnull: false, default: null, ...def },
})

const index = (tableName: string, name: string, columnName: string): SnapshotObject => ({
  kind: 'index',
  schema: 'public',
  table: tableName,
  name,
  def: { def: `CREATE INDEX ${name} ON public.${tableName} USING btree (${columnName})` },
})

const snapshot = (...objects: SnapshotObject[]): SchemaSnapshot =>
  buildSnapshot(objects, new Date('2026-01-01T00:00:00Z'))

const todos = [table('todos'), column('todos', 'id', 'bigint'), column('todos', 'title')]

const plan = (
  base: SchemaSnapshot,
  source: SchemaSnapshot,
  target: SchemaSnapshot,
  resolutions: Record<string, 'source' | 'target'> = {}
) => buildPlan({ base, source, target, resolutions, targetName: 'production' })

describe('objectKey', () => {
  it('tells objects of the same name apart by kind, schema and table', () => {
    const keys = [
      objectKey({ kind: 'table', schema: 'public', name: 'a' }),
      objectKey({ kind: 'column', schema: 'public', table: 'a', name: 'a' }),
      objectKey({ kind: 'table', schema: 'app', name: 'a' }),
      objectKey({ kind: 'index', schema: 'public', table: 'a', name: 'a' }),
    ]
    expect(new Set(keys).size).toBe(4)
  })
})

describe('buildPlan', () => {
  it('has nothing to do when the branch changed nothing', () => {
    const same = snapshot(...todos)
    const result = plan(same, same, same)
    expect(result.steps).toEqual([])
    expect(result.conflicts).toEqual([])
  })

  it('carries over only what the branch changed and keeps what production changed', () => {
    const base = snapshot(...todos)
    const source = snapshot(...todos, column('todos', 'due_date', 'date', {}, 3))
    const target = snapshot(...todos, table('audit'), column('audit', 'id', 'bigint'))
    const result = plan(base, source, target)

    expect(result.conflicts).toEqual([])
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0].action).toBe('create')
    expect(result.steps[0].destructive).toBe(false)
    expect(result.sql).toContain('ALTER TABLE "public"."todos" ADD COLUMN "due_date" date')
    expect(result.sql).not.toContain('audit')
  })

  it('writes a new table as one statement with its columns, before its indexes', () => {
    const base = snapshot(...todos)
    const source = snapshot(
      ...todos,
      table('comments', { rls: true }),
      column('comments', 'id', 'bigint', { notnull: true }, 1),
      column('comments', 'body', 'text', {}, 2),
      index('comments', 'comments_body_idx', 'body')
    )
    const result = plan(base, source, base)

    const create = result.sql.indexOf('CREATE TABLE "public"."comments"')
    expect(create).toBeGreaterThan(-1)
    expect(result.sql).toContain('"id" bigint NOT NULL')
    expect(result.sql).toContain('ENABLE ROW LEVEL SECURITY')
    expect(result.sql).not.toContain('ADD COLUMN "body"')
    expect(result.sql.indexOf('CREATE INDEX comments_body_idx')).toBeGreaterThan(create)
    expect(result.steps.every((step) => !step.destructive)).toBe(true)
  })

  it('marks a removed column and a removed table as deleting data', () => {
    const base = snapshot(...todos, table('old'), column('old', 'id', 'bigint'))
    const source = snapshot(table('todos'), column('todos', 'id', 'bigint'))
    const result = plan(base, source, base)

    const destructive = result.steps.filter((step) => step.destructive)
    expect(destructive.map((step) => step.id).sort()).toEqual(
      [
        `drop:${objectKey({ kind: 'column', schema: 'public', table: 'todos', name: 'title' })}`,
        `drop:${objectKey({ kind: 'table', schema: 'public', name: 'old' })}`,
      ].sort()
    )
    expect(destructive.every((step) => !!step.warning)).toBe(true)
    // The table's own column goes with the table, not as a step of its own
    expect(result.sql).not.toContain('DROP COLUMN "id"')
  })

  it('runs removals before additions', () => {
    const base = snapshot(...todos)
    const source = snapshot(
      table('todos'),
      column('todos', 'id', 'bigint'),
      column('todos', 'name', 'text', {}, 3)
    )
    const result = plan(base, source, base)
    expect(result.sql.indexOf('DROP COLUMN "title"')).toBeLessThan(
      result.sql.indexOf('ADD COLUMN "name"')
    )
  })

  it('asks for a yes on a type change that can lose values, not on a widening one', () => {
    const base = snapshot(table('t'), column('t', 'n', 'integer'), column('t', 'm', 'bigint'))
    const source = snapshot(table('t'), column('t', 'n', 'bigint'), column('t', 'm', 'integer'))
    const result = plan(base, source, base)

    const byKey = Object.fromEntries(result.steps.map((step) => [step.key, step]))
    const n = byKey[objectKey({ kind: 'column', schema: 'public', table: 't', name: 'n' })]
    const m = byKey[objectKey({ kind: 'column', schema: 'public', table: 't', name: 'm' })]
    expect(n.destructive).toBe(false)
    expect(m.destructive).toBe(true)
    expect(m.sql.join('\n')).toContain('TYPE integer USING "m"::integer')
  })

  it('reports a conflict when both sides changed the same thing differently', () => {
    const base = snapshot(table('t'), column('t', 'n', 'integer'))
    const source = snapshot(table('t'), column('t', 'n', 'bigint'))
    const target = snapshot(table('t'), column('t', 'n', 'numeric'))
    const key = objectKey({ kind: 'column', schema: 'public', table: 't', name: 'n' })

    const open = plan(base, source, target)
    expect(open.conflicts.map((conflict) => conflict.key)).toEqual([key])
    expect(open.steps).toEqual([])

    const keep = plan(base, source, target, { [key]: 'target' })
    expect(keep.conflicts).toEqual([])
    expect(keep.steps).toEqual([])

    const take = plan(base, source, target, { [key]: 'source' })
    expect(take.conflicts).toEqual([])
    expect(take.steps).toHaveLength(1)
    expect(take.steps[0].destructive).toBe(true)
  })

  it('sees no conflict when both sides made the same change', () => {
    const base = snapshot(...todos)
    const both = snapshot(...todos, column('todos', 'due_date', 'date', {}, 3))
    const result = plan(base, both, both)
    expect(result.conflicts).toEqual([])
    expect(result.steps).toEqual([])
  })

  it('does not remove from production what production added itself', () => {
    const base = snapshot(...todos)
    const target = snapshot(...todos, column('todos', 'phone', 'text', {}, 3))
    const result = plan(base, base, target)
    expect(result.steps).toEqual([])
  })

  it('leaves removed list values alone and says so', () => {
    const mood = (labels: string[]): SnapshotObject => ({
      kind: 'enum',
      schema: 'public',
      name: 'mood',
      def: { owner: 'postgres', labels },
    })
    const base = snapshot(mood(['ok', 'sad']))
    const renamed = plan(base, snapshot(mood(['fine', 'sad'])), base)
    expect(renamed.steps).toEqual([])
    expect(renamed.notes).toHaveLength(1)

    const added = plan(base, snapshot(mood(['ok', 'sad', 'glad'])), base)
    expect(added.notes).toEqual([])
    expect(added.sql).toContain(`ADD VALUE IF NOT EXISTS 'glad'`)
  })

  it('gives the same hash for the same plan and another for a different one', () => {
    const base = snapshot(...todos)
    const source = snapshot(...todos, column('todos', 'due_date', 'date', {}, 3))
    const first = plan(base, source, base)
    const again = plan(base, snapshot(...Object.values(source.objects)), base)
    const other = plan(base, snapshot(...todos, column('todos', 'due', 'date', {}, 3)), base)
    expect(again.hash).toBe(first.hash)
    expect(other.hash).not.toBe(first.hash)
  })

  it('starts the script with an empty search path', () => {
    const base = snapshot(...todos)
    const source = snapshot(...todos, column('todos', 'due_date', 'date', {}, 3))
    expect(plan(base, source, base).sql.startsWith(`SET search_path = '';`)).toBe(true)
  })
})

describe('isSafeTypeChange', () => {
  it('knows which conversions keep every value', () => {
    expect(isSafeTypeChange('integer', 'bigint')).toBe(true)
    expect(isSafeTypeChange('character varying(20)', 'text')).toBe(true)
    expect(isSafeTypeChange('bigint', 'integer')).toBe(false)
    expect(isSafeTypeChange('text', 'integer')).toBe(false)
  })
})

describe('dropping tables that refer to each other', () => {
  it('drops the foreign key first, so the table drops cannot fail on each other', () => {
    const linked: SnapshotObject[] = [
      table('parent'),
      column('parent', 'id', 'bigint'),
      table('child'),
      column('child', 'id', 'bigint'),
      column('child', 'parent_id', 'bigint'),
      {
        kind: 'constraint',
        schema: 'public',
        table: 'child',
        name: 'child_parent_fk',
        def: { type: 'f', def: 'FOREIGN KEY (parent_id) REFERENCES public.parent(id)' },
      } as SnapshotObject,
    ]
    const full = snapshot(...linked)
    const empty = snapshot()
    // the branch (source) removed both tables and the link between them
    const result = plan(full, empty, full)
    const dropFk = result.sql.indexOf('DROP CONSTRAINT "child_parent_fk"')
    const dropParent = result.sql.indexOf('DROP TABLE "public"."parent"')
    const dropChild = result.sql.indexOf('DROP TABLE "public"."child"')
    expect(dropFk).toBeGreaterThan(-1)
    expect(dropParent).toBeGreaterThan(-1)
    expect(dropChild).toBeGreaterThan(-1)
    expect(dropFk).toBeLessThan(dropParent)
    expect(dropFk).toBeLessThan(dropChild)
  })
})

describe('dropping a table that a kept table points at', () => {
  it('drops the kept table\u2019s foreign key but not the kept table itself', () => {
    const fk = (table: string, name: string, ref: string): SnapshotObject => ({
      kind: 'constraint',
      schema: 'public',
      table,
      name,
      def: { type: 'f', def: `FOREIGN KEY (ref_id) REFERENCES public.${ref}(id)` },
    }) as SnapshotObject
    const keeper = [table('keeper'), column('keeper', 'id', 'bigint'), column('keeper', 'ref_id', 'bigint')]
    const dropped = [table('dropped'), column('dropped', 'id', 'bigint')]
    // production has the keeper, its link, and the referenced table; the branch kept the
    // keeper and its rows but removed the link and the table it pointed at
    const target = snapshot(...keeper, fk('keeper', 'keeper_ref_fk', 'dropped'), ...dropped)
    const source = snapshot(...keeper)
    const result = plan(target, source, target)
    const dropFk = result.sql.indexOf('DROP CONSTRAINT "keeper_ref_fk"')
    const dropReferenced = result.sql.indexOf('DROP TABLE "public"."dropped"')
    expect(dropFk).toBeGreaterThan(-1)
    expect(dropReferenced).toBeGreaterThan(-1)
    expect(dropFk).toBeLessThan(dropReferenced)
    expect(result.sql).not.toContain('DROP TABLE "public"."keeper"')
  })
})

describe('dropping interdependent tables in different schemas', () => {
  it('drops the foreign key first across schemas', () => {
    const obj = (o: SnapshotObject): SnapshotObject => o
    const objs: SnapshotObject[] = [
      obj({ kind: 'schema', name: 'app', def: { owner: 'postgres' } } as SnapshotObject),
      obj({ kind: 'table', schema: 'app', name: 'parent', def: { owner: 'postgres', rls: false } } as SnapshotObject),
      obj({ kind: 'column', schema: 'app', table: 'parent', name: 'id', order: 1, def: { type: 'bigint', notnull: true, default: null } } as SnapshotObject),
      obj({ kind: 'table', schema: 'public', name: 'child', def: { owner: 'postgres', rls: false } } as SnapshotObject),
      obj({ kind: 'column', schema: 'public', table: 'child', name: 'id', order: 1, def: { type: 'bigint', notnull: true, default: null } } as SnapshotObject),
      obj({ kind: 'column', schema: 'public', table: 'child', name: 'parent_id', order: 2, def: { type: 'bigint', notnull: false, default: null } } as SnapshotObject),
      obj({ kind: 'constraint', schema: 'public', table: 'child', name: 'child_app_parent_fk', def: { type: 'f', def: 'FOREIGN KEY (parent_id) REFERENCES app.parent(id)' } } as SnapshotObject),
    ]
    const full = snapshot(...objs)
    const empty = snapshot()
    const result = plan(full, empty, full)
    const dropFk = result.sql.indexOf('DROP CONSTRAINT "child_app_parent_fk"')
    const dropParent = result.sql.indexOf('DROP TABLE "app"."parent"')
    const dropChild = result.sql.indexOf('DROP TABLE "public"."child"')
    expect(dropFk).toBeGreaterThan(-1)
    expect(dropParent).toBeGreaterThan(-1)
    expect(dropChild).toBeGreaterThan(-1)
    expect(dropFk).toBeLessThan(dropParent)
    expect(dropFk).toBeLessThan(dropChild)
  })
})

describe('rights of functions and views', () => {
  const fn = (def: Record<string, unknown> = {}): SnapshotObject => ({
    kind: 'function',
    schema: 'public',
    name: 'total(id integer)',
    def: {
      owner: 'postgres',
      routine: 'total',
      args: 'id integer',
      result: 'integer',
      procedure: false,
      def: 'CREATE OR REPLACE FUNCTION public.total(id integer) ...',
      ...def,
    },
  })
  const mayRun = (...roles: string[]): SnapshotObject => ({
    kind: 'grant',
    schema: 'public',
    name: 'total(id integer)',
    def: {
      on: 'ROUTINE',
      routine: 'total',
      args: 'id integer',
      privileges: roles.map((role) => `${role}:EXECUTE`),
    },
  })
  const matview = (def: string): SnapshotObject => ({
    kind: 'matview',
    schema: 'public',
    name: 'sums',
    def: { owner: 'postgres', def },
  })
  const mayRead = (...roles: string[]): SnapshotObject => ({
    kind: 'grant',
    schema: 'public',
    name: 'sums',
    def: { on: 'TABLE', privileges: roles.map((role) => `${role}:SELECT`) },
  })
  const ROUTINE = 'ROUTINE "public"."total"(id integer)'
  const before = snapshot(...todos, fn()) // as written before rights of functions were recorded

  it('gives a new function the rights it has in the branch and no others', () => {
    const result = plan(
      snapshot(...todos),
      snapshot(...todos, fn(), mayRun('service_role')),
      snapshot(...todos)
    )
    const close = result.sql.indexOf(`REVOKE ALL ON ${ROUTINE} FROM PUBLIC, anon, authenticated`)
    expect(close).toBeGreaterThan(result.sql.indexOf('CREATE OR REPLACE FUNCTION'))
    expect(result.sql.indexOf(`GRANT EXECUTE ON ${ROUTINE} TO service_role`)).toBeGreaterThan(close)
  })

  it('says nothing of rights when the function itself is removed', () => {
    const had = snapshot(...todos, fn(), mayRun('anon', 'public'), matview('a'), mayRead('anon'))
    const result = plan(had, snapshot(...todos), had)
    expect(result.sql).toContain('DROP FUNCTION')
    expect(result.sql).toContain('DROP MATERIALIZED VIEW')
    expect(result.sql).not.toMatch(/REVOKE|GRANT/)
  })

  it('says nothing of a function that production removed since an older branch was made', () => {
    const result = plan(before, snapshot(...todos, fn(), mayRun('anon')), snapshot(...todos))
    expect(result.steps).toEqual([])
    expect(result.conflicts).toEqual([])
  })

  it('brings the rights along when the branch wins over a removal', () => {
    const had = snapshot(...todos, fn(), mayRun('service_role'))
    const changed = fn({ def: 'CREATE OR REPLACE FUNCTION public.total(id integer) other' })
    const source = snapshot(...todos, changed, mayRun('service_role'))
    expect(plan(had, source, snapshot(...todos)).conflicts).toHaveLength(1)
    const { sql } = plan(had, source, snapshot(...todos), { [objectKey(changed)]: 'source' })
    expect(sql).toContain(`GRANT EXECUTE ON ${ROUTINE} TO service_role`)
  })

  it('leaves the rights in production alone when an older branch has others', () => {
    const result = plan(
      before,
      snapshot(...todos, fn(), mayRun('anon', 'public')),
      snapshot(...todos, fn(), mayRun('service_role'))
    )
    expect(result.steps).toEqual([])
    expect(result.conflicts).toEqual([])
  })

  it('keeps the rights of what has to be dropped and made again', () => {
    const had = [...todos, fn(), mayRun('service_role'), matview('a'), mayRead('service_role')]
    const now = [
      ...todos,
      fn({ result: 'bigint' }),
      mayRun('service_role'),
      matview('b'),
      mayRead('service_role'),
    ]
    const { sql } = plan(snapshot(...had), snapshot(...now), snapshot(...had))
    for (const [on, right] of [
      [ROUTINE, 'EXECUTE'],
      ['TABLE "public"."sums"', 'SELECT'],
    ]) {
      const close = sql.indexOf(`REVOKE ALL ON ${on} FROM PUBLIC, anon, authenticated`)
      expect(close).toBeGreaterThan(0)
      expect(sql.indexOf(`GRANT ${right} ON ${on} TO service_role`)).toBeGreaterThan(close)
    }
  })
})

describe('extensions', () => {
  const extension = (name: string, schema: string, order: number, makesSchema = false) =>
    ({ kind: 'extension', name, order, makesSchema, def: { schema } }) as SnapshotObject
  const geo = snapshot(
    extension('pgrouting', 'extensions', 30),
    extension('postgis', 'extensions', 20),
    extension('postgis_tiger_geocoder', 'tiger', 40, true)
  )
  const lines = (sql: string) => sql.split('\n').filter((line) => / EXTENSION /.test(line))

  it('are made in the order they were made in, and one that makes its schema does so itself', () => {
    expect(lines(plan(snapshot(), geo, snapshot()).sql)).toEqual([
      'CREATE EXTENSION IF NOT EXISTS "postgis" WITH SCHEMA "extensions";',
      'CREATE EXTENSION IF NOT EXISTS "pgrouting" WITH SCHEMA "extensions";',
      'CREATE EXTENSION IF NOT EXISTS "postgis_tiger_geocoder";',
    ])
  })

  it('are turned off the other way round', () => {
    expect(lines(plan(geo, snapshot(), geo).sql).map((line) => /"(\w+)"/.exec(line)?.[1])).toEqual([
      'postgis_tiger_geocoder',
      'pgrouting',
      'postgis',
    ])
  })
})
