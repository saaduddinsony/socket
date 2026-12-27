// Socket's backup worker. The project helper starts it in a container of its own, with the
// volumes of one project mounted, so that a backup can read the uploaded files and a restore
// can outlive a restart of the services it replaces.
//
//   backup        database, uploaded files, then the off-server copy when one is set up
//   delete        removes one backup, here and off the server
//   offsite-test  checks the off-server storage with the saved settings
//   offsite-list  reads which backups the off-server storage holds
//   restore       puts a backup in place of the current data, keeping the current data
//   undo          puts the data from before the last restore back
//
// What it does is written to job.json in the project's backup folder as it goes. Studio
// shares that folder and shows it; nothing has to ask this container.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  chown,
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { docker, execIn, inspectContainer } from '../docker.mjs'
import {
  backupKeyId,
  decryptBuffer,
  decryptStream,
  encryptBuffer,
  encryptStream,
  parseBackupKey,
} from './crypto.mjs'
import {
  assertBackupName,
  assertRef,
  backupDirOf,
  backupParts,
  expiredBackups,
  filterToc,
  ident,
  literal,
  numberSetting,
  offsiteFileKey,
  offsiteScope,
  parseBackupName,
  sideDatabaseName,
  toBackupName,
  UNKNOWN_TO_OLDER_SERVERS,
} from './lib.mjs'
import { createS3 } from './s3.mjs'

const env = process.env
const BACKUPS = env.SOCKET_JOB_BACKUPS || '/backups'
const STORAGE = env.SOCKET_JOB_STORAGE || '/storage'
const SOURCE_STORAGE = env.SOCKET_JOB_SOURCE_STORAGE || '/source-storage'
const DB_CONFIG = env.SOCKET_JOB_DB_CONFIG || '/db-config'
const AUTH_CONFIG = env.SOCKET_JOB_AUTH_CONFIG || '/auth-config'
const KEPT = '.socket-backups'
const GB = 1024 ** 3
const MIN_FREE_BYTES = GB
const VAULT_KEY = 'pgsodium_root.key'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const exists = (file) =>
  stat(file).then(
    () => true,
    () => false
  )

// ---------------------------------------------------------------------------
// What the dashboard sees
// ---------------------------------------------------------------------------

function createStatus({ dir, type, ref, steps, extra = {} }) {
  const file = path.join(dir, 'job.json')
  const job = {
    id: crypto.randomBytes(6).toString('hex'),
    type,
    ref,
    state: 'running',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    ...extra,
    steps: steps.map(([key, label]) => ({ key, label, state: 'waiting' })),
  }
  let writing = Promise.resolve()
  let lastWrite = 0
  let owner = null

  const write = () => {
    job.updatedAt = new Date().toISOString()
    lastWrite = Date.now()
    const body = JSON.stringify(job)
    writing = writing
      .then(async () => {
        owner ??= await stat(BACKUPS)
        await writeFile(`${file}.tmp`, body, { mode: 0o600 })
        await chown(`${file}.tmp`, owner.uid, owner.gid)
        await rename(`${file}.tmp`, file)
      })
      .catch((error) => console.error('Could not write the job status:', error.message))
    return writing
  }
  // Shows that the worker is alive during a step that reports nothing for a while
  const beat = setInterval(write, 10_000)
  beat.unref()

  const step = (key) => job.steps.find((item) => item.key === key)
  return {
    job,
    set: (fields) => Object.assign(job, fields),
    start(key, fields = {}) {
      Object.assign(step(key), { state: 'running', ...fields })
      console.log(`${step(key).label}...`)
      return write()
    },
    /** Counts and sizes. Written at most twice a second. */
    progress(key, fields) {
      Object.assign(step(key), fields)
      if (Date.now() - lastWrite > 500) write()
    },
    done(key, fields = {}) {
      Object.assign(step(key), { state: 'done', ...fields })
      return write()
    },
    skip(key, note) {
      Object.assign(step(key), { state: 'skipped', note })
      return write()
    },
    async finish(error) {
      clearInterval(beat)
      job.state = error ? 'failed' : 'done'
      job.error = error ? error.message : null
      job.finishedAt = new Date().toISOString()
      for (const item of job.steps) {
        if (item.state === 'running') item.state = error ? 'failed' : 'done'
      }
      await write()
    },
  }
}

// ---------------------------------------------------------------------------
// Small tools
// ---------------------------------------------------------------------------

const pgEnv = (database) => ({
  PATH: env.PATH,
  HOME: '/tmp',
  PGCONNECT_TIMEOUT: '15',
  PGHOST: env.PGHOST,
  PGPORT: env.PGPORT || '5432',
  PGUSER: env.PGUSER || 'supabase_admin',
  PGPASSWORD: env.PGPASSWORD,
  PGDATABASE: database || env.PGDATABASE || 'postgres',
})

/** Starts a PostgreSQL tool. `done` rejects with the end of what it printed. */
function pgTool(tool, args, { database, onStderrLine } = {}) {
  const child = spawn(tool, args, { env: pgEnv(database), stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  let partial = ''
  child.stderr.on('data', (data) => {
    const text = data.toString('utf8')
    if (onStderrLine) {
      const lines = (partial + text).split('\n')
      partial = lines.pop()
      lines.forEach(onStderrLine)
    }
    stderr = (stderr + text).slice(-4000)
  })
  const done = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) return resolve()
      const lines = stderr.trim().split('\n')
      // With --verbose the reason is among the last lines, not all of them
      const reason = lines.filter((line) => /error|fatal/i.test(line)).slice(-3)
      reject(
        new Error(
          (reason.length ? reason : lines.slice(-3)).join(' ') ||
            `${tool} stopped with exit code ${code}`
        )
      )
    })
  })
  done.catch(() => {})
  return { child, done }
}

/** Runs SQL and returns the rows as lists of text. */
async function sql(query, { database } = {}) {
  const tool = pgTool(
    'psql',
    ['-X', '-q', '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', query],
    { database }
  )
  tool.child.stdin.end()
  let out = ''
  tool.child.stdout.on('data', (data) => (out += data))
  await tool.done
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'))
}

