// Moves Storage's files between this server and an S3 bucket.
//
// The project helper runs this file inside a container made from Storage's own image, with
// Storage's volume (see `moveStorageFiles` in server.mjs). It reads and writes files through
// the same code as Storage does, so names, types and cache settings arrive unchanged.
//
// Rules this file keeps:
// - It never deletes from the place it copies from. Only the pass "clear", which a person
//   asks for by itself, deletes files on this server, and only those that S3 holds too or
//   that no longer belong to a file in the database.
// - Storage is switched over in one step at the very end (`commit`), after every file the
//   database knows was found in the new place with the right size. Anything that goes wrong
//   before that leaves Storage where it was.
// - Only files that the database knows are copied, old versions included. What someone deleted
//   does not come back in the new place.
// - A pass can be repeated or stopped at any moment. What is already there is not copied again:
//   Storage gives every upload a name of its own and never writes to a finished file.
//
// Where Storage keeps its files is written in the volume `service-config`:
//   storage-place.env       in use, read by Storage on every start (no file: this server)
//   storage-place.next.env  what a move is heading for, written by Studio
//   storage-place.prev.env  what `commit` replaced, for `undo`

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Transform } from 'node:stream'

export const MARKER = 'socket-storage.json'
const CHECK_KEY = 'socket-check'
const COPIES_AT_ONCE = 6
const LARGEST_SINGLE_UPLOAD = 100 * 1024 * 1024

/** A problem a person can solve. The message is shown in Studio as it is. */
export class MoveError extends Error {}

/** Reads the files that service-config.ts writes: NAME='value', one per line. */
export function parseEnvFile(text) {
  const values = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)='(.*)'$/.exec(line)
    if (match) values[match[1]] = match[2].replaceAll(`'\\''`, `'`)
  }
  return values
}

