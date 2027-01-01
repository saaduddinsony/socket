import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, type Writable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

import { POSTGRES_HOST, POSTGRES_USER_OWNER, POSTGRES_USER_READ_WRITE } from './constants'
import { SqlRestoreFilter } from './sql-restore-filter'
import { readCode, type ScanState } from './dump-scan'
import { snapshotDefaultRights, DEFAULT_RIGHTS_OFF, restoreDefaultRights } from './default-rights'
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
  /**
   * Suspend the loader's default privileges while a pg_dump loads, so a new object carries only the
   * grants the dump states and an object the source closed to anon or authenticated stays closed.
   * Only a dump-loading caller sets this; plain owner SQL (runSqlScript, a migration) leaves it off
   * so new objects get the usual API rights. The mode decides what the database's default privileges
   * are once the load is done:
   *  - 'keep-target': put back the privileges the target had before, so an import into an existing
   *    project keeps that project's own policy for objects made later.
   *  - 'source-wins': leave the dump's own default-privilege statements as the last word, so a branch
   *    ends with exactly the parent's policy (if the parent switched the default access off, so does
   *    the branch).
   */
  scopeDefaultRights?: 'keep-target' | 'source-wins' | false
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
  { connectionString, asOwner = false, scopeDefaultRights = false }: ToolOptions = {}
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
    // Suspend the loader's default privileges before the dump, so a new object carries only the
    // grants the dump states; put them back after. Both run in psql's single transaction, and the
    // temp table the snapshot uses is dropped on commit. Written straight to stdin, ahead of and
    // after the filtered source, so they bypass the restore filter (they are Socket's own SQL).
    if (scopeDefaultRights) {
      stdin.write(`${snapshotDefaultRights()}\n${DEFAULT_RIGHTS_OFF}\n`)
    }
    // In 'keep-target' the dump's own ALTER DEFAULT PRIVILEGES are dropped: the target keeps its own
    // default privileges (restored below), so the dump must not change the loading role's. In
    // 'source-wins' they are kept, so the source's policy governs.
    const dropDumpDefaults = scopeDefaultRights === 'keep-target'
    await pipeline(source, new SqlRestoreFilter(asOwner, dropDumpDefaults), stdin, { end: false })
    await sourceDone.catch((error) => {
      sourceError = error
      throw error
    })
    // 'keep-target' puts the target's own default privileges back; 'source-wins' leaves the dump's
    // default-privilege statements as they stand, so the source's (the parent's) policy is the last word.
    if (scopeDefaultRights === 'keep-target') {
      stdin.write(`\n${restoreDefaultRights()}\n`)
    }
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

// A role whose grant in a dump marks a source that states who may use its objects through the API:
// anon and authenticated are the API's roles, service_role is named even by a source that closed
// everything else to them. A GRANT or REVOKE of any of these is the signal that the load should be
// scoped so the dump's own grants govern. The match is only made on a statement, never on text
// inside a function body or a COPY data row.
const API_ROLE = /\b(anon|authenticated|service_role)\b/
const API_STATEMENT = /^\s*(GRANT|REVOKE)\b|^\s*ALTER\s+DEFAULT\s+PRIVILEGES\b/i
// A pg_dump names itself in a comment, but `supabase db dump` strips the comments, so also recognise
// the run of SET and set_config statements every pg_dump opens with.
const DUMP_HEADER =
  /(--\s*PostgreSQL database dump|--\s*Dumped by pg_dump|^SET\s+(statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|row_security)\b|^SELECT\s+pg_catalog\.set_config\('search_path')/im


/**
 * True when a SQL stream is a pg_dump that states grants for the API roles. That marks a source,
 * such as a Supabase or Socket database, that expresses who may use its objects; only then is the
 * load scoped. A hand-written script (no pg_dump header), a plain-PostgreSQL dump that never grants
 * those roles, and a dump made with no privilege statements are all left alone, so their objects get
 * the usual API rights and the load never ends with a database the API cannot read.
 *
 * The scan ignores anything that is not a top-level statement: a COPY data block (from
 * `COPY ... FROM stdin;` to its `\.`), a dollar-quoted function body, a single-quoted string and a
 * `--` comment can all contain the words "grant ... to anon", and none is a grant. Statements are read
 * from the code that `readCode` leaves after stripping those, each whole up to its `;`. `requireHeader`
 * is set for an uploaded file, where a pg_dump names itself in its first bytes; it is off for pg_restore
 * output, which is a dump by construction. If the stream ends while a body, string or COPY block is
 * still open the scan could not be trusted to have seen every grant, so it scopes (the safe choice).
 */
async function dumpScopesApiRoles(makeStream: () => Readable, requireHeader: boolean): Promise<boolean> {
  let sawHeader = !requireHeader
  let head = ''
  let scanned = 0
  let inCopy = false
  let st: ScanState = { body: null, inString: false }
  let statement = '' // top-level code gathered up to the next ';'
  let endedOpen = false

  const stream = makeStream()
  let verdict = false
  try {
    let buffer = ''
    const lines = function* () {
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        yield line
      }
    }
    // 'scope' once an API-role grant is seen in a real dump; 'stop' to give up (not a dump); else 'go'.
    const handle = (line: string): 'scope' | 'stop' | 'go' => {
      if (!sawHeader) {
        scanned += line.length + 1
        if (head.length < 8192) head += line + '\n'
        if (DUMP_HEADER.test(head)) sawHeader = true
        else if (scanned > 8192) return 'stop' // a real pg_dump names itself in the first bytes
      }
      if (inCopy) {
        if (line.trimEnd() === '\\.') inCopy = false
        return 'go'
      }
      if (st.body === null && st.inString === false && /^\s*COPY\b.*\bFROM stdin;/i.test(line)) {
        inCopy = true
        return 'go'
      }
      const r = readCode(line, st)
      st = r.st
      statement += r.code + ' '
      // Split off whole statements on their ';' and test each one; a grant counts only in a real dump.
      let semi: number
      while ((semi = statement.indexOf(';')) !== -1) {
        const one = statement.slice(0, semi)
        statement = statement.slice(semi + 1)
        if (sawHeader && API_STATEMENT.test(one) && API_ROLE.test(one)) return 'scope'
      }
      return 'go'
    }
    outer: for await (const chunk of stream) {
      buffer += chunk.toString('latin1')
      for (const line of lines()) {
        const v = handle(line)
        if (v === 'scope') { verdict = true; break outer }
        if (v === 'stop') break outer
      }
    }
    if (!verdict && sawHeader) {
      if (buffer && handle(buffer) === 'scope') verdict = true
      // A last statement with no trailing ';' still counts.
      if (!verdict && API_STATEMENT.test(statement) && API_ROLE.test(statement)) verdict = true
      if (!verdict && (inCopy || st.body !== null || st.inString)) endedOpen = true
    }
  } catch {
    if (sawHeader) endedOpen = true // unreadable part way through a dump: scope, the safe choice
  } finally {
    stream.destroy()
  }
  return verdict || (sawHeader && endedOpen)
}