/** Runs a script on one connection. */
async function sqlScript(script, { database } = {}) {
  const tool = pgTool(
    'psql',
    ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-o', '/dev/null', '-f', '-'],
    {
      database,
    }
  )
  tool.child.stdout.resume()
  tool.child.stdin.end(script)
  await tool.done
}

async function ownAs(reference, ...files) {
  const { uid, gid } = await stat(reference)
  for (const file of files) await chown(file, uid, gid).catch(() => {})
}

async function writeJson(file, value, mode = 0o600) {
  await writeFile(`${file}.tmp`, JSON.stringify(value), { mode })
  await ownAs(BACKUPS, `${file}.tmp`)
  await rename(`${file}.tmp`, file)
}

const readJson = (file) =>
  readFile(file, 'utf8').then(
    (text) => JSON.parse(text),
    () => null
  )

async function freeBytes(dir) {
  const { bavail, bsize } = await statfs(dir)
  return bavail * bsize
}

const toGb = (bytes) => (bytes / GB).toFixed(1)

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/** Drops whole lines from a stream of SQL. */
function dropLines(pattern) {
  let rest = ''
  return new Transform({
    transform(chunk, _encoding, done) {
      const lines = (rest + chunk.toString('latin1')).split('\n')
      rest = lines.pop()
      const kept = lines.filter((line) => !pattern.test(line))
      if (kept.length) this.push(Buffer.from(kept.join('\n') + '\n', 'latin1'))
      done()
    },
    flush(done) {
      if (rest && !pattern.test(rest)) this.push(Buffer.from(rest, 'latin1'))
      done()
    },
  })
}

// ---------------------------------------------------------------------------
// The off-server storage
// ---------------------------------------------------------------------------

async function readOffsite({ required = false } = {}) {
  const saved = await readJson(path.join(BACKUPS, 'offsite.json'))
  if (!saved?.enabled && !required) return null
  if (!saved?.storage || !saved?.key) {
    throw new Error('No off-server storage is set up. Add one on the Backups page first.')
  }
  const key = parseBackupKey(saved.key)
  return { s3: createS3(saved.storage), key, keyId: backupKeyId(key), saved }
}

async function serverId() {
  const file = path.join(BACKUPS, 'server-id')
  const known = await readFile(file, 'utf8').catch(() => '')
  if (/^[a-f0-9]{16}$/.test(known.trim())) return known.trim()
  const id = crypto.randomBytes(8).toString('hex')
  await writeFile(file, id, { mode: 0o644 })
  await ownAs(BACKUPS, file)
  return id
}

