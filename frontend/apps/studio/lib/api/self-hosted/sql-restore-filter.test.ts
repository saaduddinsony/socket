import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { describe, expect, it } from 'vitest'

import { SqlRestoreFilter } from './sql-restore-filter'

const filter = (sql: string, chunkSize = sql.length) => {
  const bytes = Buffer.from(sql)
  const chunks = []
  for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.subarray(i, i + chunkSize))
  return text(Readable.from(chunks).pipe(new SqlRestoreFilter()))
}

describe('SqlRestoreFilter', () => {
  it('empties the lines that a running Postgres 15 refuses', async () => {
    const sql = '\\restrict abc\nSET transaction_timeout = 0;\nSELECT 1;\n\\unrestrict abc\n'
    expect(await filter(sql)).toBe('\n\nSELECT 1;\n\n')
  })

  it('leaves out the default rights of Socket itself when the owner restores', async () => {
    const line = 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO postgres;'
    const own = line.replace('supabase_admin', 'postgres')
    const run = async (asOwner: boolean) => {
      const filter = new SqlRestoreFilter(asOwner)
      filter.end(`${line}\n${own}\n`)
      return Buffer.concat(await filter.toArray()).toString()
    }
    expect(await run(true)).toBe(`\n${own}\n`)
    expect(await run(false)).toBe(`${line}\n${own}\n`)
  })

  it('accepts a schema that already exists', async () => {
    expect(await filter('CREATE SCHEMA public;\n')).toBe('CREATE SCHEMA IF NOT EXISTS public;\n')
    for (const name of ['"Mixed Case"', '"a; ""b"""']) {
      expect(await filter(`CREATE SCHEMA ${name};\n`)).toBe(
        `CREATE SCHEMA IF NOT EXISTS ${name};\n`
      )
    }
    expect(await filter('CREATE SCHEMA IF NOT EXISTS a;\n')).toBe(
      'CREATE SCHEMA IF NOT EXISTS a;\n'
    )
  })

  it.each([1, 3, 7, 1000])('never touches rows, with chunks of %i bytes', async (chunkSize) => {
    const rows = 'COPY public.t (a) FROM stdin;\nCREATE SCHEMA x;\n\\\\restrict abc\nবাংলা\n\\.\n'
    expect(await filter(rows, chunkSize)).toBe(rows)
    expect(await filter(`${rows}CREATE SCHEMA x;`, chunkSize)).toBe(
      `${rows}CREATE SCHEMA IF NOT EXISTS x;`
    )
  })

  it('leaves out default rights when it is asked to, and only whole statements', async () => {
    const line =
      'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO anon;'
    const sql = (own: string) =>
      [
        `CREATE TABLE public."it's" (id int);`,
        own,
        'CREATE FUNCTION public.f() RETURNS text LANGUAGE sql AS $_$',
        line,
        '$_$;',
        "COMMENT ON FUNCTION public.f() IS 'costs $$, it''s",
        line,
        "said';",
        'COPY public.t (note) FROM stdin;',
        line,
        '\\.',
        own,
        '',
      ].join('\n')
    const filter = new SqlRestoreFilter(false, true)
    filter.end(sql(line))
    expect(Buffer.concat(await filter.toArray()).toString()).toBe(sql(''))
  })
})
