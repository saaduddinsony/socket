// The key this server protects its own records with.
//
// Socket's records (projects and their keys, access tokens, connected apps) are tables in the
// default project's database. Secrets among them are stored sealed, and rows that say what a
// token or an app may do carry a signature. The key for both is random and is kept in a file
// next to the backups, a folder only Studio and the backup worker use. A database backup holds
// a copy of the key that only this server's .env opens (PG_META_CRYPTO_KEY), so a backup and
// the .env are enough to read everything again, and so is a backup of the folder.
//
// On another server without either, set SOCKET_ENCRYPTION_KEY to the PG_META_CRYPTO_KEY of
// the server that made the backup.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { runWithDefaultStack } from './project-stack'
import { executeQuery } from './query'

type ServerKey = { id: string; key: string }
type KeyFile = {
  version: 1
  /** The first one is used for everything new. The others came with restored backups. */
  keys: ServerKey[]
  /** The database whose records are all sealed and signed, see `databaseMark` */
  protected?: string | null
  /** Up to which version of the list of protected records, see `RECORDS_LEVEL` */
  level?: number
}

/**
 * Raised when records that older versions stored readable or unsigned are protected as well:
 * 1 is 0.12.1, 2 adds the people of the dashboard and the organization of each project, 3 looks
 * once more after the server's own login where a backup was restored.
 */
export const RECORDS_LEVEL = 3

/** Where the copy of the key in the database is. Every module with records of its own runs this. */
export const SERVER_KEYS_TABLE = `
  -- One at a time: several requests can be the first after a start
  SELECT pg_advisory_xact_lock(hashtext('_socket_metadata'));
  CREATE SCHEMA IF NOT EXISTS _socket_metadata;
  CREATE TABLE IF NOT EXISTS _socket_metadata.server_keys (
    id TEXT PRIMARY KEY,
    sealed_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  REVOKE ALL ON _socket_metadata.server_keys FROM anon, authenticated;
`

const FILE = 'server-keys.json'
/** Written by restore-backup.sh, which puts a database in place without Studio knowing */
const REPLACED = 'database-replaced'
/** Fingerprints of signatures that no longer count, see `retireRecords` */
const RETIRED = 'retired-records.json'
const SEALED = 'sealed:v2:'

// Read when used, so that tests can set them
const env: NodeJS.ProcessEnv = process.env

const shared = globalThis as unknown as {
  __socketServerKeys?: { folder: string; file: KeyFile }
  __socketServerKeysReady?: { mark: string; done: Promise<void> }
  __socketDatabaseMark?: { mark: string; at: number }
  __socketRetired?: { folder: string; list: Set<string> }
}

const folder = () => env.SOCKET_BACKUP_DIR || undefined

const hash = (text: string) => crypto.createHash('sha256').update(text).digest()

/** Keys that open the copy in the database. The first one also seals it. */
function envKeys(): Buffer[] {
  const publicSamples = ['SAMPLE_KEY', 'your-encryption-key-32-chars-min']
  // Values the database itself knows protect nothing
  const known = [env.AUTH_JWT_SECRET, env.POSTGRES_PASSWORD, ...publicSamples]
  return [env.PG_META_CRYPTO_KEY, env.SOCKET_ENCRYPTION_KEY]
    .filter((value): value is string => !!value && value.length >= 16 && !known.includes(value))
    .map((value) => hash(`socket-server-key:${value}`))
}

function encrypt(key: Buffer, text: string, purpose: string) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(purpose))
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
}