async function readPlace(file) {
  try {
    const place = parseEnvFile(await fsp.readFile(file, 'utf8'))
    // The helper takes a place away by leaving an empty file
    return Object.keys(place).length ? place : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export const isOutside = (place) => place?.STORAGE_BACKEND === 's3'

/** Every file under a folder, as path relative to it => size. */
export async function listLocal(root) {
  const files = new Map()
  const visit = async (folder) => {
    let entries
    try {
      entries = await fsp.readdir(path.join(root, folder), { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const name = folder ? `${folder}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(name)
      else if (entry.isFile()) {
        // Gone since the folder was read: deleted by its owner
        const stat = await fsp.stat(path.join(root, name)).catch(() => null)
        if (stat) files.set(name, stat.size)
      }
    }
  }
  await visit('')
  return files
}

/** The object in S3 that a row of storage.objects stands for. */
export const keyOf = (tenant, row) =>
  `${tenant}/${row.bucket_id}/${row.name}${row.version ? `/${row.version}` : ''}`

/** Whether a stored file belongs to a row. Storage keeps notes on some uploads in `.info`. */
const belongs = (key, known) => known.has(key) || known.has(key.replace(/\.info$/, ''))

/**
 * What still has to be copied, of the files that belong to a row. A file of another size is
 * a copy that was cut off.
 */
export function missingIn(target, source, known) {
  const missing = []
  for (const [key, size] of source) {
    if (target.get(key) !== size && belongs(key, known)) missing.push([key, size])
  }
  return missing
}

/**
 * What may be removed from this server while Storage works with S3: files that S3 holds
 * with the same size, and files whose row is gone because someone deleted them since.
 */
export function clearable(local, remote, known) {
  const keys = []
  const kept = []
  for (const [key, size] of local) {
    if (remote.get(key) === size || !belongs(key, known)) keys.push(key)
    else kept.push(key)
  }
  return { keys, kept }
}

/** Says what went wrong with S3 in words a person can act on. */
export function explainS3(error) {
  const cause = error?.originalError ?? error
  const code = cause?.name && cause.name !== 'Error' ? cause.name : (cause?.code ?? '')
  const status = cause?.$metadata?.httpStatusCode
  const said = String(cause?.message ?? error?.message ?? error).slice(0, 300)
  if (/InvalidAccessKeyId/.test(code)) return 'The access key is not known to this S3 service.'
  if (/SignatureDoesNotMatch/.test(code)) return 'The secret key does not belong to the access key.'
  if (/NoSuchBucket|NotFound/.test(code)) return 'There is no bucket with this name.'
  if (/PermanentRedirect|AuthorizationHeaderMalformed/.test(code))
    return `The bucket is in another region or at another address. The service said: ${said}`
  if (/ENOTFOUND|EAI_AGAIN/.test(code + said)) return 'This address does not exist.'
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/.test(code + said))
    return 'Nothing answers at this address.'
  if (/Timeout|ETIMEDOUT/i.test(code + said)) return 'The S3 service did not answer in time.'
  if (/CERT|certificate|SSL|EPROTO/i.test(code + said))
    return `The secure connection failed. The service said: ${said}`
  if (/AccessDenied|Forbidden/.test(code) || status === 403)
    return 'This access key may not do that. It needs to list, read, write and delete in the bucket.'
  return `The S3 service answered with an error: ${said}`
}

async function eachAtOnce(items, count, run) {
  let next = 0
  const errors = []
  await Promise.all(
    Array.from({ length: Math.min(count, items.length) }, async () => {
      while (next < items.length && !errors.length) {
        try {
          await run(items[next++])
        } catch (error) {
          errors.push(error)
        }
      }
    })
  )
  if (errors.length) throw errors[0]
}

function hashing(hash) {
  return new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk)
      done(null, chunk)
    },
  })
}

async function md5Of(stream) {
  const hash = crypto.createHash('md5')
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

/** Both places, read and written the way Storage does it. */
export function openPlaces({ env, s3Env, require }) {
  const localBucket = env.STORAGE_S3_BUCKET || env.GLOBAL_S3_BUCKET
  const root = path.join(
    env.STORAGE_FILE_BACKEND_PATH || env.FILE_STORAGE_BACKEND_PATH,
    localBucket
  )
  // Storage's code reads its settings from the environment once, when it is loaded
  Object.assign(process.env, s3Env)
  const { createStorageBackend } = require('./dist/storage/backend/index.js')
  const { ListObjectsV2Command } = require('@aws-sdk/client-s3')
  const disk = createStorageBackend('file')
  const s3 = createStorageBackend('s3')
  const bucket = s3Env.STORAGE_S3_BUCKET

  const places = {
    pathStyle: s3Env.STORAGE_S3_FORCE_PATH_STYLE === 'true',
    tenant: env.TENANT_ID,
    root,
    storageRoot: path.dirname(root),
    listLocal: () => listLocal(root),
    async listRemote(prefix = `${env.TENANT_ID}/`) {
      const files = new Map()
      let token
      do {
        const page = await s3.client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token })
        )
        for (const item of page.Contents ?? []) files.set(item.Key, item.Size)
        token = page.IsTruncated ? page.NextContinuationToken : undefined
      } while (token)
      return files
    },
    async upload(key, size) {
      const { body, metadata } = await disk.getObject(localBucket, key, undefined)
      const hash = crypto.createHash('md5')
      const stream = body.pipe(hashing(hash))
      body.on('error', (error) => stream.destroy(error))
      const sent = await s3.uploadObject(
        bucket,
        key,
        undefined,
        stream,
        metadata.mimetype,
        metadata.cacheControl,
        undefined,
        // Without a length Storage's code sends the file in parts
        size > LARGEST_SINGLE_UPLOAD ? undefined : size,
        metadata.contentEncoding
      )
      const wanted = hash.digest('hex')
      const etag = String(sent.eTag || '').replaceAll('"', '')
      if (size > LARGEST_SINGLE_UPLOAD || etag === wanted) return
      // The service signs files in another way (encrypted buckets do): read it back once
      const back = await s3.getObject(bucket, key, undefined)
      if ((await md5Of(back.body)) !== wanted) {
        await s3.deleteObject(bucket, key, undefined)
        throw new MoveError('A file arrived changed at the S3 service. Nothing was switched over.')
      }
    },
    async download(key) {
      const { body, metadata } = await s3.getObject(bucket, key, undefined)
      await disk.uploadObject(
        localBucket,
        key,
        undefined,
        body,
        metadata.mimetype,
        metadata.cacheControl,
        undefined,
        metadata.contentLength,
        metadata.contentEncoding
      )
    },
    putText: (key, text) =>
      s3.uploadObject(
        bucket,
        key,
        undefined,
        Buffer.from(text),
        'application/json',
        'no-cache',
        undefined,
        Buffer.byteLength(text)
      ),
    async getText(key) {
      const { body } = await s3.getObject(bucket, key, undefined)
      const chunks = []
      for await (const chunk of body) chunks.push(chunk)
      return Buffer.concat(chunks).toString('utf8')
    },
    removeRemote: (key) => s3.deleteObject(bucket, key, undefined),
    stillThere: async (key, onDisk) =>
      onDisk ? fs.existsSync(path.join(root, key)) : (await places.listRemote(key)).has(key),
    async removeLocal(keys) {
      for (const key of keys) await disk.deleteObject(localBucket, key, undefined)
    },
  }
  return places
}

/** Every stored copy the database knows, old versions included, as keys. */
export async function knownKeys({ databaseUrl, tenant, require }) {
  const { Client } = require('pg')
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const keys = new Set()
    let last = '00000000-0000-0000-0000-000000000000'
    // to_jsonb: an older table has no column is_delete_marker
    for (;;) {
      const { rows } = await client.query(
        `select id, bucket_id, name, version,
                coalesce((to_jsonb(o) ->> 'is_delete_marker')::boolean, false) as marker
           from storage.objects o where id > $1 order by id limit 5000`,
        [last]
      )
      if (!rows.length) return keys
      for (const row of rows) if (!row.marker) keys.add(keyOf(tenant, row))
      last = rows.at(-1).id
    }
  } finally {
    await client.end()
  }
}

/**
 * After a restore the database from before is kept for some days, so that the restore can be
 * undone. The files it lists are wanted as well until then.
 */
export async function keptDatabases({ databaseUrl, require }) {
  const { Client } = require('pg')
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const { rows } = await client.query(
      `select datname from pg_database
        where datallowconn and starts_with(datname, left(current_database(), 30) || '_before_')`
    )
    return rows.map(({ datname }) => {
      const url = new URL(databaseUrl)
      url.pathname = `/${encodeURIComponent(datname)}`
      return url.href
    })
  } finally {
    await client.end()
  }
}

/**
 * Tries everything a move needs, with one small object, and looks whose bucket it is.
 * `takeOver`: the person says that the server that used the bucket is gone, and wants its
 * files. Nothing in the bucket is changed for that but the marker, by the copy.
 */
export async function checkBucket(places, serverId, takeOver = false) {
  try {
    const text = JSON.stringify({ check: crypto.randomUUID() })
    await places.putText(CHECK_KEY, text)
    if ((await places.getText(CHECK_KEY)) !== text) {
      throw new MoveError('The S3 service gave back something else than what was stored.')
    }
    const listed = await places.listRemote(CHECK_KEY)
    if (!listed.has(CHECK_KEY)) throw new MoveError('The S3 service does not list its files.')
    await places.removeRemote(CHECK_KEY)

    let marker = null
    const owners = await places.listRemote(MARKER)
    if (owners.has(MARKER)) marker = JSON.parse(await places.getText(MARKER))
    if (marker && marker.server !== serverId) {
      if (takeOver) return { marked: false }
      throw new MoveError(
        'This bucket already holds the files of another Socket server or project. Use a bucket of its own for each project, or turn on "Take over the files of a lost server" if that server is gone.'
      )
    }
    if (!marker && !takeOver && (await places.listRemote()).size > 0) {
      throw new MoveError(
        `This bucket already has files under "${places.tenant}/", the folder Storage uses. Use an empty bucket.`
      )
    }
    return { marked: !!marker }
  } catch (error) {
    if (error instanceof MoveError) throw error
    const said = explainS3(error)
    // Without the path the bucket is a part of the address: bucket.s3.example.com
    if (places.pathStyle === false && /address/.test(said)) {
      throw new MoveError(`${said} If it is right, turn on "Bucket name in the path".`)
    }
    throw new MoveError(said)
  }
}

// Where the tables of analytics buckets are, beside Storage's files
const TABLES = 'warehouse--table-s3'

/** Analytics buckets only work with files on this server. */
async function assertNoTables(places) {
  if ((await listLocal(path.join(places.storageRoot, TABLES))).size > 0) {
    throw new MoveError(
      'This project has analytics buckets. Their tables only work with files on this server, so the files cannot move to S3.'
    )
  }
}

const sum = (files) => files.reduce((total, [, size]) => total + size, 0)

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function copyMissing({ places, outward, known, report, waitMs = 2000 }) {
  const [local, remote] = await Promise.all([places.listLocal(), places.listRemote()])
  // After the lists: a file stored since then is for the next pass
  const rows = await known()
  const missing = outward ? missingIn(remote, local, rows) : missingIn(local, remote, rows)
  const progress = { files: 0, ofFiles: missing.length, bytes: 0, ofBytes: sum(missing) }
  if (!outward) {
    const disk = await fsp.statfs(places.storageRoot)
    const free = disk.bavail * disk.bsize
    // Leave the database room to work
    if (progress.ofBytes + 512 * 1024 * 1024 > free) {
      throw new MoveError(
        `This server has too little free disk space: the files need ${Math.ceil(progress.ofBytes / 1e6)} MB and ${Math.floor(free / 1e6)} MB are free.`
      )
    }
  }
  report(progress)
  await eachAtOnce(missing, COPIES_AT_ONCE, async ([key, size]) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await (outward ? places.upload(key, size) : places.download(key))
        break
      } catch (error) {
        if (error instanceof MoveError) throw error
        // Deleted by its owner between the list and the copy
        if (!(await places.stillThere(key, outward))) break
        if (attempt === 3) throw new MoveError(explainS3(error))
        await pause(attempt * waitMs)
      }
    }
    progress.files += 1
    progress.bytes += size
    report(progress)
  })
  return progress
}

/** Looks for every file of the database in the new place, with the size it has in the old one. */
export async function verify({ places, outward, known, current = known }) {
  // First the rows: Storage writes a file before its row, so each of these has its file
  const rows = await known()
  const listed = await current()
  const [local, remote] = await Promise.all([places.listLocal(), places.listRemote()])
  const [source, target] = outward ? [local, remote] : [remote, local]
  const missing = missingIn(target, source, rows)
  if (missing.length) {
    throw new MoveError(
      `${missing.length} files are not in the new place yet. Nothing was switched over.`
    )
  }
  let files = 0
  let bytes = 0
  const nowhere = []
  for (const key of listed) {
    if (!target.has(key)) nowhere.push(key)
    else {
      files += 1
      bytes += target.get(key)
    }
  }
  // Not in the old place either, so the move did not lose them. Say it all the same, but
  // leave out what was deleted while the lists were made.
  const still = nowhere.length ? await current() : listed
  return { files, bytes, missingBefore: nowhere.filter((key) => still.has(key)).length }
}

async function main(asked) {
  const config = process.env.SOCKET_CONFIG_DIR
  const file = (name) => path.join(config, `storage-place.${name}`)
  const env = { ...process.env }
  const require = createRequire('/app/package.json')
  const current = await readPlace(file('env'))
  const next = await readPlace(file('next.env'))
  let shown = 0
  const say = (value) => console.log(JSON.stringify(value))
  const report = (progress) => {
    const now = Date.now()
    if (now - shown < 1000 && progress.files !== progress.ofFiles) return
    shown = now
    say({ progress })
  }

  // After a restore: the same as a sweep, and nothing to do while files are on this server
  if (asked === 'settle' && !isOutside(current)) return say({ result: { needed: false } })
  const pass = asked === 'settle' ? 'sweep' : asked

  if (pass === 'undo') {
    // The previous place, or no file at all: this server
    if (fs.existsSync(file('prev.env'))) await fsp.rename(file('prev.env'), file('env'))
    else await fsp.rm(file('env'), { force: true })
    return say({ result: { undone: true } })
  }

  const target = pass === 'clear' || pass === 'sweep' ? current : next
  if (!target) throw new MoveError('There is no move to make.')
  const s3Env = [target, current, await readPlace(file('prev.env'))].find(isOutside)
  if (!s3Env || (pass === 'clear' && !isOutside(target)))
    throw new MoveError('The files are on this server already.')
  const outward = isOutside(target)
  const places = openPlaces({ env, s3Env, require })
  const keysOf = (databaseUrl) => knownKeys({ databaseUrl, tenant: places.tenant, require })
  const now = () => keysOf(env.DATABASE_URL)
  const known = async () => {
    const keys = await now()
    for (const url of await keptDatabases({ databaseUrl: env.DATABASE_URL, require }))
      for (const key of await keysOf(url)) keys.add(key)
    return keys
  }
  const takeOver = ['check', 'copy'].includes(pass) && s3Env.SOCKET_STORAGE_TAKE_OVER === 'yes'
  const { marked } = await checkBucket(places, s3Env.SOCKET_STORAGE_SERVER_ID, takeOver)
  if (outward && pass !== 'clear') await assertNoTables(places)

  if (pass === 'check') {
    const [local, remote] = await Promise.all([places.listLocal(), places.listRemote()])
    const [from, to] = outward ? [local, remote] : [remote, local]
    const rows = await known()
    const files = missingIn(to, from, rows)
    const found = [...rows].filter((key) => to.has(key)).length
    return say({ result: { files: files.length, bytes: sum(files), found } })
  }

  if (pass === 'copy' || pass === 'finish') {
    if (outward && !marked) {
      const owner = { server: s3Env.SOCKET_STORAGE_SERVER_ID, about: 'Files of a Socket server' }
      await places.putText(MARKER, JSON.stringify(owner))
    }
    await copyMissing({ places, outward, known, report })
    if (pass === 'copy') return say({ result: { copied: true } })

    const result = await verify({ places, outward, known, current: now })
    // The switch: Storage reads the new file at its next start
    if (current) await fsp.copyFile(file('env'), file('prev.env'))
    else await fsp.rm(file('prev.env'), { force: true })
    await fsp.rename(file('next.env'), file('env'))
    return say({ result })
  }

  if (pass === 'sweep') {
    // Storage may have been started in the old place for a moment, by a redeploy for example
    await copyMissing({ places, outward, known, report })
    return say({ result: await verify({ places, outward, known, current: now }) })
  }

  if (pass === 'clear') {
    const [local, remote] = await Promise.all([places.listLocal(), places.listRemote()])
    const { keys, kept } = clearable(local, remote, await known())
    const progress = { files: 0, ofFiles: keys.length, bytes: 0, ofBytes: 0 }
    for (const key of keys) {
      await places.removeLocal([key])
      progress.files += 1
      progress.bytes += local.get(key)
      report(progress)
    }
    return say({ result: { removed: keys.length, bytes: progress.bytes, kept: kept.length } })
  }
  throw new MoveError(`Unknown pass ${pass}`)
}

if (process.env.SOCKET_STORAGE_PASS) {
  main(process.env.SOCKET_STORAGE_PASS)
    .then(() => process.exit(0))
    .catch((error) => {
      if (!(error instanceof MoveError)) console.error(error)
      const message =
        error instanceof MoveError
          ? error.message
          : `The move stopped: ${String(error?.message ?? error).slice(0, 300)}`
      console.log(JSON.stringify({ error: message }))
      process.exit(1)
    })
}
