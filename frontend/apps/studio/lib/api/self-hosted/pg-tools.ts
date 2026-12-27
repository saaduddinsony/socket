import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable, type Writable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

import { POSTGRES_HOST, POSTGRES_USER_OWNER, POSTGRES_USER_READ_WRITE } from './constants'
import { SqlRestoreFilter } from './sql-restore-filter'
import { handOverNow, prepareProjectRole } from './project-role'
import { currentStack } from './project-stack'
import { assertSelfHosted } from './util'

const MAX_STDERR_LENGTH = 4000

export type PgTool = 'pg_dump' | 'pg_restore' | 'psql'

type ToolOptions = {
  /** Another database than the current project's */
  connectionString?: string
  /** Works as the owner of the project instead of as Socket itself */
  asOwner?: boolean
}

export class PgToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PgToolError'
  }
}

/**
 * Environment for the Postgres command-line tools. Credentials go through the
 * environment, never through arguments, which any process can list.
 */
function getToolEnv({ connectionString, asOwner }: ToolOptions): NodeJS.ProcessEnv {
  const base = {
    PATH: process.env.PATH,
    HOME: '/tmp',
    PGCONNECT_TIMEOUT: '15',
  }

  if (connectionString) {
    const url = new URL(connectionString)
    const sslMode = url.searchParams.get('sslmode')
    return {
      ...base,
      PGHOST: decodeURIComponent(url.hostname),
      PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres',
      ...(sslMode ? { PGSSLMODE: sslMode } : {}),
    } as unknown as NodeJS.ProcessEnv
  }

  // The database of the project this request is about
  const stack = currentStack()
  return {
    ...base,
    // Studio can sit on a network shared with other stacks, where the name `db`
    // is ambiguous, so docker-compose.yml passes the container's unique name.
    PGHOST:
      stack.kind === 'default'
        ? process.env.POSTGRES_TOOLS_HOST || POSTGRES_HOST
        : stack.postgresHost,
    PGPORT: String(stack.postgresPort),
    PGUSER: asOwner ? POSTGRES_USER_OWNER : POSTGRES_USER_READ_WRITE,
    PGPASSWORD: stack.postgresPassword,
    PGDATABASE: stack.postgresDatabase,
  } as unknown as NodeJS.ProcessEnv
}

type RunningTool = { process: ChildProcess; done: Promise<void> }

/** Starts a tool. `done` rejects with what the tool printed if it fails. */
export function startPgTool(
  tool: PgTool,
  args: string[],
  options: ToolOptions = {}
): RunningTool {
  assertSelfHosted()

  const child = spawn(tool, args, {
    env: getToolEnv(options),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stderr.on('data', (data: Buffer) => {
    stderr = (stderr + data.toString('utf8')).slice(-MAX_STDERR_LENGTH)
  })

  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'ENOENT'
          ? new PgToolError(`${tool} is not installed in this Studio image. Update Socket Studio.`)
          : error
      )
    })
    child.on('close', (code) => {
      if (code === 0) return resolve()
      reject(new PgToolError(stderr.trim() || `${tool} stopped with exit code ${code}`))
    })
  })
  // Callers await `done` after piping. Until then a failure is not "unhandled".
  done.catch(() => {})

  return { process: child, done }
}

/** `--schema` takes a pattern. Quoting it makes it match one exact name. */
export function toSchemaPattern(schema: string): string {
  return `"${schema.replace(/"/g, '""')}"`
}

/**
 * Pipes the output of a tool somewhere, and fails if either side fails. The
 * destination is ended only once the tool succeeded, so a dump that dies half way
 * never looks complete.
 */
export async function pipeTool(tool: RunningTool, destination: Writable) {
  tool.process.stdin?.end()
  const results = await Promise.allSettled([
    pipeline(tool.process.stdout as Readable, destination, { end: false }),
    tool.done,
  ])
  // The tool's own message explains more than the broken pipe it leaves behind
  const failure = results.reverse().find((result) => result.status === 'rejected')
  if (failure) throw (failure as PromiseRejectedResult).reason

  destination.end()
  await finished(destination)
}