/** The backups a folder of the off-server storage holds: those whose description arrived. */
async function listOffsite(offsite, scope) {
  const objects = await offsite.s3.list(`${scope}/backups/`)
  const sizes = new Map()
  const names = []
  for (const { key, size } of objects) {
    const file = key.slice(`${scope}/backups/`.length)
    const match = /^(socket-.+)\.(manifest|dump|files)$/.exec(file)
    if (!match) continue
    const name = `${match[1]}.dump`
    if (!parseBackupName(name)) continue
    sizes.set(name, (sizes.get(name) ?? 0) + size)
    // The description is uploaded last, so a backup without one is not complete
    if (match[2] === 'manifest') names.push(name)
  }
  return names
    .map((name) => ({ name, ...parseBackupName(name), sizeBytes: sizes.get(name) }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

async function removeOffsiteBackup(offsite, scope, name) {
  const base = name.slice(0, -'.dump'.length)
  // The description first: without it the rest is no longer listed as a backup
  for (const part of ['manifest', 'dump', 'files']) {
    await offsite.s3.remove(`${scope}/backups/${base}.${part}`)
  }
}

async function readOffsiteManifest(offsite, scope, name) {
  const base = name.slice(0, -'.dump'.length)
  const sealed = await offsite.s3.get(`${scope}/backups/${base}.manifest`)
  if (!sealed) throw new Error(`The off-server storage has no backup named ${name}`)
  return JSON.parse((await decryptBuffer(offsite.key, sealed)).toString('utf8'))
}

async function readOffsiteFileList(offsite, scope, name) {
  const base = name.slice(0, -'.dump'.length)
  const sealed = await offsite.s3.get(`${scope}/backups/${base}.files`)
  if (!sealed) return []
  return parseFileList((await decryptBuffer(offsite.key, sealed)).toString('utf8'))
}

// ---------------------------------------------------------------------------
// Uploaded files
// ---------------------------------------------------------------------------

/** Where Storage keeps this project's files inside its volume. */
const storageSub = () => env.SOCKET_JOB_STORAGE_SUB || 'stub/stub'
const liveRoot = (root = STORAGE) => path.join(root, storageSub())
const keptRoot = (root = STORAGE) => path.join(root, KEPT, 'files')

const parseFileList = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

async function readFileList(dir, name) {
  const text = await readFile(path.join(dir, backupParts(name).files), 'utf8').catch(() => '')
  return parseFileList(text)
}

async function* walk(root, relative = '') {
  let entries
  try {
    entries = await readdir(path.join(root, relative), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) yield* walk(root, next)
    else if (entry.isFile()) yield next
  }
}

/**
 * Keeps every uploaded file as it is now. A kept file is a second name for the same
 * data inside the storage volume: it takes no extra space, and it stays when the app
 * deletes or replaces the upload.
 */
async function keepFiles(found, onProgress) {
  const live = liveRoot()
  const kept = keptRoot()
  for await (const relative of walk(live)) {
    if (found.has(relative)) continue
    const target = path.join(kept, relative)
    let info
    try {
      info = await stat(path.join(live, relative))
      if (!(await exists(target))) {
        await mkdir(path.dirname(target), { recursive: true })
        await link(path.join(live, relative), target)
      }
    } catch (error) {
      // Deleted while the backup ran
      if (error.code === 'ENOENT') continue
      throw error
    }
    found.set(relative, info.size)
    onProgress(found.size)
  }
}

/** Removes kept files that no backup of this project lists any more. */
async function pruneKeptFiles(dir) {
  const wanted = new Set()
  for (const file of await readdir(dir).catch(() => [])) {
    if (!parseBackupName(file)) continue
    for (const { p } of await readFileList(dir, file)) wanted.add(p)
  }
  const kept = keptRoot()
  let removed = 0
  for await (const relative of walk(kept)) {
    if (wanted.has(relative)) continue
    await rm(path.join(kept, relative), { force: true })
    removed++
  }
  return removed
}

// ---------------------------------------------------------------------------
// Backups on this server
// ---------------------------------------------------------------------------

async function listLocal(dir) {
  const backups = []
  for (const file of await readdir(dir).catch(() => [])) {
    const parsed = parseBackupName(file)
    if (parsed) backups.push({ name: file, ...parsed })
  }
  return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

async function removeLocal(dir, name) {
  const parts = backupParts(name)
  for (const file of [parts.manifest, parts.files, parts.dump]) {
    await rm(path.join(dir, file), { force: true })
  }
}

/** What is not in the database and not in the files, and a restore on another server needs. */
async function readSecrets(ref) {
  const secrets = {
    jwtSecret: env.SOCKET_SECRET_JWT || null,
    anonKey: env.SOCKET_SECRET_ANON || null,
    serviceKey: env.SOCKET_SECRET_SERVICE || null,
    vaultKey: await readFile(path.join(DB_CONFIG, VAULT_KEY), 'utf8').catch(() => null),
    authConfig: {},
  }
  // Auth settings saved in the dashboard: sign-in providers, mail texts and the like
  const folder = ref === 'default' ? AUTH_CONFIG : path.join(AUTH_CONFIG, 'projects', ref)
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue
    const { size } = await stat(path.join(folder, entry.name))
    if (size > 1024 * 1024) continue
    secrets.authConfig[entry.name] = await readFile(path.join(folder, entry.name), 'utf8')
  }
  return secrets
}

async function uploadBackup({ offsite, scope, dir, name, manifest, status, ref }) {
  const parts = backupParts(name)
  const base = name.slice(0, -'.dump'.length)
  const files = await readFileList(dir, name)
  const dumpSize = (await stat(path.join(dir, parts.dump))).size

  // Only files the storage does not hold yet are sent
  const remote = new Set((await offsite.s3.list(`${scope}/files/`)).map((object) => object.key))
  const missing = files.filter((file) => !remote.has(offsiteFileKey(scope, file.p)))
  const total = dumpSize + missing.reduce((sum, file) => sum + file.s, 0)
  let sent = 0
  status.progress('offsite', { done: 0, total, unit: 'bytes' })

  for (const file of missing) {
    const source = path.join(keptRoot(), file.p)
    let before = sent
    await offsite.s3.upload(
      offsiteFileKey(scope, file.p),
      createReadStream(source).pipe(encryptStream(offsite.key)),
      (bytes) => status.progress('offsite', { done: Math.min(total, before + bytes) })
    )
    sent = before + file.s
    status.progress('offsite', { done: sent })
  }

  await offsite.s3.upload(
    `${scope}/backups/${base}.dump`,
    createReadStream(path.join(dir, parts.dump)).pipe(encryptStream(offsite.key)),
    (bytes) => status.progress('offsite', { done: Math.min(total, sent + bytes) })
  )
  await offsite.s3.put(
    `${scope}/backups/${base}.files`,
    encryptBuffer(
      offsite.key,
      await readFile(path.join(dir, parts.files)).catch(() => Buffer.alloc(0))
    )
  )
  // Last: a backup is listed only once everything it names has arrived
  const full = { ...manifest, secrets: await readSecrets(ref) }
  await offsite.s3.put(
    `${scope}/backups/${base}.manifest`,
    encryptBuffer(offsite.key, Buffer.from(JSON.stringify(full)))
  )
  return { bytes: total, files: missing.length }
}

/** Removes off-server backups past their time, and the uploaded files only they listed. */
async function pruneOffsite({ offsite, scope, dir, remove = [] }) {
  const days = Math.max(1, numberSetting(env.SOCKET_BACKUP_OFFSITE_RETENTION_DAYS, 30))
  const remote = await listOffsite(offsite, scope)
  const doomed = new Set([
    ...expiredBackups(remote, days, new Date()).map((b) => b.name),
    ...remove,
  ])
  if (!doomed.size) return 0
  for (const name of doomed) await removeOffsiteBackup(offsite, scope, name)

  const wanted = new Set()
  for (const backup of remote) {
    if (doomed.has(backup.name)) continue
    const local = (await exists(path.join(dir, backupParts(backup.name).files)))
      ? await readFileList(dir, backup.name)
      : await readOffsiteFileList(offsite, scope, backup.name)
    for (const { p } of local) wanted.add(offsiteFileKey(scope, p))
  }
  for (const { key } of await offsite.s3.list(`${scope}/files/`)) {
    if (!wanted.has(key)) await offsite.s3.remove(key)
  }
  return doomed.size
}

async function runBackup({ ref, kind }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await ownAs(BACKUPS, dir, path.dirname(dir))
  const offsite = await readOffsite().catch((error) => ({ error }))
  const hasStorage = await exists(STORAGE)

  const now = new Date()
  const name = toBackupName(now, kind)
  const parts = backupParts(name)
  const status = createStatus({
    dir,
    type: 'backup',
    ref,
    extra: { backup: name, kind },
    steps: [
      ['database', 'Database'],
      ['files', 'Uploaded files'],
      ['check', 'Check that the backup can be read'],
      ...(offsite ? [['offsite', 'Copy to the off-server storage']] : []),
      ['cleanup', 'Remove backups past their time'],
    ],
  })
  const dumpPath = path.join(dir, parts.dump)
  const partial = `${dumpPath}.partial`

  try {
    for (const file of await readdir(dir)) {
      if (file.endsWith('.dump.partial')) await rm(path.join(dir, file), { force: true })
    }

    // ---- Database
    const [[databaseSize, tables]] = await sql(
      `select pg_database_size(current_database()),
              (select count(*) from pg_class where relkind in ('r', 'p') and relpersistence = 'p'
                 and relnamespace not in (select oid from pg_namespace
                   where nspname in ('pg_catalog', 'information_schema') or nspname like 'pg_toast%'))`
    )
    const free = await freeBytes(dir)
    // A compressed backup is smaller than the database, so this errs on the safe side
    if (free < Number(databaseSize) + MIN_FREE_BYTES) {
      throw new Error(
        `Not enough disk space for a backup: ${toGb(free)} GB free, ${toGb(Number(databaseSize) + MIN_FREE_BYTES)} GB needed.`
      )
    }

    // Files first, so that a row in the backup never points at a file that is not kept
    const found = new Map()
    if (hasStorage) await keepFiles(found, () => {})

    // Tables differ in size by orders of magnitude, so the bar follows the data, not the count
    const sizes = new Map(
      (
        await sql(
          `select quote_ident(n.nspname) || '.' || quote_ident(c.relname), pg_table_size(c.oid)
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where c.relkind = 'r' and c.relpersistence = 'p'
              and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'`
        )
      ).map(([table, size]) => [table, Number(size)])
    )
    const allSizes = [...sizes.values()].reduce((sum, size) => sum + size, 0) || 1
    await status.start('database', {
      done: 0,
      total: Number(tables),
      unit: 'tables',
      bytes: 0,
      percent: 0,
    })
    let dumped = 0
    let dumpedSize = 0
    let current = null
    const dump = pgTool('pg_dump', ['--format=custom', '--verbose'], {
      onStderrLine: (line) => {
        const match = /dumping contents of table "(.+)"$/.exec(line)
        if (!match) return
        if (current) dumpedSize += sizes.get(current) ?? 0
        current = match[1]
        status.progress('database', {
          done: Math.min(++dumped, Number(tables)),
          percent: Math.min(99, Math.floor((dumpedSize / allSizes) * 100)),
        })
      },
    })
    dump.child.stdin.end()
    let written = 0
    dump.child.stdout.on('data', (chunk) => {
      written += chunk.length
      status.progress('database', { bytes: written })
    })
    const out = createWriteStream(partial, { mode: 0o600 })
    const results = await Promise.allSettled([pipeline(dump.child.stdout, out), dump.done])
    const failure = results.reverse().find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
    await status.done('database', { done: Number(tables), bytes: written, percent: 100 })

    // ---- Uploaded files
    await status.start('files', { done: found.size, unit: 'files' })
    if (!hasStorage) {
      await status.skip('files', 'This project has no storage volume')
    } else {
      // Again, for what was uploaded while the database was read
      await keepFiles(found, (count) => status.progress('files', { done: count }))
      const list = [...found].map(([p, s]) => JSON.stringify({ p, s })).join('\n')
      await writeFile(path.join(dir, parts.files), list ? list + '\n' : '', { mode: 0o600 })
      const bytes = [...found.values()].reduce((sum, size) => sum + size, 0)
      await status.done('files', { done: found.size, total: found.size, bytes })
    }

    // ---- Check
    await status.start('check')
    const check = pgTool('pg_restore', ['--list', partial])
    check.child.stdin.end()
    let entries = 0
    check.child.stdout.on('data', (chunk) => (entries += chunk.toString().split('\n').length - 1))
    await check.done
    if (entries < 10) throw new Error('The backup that was written lists no tables')
    const manifest = {
      format: 2,
      name,
      kind,
      createdAt: now.toISOString(),
      ref,
      serverId: await serverId(),
      socketVersion: env.SOCKET_VERSION || null,
      database: {
        name: env.PGDATABASE || 'postgres',
        bytes: written,
        sizeBytes: Number(databaseSize),
        sha256: await sha256File(partial),
      },
      files: hasStorage
        ? {
            included: true,
            count: found.size,
            bytes: [...found.values()].reduce((a, b) => a + b, 0),
          }
        : { included: false },
      offsite: null,
    }
    await writeJson(path.join(dir, parts.manifest), manifest)
    await rename(partial, dumpPath)
    await ownAs(BACKUPS, dumpPath, path.join(dir, parts.files))
    await status.done('check')
    await rm(path.join(dir, 'last-error.json'), { force: true })

    // ---- Off-server copy. A failure here leaves a good backup on the server.
    let offsiteError = null
    if (offsite) {
      await status.start('offsite')
      const scope = offsiteScope(ref)
      try {
        if (offsite.error) throw offsite.error
        const sent = await uploadBackup({ offsite, scope, dir, name, manifest, status, ref })
        manifest.offsite = {
          state: 'done',
          at: new Date().toISOString(),
          keyId: offsite.keyId,
          ...sent,
        }
        await status.done('offsite')
      } catch (error) {
        offsiteError = error
        manifest.offsite = { state: 'failed', at: new Date().toISOString(), error: error.message }
        Object.assign(
          status.job.steps.find((step) => step.key === 'offsite'),
          {
            state: 'failed',
            note: error.message,
          }
        )
      }
      await writeJson(path.join(dir, parts.manifest), manifest)
    }

    // ---- Cleanup
    await status.start('cleanup')
    const days = Math.max(1, numberSetting(env.SOCKET_BACKUP_RETENTION_DAYS, 7))
    const expired = expiredBackups(await listLocal(dir), days, now)
    for (const backup of expired) await removeLocal(dir, backup.name)
    if (hasStorage) await pruneKeptFiles(dir)
    if (offsite && !offsite.error && !offsiteError) {
      await pruneOffsite({ offsite, scope: offsiteScope(ref), dir }).catch((error) =>
        console.error('Could not tidy the off-server storage:', error.message)
      )
    }
    await status.done('cleanup', { done: expired.length, unit: 'backups' })

    if (offsiteError) {
      await writeJson(path.join(dir, 'last-error.json'), {
        message: `The backup is on this server, but the copy to the off-server storage failed: ${offsiteError.message}`,
        at: now.toISOString(),
      })
    }
    await status.finish()
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {})
    await writeJson(path.join(dir, 'last-error.json'), {
      message: error.message,
      at: now.toISOString(),
    }).catch(() => {})
    await status.finish(error)
    throw error
  }
}

async function runDelete({ ref, name }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  assertBackupName(name)
  const offsite = await readOffsite().catch(() => null)
  await removeLocal(dir, name)
  if (await exists(STORAGE)) await pruneKeptFiles(dir)
  if (offsite) await pruneOffsite({ offsite, scope: offsiteScope(ref), dir, remove: [name] })
  await writeOffsiteIndex({ ref, offsite })
}

// ---------------------------------------------------------------------------
// Looking at the off-server storage
// ---------------------------------------------------------------------------

async function writeOffsiteIndex({ ref, offsite }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await ownAs(BACKUPS, dir)
  const file = path.join(dir, 'offsite-index.json')
  if (!offsite) return rm(file, { force: true })
  await writeJson(file, {
    at: new Date().toISOString(),
    keyId: offsite.keyId,
    backups: await listOffsite(offsite, offsiteScope(ref)),
  })
}

async function runOffsiteTest() {
  const file = path.join(BACKUPS, 'offsite-test.json')
  try {
    const offsite = await readOffsite({ required: true })
    const probe = `socket-check-${crypto.randomBytes(4).toString('hex')}`
    const body = crypto.randomBytes(64)
    await offsite.s3.put(probe, encryptBuffer(offsite.key, body))
    const back = await offsite.s3.get(probe)
    if (!back || !(await decryptBuffer(offsite.key, back)).equals(body)) {
      throw new Error('The storage gave back something other than what was written')
    }
    await offsite.s3.list('default/backups/')
    await offsite.s3.remove(probe)
    // Backups that another key wrote cannot be read, and are better found now than at a restore
    const [newest] = await listOffsite(offsite, 'default')
    if (newest) await readOffsiteManifest(offsite, 'default', newest.name)
    await writeJson(file, { ok: true, at: new Date().toISOString(), keyId: offsite.keyId })
  } catch (error) {
    await writeJson(file, { ok: false, at: new Date().toISOString(), error: error.message })
    throw error
  }
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

const prefix = env.SOCKET_DEFAULT_PREFIX || 'default-'
const containerOf = (ref, role) =>
  ref === 'default' ? `${prefix}${role}` : `socket-${ref}-${role}`
/** What talks to a project's database and is started again after it was replaced. */
const dependants = (ref) =>
  ref === 'default'
    ? ['auth', 'rest', 'storage', 'meta', 'realtime', 'project-api', 'project-worker'].map(
        (role) => `${prefix}${role}`
      )
    : ['auth', 'rest', 'storage'].map((role) => `socket-${ref}-${role}`)

async function waitReady(name, seconds = 240) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const info = await inspectContainer(name)
    const health = info?.State?.Health?.Status
    if (info?.State?.Running && !info.State.Restarting && (!health || health === 'healthy')) return
    if (Date.now() > deadline) throw new Error(`${name} was not ready after ${seconds} seconds`)
    await sleep(2000)
  }
}

async function waitDatabase(seconds = 240) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    try {
      await sql('select 1', { database: 'template1' })
      return
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`The database did not come back: ${error.message}`)
      await sleep(2000)
    }
  }
}