function decrypt(key: Buffer, sealed: string, purpose: string): string | undefined {
  try {
    const raw = Buffer.from(sealed, 'base64url')
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    decipher.setAAD(Buffer.from(purpose))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}

const isServerKey = (value: any): value is ServerKey =>
  typeof value?.id === 'string' &&
  /^[0-9a-f]{12}$/.test(value.id) &&
  typeof value?.key === 'string' &&
  Buffer.from(value.key, 'base64url').length === 32

const keyId = (key: string) => hash(`socket-server-key-id:${key}`).toString('hex').slice(0, 12)

function newKey(): ServerKey {
  const key = crypto.randomBytes(32).toString('base64url')
  return { id: keyId(key), key }
}

function readKeyFile(dir: string): KeyFile | undefined {
  let text: string
  try {
    text = fs.readFileSync(path.join(dir, FILE), 'utf8')
  } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined
    // Never start over with a new key because the old one could not be read this once
    throw error
  }
  const file = JSON.parse(text) as KeyFile
  if (!Array.isArray(file?.keys) || !file.keys.length || !file.keys.every(isServerKey)) {
    throw new Error(`${path.join(dir, FILE)} is damaged. Restore it from a copy, or remove it.`)
  }
  return file
}

function writeKeyFile(dir: string, file: KeyFile) {
  const draft = path.join(dir, `${FILE}.${process.pid}.tmp`)
  fs.writeFileSync(draft, JSON.stringify(file), { mode: 0o600 })
  fs.renameSync(draft, path.join(dir, FILE))
  shared.__socketServerKeys = { folder: dir, file }
}