/** Restores an uploaded file: plain SQL, gzipped SQL, or a `pg_dump -Fc` archive. */
export async function restoreFile(path: string) {
  const handle = await open(path, 'r')
  const header = Buffer.alloc(5)
  await handle.read(header, 0, 5, 0)
  await handle.close()

  // An upload restores into an existing project, which keeps its own default-privilege policy.
  const mode = 'keep-target' as const

  if (header.toString('latin1') === 'PGDMP') {
    // A pg_dump -Fc archive carries its grants as table-of-contents entries. `pg_restore --list` names
    // them; a --list line is `dumpId; catalogOid oid DESC schema name owner`, and an ACL or DEFAULT ACL
    // in the description column is a grant the archive states. Keep only those entries, then have
    // pg_restore write out their SQL alone, and scope the load only when that SQL grants an API role.
    // An archive with only a grant to its own app role, or one made with --no-privileges, is not
    // scoped, so it stays API-readable. The whole listing is read (the table of contents is small),
    // and a failed --list stops the restore rather than loading unscoped.
    const toc = startPgTool('pg_restore', ['--list', path])
    toc.process.stdin?.end()
    let listing = ''
    toc.process.stdout?.on('data', (c: Buffer) => { listing += c.toString('latin1') })
    await toc.done
    const aclEntries = listing
      .split('\n')
      .filter((l) => /^\s*\d+;\s+\d+\s+\d+\s+(DEFAULT\s+)?ACL\b/.test(l))
    let scopeDefaultRights: 'keep-target' | false = false
    if (aclEntries.length > 0) {
      const listFile = join(tmpdir(), `socket-acl-${crypto.randomBytes(8).toString('hex')}.list`)
      await writeFile(listFile, aclEntries.join('\n') + '\n')
      try {
        const aclSql = startPgTool('pg_restore', ['-L', listFile, '--file=-', path])
        aclSql.process.stdin?.end()
        let sql = ''
        aclSql.process.stdout?.on('data', (c: Buffer) => { sql += c.toString('latin1') })
        await aclSql.done
        if (API_ROLE.test(sql)) scopeDefaultRights = mode
      } finally {
        await rm(listFile, { force: true })
      }
    }
    const pgRestore = startPgTool('pg_restore', ['--no-owner', '--file=-', path])
    pgRestore.process.stdin?.end()
    return restoreSql(pgRestore.process.stdout as Readable, pgRestore.done, { scopeDefaultRights })
  }

  const gz = header[0] === 0x1f && header[1] === 0x8b
  const readDecoded = (): Readable => {
    const file = createReadStream(path)
    if (!gz) return file
    const gunzip = createGunzip()
    const out = pipeline(file, gunzip)
    out.catch(() => {})
    return gunzip
  }
  const scopeDefaultRights = (await dumpScopesApiRoles(readDecoded, true)) ? mode : false

  const file = createReadStream(path)
  if (gz) {
    const gunzip = createGunzip()
    const unzipped = pipeline(file, gunzip)
    unzipped.catch(() => {})
    return restoreSql(gunzip, unzipped, { scopeDefaultRights })
  }
  return restoreSql(file, undefined, { scopeDefaultRights })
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