/** Restarts the database and what depends on it, and waits until all of it answers. */
async function restartServices(ref) {
  const db = containerOf(ref, 'db')
  // The background workers of pg_net and pg_cron still look at the database they started with
  await docker('POST', `/containers/${db}/restart?t=60`)
  await waitReady(db)
  await waitDatabase()
  const running = []
  for (const name of dependants(ref)) {
    const info = await inspectContainer(name)
    if (!info?.State?.Running) continue
    await docker('POST', `/containers/${name}/restart?t=20`)
    running.push(name)
  }
  for (const name of running) await waitReady(name, 180)
}

/** Takes every connection off a database and gives it another name. */
const renameSql = (from, to) => `
alter database ${ident(from)} with allow_connections false;
select pg_terminate_backend(pid) from pg_stat_activity where datname = ${literal(from)};
do $$ begin
  for attempt in 1..100 loop
    exit when not exists (select from pg_stat_activity where datname = ${literal(from)});
    perform pg_sleep(0.1);
    perform pg_stat_clear_snapshot();
  end loop;
end $$;
alter database ${ident(from)} rename to ${ident(to)};
`

const databaseExists = async (name) =>
  (
    await sql(`select 1 from pg_database where datname = ${literal(name)}`, {
      database: 'template1',
    })
  ).length > 0

