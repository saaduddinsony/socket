import { Transform, type TransformCallback } from 'node:stream'

const NEWLINE = 0x0a
const COPY_START = /^COPY .+ FROM stdin;\r?$/
const COPY_END = /^\\\.\r?$/
const RESTRICT = /^\\(un)?restrict [A-Za-z0-9]+\r?$/
const TRANSACTION_TIMEOUT = /^SET transaction_timeout = [^;]+;\r?$/
const CREATE_SCHEMA = /^CREATE SCHEMA (?!IF NOT EXISTS)([^ ;]+);(\r?)$/
const SOCKET_DEFAULTS = /^ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin .*;$/

/**
 * Rewrites the few lines of a plain `pg_dump` that stop it from being restored
 * into a running Socket database, and leaves every other byte alone:
 *
 * - `\restrict` / `\unrestrict`: the restore runs in psql's restricted mode
 *   already (see `restoreSql`), where a second `\restrict` is an error.
 * - `SET transaction_timeout`: written by pg_dump 17+, unknown to Postgres 15.
 * - `CREATE SCHEMA x`: the schema (`public`, usually) already exists here.
 * - With `asOwner`, `ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin`: the owner of a project
 *   may not change those of Socket itself, and the new database has its own.
 *
 * Rows between `COPY ... FROM stdin;` and `\.` are data and are never touched.
 */
export class SqlRestoreFilter extends Transform {
  private pending: Buffer = Buffer.alloc(0)
  private insideCopy = false

  constructor(private readonly asOwner = false) {
    super()
  }

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    const buffer = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk
    const output: Buffer[] = []

    let start = 0
    let end = buffer.indexOf(NEWLINE, start)
    while (end !== -1) {
      output.push(this.rewriteLine(buffer.subarray(start, end)), Buffer.from('\n'))
      start = end + 1
      end = buffer.indexOf(NEWLINE, start)
    }
    this.pending = Buffer.from(buffer.subarray(start))

    callback(null, Buffer.concat(output))
  }

  _flush(callback: TransformCallback) {
    callback(null, this.pending.length > 0 ? this.rewriteLine(this.pending) : undefined)
  }

  private rewriteLine(line: Buffer): Buffer {
    // latin1 maps every byte to one character, so this never mangles the line
    const text = line.toString('latin1')

    if (this.insideCopy) {
      if (COPY_END.test(text)) this.insideCopy = false
      return line
    }
    if (COPY_START.test(text)) {
      this.insideCopy = true
      return line
    }
    if (RESTRICT.test(text) || TRANSACTION_TIMEOUT.test(text)) return Buffer.alloc(0)
    if (this.asOwner && SOCKET_DEFAULTS.test(text)) return Buffer.alloc(0)

    const createSchema = CREATE_SCHEMA.exec(text)
    if (createSchema) {
      return Buffer.from(
        `CREATE SCHEMA IF NOT EXISTS ${createSchema[1]};${createSchema[2]}`,
        'latin1'
      )
    }
    return line
  }
}