/**
 * Restores a plain SQL stream into this project's database.
 *
 * It is one transaction that stops at the first error, so a failed restore
 * changes nothing. psql runs in restricted mode, which refuses backslash
 * commands such as `\!`: an uploaded file can run SQL but not shell commands.
 *
 * A dump of a whole database sets things that only a superuser may set, so one that the
 * server's own admin uploads runs as Socket itself. What it makes belongs to the owner of the
 * project afterwards. Everything else has to pass `asOwner`.
 */
export async function restoreSql(
  source: Readable,
  sourceDone: Promise<void> = Promise.resolve(),
  { connectionString, asOwner = false }: ToolOptions = {}
) {
  const psql = startPgTool(
    'psql',
    [
      '--no-psqlrc',
      '--quiet',
      '--single-transaction',
      '--set=ON_ERROR_STOP=1',
      '--output=/dev/null',
      `--command=\\restrict ${crypto.randomBytes(16).toString('hex')}`,
      '--file=-',
    ],
    { connectionString, asOwner }
  )
  psql.process.stdout?.resume()

  const stdin = psql.process.stdin as Writable
  let sourceError: unknown

  // psql commits when its input ends, so its input may only end after the source
  // succeeded. A source that dies half way must not leave half the data behind.
  const feed = (async () => {
    await pipeline(source, new SqlRestoreFilter(asOwner), stdin, { end: false })
    await sourceDone.catch((error) => {
      sourceError = error
      throw error
    })
    stdin.end()
  })().catch((error) => {
    psql.process.kill()
    throw error
  })

  const results = await Promise.allSettled([psql.done, feed])
  if (sourceError) throw sourceError
  // psql comes first: its SQL error explains the broken pipe that `feed` reports
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw (failure as PromiseRejectedResult).reason
  // The data is there. What cannot change hands now does so in the background.
  if (!asOwner && !connectionString) {
    await handOverNow().catch((error) => console.error('Could not hand over the new tables yet:', error))
  }
}

/** Restores an uploaded file: plain SQL, gzipped SQL, or a `pg_dump -Fc` archive. */
export async function restoreFile(path: string) {
  const handle = await open(path, 'r')
  const header = Buffer.alloc(5)
  await handle.read(header, 0, 5, 0)
  await handle.close()

  if (header.toString('latin1') === 'PGDMP') {
    const pgRestore = startPgTool('pg_restore', ['--no-owner', '--file=-', path])
    pgRestore.process.stdin?.end()
    return restoreSql(pgRestore.process.stdout as Readable, pgRestore.done)
  }

  const file = createReadStream(path)
  if (header[0] === 0x1f && header[1] === 0x8b) {
    const gunzip = createGunzip()
    const unzipped = pipeline(file, gunzip)
    unzipped.catch(() => {})
    return restoreSql(gunzip, unzipped)
  }
  return restoreSql(file)
}

/**
 * Runs a SQL script against this project's database as one transaction that stops at
 * the first error. With `dryRun` the transaction is rolled back at the end, so the
 * script is checked against the real database and changes nothing. It runs as the owner of the project.
 */
export async function runSqlScript(sql: string, { dryRun = false }: { dryRun?: boolean } = {}) {
  await prepareProjectRole()
  if (!dryRun) {
    return restoreSql(Readable.from([Buffer.from(sql, 'utf8')]), undefined, { asOwner: true })
  }

  const psql = startPgTool('psql', [
    '--no-psqlrc',
    '--quiet',
    '--set=ON_ERROR_STOP=1',
    '--output=/dev/null',
    `--command=\\restrict ${crypto.randomBytes(16).toString('hex')}`,
    '--file=-',
  ], { asOwner: true })
  psql.process.stdout?.resume()
  const stdin = psql.process.stdin as Writable
  // psql sends the script as it reads it, so nothing of it is ever committed:
  // an error ends the session inside the transaction, and the end rolls it back.
  const feed = pipeline(
    Readable.from([
      Buffer.from('BEGIN;\n'),
      Buffer.from(sql, 'utf8'),
      Buffer.from('\n;\nROLLBACK;\n'),
    ]),
    new SqlRestoreFilter(),
    stdin
  )
  const results = await Promise.allSettled([psql.done, feed])
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw (failure as PromiseRejectedResult).reason
}