async function dropDatabase(name) {
  await sqlScript(`drop database if exists ${ident(name)} with (force);`, { database: 'template1' })
}

/** Brings a backup from the off-server storage into the project's backup folder. */
async function fetchBackup({ offsite, scope, dir, name, status }) {
  const parts = backupParts(name)
  const base = name.slice(0, -'.dump'.length)
  const manifest = await readOffsiteManifest(offsite, scope, name)
  const remote = new Map((await offsite.s3.list(`${scope}/backups/`)).map((o) => [o.key, o.size]))
  const total = remote.get(`${scope}/backups/${base}.dump`) ?? 0
  status.progress('fetch', { done: 0, total, unit: 'bytes' })

  const free = await freeBytes(dir)
  if (free < total + MIN_FREE_BYTES) {
    throw new Error(
      `Not enough disk space to bring the backup here: ${toGb(free)} GB free, ${toGb(total + MIN_FREE_BYTES)} GB needed.`
    )
  }
  const partial = path.join(dir, `${parts.dump}.partial`)
  let got = 0
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      got += chunk.length
      status.progress('fetch', { done: Math.min(got, total) })
      done(null, chunk)
    },
  })
  await pipeline(
    Readable.fromWeb(await offsite.s3.getStream(`${scope}/backups/${base}.dump`)),
    counter,
    decryptStream(offsite.key),
    createWriteStream(partial, { mode: 0o600 })
  )
  if (manifest.database?.sha256 && (await sha256File(partial)) !== manifest.database.sha256) {
    await rm(partial, { force: true })
    throw new Error('The backup that arrived is not the one that was sent. Nothing was changed.')
  }
  const list = await offsite.s3.get(`${scope}/backups/${base}.files`)
  await writeFile(path.join(dir, parts.files), list ? await decryptBuffer(offsite.key, list) : '', {
    mode: 0o600,
  })
  const { secrets, ...publicManifest } = manifest
  await writeJson(path.join(dir, parts.manifest), {
    ...publicManifest,
    offsite: { state: 'done', at: new Date().toISOString(), keyId: offsite.keyId, fetched: true },
  })
  await rename(partial, path.join(dir, parts.dump))
  await ownAs(BACKUPS, path.join(dir, parts.dump), path.join(dir, parts.files))
  return secrets ?? null
}

