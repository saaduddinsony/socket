import { describe, expect, it } from 'vitest'

import {
  formatCopyValue,
  mapColumnType,
  mapDefault,
  parseEnumValues,
  planMigration,
  shortName,
  type MySqlColumn,
  type MySqlTable,
} from './mysql-migration'

const column = (
  name: string,
  columnType: string,
  extra: Partial<MySqlColumn> = {}
): MySqlColumn => ({
  name,
  columnType,
  dataType: columnType.split(/[ (]/)[0],
  nullable: false,
  default: null,
  extra: '',
  precision: null,
  scale: null,
  length: null,
  datetimePrecision: null,
  ...extra,
})

const table = (
  name: string,
  columns: MySqlColumn[],
  extra: Partial<MySqlTable> = {}
): MySqlTable => ({
  name,
  estimatedRows: 0,
  columns,
  indexes: [],
  foreignKeys: [],
  ...extra,
})

describe('mysql-migration', () => {
  it('picks a Postgres type that holds every MySQL value', () => {
    const type = (columnType: string, extra?: Partial<MySqlColumn>) =>
      mapColumnType(column('c', columnType, extra))?.type

    expect(type('tinyint(1)')).toBe('boolean')
    expect(type('tinyint(4)')).toBe('smallint')
    expect(type('smallint(5) unsigned')).toBe('integer')
    expect(type('int(10) unsigned')).toBe('bigint')
    expect(type('bigint(20) unsigned')).toBe('numeric(20,0)')
    expect(type('bigint(20) unsigned', { extra: 'auto_increment' })).toBe('bigint')
    expect(type('decimal(12,2)', { precision: 12, scale: 2 })).toBe('numeric(12,2)')
    expect(type('varchar(190)', { length: 190 })).toBe('varchar(190)')
    expect(type('datetime(3)', { datetimePrecision: 3 })).toBe('timestamp(3)')
    expect(type('timestamp')).toBe('timestamptz')
    expect(type('time')).toBe('interval')
    expect(type('longblob')).toBe('bytea')
    expect(type('json')).toBe('jsonb')
    expect(type('point')).toBeUndefined()
  })

  it('reads enum values that contain quotes and commas', () => {
    expect(parseEnumValues("enum('a','it''s','x,y')")).toEqual(['a', "it's", 'x,y'])
  })

  it('carries over the defaults that Postgres can express', () => {
    const map = (columnType: string, value: string, extra = '') => {
      const col = column('c', columnType, { default: value, extra })
      return mapDefault(col, mapColumnType(col)!)
    }

    expect(map('int(11)', '5')).toBe('5')
    expect(map('tinyint(1)', '1')).toBe('true')
    expect(map('varchar(10)', "it's")).toBe("'it''s'")
    // MariaDB quotes strings and writes NULL
    expect(map('varchar(10)', "'it''s'")).toBe("'it''s'")
    expect(map('varchar(10)', 'NULL')).toBeNull()
    expect(map('timestamp', 'CURRENT_TIMESTAMP', 'DEFAULT_GENERATED')).toBe('now()')
    expect(map('datetime', 'current_timestamp()')).toBe('now()')
    expect(map('datetime', '0000-00-00 00:00:00')).toBeUndefined()
    expect(map('int(11)', 'uuid_short()', 'DEFAULT_GENERATED')).toBeUndefined()
    expect(map('int(11)', '1; DROP TABLE x')).toBeUndefined()
  })

  it('writes values so that COPY reads back exactly what MySQL held', () => {
    expect(formatCopyValue(null, 'text')).toBe('\\N')
    // The text \N is not NULL, and a tab or newline must not split the row
    expect(formatCopyValue('\\N', 'text')).toBe('\\\\N')
    expect(formatCopyValue('a\tb\nc\r\\.', 'text')).toBe('a\\tb\\nc\\r\\\\.')
    expect(formatCopyValue('a\0b', 'text')).toBe('ab')
    expect(formatCopyValue({ a: ['x\ty'] }, 'text')).toBe('{"a":["x\\\\ty"]}')
    expect(formatCopyValue(Buffer.from([0, 255, 16]), 'bytea')).toBe('\\\\x00ff10')
    expect(formatCopyValue(Buffer.from([0xa5]), 'bit')).toBe('165')
    expect(formatCopyValue(2, 'boolean')).toBe('t')
    expect(formatCopyValue('0', 'boolean')).toBe('f')
    expect(formatCopyValue('0000-00-00 00:00:00', 'temporal')).toBe('\\N')
    expect(formatCopyValue('2024-03-01 10:11:12', 'timestamptz')).toBe('2024-03-01 10:11:12+00')
  })

  it('keeps long names apart', () => {
    const long = 'a'.repeat(70)
    expect(shortName('orders_fk')).toBe('orders_fk')
    expect(Buffer.byteLength(shortName(`${long}1`))).toBeLessThanOrEqual(63)
    expect(shortName(`${long}1`)).not.toBe(shortName(`${long}2`))
  })

  const customers = table(
    'customers',
    [
      column('id', 'int(10) unsigned', { extra: 'auto_increment' }),
      column('Full "Name"', 'varchar(120)', { length: 120 }),
      column('level', "enum('basic','pro')", { default: 'basic' }),
      column('joined', 'date'),
      column('bio', 'longtext', { nullable: true }),
    ],
    {
      indexes: [
        { name: 'PRIMARY', unique: true, type: 'BTREE', columns: [{ name: 'id', prefix: null }] },
        {
          name: 'name_idx',
          unique: false,
          type: 'BTREE',
          columns: [{ name: 'Full "Name"', prefix: 20 }],
        },
        {
          name: 'bio_ft',
          unique: false,
          type: 'FULLTEXT',
          columns: [{ name: 'bio', prefix: null }],
        },
      ],
    }
  )
  const orders = table(
    'orders',
    [column('id', 'bigint(20)'), column('customer_id', 'int(10) unsigned')],
    {
      foreignKeys: [
        {
          name: 'fk_cust',
          columns: ['customer_id'],
          referencedSchema: 'shop',
          referencedTable: 'customers',
          referencedColumns: ['id'],
          onUpdate: 'RESTRICT',
          onDelete: 'CASCADE',
        },
        {
          name: 'fk_other',
          columns: ['id'],
          referencedSchema: 'another_db',
          referencedTable: 'x',
          referencedColumns: ['id'],
          onUpdate: 'NO ACTION',
          onDelete: 'NO ACTION',
        },
      ],
    }
  )

  it('plans tables first, then rows, then keys and indexes', () => {
    const plan = planMigration(
      [customers, orders],
      'shop',
      'imported',
      new Set(['customers.joined'])
    )

    expect(plan.before[0]).toBe('CREATE SCHEMA IF NOT EXISTS "imported";')
    expect(plan.before[1]).toBe(
      [
        'CREATE TABLE "imported"."customers" (',
        '  "id" bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL,',
        '  "Full ""Name""" varchar(120) NOT NULL,',
        `  "level" text DEFAULT 'basic' NOT NULL CHECK ("level" IN ('basic', 'pro')),`,
        // It holds 0000-00-00, which becomes empty
        '  "joined" date,',
        '  "bio" text,',
        '  PRIMARY KEY ("id")',
        ');',
      ].join('\n')
    )
    expect(plan.tables[0].select).toBe(
      'SELECT `id`, `Full "Name"`, `level`, `joined`, `bio` FROM `customers`'
    )
    expect(plan.tables[0].copy).toBe(
      'COPY "imported"."customers" ("id", "Full ""Name""", "level", "joined", "bio") FROM stdin;'
    )
    expect(plan.after).toContain(
      'CREATE INDEX "customers_name_idx" ON "imported"."customers" (left("Full ""Name""", 20));'
    )
    expect(plan.after).toContain(
      'ALTER TABLE "imported"."orders" ADD CONSTRAINT "orders_fk_cust" FOREIGN KEY ("customer_id") REFERENCES "imported"."customers" ("id") ON UPDATE RESTRICT ON DELETE CASCADE;'
    )
    expect(plan.after).toContain('ALTER TABLE "imported"."orders" ENABLE ROW LEVEL SECURITY;')
    expect(plan.after.join('\n')).not.toMatch(/bio_ft|fk_other/)
    expect(plan.notes.join('\n')).toMatch(/customers\.joined/)
    expect(plan.notes.join('\n')).toMatch(/customers\.bio_ft/)
    expect(plan.notes.join('\n')).toMatch(/orders\.fk_other/)
  })

  it('refuses before copying anything when a column cannot be converted', () => {
    const places = table('places', [column('at', 'point')])
    expect(() => planMigration([customers, places], 'shop', 'public')).toThrow(
      /places\.at \(point\)/
    )
  })

  it('refuses schemas that belong to Socket', () => {
    for (const schema of ['auth', 'storage', '_socket_metadata', 'pg_catalog', 'Bad Name', 'a"b']) {
      expect(() => planMigration([], 'shop', schema)).toThrow(/cannot be used/)
    }
  })
})
