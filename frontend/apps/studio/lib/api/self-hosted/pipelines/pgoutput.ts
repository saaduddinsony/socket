// Reads the messages of Postgres' built-in change stream (the `pgoutput` plugin,
// protocol version 1): https://www.postgresql.org/docs/15/protocol-logicalrep-message-formats.html

/** One column as text, null for NULL, undefined for "too large and not changed, so not sent" */
export type TupleValue = string | null | undefined
export type Tuple = TupleValue[]

export type RelationMessage = {
  type: 'relation'
  oid: number
  schema: string
  name: string
  replicaIdentity: string
  columns: { name: string; typeOid: number; typeModifier: number; isKey: boolean }[]
}

export type PgOutputMessage =
  | { type: 'begin'; finalLsn: bigint; committedAt: Date; xid: number }
  | { type: 'commit'; commitLsn: bigint; endLsn: bigint; committedAt: Date }
  | RelationMessage
  | { type: 'insert'; oid: number; row: Tuple }
  | { type: 'update'; oid: number; row: Tuple; oldKey?: Tuple; oldRow?: Tuple }
  | { type: 'delete'; oid: number; key?: Tuple; oldRow?: Tuple }
  | { type: 'truncate'; oids: number[] }
  | { type: 'other' }

/** Postgres counts microseconds from 2000-01-01 */
const POSTGRES_EPOCH_MS = Date.UTC(2000, 0, 1)

class Reader {
  offset = 0
  constructor(private buffer: Buffer) {}

  byte() {
    return this.buffer.readUInt8(this.offset++)
  }
  char() {
    return String.fromCharCode(this.byte())
  }
  int16() {
    const value = this.buffer.readInt16BE(this.offset)
    this.offset += 2
    return value
  }
  int32() {
    const value = this.buffer.readInt32BE(this.offset)
    this.offset += 4
    return value
  }
  /** Object ids do not have a sign */
  oid() {
    return this.int32() >>> 0
  }
  uint64() {
    const value = this.buffer.readBigUInt64BE(this.offset)
    this.offset += 8
    return value
  }
  time() {
    const micros = this.buffer.readBigInt64BE(this.offset)
    this.offset += 8
    return new Date(POSTGRES_EPOCH_MS + Number(micros / BigInt(1000)))
  }
  text() {
    const end = this.buffer.indexOf(0, this.offset)
    if (end === -1) throw new Error('A name in the change stream has no end')
    const value = this.buffer.toString('utf8', this.offset, end)
    this.offset = end + 1
    return value
  }
  tuple(): Tuple {
    const count = this.int16()
    const values: Tuple = []
    for (let i = 0; i < count; i++) {
      const kind = this.char()
      if (kind === 'n') values.push(null)
      else if (kind === 'u') values.push(undefined)
      else if (kind === 't') {
        const length = this.int32()
        values.push(this.buffer.toString('utf8', this.offset, this.offset + length))
        this.offset += length
      } else throw new Error(`Unknown kind of value in the change stream: ${kind}`)
    }
    return values
  }
}

export function parsePgOutput(buffer: Buffer): PgOutputMessage {
  const reader = new Reader(buffer)
  const kind = reader.char()
  switch (kind) {
    case 'B':
      return {
        type: 'begin',
        finalLsn: reader.uint64(),
        committedAt: reader.time(),
        xid: reader.oid(),
      }
    case 'C':
      reader.byte()
      return {
        type: 'commit',
        commitLsn: reader.uint64(),
        endLsn: reader.uint64(),
        committedAt: reader.time(),
      }
    case 'R': {
      const oid = reader.oid()
      const schema = reader.text() || 'pg_catalog'
      const name = reader.text()
      const replicaIdentity = reader.char()
      const count = reader.int16()
      const columns: RelationMessage['columns'] = []
      for (let i = 0; i < count; i++) {
        const flags = reader.byte()
        columns.push({
          name: reader.text(),
          typeOid: reader.oid(),
          typeModifier: reader.int32(),
          isKey: (flags & 1) === 1,
        })
      }
      return { type: 'relation', oid, schema, name, replicaIdentity, columns }
    }
    case 'I': {
      const oid = reader.oid()
      expect(reader, 'N')
      return { type: 'insert', oid, row: reader.tuple() }
    }
    case 'U': {
      const oid = reader.oid()
      let part = reader.char()
      let oldKey: Tuple | undefined
      let oldRow: Tuple | undefined
      if (part === 'K') oldKey = reader.tuple()
      if (part === 'O') oldRow = reader.tuple()
      if (part !== 'N') part = reader.char()
      if (part !== 'N') throw new Error('An update in the change stream has no new row')
      return { type: 'update', oid, row: reader.tuple(), oldKey, oldRow }
    }
    case 'D': {
      const oid = reader.oid()
      const part = reader.char()
      const tuple = reader.tuple()
      return part === 'K'
        ? { type: 'delete', oid, key: tuple }
        : { type: 'delete', oid, oldRow: tuple }
    }
    case 'T': {
      const count = reader.int32()
      reader.byte()
      return { type: 'truncate', oids: Array.from({ length: count }, () => reader.oid()) }
    }
    default:
      // Origin, type and logical messages carry nothing a destination needs
      return { type: 'other' }
  }
}

function expect(reader: Reader, wanted: string) {
  const found = reader.char()
  if (found !== wanted) throw new Error(`Expected ${wanted} in the change stream, found ${found}`)
}

/** "16/B374D848" as a number, and back */
export function parseLsn(text: string): bigint {
  const match = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i.exec(text)
  if (!match) throw new Error(`Not a position in the change stream: ${text}`)
  return (BigInt(`0x${match[1]}`) << BigInt(32)) | BigInt(`0x${match[2]}`)
}

export const formatLsn = (lsn: bigint) =>
  `${(lsn >> BigInt(32)).toString(16).toUpperCase()}/${(lsn & BigInt(0xffffffff)).toString(16).toUpperCase()}`