/**
 * Puts back every uploaded file the backup lists and the storage volume lacks. Nothing
 * that is there now is removed, so this needs no undo.
 */
async function restoreFiles({ files, sourceRoot, offsite, scope, status }) {
  const live = liveRoot()
  let done = 0
  let copied = 0
  let lost = 0
  status.progress('files', { done: 0, total: files.length, unit: 'files' })
  for (const file of files) {
    const target = path.join(live, file.p)
    if (!(await exists(target))) {
      await mkdir(path.dirname(target), { recursive: true })
      const kept = path.join(keptRoot(sourceRoot), file.p)
      if (await exists(kept)) {
        // The same volume: a second name. Another volume: a copy.
        if (sourceRoot === STORAGE) await link(kept, target)
        else await copyFile(kept, target)
        copied++
      } else if (offsite) {
        const partial = `${target}.socket-partial`
        try {
          await pipeline(
            Readable.fromWeb(await offsite.s3.getStream(offsiteFileKey(scope, file.p))),
            decryptStream(offsite.key),
            createWriteStream(partial)
          )
          await rename(partial, target)
          copied++
        } catch (error) {
          await rm(partial, { force: true })
          if (error.status !== 404) throw error
          lost++
        }
      } else {
        lost++
      }
    }
    status.progress('files', { done: ++done })
  }
  return { copied, lost }
}

/**
 * Storage keeps a file's type and cache setting on the file itself, and a file that came
 * from another volume or from the off-server storage arrives without them. The database
 * knows both, so they are written again.
 */
async function repairFileAttributes(ref) {
  const storage = containerOf(ref, 'storage')
  const info = await inspectContainer(storage)
  if (!info?.State?.Running) return
  const rows = await sql(
    `select json_build_object('p', bucket_id || '/' || name || '/' || version,
       't', coalesce(metadata->>'mimetype', 'application/octet-stream'),
       'c', coalesce(metadata->>'cacheControl', 'no-cache'))
     from storage.objects where version is not null and metadata is not null`
  )
  const folder = path.join(STORAGE, KEPT)
  await mkdir(folder, { recursive: true })
  await writeFile(
    path.join(folder, 'attributes.jsonl'),
    rows.map((row) => row.join('\t')).join('\n')
  )
  const mount = (info.Mounts || []).find((item) => item.Destination && item.Type === 'volume')
  const root = mount?.Destination || '/var/lib/storage'
  const script = `
import json, os
root = ${JSON.stringify(root)}
live = os.path.join(root, ${JSON.stringify(storageSub())})
owner = os.stat(root)
for line in open(os.path.join(root, ${JSON.stringify(KEPT)}, "attributes.jsonl")):
    line = line.strip()
    if not line:
        continue
    row = json.loads(line)
    path = os.path.join(live, row["p"])
    if not os.path.isfile(path):
        continue
    have = set(os.listxattr(path))
    for name, value in (("user.supabase.content-type", row["t"]), ("user.supabase.cache-control", row["c"])):
        if name not in have:
            os.setxattr(path, name, value.encode())
    if os.stat(path).st_uid != owner.st_uid:
        os.chown(path, owner.st_uid, owner.st_gid)
        folder = os.path.dirname(path)
        while len(folder) > len(live) and os.stat(folder).st_uid != owner.st_uid:
            os.chown(folder, owner.st_uid, owner.st_gid)
            folder = os.path.dirname(folder)
`
  const result = await execIn(storage, ['python3', '-c', script], [], { user: '0' })
  await rm(path.join(folder, 'attributes.jsonl'), { force: true })
  if (result.exitCode !== 0) {
    throw new Error(`The file attributes could not be written: ${result.output.trim().slice(-300)}`)
  }
}

