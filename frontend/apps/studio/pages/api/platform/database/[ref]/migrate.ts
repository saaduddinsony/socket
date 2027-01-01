import type { Readable } from 'node:stream'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { inspectMySql, migrateMySql, type MySqlConfig } from '@/lib/api/self-hosted/mysql-migration'
import { restoreSql, startPgTool, toSchemaPattern } from '@/lib/api/self-hosted/pg-tools'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const SOURCE_QUERY = `
  select json_build_object(
    'database', current_database(),
    'version', split_part(version(), ' on ', 1),
    'tableCount', (
      select count(*) from pg_class
      where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
    ),
    'hasApiRoles', exists(
      select 1 from pg_roles where rolname in ('anon', 'authenticated')
    )
  )`

type SourceInfo = { database: string; version: string; tableCount: number; hasApiRoles: boolean }

async function inspectSource(connectionString: string): Promise<SourceInfo> {
  const psql = startPgTool(
    'psql',
    ['--no-psqlrc', '--tuples-only', '--no-align', `--command=${SOURCE_QUERY}`],
    { connectionString }
  )
  psql.process.stdin?.end()
  let output = ''
  psql.process.stdout?.on('data', (data: Buffer) => (output += data.toString('utf8')))
  await psql.done
  return JSON.parse(output)
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const { action, connectionString, sourceType } = req.body ?? {}
  if (sourceType === 'mysql') return handleMySql(req, res)

  let protocol: string
  try {
    protocol = new URL(connectionString).protocol
  } catch {
    return res.status(400).json({ error: { message: 'Enter a PostgreSQL connection string' } })
  }
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    return res.status(400).json({
      error: {
        message: 'The connection string must start with postgresql://',
      },
    })
  }

  try {
    const source = await inspectSource(connectionString)

    if (action === 'test-connection') {
      return res.status(200).json({ success: true, ...source })
    }

    if (action === 'start-migration') {
      const dump = startPgTool(
        'pg_dump',
        [`--schema=${toSchemaPattern('public')}`, '--no-owner', '--no-publications'],
        { connectionString }
      )
      dump.process.stdin?.end()
      // Suspend the loader's default privileges while the dump loads, so a new object carries only the
      // grants the dump states, but only when the source has the API roles: a Supabase or Socket source
      // states who may use each object through anon and authenticated. A plain PostgreSQL source has
      // neither role and expresses nothing about them, so scoping it would leave the imported tables
      // unreadable by the API; it keeps today's behaviour. 'keep-target': this imports into an existing
      // project, which keeps its own policy for objects made later, so the project's default privileges
      // go back afterwards.
      await restoreSql(dump.process.stdout as Readable, dump.done, {
        scopeDefaultRights: source.hasApiRoles ? 'keep-target' : false,
      })

      return res.status(200).json({
        success: true,
        migratedTablesCount: source.tableCount,
        message: `Copied ${source.tableCount} tables with all rows, keys, indexes, functions and policies. Auth users and storage files were not copied.`,
      })
    }

    return res.status(400).json({ error: { message: 'Invalid action specified' } })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Migration failed'
    return res.status(400).json({ success: false, error: { message } })
  }
}

function readMySqlConfig(body: any): MySqlConfig | string {
  const { host, port, user, password, database } = body?.mysqlConfig ?? {}
  if (typeof host !== 'string' || !host.trim()) return 'Enter the MySQL host'
  if (typeof user !== 'string' || !user.trim()) return 'Enter the MySQL user'
  if (typeof database !== 'string' || !database.trim()) return 'Enter the MySQL database name'
  const portNumber = port === undefined || port === '' ? 3306 : Number(port)
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    return 'The MySQL port must be a number between 1 and 65535'
  }
  return {
    host: host.trim(),
    port: portNumber,
    user: user.trim(),
    password: typeof password === 'string' ? password : '',
    database: database.trim(),
  }
}

async function handleMySql(req: NextApiRequest, res: NextApiResponse) {
  const config = readMySqlConfig(req.body)
  if (typeof config === 'string') return res.status(400).json({ error: { message: config } })

  const { action, targetSchema } = req.body
  const schema =
    typeof targetSchema === 'string' && targetSchema.trim() ? targetSchema.trim() : 'public'

  try {
    if (action === 'test-connection') {
      const source = await inspectMySql(config, schema)
      return res.status(200).json({
        success: true,
        database: config.database,
        version: source.version,
        tableCount: source.tables.length,
        estimatedRows: source.tables.reduce((sum, table) => sum + table.estimatedRows, 0),
        notes: source.notes,
      })
    }

    if (action === 'start-migration') {
      const result = await migrateMySql(config, schema)
      return res.status(200).json({
        success: true,
        migratedTablesCount: result.tables,
        migratedRowsCount: result.rows,
        notes: result.notes,
        message: `Copied ${result.tables} tables with ${result.rows.toLocaleString('en-US')} rows, their keys and indexes into the schema "${schema}".`,
      })
    }

    return res.status(400).json({ error: { message: 'Invalid action specified' } })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Migration failed'
    return res.status(400).json({ success: false, error: { message } })
  }
}
