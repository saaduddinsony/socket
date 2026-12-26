import type { Readable } from 'node:stream'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { restoreSql, startPgTool, toSchemaPattern } from '@/lib/api/self-hosted/pg-tools'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const SOURCE_QUERY = `
  select json_build_object(
    'database', current_database(),
    'version', split_part(version(), ' on ', 1),
    'tableCount', (
      select count(*) from pg_class
      where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
    )
  )`

type SourceInfo = { database: string; version: string; tableCount: number }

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

  const { action, connectionString } = req.body ?? {}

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
      await restoreSql(dump.process.stdout as Readable, dump.done)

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