async function runRestore({ ref, name, source, fromRef }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  const sourceDir = path.join(BACKUPS, backupDirOf(fromRef))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await ownAs(BACKUPS, dir, path.dirname(dir))
  const parts = backupParts(name)
  const database = env.PGDATABASE || 'postgres'
  const inPlace = fromRef === ref
  const now = new Date()
  const restoring = sideDatabaseName(database, 'restoring', now)
  const before = sideDatabaseName(database, 'before', now)

  const status = createStatus({
    dir,
    type: 'restore',
    ref,
    extra: { backup: name, source, fromRef },
    steps: [
      ...(source === 'offsite' ? [['fetch', 'Bring the backup from the off-server storage']] : []),
      ['read', 'Read the backup'],
      ['database', 'Restore the database next to the current one'],
      ['swap', 'Keep the current data and switch to the restored data'],
      ['files', 'Put back uploaded files'],
      ['services', 'Start the services again'],
    ],
  })

  let swapped = false
  let vaultKeyBefore = null
  try {
    const offsite = source === 'offsite' ? await readOffsite({ required: true }) : null
    const scope = offsiteScope(fromRef)

    // ---- Fetch
    let secrets = null
    if (offsite) {
      await status.start('fetch')
      secrets = await fetchBackup({ offsite, scope, dir: sourceDir, name, status })
      await status.done('fetch')
    }

    // ---- Read
    await status.start('read')
    const dumpPath = path.join(sourceDir, parts.dump)
    if (!(await exists(dumpPath))) throw new Error(`There is no backup named ${name}`)
    const manifest = await readJson(path.join(sourceDir, parts.manifest))
    const list = pgTool('pg_restore', ['--list', dumpPath])
    list.child.stdin.end()
    let rawToc = ''
    list.child.stdout.on('data', (chunk) => (rawToc += chunk))
    await list.done.catch(() => {
      throw new Error('This backup cannot be read. Nothing was changed.')
    })
    const { toc, hasGraphql, entries } = filterToc(rawToc)
    const tocPath = `/tmp/socket-restore-${status.job.id}.toc`
    await writeFile(tocPath, toc)
    const [[currentSize]] = await sql('select pg_database_size(current_database())')
    const needed =
      Math.max(Number(manifest?.database?.sizeBytes ?? 0), Number(currentSize) / 2) + MIN_FREE_BYTES
    const free = await freeBytes(DB_CONFIG).catch(() => freeBytes(dir))
    if (free < needed) {
      throw new Error(
        `Not enough disk space to restore next to the current data: ${toGb(free)} GB free, ${toGb(needed)} GB needed.`
      )
    }
    await status.done('read', { done: entries, unit: 'objects' })

    // ---- Database, into a new one beside the current one. Until the switch nothing a
    // person or an app sees has changed, and a failure only removes the new database.
    await status.start('database', { done: 0, total: entries, unit: 'objects' })
    const [[owner]] = await sql(
      `select datdba::regrole from pg_database where datname = ${literal(database)}`,
      { database: 'template1' }
    )
    await sqlScript(`create database ${ident(restoring)} template template0 owner ${owner};`, {
      database: 'template1',
    })
    // Settings and permissions of the database itself are not in a backup.
    // app.settings.jwt_secret is one of them, so today's values are taken.
    const settings = await sql(
      `select case setrole when 0 then format('alter database %I', ${literal(restoring)})
                else format('alter role %s in database %I', setrole::regrole, ${literal(restoring)}) end
              || format(' set %s = %L;', split_part(setting, '=', 1), substr(setting, strpos(setting, '=') + 1))
         from pg_db_role_setting, unnest(setconfig) setting
        where setdatabase = (select oid from pg_database where datname = ${literal(database)})
       union all
       select format('grant %s on database %I to %s;', privilege_type, ${literal(restoring)},
                     case grantee when 0 then 'public' else grantee::regrole::text end)
         from pg_database, aclexplode(datacl) where datname = ${literal(database)}`,
      { database: 'template1' }
    )
    if (settings.length) {
      await sqlScript(settings.map((row) => row.join('\t')).join('\n'), { database: 'template1' })
    }

    let restored = 0
    const reader = pgTool(
      'pg_restore',
      ['--verbose', `--use-list=${tocPath}`, '--file=-', dumpPath],
      {
        onStderrLine: (line) => {
          if (/^pg_restore: (creating|processing data for table)/.test(line)) {
            status.progress('database', { done: Math.min(++restored, entries) })
          }
        },
      }
    )
    reader.child.stdin.end()
    const writer = pgTool(
      'psql',
      [
        '-X',
        '-q',
        '-At',
        '-v',
        'ON_ERROR_STOP=1',
        '--single-transaction',
        '-o',
        '/dev/null',
        '-f',
        '-',
      ],
      { database: restoring }
    )
    writer.child.stdout.resume()
    const tail = hasGraphql
      ? '\ndrop extension if exists pg_graphql; create extension pg_graphql with schema graphql;\n'
      : '\n'
    const feed = (async () => {
      await pipeline(reader.child.stdout, dropLines(UNKNOWN_TO_OLDER_SERVERS), writer.child.stdin, {
        end: false,
      })
      // psql commits when its input ends, so its input ends only after the backup was read whole
      await reader.done
      writer.child.stdin.end(tail)
    })().catch((error) => {
      writer.child.kill()
      throw error
    })
    const results = await Promise.allSettled([writer.done, feed])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
    // A project of its own does not carry the server's list of projects
    if (ref !== 'default' && fromRef === 'default') {
      await sqlScript('drop schema if exists _socket_metadata cascade;', { database: restoring })
    }
    // A dashboard session that was signed out after the backup stays signed out
    if (ref === 'default' && inPlace) await keepSignedOutSessions(restoring).catch(() => {})
    await sqlScript('analyze;', { database: restoring }).catch(() => {})
    await rm(tocPath, { force: true })
    await status.done('database', { done: entries })

    // ---- Switch
    await status.start('swap')
    const previous = await readJson(path.join(dir, 'restore.json'))
    if (
      previous?.before &&
      previous.state === 'restored' &&
      (await databaseExists(previous.before))
    ) {
      // One step back is kept. The copy from the restore before this one makes room.
      await dropDatabase(previous.before)
    }
    // The Vault key of the server the backup comes from: without it, secrets in the
    // restored database cannot be read. The current key is kept beside it.
    if (secrets?.vaultKey) {
      const keyFile = path.join(DB_CONFIG, VAULT_KEY)
      const current = await readFile(keyFile, 'utf8').catch(() => null)
      if (current !== null && current.trim() !== secrets.vaultKey.trim()) {
        vaultKeyBefore = `${VAULT_KEY}.before-${status.job.id}`
        await copyFile(keyFile, path.join(DB_CONFIG, vaultKeyBefore))
        await ownAs(keyFile, path.join(DB_CONFIG, vaultKeyBefore))
        await writeFile(keyFile, secrets.vaultKey)
      }
    }
    await sqlScript(
      renameSql(database, before) +
        `alter database ${ident(restoring)} rename to ${ident(database)};`,
      { database: 'template1' }
    )
    swapped = true
    const record = {
      id: status.job.id,
      at: now.toISOString(),
      backup: name,
      source,
      fromRef,
      database,
      before: inPlace ? before : null,
      vaultKeyBefore,
      state: 'restored',
      undoUntil: new Date(
        now.getTime() +
          Math.max(1, numberSetting(env.SOCKET_RESTORE_UNDO_DAYS, 3)) * 24 * 3600 * 1000
      ).toISOString(),
      otherServer: null,
    }
    if (secrets && manifest?.serverId !== (await serverId())) {
      const differs =
        (secrets.jwtSecret && secrets.jwtSecret !== env.SOCKET_SECRET_JWT) ||
        (secrets.anonKey && secrets.anonKey !== env.SOCKET_SECRET_ANON)
      record.otherServer = {
        keysDiffer: !!differs,
        jwtSecret: differs ? secrets.jwtSecret : null,
        anonKey: differs ? secrets.anonKey : null,
        serviceKey: differs ? secrets.serviceKey : null,
      }
    }
    await writeJson(path.join(dir, 'restore.json'), record)
    await status.done('swap')

    // ---- Files
    await status.start('files')
    let filesResult = { copied: 0, lost: 0 }
    if (await exists(STORAGE)) {
      filesResult = await restoreFiles({
        files: await readFileList(sourceDir, name),
        sourceRoot: inPlace ? STORAGE : SOURCE_STORAGE,
        offsite,
        scope,
        status,
      })
    }
    await status.done(
      'files',
      filesResult.lost ? { note: `${filesResult.lost} files are in no copy` } : {}
    )

    // Auth settings saved in the dashboard, when the backup comes from another server
    if (secrets?.authConfig && record.otherServer) {
      const folder = ref === 'default' ? AUTH_CONFIG : path.join(AUTH_CONFIG, 'projects', ref)
      if (await exists(AUTH_CONFIG)) {
        await mkdir(folder, { recursive: true })
        for (const [file, text] of Object.entries(secrets.authConfig)) {
          if (!/^[A-Za-z0-9._-]{1,100}$/.test(file)) continue
          const target = path.join(folder, file)
          if (await exists(target)) await copyFile(target, `${target}.before-${status.job.id}`)
          await writeFile(target, text)
          await ownAs(AUTH_CONFIG, target)
        }
      }
    }

    // ---- Services
    await status.start('services')
    await restartServices(ref)
    // Always: a file that an earlier restore brought here may belong to rows only this one has
    if (await exists(STORAGE)) await repairFileAttributes(ref)
    if (!inPlace) await dropDatabase(before)
    await status.done('services')
    await status.finish()
  } catch (error) {
    // Whatever went wrong, the data from before the restore is what runs afterwards
    try {
      if (swapped) {
        await sqlScript(
          renameSql(database, restoring) +
            `alter database ${ident(before)} rename to ${ident(database)};
           alter database ${ident(database)} with allow_connections true;`,
          { database: 'template1' }
        )
        if (vaultKeyBefore) {
          await copyFile(path.join(DB_CONFIG, vaultKeyBefore), path.join(DB_CONFIG, VAULT_KEY))
        }
        await rm(path.join(dir, 'restore.json'), { force: true })
        await restartServices(ref).catch(() => {})
      }
      await dropDatabase(restoring)
    } catch (undoError) {
      error.message += ` Putting the previous data back also failed: ${undoError.message}`
    }
    await status.finish(error)
    throw error
  }
}