function keyFile(): KeyFile | undefined {
  const dir = folder()
  if (!dir) return undefined
  if (shared.__socketServerKeys?.folder !== dir) {
    const file = readKeyFile(dir)
    if (!file) return undefined
    shared.__socketServerKeys = { folder: dir, file }
  }
  return shared.__socketServerKeys!.file
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const markOf = (restore: string, byHand: string) => `restore: ${restore}, by hand: ${byHand}`

/** Whether the database with this mark came out of a backup */
export const isRestoredDatabase = (mark: string) => mark !== markOf('none', 'none')

/**
 * Says which restore the current database comes from. Studio keeps running through a restore,
 * so whatever it prepared in the database (tables, keys) is prepared again when this changes.
 */
export function databaseMark(): string {
  const known = shared.__socketDatabaseMark
  if (known && Date.now() - known.at < 5_000) return known.mark
  const dir = folder()
  const restore = dir ? readJson(path.join(dir, 'restore.json')) : null
  let replaced = ''
  try {
    replaced = dir ? String(fs.statSync(path.join(dir, REPLACED)).mtimeMs) : ''
  } catch {
    // restore-backup.sh was never used
  }
  const at = restore?.state === 'undone' ? `undone ${restore.undoneAt}` : (restore?.at ?? 'none')
  const mark = markOf(at, replaced || 'none')
  shared.__socketDatabaseMark = { mark, at: Date.now() }
  return mark
}

/**
 * Whether every record of the current database is known to be sealed and signed. From then on
 * one that is not was put there by someone else, and is not believed. Before that, which is
 * during the update that brings this and after a restore of an older backup, it is accepted.
 */
export function recordsAreProtected(level = 1): boolean {
  const file = keyFile()
  return !!file && file.protected === databaseMark() && (file.level ?? 1) >= level
}

export function currentDatabaseMark() {
  shared.__socketDatabaseMark = undefined
  return databaseMark()
}

export function markRecordsProtected(mark: string) {
  const dir = folder()
  const file = keyFile()
  if (dir && file) writeKeyFile(dir, { ...file, protected: mark, level: RECORDS_LEVEL })
}

/** Whether a restore is so fresh that Socket has not looked through its own records yet */
export const recordsAreBeingProtected = () => hasServerKey() && !recordsAreProtected(RECORDS_LEVEL)

/** Whether this server has a place for its own key. Without one, nothing here is in use. */
export const hasServerKey = () => !!keyFile()

const metadataQuery = <T>(options: { query: string; parameters?: unknown[] }) =>
  runWithDefaultStack(() => executeQuery<T>(options))

/** Finds this server's key, or makes one. Has to be done before a record is read or written. */
export function ensureServerKeys(): Promise<void> {
  const mark = databaseMark()
  if (shared.__socketServerKeysReady?.mark !== mark) {
    const done = prepareServerKeys().catch((error) => {
      shared.__socketServerKeysReady = undefined
      throw error
    })
    shared.__socketServerKeysReady = { mark, done }
  }
  return shared.__socketServerKeysReady!.done
}

async function prepareServerKeys() {
  const dir = folder()
  if (!dir || !fs.existsSync(dir)) return

  const { data, error } = await metadataQuery<{ id: string; sealed_key: string }>({
    query: `SELECT id, sealed_key FROM _socket_metadata.server_keys`,
  })
  if (error) throw error

  const known = readKeyFile(dir)
  const keys = [...(known?.keys ?? [])]
  const add = (key: string | undefined) => {
    if (!key || Buffer.from(key, 'base64url').length !== 32) return
    const id = keyId(key)
    if (!keys.some((item) => item.id === id)) keys.push({ id, key })
  }
  for (const row of data ?? []) {
    for (const envKey of envKeys()) add(decrypt(envKey, row.sealed_key, `server-key:${row.id}`))
  }
  // A backup of another server that came from the off-server storage brings its keys along
  const restored = readJson(path.join(dir, 'restore.json'))?.otherServer?.serverKeys
  if (Array.isArray(restored)) restored.filter(isServerKey).forEach((item) => add(item.key))
  if (!keys.length) keys.push(newKey())

  if (keys.length !== known?.keys.length) {
    writeKeyFile(dir, { ...known, version: 1, protected: known?.protected ?? null, keys })
  } else {
    shared.__socketServerKeys = { folder: dir, file: known! }
  }

  const [sealWith] = envKeys()
  if (!sealWith) return
  for (const { id, key } of keys) {
    const copy = (data ?? []).find((row) => row.id === id)
    if (copy && decrypt(sealWith, copy.sealed_key, `server-key:${id}`) === key) continue
    const { error: writeError } = await metadataQuery({
      query: `
        INSERT INTO _socket_metadata.server_keys (id, sealed_key) VALUES ($1, $2)
        ON CONFLICT (id) DO UPDATE SET sealed_key = EXCLUDED.sealed_key
      `,
      parameters: [id, encrypt(sealWith, key, `server-key:${id}`)],
    })
    if (writeError) throw writeError
  }
}

const deriveKey = (key: ServerKey, use: 'seal' | 'sign') =>
  crypto.createHmac('sha256', Buffer.from(key.key, 'base64url')).update(use).digest()

/**
 * A key for something else than records, made from this server's own one. Undefined on a server
 * that has no place for it.
 */
export function keyFor(use: string): Buffer | undefined {
  const key = keyFile()?.keys[0]
  return (
    key &&
    crypto.createHmac('sha256', Buffer.from(key.key, 'base64url')).update(`for:${use}`).digest()
  )
}

export const isSealedRecord = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(SEALED)

/**
 * Seals a secret. `purpose` says what it is for and whose it is; it opens only with the same
 * purpose, so a sealed value that is moved to another row is worth nothing there.
 * Undefined on a server that has no place for its key.
 */
export function sealRecord(text: string, purpose: string): string | undefined {
  const key = keyFile()?.keys[0]
  if (!key) return undefined
  return `${SEALED}${key.id}:${encrypt(deriveKey(key, 'seal'), text, purpose)}`
}

export function openRecord(sealed: string, purpose: string): string | undefined {
  const [id, body] = sealed.slice(SEALED.length).split(':')
  const key = keyFile()?.keys.find((item) => item.id === id)
  return key && body ? decrypt(deriveKey(key, 'seal'), body, purpose) : undefined
}

/** A column that held its secret readable before: what is stored, for a new value. */
export const storeSecret = (text: string, purpose: string) => sealRecord(text, purpose) ?? text

/** The secret in such a column, or undefined when it cannot be opened or must not be believed. */
export function readSecret(value: string, purpose: string): string | undefined {
  if (isSealedRecord(value)) return openRecord(value, purpose)
  return recordsAreProtected() ? undefined : value
}

const mac = (key: ServerKey, purpose: string, fields: unknown[]) =>
  crypto
    .createHmac('sha256', deriveKey(key, 'sign'))
    .update(JSON.stringify([purpose, ...fields]))
    .digest('base64url')

/** The signature of a row: of the columns that decide what it allows. */
export function signRecord(purpose: string, fields: unknown[]): string | null {
  const key = keyFile()?.keys[0]
  return key ? `v1:${key.id}:${mac(key, purpose, fields)}` : null
}

export function recordIsGenuine(
  signature: string | null | undefined,
  purpose: string,
  fields: unknown[]
): boolean {
  if (!signature) return !recordsAreProtected()
  const [version, id, given] = signature.split(':')
  const key = keyFile()?.keys.find((item) => item.id === id)
  if (version !== 'v1' || !key || !given) return false
  const expected = Buffer.from(mac(key, purpose, fields))
  const actual = Buffer.from(given)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

function retired(): Set<string> {
  const dir = folder()
  if (!dir) return new Set()
  if (shared.__socketRetired?.folder !== dir) {
    let list: unknown = []
    try {
      list = JSON.parse(fs.readFileSync(path.join(dir, RETIRED), 'utf8'))
    } catch (error: any) {
      // Without the list, ended rights would count again, so anything but "none yet" is an error
      if (error?.code !== 'ENOENT') throw error
    }
    shared.__socketRetired = { folder: dir, list: new Set(list as string[]) }
  }
  return shared.__socketRetired!.list
}

const fingerprint = (value: string) => hash(value).toString('base64url').slice(0, 27)

/**
 * Remembers that these signatures or tokens no longer count. A signature only shows that a row
 * was once written here. Someone who kept a copy of a row could put it back after a person was
 * removed or a role was taken away; this list, which is not in the database, prevents that.
 */
export function retireRecords(values: (string | null | undefined)[]): void {
  const dir = folder()
  const list = retired()
  const added = values.filter((value): value is string => !!value).map(fingerprint)
  if (!dir || !hasServerKey() || added.every((value) => list.has(value))) return
  added.forEach((value) => list.add(value))
  const draft = path.join(dir, `${RETIRED}.${process.pid}.tmp`)
  fs.writeFileSync(draft, JSON.stringify([...list]), { mode: 0o600 })
  fs.renameSync(draft, path.join(dir, RETIRED))
}

export const isRetiredRecord = (value: string) => retired().has(fingerprint(value))

/**
 * Like `signRecord`, for rows that can lose their meaning again: every signature is different,
 * so that ending one does not end a later one with the same content.
 */
export function signChangingRecord(purpose: string, fields: unknown[]): string | null {
  const nonce = crypto.randomBytes(9).toString('base64url')
  const signature = signRecord(purpose, [...fields, nonce])
  return signature && `${nonce}~${signature}`
}

export function changingRecordIsGenuine(
  signature: string | null | undefined,
  purpose: string,
  fields: unknown[],
  { evenIfRetired = false } = {}
): boolean {
  if (!signature) return !recordsAreProtected(2)
  const [nonce, rest] = signature.split('~')
  if (!nonce || !rest || (!evenIfRetired && isRetiredRecord(signature))) return false
  return recordIsGenuine(rest, purpose, [...fields, nonce])
}

/** Whether a row was signed with a key that this server does not have, or no longer has */
export function isSignedWithUnknownKey(signature: string): boolean {
  const [version, id] = (signature.split('~')[1] ?? '').split(':')
  return version === 'v1' && !!id && !keyFile()?.keys.some((item) => item.id === id)
}

/** A time as it goes into a signature: the database and JavaScript write it differently. */
export const timeField = (value: string | Date | null | undefined) =>
  value ? new Date(value).toISOString() : null

/** A JSON value with its keys in a fixed order, which the database does not keep. */
export function jsonField(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonField)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, jsonField(item)])
    )
  }
  return value
}

export function forgetServerKeysForTests() {
  delete shared.__socketServerKeys
  delete shared.__socketServerKeysReady
  delete shared.__socketDatabaseMark
  delete shared.__socketRetired
}