/**
 * Copies the list of ended dashboard sessions from the current database into the restored one,
 * table and rows, so that a session signed out after the backup stays signed out.
 */
async function keepSignedOutSessions(restoring) {
  const table = '_socket_metadata.dashboard_signed_out'
  if ((await sql(`select to_regclass('${table}') is not null`))[0]?.[0] !== 't') return
  const [[hasSchema]] = await sql(`select to_regnamespace('_socket_metadata') is not null`, {
    database: restoring,
  })
  if (hasSchema !== 't') return
  const reader = pgTool('pg_dump', ['--table', table, '--no-comments'])
  reader.child.stdin.end()
  const writer = pgTool(
    'psql',
    [
      '-X',
      '-q',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '--single-transaction',
      '-o',
      '/dev/null',
      '-f',
      '-',
    ],
    { database: restoring }
  )
  writer.child.stdout.resume()
  writer.child.stdin.write(`drop table if exists ${table};\n`)
  await Promise.all([
    pipeline(reader.child.stdout, dropLines(UNKNOWN_TO_OLDER_SERVERS), writer.child.stdin),
    reader.done,
    writer.done,
  ])
}

async function runUndo({ ref }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  const record = await readJson(path.join(dir, 'restore.json'))
  const status = createStatus({
    dir,
    type: 'undo',
    ref,
    extra: { backup: record?.backup ?? null },
    steps: [
      ['swap', 'Switch back to the data from before the restore'],
      ['services', 'Start the services again'],
    ],
  })
  try {
    if (!record?.before || record.state !== 'restored' || !(await databaseExists(record.before))) {
      throw new Error('There is no restore to undo: the data from before it is no longer kept.')
    }
    await status.start('swap')
    const undone = sideDatabaseName(record.database, 'undone', new Date())
    await sqlScript(
      renameSql(record.database, undone) +
        `alter database ${ident(record.before)} rename to ${ident(record.database)};
         alter database ${ident(record.database)} with allow_connections true;`,
      { database: 'template1' }
    )
    if (record.vaultKeyBefore && (await exists(path.join(DB_CONFIG, record.vaultKeyBefore)))) {
      await copyFile(path.join(DB_CONFIG, record.vaultKeyBefore), path.join(DB_CONFIG, VAULT_KEY))
    }
    await writeJson(path.join(dir, 'restore.json'), {
      ...record,
      state: 'undone',
      undoneAt: new Date().toISOString(),
      before: null,
    })
    await status.done('swap')
    await status.start('services')
    await restartServices(ref)
    // The restored data can be had again from the backup it came from
    await dropDatabase(undone)
    await status.done('services')
    await status.finish()
  } catch (error) {
    await status.finish(error)
    throw error
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const type = env.SOCKET_JOB_TYPE
  const ref = assertRef(env.SOCKET_JOB_REF || 'default')
  if (type === 'backup') {
    const kind = env.SOCKET_JOB_KIND === 'scheduled' ? 'scheduled' : 'manual'
    await runBackup({ ref, kind })
    await writeOffsiteIndex({ ref, offsite: await readOffsite().catch(() => null) }).catch(() => {})
  } else if (type === 'delete') {
    await runDelete({ ref, name: env.SOCKET_JOB_BACKUP })
  } else if (type === 'offsite-test') {
    await runOffsiteTest()
  } else if (type === 'offsite-list') {
    await writeOffsiteIndex({ ref, offsite: await readOffsite() })
  } else if (type === 'restore') {
    await runRestore({
      ref,
      name: assertBackupName(env.SOCKET_JOB_BACKUP),
      source: env.SOCKET_JOB_SOURCE === 'offsite' ? 'offsite' : 'local',
      fromRef: assertRef(env.SOCKET_JOB_FROM_REF || ref),
    })
  } else if (type === 'undo') {
    await runUndo({ ref })
  } else {
    throw new Error(`Unknown job: ${type}`)
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`Failed: ${error.message}`)
    process.exit(1)
  }
)
