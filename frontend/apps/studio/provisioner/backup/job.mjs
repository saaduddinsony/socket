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
//   pitr-on       starts saving every change, so the project can go back to any minute
//   pitr-off      stops that and removes what was saved
//   pitr-tick     looks after the saved changes: full copies, their age and their size
//   postgres-*    moves the database to a newer Postgres, or back (see moves.mjs)
//
// What it does is written to job.json in the project's backup folder as it goes. Studio
// shares that folder and shows it; nothing has to ask this container.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  chown,
  copyFile,
  cp,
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

import { demux, docker, dockerRaw, execIn, inspectContainer } from '../docker.mjs'
import { DATA_BUCKET } from '../iceberg-catalog.mjs'
import { STORAGE_PREPARE_SQL } from '../spec.mjs'
import {
  backupKeyId,
  decryptBuffer,
  decryptStream,
  encryptBuffer,
  encryptStream,
  parseBackupKey,
} from './crypto.mjs'
import {
  ANALYTICS_FILES,
  analyticsFolder,
  archiveScript,
  assertBackupName,
  assertDroppableSchemas,
  assertMoment,
  assertRef,
  backupDirOf,
  backupParts,
  expiredBackups,
  extensionSchema,
  filterToc,
  fuzzyForGeocoder,
  fullCopyIsDue,
  ident,
  literal,
  missingRolesSql,
  namedRoles,
  membersScript,
  numberSetting,
  offsiteFileKey,
  offsiteScope,
  parseBackupName,
  parseFullCopies,
  pickFullCopy,
  quietLibraries,
  rolesSql,
  setClause,
  settingsTime,
  sideDatabaseName,
  storageRootOf,
  storedFile,
  tailSql,
  toBackupName,
  UNKNOWN_TO_OLDER_SERVERS,
  WAL_FOLDER,
  WAL_FOLDER_IN_DB,
  walgCommand,
  walSettings,
  whyNotHere,
} from './lib.mjs'
import { dropLines } from './lines.mjs'
import { createMoves, MOVE_JOBS } from './moves.mjs'
import { mirrorFiles } from './remote-files.mjs'
import { createS3 } from './s3.mjs'

const env = process.env
const BACKUPS = env.SOCKET_JOB_BACKUPS || '/backups'
const STORAGE = env.SOCKET_JOB_STORAGE || '/storage'
/** Set for a project on a joined server: where its Storage answers. `STORAGE` is then a copy. */
const REMOTE_STORAGE = env.SOCKET_JOB_REMOTE_STORAGE || null
const SOURCE_STORAGE = env.SOCKET_JOB_SOURCE_STORAGE || '/source-storage'
const DB_CONFIG = env.SOCKET_JOB_DB_CONFIG || '/db-config'
const SOURCE_DB_CONFIG = env.SOCKET_JOB_SOURCE_DB_CONFIG || '/source-db-config'
const AUTH_CONFIG = env.SOCKET_JOB_AUTH_CONFIG || '/auth-config'
const KEPT = '.socket-backups'
const GB = 1024 ** 3
const MIN_FREE_BYTES = GB
const VAULT_KEY = 'pgsodium_root.key'

// A backup's grants name the read-scope group and the net/cron group, both cluster-global, so they
// must exist in the target cluster before the restore runs. A restore runs in one transaction that
// stops on the first error, so a grant to a role the cluster lacks would abort the whole restore. The
// read group is the base image's read role, present in every target; the net/cron group is Socket's,
// so on an older target it may be missing and is created here. Neither is given any membership, and
// the ones the database image gives the read group are taken off: it reads by the rights it is granted.
// Kept in step with ENSURE_READ_GROUP in lib/api/self-hosted/read-scope-shared.ts.
const ENSURE_READ_GROUP_SQL =
  "DO $socket_group$ DECLARE broad name; BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_read_only_user') " +
  'THEN CREATE ROLE supabase_read_only_user WITH LOGIN BYPASSRLS; END IF; ' +
  "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'socket_net_cron') " +
  'THEN CREATE ROLE socket_net_cron WITH NOLOGIN; END IF; ' +
  "BEGIN EXECUTE 'GRANT socket_net_cron TO postgres WITH ADMIN OPTION'; " +
  'EXCEPTION WHEN OTHERS THEN NULL; END; ' +
  'FOR broad IN SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid ' +
  "WHERE m.member = 'supabase_read_only_user'::regrole " +
  "LOOP EXECUTE format('REVOKE %I FROM supabase_read_only_user', broad); END LOOP; END $socket_group$;"
const DAY_MS = 24 * 60 * 60 * 1000
const pitrDays = () => Math.max(1, numberSetting(env.SOCKET_PITR_DAYS, 7))
const pitrMaxBytes = () => Math.floor(Math.max(0.1, numberSetting(env.SOCKET_PITR_MAX_GB, 10)) * GB)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const exists = (file) =>
  stat(file).then(
    () => true,
    () => false
  )

// ---------------------------------------------------------------------------
// What the dashboard sees
// ---------------------------------------------------------------------------

function createStatus({ dir, type, ref, steps, extra = {}, report }) {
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
    if (report) {
      // Part of another job: only how far the running step is
      const running = job.steps.find((item) => item.state === 'running')
      if (running) report({ percent: running.percent, bytes: running.bytes })
      return writing
    }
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

// These sessions are superusers. With only pg_catalog in the search path they never call a
// function that somebody made in the database by the name of one of PostgreSQL.
const OWN_FUNCTIONS_ONLY = '-c search_path=pg_catalog'

const pgEnv = (database, server = {}, extra = {}) => ({
  PATH: env.PATH,
  HOME: '/tmp',
  PGCONNECT_TIMEOUT: '15',
  PGHOST: server.host || env.PGHOST,
  PGPORT: env.PGPORT || '5432',
  PGUSER: env.PGUSER || 'supabase_admin',
  PGPASSWORD: server.password || env.PGPASSWORD,
  PGDATABASE: database || env.PGDATABASE || 'postgres',
  ...extra,
  PGOPTIONS: [OWN_FUNCTIONS_ONLY, extra.PGOPTIONS].filter(Boolean).join(' '),
})

/** Starts a PostgreSQL tool. `done` rejects with the end of what it printed. */
function pgTool(tool, args, { database, onStderrLine, server, extra } = {}) {
  const child = spawn(tool, args, {
    env: pgEnv(database, server, extra),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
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
async function sql(query, { database, server, extra } = {}) {
  const tool = pgTool(
    'psql',
    ['-X', '-q', '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', query],
    { database, server, extra }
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

/** What decides who can use the dashboard, apart from roles (see keepDashboardAccess). */
const ACCESS_TABLES = [
  'dashboard_signed_out',
  'dashboard_users',
  'dashboard_audit_log',
  'personal_access_tokens',
  'app_clients',
  'app_connections',
  'app_connection_codes',
  'app_connection_tokens',
]

/** Runs a script on one connection. */
async function sqlScript(script, { database, server, extra } = {}) {
  const tool = pgTool(
    'psql',
    ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-o', '/dev/null', '-f', '-'],
    { database, server, extra }
  )
  tool.child.stdout.resume()
  tool.child.stdin.end(script)
  await tool.done
}

const scriptText = (name) => readFile(new URL(name, import.meta.url), 'utf8')

/** Makes sure that a dump holds the message queues too. A failure costs the queues, not the backup. */
async function beforeDump(options) {
  return sqlScript(await scriptText('./before-dump.sql'), options).then(
    () => null,
    (error) => {
      console.error('Message queues are not in this backup:', error.message)
      return error
    }
  )
}

/** Some entries of a backup, as text. */
async function entriesAsSql(dumpPath, toc, options = []) {
  const file = `/tmp/socket-entries-${crypto.randomBytes(4).toString('hex')}.toc`
  await writeFile(file, toc)
  try {
    const reader = pgTool('pg_restore', [...options, `--use-list=${file}`, '--file=-', dumpPath])
    reader.child.stdin.end()
    let text = ''
    reader.child.stdout.on('data', (chunk) => (text += chunk))
    await reader.done
    return text
      .split('\n')
      .filter((line) => !UNKNOWN_TO_OLDER_SERVERS.test(line))
      .join('\n')
  } finally {
    await rm(file, { force: true })
  }
}

/**
 * What a session that writes a backup back needs beside pg_catalog. The script of PostGIS's
 * geocoder looks for the functions of fuzzystrmatch in the search path that a session starts
 * with, so the schema of that extension belongs in it. pg_catalog still comes first.
 */
async function writerOptions(dumpPath, toc) {
  const entry = fuzzyForGeocoder(toc)
  const schema = entry && extensionSchema(await entriesAsSql(dumpPath, `${entry}\n`))
  return schema ? { PGOPTIONS: `-c search_path=pg_catalog,${schema}` } : undefined
}

/** SQL that follows a restore, in the same transaction. `parts` is what filterToc() made of it. */
const afterRestore = async (parts, dumpPath) =>
  tailSql(parts, {
    script: await scriptText('./after-restore.sql'),
    entries: (toc) => entriesAsSql(dumpPath, toc),
  })

/**
 * A backup leaves out who owns `public`. Without it the owner of the project could not make
 * tables there. It is read from the database that is replaced.
 */
async function publicOwnerSql(database) {
  const [owner] = await sql(
    `select nspowner::regrole from pg_namespace where nspname = 'public'`,
    { database }
  )
  return owner ? `alter schema public owner to ${owner[0]};\n` : ''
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

/** The major version of a database server, as a number. */
async function serverMajor(server) {
  const [[number]] = await sql('show server_version_num', { database: 'template1', server })
  return Math.floor(Number(number) / 10000)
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
/** A file that a backup lists, where Storage has it: an upload or a part of an analytics table. */
const liveFile = (listed, root = STORAGE) => storedFile(root, storageSub(), listed)
const keptRoot = (root = STORAGE) => path.join(root, KEPT, 'files')

/** Whether Storage keeps this project's files in an S3 bucket and not in its volume. */
async function filesOutside() {
  const text = await readFile('/service-config/storage-place.env', 'utf8').catch(() => '')
  return /^STORAGE_BACKEND='s3'$/m.test(text)
}

const parseFileList = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

async function readFileList(dir, name) {
  const text = await readFile(path.join(dir, backupParts(name).files), 'utf8').catch(() => '')
  return parseFileList(text)
}

/** The files there were just before the last restore, for as long as that can be undone. */
const UNDO_FILES = 'undo.files'
const readUndoList = async (dir) =>
  parseFileList(await readFile(path.join(dir, UNDO_FILES), 'utf8').catch(() => ''))

const toFileList = (found) => {
  const lines = [...found].map(([p, s]) => JSON.stringify({ p, s }))
  return lines.length ? lines.join('\n') + '\n' : ''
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

/** Everything of a project that Storage keeps as files, under the paths a backup lists. */
async function* liveFiles() {
  yield* walk(path.join(STORAGE, storageSub()))
  // A file of a table is finished under another name and then gets its own
  for await (const file of walk(path.join(STORAGE, DATA_BUCKET))) {
    if (!file.endsWith('.partial')) yield `${ANALYTICS_FILES}/${file}`
  }
}

/** Brings the files of a project on a joined server here, where the rest works on them. */
async function bringRemoteFiles() {
  const rows = await sql(
    `select json_build_object('bucket', bucket_id, 'name', name, 'version', version,
       'size', (metadata->>'size')::bigint, 'old', to_jsonb(o)->>'archived_at' is not null)
     from storage.objects o where version is not null and metadata is not null
       and coalesce(to_jsonb(o)->>'is_delete_marker', 'false') = 'false'`
  )
  const { unknown } = await mirrorFiles({
    base: REMOTE_STORAGE,
    key: env.SOCKET_SECRET_SERVICE,
    root: path.join(STORAGE, storageSub()),
    files: rows.map((row) => JSON.parse(row.join('\t'))),
    assertRoom: async (bytes) => {
      const free = await freeBytes(STORAGE)
      if (free < bytes + MIN_FREE_BYTES) {
        throw new Error(
          `Not enough disk space on this server for the project's files: ${toGb(free)} GB free, ${toGb(bytes + MIN_FREE_BYTES)} GB needed.`
        )
      }
    },
  })
  if (unknown.length) console.error(`${unknown.length} rows of storage.objects name no file`)
}

/** Studio removes a deleted project's backups, with the files that were brought here. */
async function letStudioRemoveFiles() {
  if (REMOTE_STORAGE) await ownTree(BACKUPS, STORAGE)
}

/**
 * Keeps every uploaded file, and every file of an analytics table, as it is now. A kept
 * file is a second name for the same data inside the storage volume: it takes no extra
 * space, and it stays when the app deletes or replaces the original.
 */
async function keepFiles(found, onProgress) {
  const kept = keptRoot()
  if (REMOTE_STORAGE) await bringRemoteFiles()
  for await (const relative of liveFiles()) {
    if (found.has(relative)) continue
    const target = path.join(kept, relative)
    let info
    try {
      info = await stat(liveFile(relative))
      if (!(await exists(target))) {
        await mkdir(path.dirname(target), { recursive: true })
        await link(liveFile(relative), target)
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
  // Undoing the last restore brings back rows that may need files deleted after it
  if ((await readJson(path.join(dir, 'restore.json')))?.before) {
    for (const { p } of await readUndoList(dir)) wanted.add(p)
  } else {
    await rm(path.join(dir, UNDO_FILES), { force: true })
  }
  const kept = keptRoot()
  // While the project can go back to any minute, a file may be wanted by a minute that no
  // backup lists. A file is kept for as long as that goes back, counted from its last change.
  const pitr = await readJson(path.join(dir, 'pitr.json'))
  const keepAfter = pitr?.enabled ? Date.now() - pitrDays() * DAY_MS : Infinity
  let removed = 0
  for await (const relative of walk(kept)) {
    if (wanted.has(relative)) continue
    if (keepAfter !== Infinity) {
      const info = await stat(path.join(kept, relative)).catch(() => null)
      if (info && info.ctimeMs > keepAfter) continue
    }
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

/** The database of a joined server has its key there, so it is asked for through the database. */
const readRemoteVaultKey = async () =>
  (await sql(`select pg_read_file('/etc/postgresql-custom/${VAULT_KEY}')`))[0]?.[0] ?? null

/** Where that key is kept beside the backups of such a project, for a restore without it. */
const keptVaultKey = (ref) => path.join(BACKUPS, backupDirOf(ref), 'vault.key')

async function keepRemoteVaultKey(ref) {
  const key = await readRemoteVaultKey().catch(() => null)
  if (!key) return
  const file = keptVaultKey(ref)
  await writeFile(`${file}.tmp`, key, { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

/** What is not in the database and not in the files, and a restore on another server needs. */
async function readSecrets(ref) {
  const secrets = {
    jwtSecret: env.SOCKET_SECRET_JWT || null,
    anonKey: env.SOCKET_SECRET_ANON || null,
    serviceKey: env.SOCKET_SECRET_SERVICE || null,
    vaultKey: await (REMOTE_STORAGE
      ? readRemoteVaultKey()
      : readFile(path.join(DB_CONFIG, VAULT_KEY), 'utf8')
    ).catch(() => null),
    authConfig: {},
    // What Socket's own records in the default database are sealed with
    serverKeys:
      ref === 'default' ? ((await readJson(path.join(BACKUPS, 'server-keys.json')))?.keys ?? null) : null,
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

/**
 * @param {object} input
 * @param {(fields: object) => void} [input.report]  given when the backup is a step of another
 *   job, which then shows how far it is and stays the one that runs
 * @returns {Promise<string>} the name of the backup
 */
async function runBackup({ ref, kind, report }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await ownAs(BACKUPS, dir, path.dirname(dir))
  const offsite =
    report || env.SOCKET_JOB_OFFSITE === 'off'
      ? null
      : await readOffsite().catch((error) => ({ error }))
  if (REMOTE_STORAGE) await mkdir(STORAGE, { recursive: true, mode: 0o700 })
  const hasStorage = await exists(STORAGE)

  const now = new Date()
  const name = toBackupName(now, kind)
  const parts = backupParts(name)
  const status = createStatus({
    dir,
    report,
    type: 'backup',
    ref,
    extra: { backup: name, kind },
    steps: [
      ['database', 'Database'],
      ['files', 'Uploaded files and analytics tables'],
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
    if (hasStorage && !(await filesOutside())) await keepFiles(found, () => {})
    if (REMOTE_STORAGE) await keepRemoteVaultKey(ref)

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
    await beforeDump()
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
    // Asked again: files may have been moved while the database was read
    const outside = await filesOutside()
    if (outside) {
      // What is left on this server is an older copy, and calling that a backup would mislead
      await writeFile(path.join(dir, parts.files), '', { mode: 0o600 })
      await status.skip('files', 'The files are in an S3 bucket and are not part of this backup')
    } else if (!hasStorage) {
      await status.skip('files', 'This project has no storage volume')
    } else {
      // Again, for what was uploaded while the database was read
      await keepFiles(found, (count) => status.progress('files', { done: count }))
      await writeFile(path.join(dir, parts.files), toFileList(found), { mode: 0o600 })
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
        postgres: await serverMajor(),
        bytes: written,
        sizeBytes: Number(databaseSize),
        sha256: await sha256File(partial),
      },
      files: hasStorage && !outside
        ? {
            included: true,
            count: found.size,
            bytes: [...found.values()].reduce((a, b) => a + b, 0),
          }
        : { included: false, outside },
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
    await letStudioRemoveFiles()
    await status.done('cleanup', { done: expired.length, unit: 'backups' })

    if (offsiteError) {
      await writeJson(path.join(dir, 'last-error.json'), {
        message: `The backup is on this server, but the copy to the off-server storage failed: ${offsiteError.message}`,
        at: now.toISOString(),
      })
    }
    await status.finish()
    return name
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {})
    await letStudioRemoveFiles().catch(() => {})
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
/**
 * The container a project's database runs in. For the default project that is another one than
 * the service its apps connect to, once the database has moved to a newer Postgres.
 */
const databaseOf = (ref) =>
  (ref === env.SOCKET_JOB_REF ? env.SOCKET_JOB_DB : env.SOCKET_JOB_SOURCE_DB) ||
  containerOf(ref, 'db')
/** What talks to a project's database and is started again after it was replaced. */
const dependants = (ref) =>
  ref === 'default'
    ? ['auth', 'rest', 'storage', 'meta', 'realtime', 'project-api', 'project-worker'].map(
        (role) => `${prefix}${role}`
      )
    : ['auth', 'rest', 'storage', 'ai-api', 'ai-worker'].map((role) => `socket-${ref}-${role}`)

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

/**
 * The AI service of the default project changes tables of an older version only after the
 * `ai-backup` service has saved them, which Compose starts with an update alone. A backup from
 * before such a change needs it here. With tables of this version it ends at once.
 */
async function saveAiTables(ref) {
  const name = `${prefix}ai-backup`
  if (ref !== 'default' || !(await inspectContainer(name))) return
  await docker('POST', `/containers/${name}/start`)
  const deadline = Date.now() + 600 * 1000
  let state
  while ((state = (await inspectContainer(name))?.State)?.Running) {
    if (Date.now() > deadline) break
    await sleep(1000)
  }
  if (state?.Running || state?.ExitCode !== 0) {
    const why = state?.Running ? 'It was not done after 600 seconds.' : `It ended with code ${state?.ExitCode}.`
    throw new Error(
      `The AI tables of this backup could not be saved before their update. ${why} ` +
        `"docker logs ${name}" says more, for example that the disk is full.`
    )
  }
}

/**
 * Restarts the database and what depends on it, and waits until all of it answers.
 * `aiTables: false` is for data that ran a moment ago: its AI tables are of this version.
 */
async function restartServices(ref, { aiTables = true } = {}) {
  const db = databaseOf(ref)
  // The background workers of pg_net and pg_cron still look at the database they started with
  await docker('POST', `/containers/${db}/restart?t=60`)
  await waitReady(db)
  await waitDatabase()
  if (aiTables) await saveAiTables(ref)
  const running = []
  for (const name of dependants(ref)) {
    const info = await inspectContainer(name)
    if (!info?.State?.Running) continue
    await docker('POST', `/containers/${name}/restart?t=20`)
    running.push(name)
  }
  for (const name of running) await waitReady(name, 180)
}

/** Takes every connection off a database and lets nobody in. */
const closeSql = (from) => `
alter database ${ident(from)} with allow_connections false;
select pg_terminate_backend(pid) from pg_stat_activity where datname = ${literal(from)};
do $$ begin
  for attempt in 1..100 loop
    exit when not exists (select from pg_stat_activity where datname = ${literal(from)});
    perform pg_sleep(0.1);
    perform pg_stat_clear_snapshot();
  end loop;
end $$;
`

/** The same, and gives it another name. */
const renameSql = (from, to) => `${closeSql(from)}alter database ${ident(from)} rename to ${ident(to)};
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
 * Puts back every file the backup lists and the storage volume lacks. Nothing
 * that is there now is removed, so this needs no undo. `needsOffsite` says that the backup
 * came from the off-server storage, so its files must be readable there.
 */
async function restoreFiles({ files, sourceRoot, offsite, needsOffsite, scope, status }) {
  let done = 0
  let copied = 0
  let lost = 0
  status.progress('files', { done: 0, total: files.length, unit: 'files' })
  for (const file of files) {
    const target = liveFile(file.p)
    if (!(await exists(target))) {
      await mkdir(path.dirname(target), { recursive: true })
      const kept = path.join(keptRoot(sourceRoot), file.p)
      const other = liveFile(file.p, sourceRoot)
      if (await exists(kept)) {
        // The same volume: a second name. Another volume: a copy.
        if (sourceRoot === STORAGE) await link(kept, target)
        else await copyFile(kept, target)
        copied++
      } else if (sourceRoot !== STORAGE && (await exists(other))) {
        // Newer than the last look at the other project's files
        await copyFile(other, target)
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
          // The backup is on this server from now on, and so are the files it lists
          if (sourceRoot === STORAGE) {
            await mkdir(path.dirname(kept), { recursive: true })
            await link(target, kept)
          }
          copied++
        } catch (error) {
          await rm(partial, { force: true })
          if (needsOffsite && error.status !== 404) throw error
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
 * knows both, so they are written again. A file of an analytics table needs its owner only.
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
  // Not simply its first volume: the container also has one with its settings
  const root = storageRootOf(info)
  const script = `
import json, os
root = ${JSON.stringify(root)}
live = os.path.join(root, ${JSON.stringify(storageSub())})
owner = os.stat(root)
for folder, folders, files in os.walk(os.path.join(root, ${JSON.stringify(DATA_BUCKET)})):
    for path in [folder] + [os.path.join(folder, name) for name in files]:
        if os.lstat(path).st_uid != owner.st_uid:
            os.lchown(path, owner.st_uid, owner.st_gid)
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

/**
 * The roles of another project that this one lacks. A backup names the owners of tables and
 * who may use them, but does not hold the roles themselves.
 */
async function bringRoles({ fromRef, database, withSettings }) {
  // A login the Supabase CLI made for an hour is left behind, unless something is its own
  const answer = JSON.parse(await sqlIn(
    fromRef,
    `select json_build_object(
       'roles', (select coalesce(json_agg(json_build_object('name', rolname, 'options', concat_ws(' ',
            case when rolsuper then 'SUPERUSER' else 'NOSUPERUSER' end,
            case when rolinherit then 'INHERIT' else 'NOINHERIT' end,
            case when rolcreaterole then 'CREATEROLE' else 'NOCREATEROLE' end,
            case when rolcreatedb then 'CREATEDB' else 'NOCREATEDB' end,
            case when rolreplication then 'REPLICATION' else 'NOREPLICATION' end,
            case when rolbypassrls then 'BYPASSRLS' else 'NOBYPASSRLS' end,
            case when rolcanlogin then 'LOGIN' else 'NOLOGIN' end,
            'CONNECTION LIMIT ' || rolconnlimit)) order by oid), '[]') from pg_roles r
          where rolname !~ '^pg_' and (rolname !~ '^cli_login_' or exists
            (select from pg_shdepend where refclassid = 'pg_authid'::regclass and refobjid = r.oid))),
       'members', (select coalesce(json_agg(json_build_object('role', r.rolname, 'member', m.rolname, 'admin', admin_option)), '[]')
          from pg_auth_members join pg_roles r on r.oid = roleid join pg_roles m on m.oid = member),
       'settings', (select coalesce(json_agg(json_build_object('role', r.rolname,
            'inDatabase', setdatabase <> 0, 'setting', setting)), '[]')
          from pg_db_role_setting left join pg_roles r on r.oid = setrole, unnest(setconfig) setting
         where setdatabase in (0, (select oid from pg_database where datname = current_database())))
     )`
  ))
  const known = (await sql('select rolname from pg_roles')).map(([name]) => name)
  const script = rolesSql({
    roles: answer.roles,
    known,
    members: answer.members,
    settings: withSettings ? answer.settings : [],
    database,
  })
  if (script) await sqlScript(script, { database: 'template1' })
}

/** Restores the listed entries of a backup into a database: all of them, or none. */
async function restoreEntries({
  dumpPath,
  tocPath,
  database,
  server,
  onEntry = () => {},
  first = '',
  tail = '',
}) {
  // The read-scope group has to exist before the restore's grants reach it (see the note on
  // ENSURE_READ_GROUP_SQL). Runs on template1 of the same cluster, so the role is in place cluster-wide.
  await sqlScript(ENSURE_READ_GROUP_SQL, { database: 'template1', server })
  // A backup names roles and does not hold them, so those that are missing here are made first
  const toc = await readFile(tocPath, 'utf8')
  const schema = await entriesAsSql(dumpPath, toc, ['--schema-only'])
  const roles = missingRolesSql(namedRoles(`${schema}\n${tail}`))
  const extra = await writerOptions(dumpPath, toc)
  const reader = pgTool(
    'pg_restore',
    ['--verbose', `--use-list=${tocPath}`, '--file=-', dumpPath],
    {
      onStderrLine: (line) => {
        if (/^pg_restore: (creating|processing data for table)/.test(line)) onEntry()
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
    { database, server, extra }
  )
  writer.child.stdout.resume()
  const feed = (async () => {
    writer.child.stdin.write(roles)
    await pipeline(reader.child.stdout, dropLines(UNKNOWN_TO_OLDER_SERVERS), writer.child.stdin, {
      end: false,
    })
    // psql commits when its input ends, so its input ends only after the backup was read whole
    await reader.done
    writer.child.stdin.end(`\n${tail}\n`)
  })().catch((error) => {
    writer.child.kill()
    throw error
  })
  const results = await Promise.allSettled([writer.done, feed])
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
}

/**
 * What a copy must not carry over from the project it was made of: schemas that belong to
 * something else in its database.
 */
const settleCopy = (dropSchemas) =>
  dropSchemas.map((name) => `drop schema if exists ${ident(name)} cascade;`).join('\n')

/** The server's own lists, which only the default project's database has. */
const FORGET_SERVER = `
  drop schema if exists _socket_metadata cascade;
  do $$ declare item regclass; begin
    for item in select c.oid::regclass from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('_realtime', '_supavisor') and c.relkind in ('r', 'p')
        and c.relname <> 'schema_migrations'
    loop execute format('truncate %s cascade', item); end loop;
  end $$;
`

async function runRestore({
  ref,
  name,
  source,
  fromRef,
  moment = null,
  copy = false,
  dropSchemas = [],
}) {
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
    extra: { backup: name, source, fromRef, ...(moment ? { moment: moment.toISOString() } : {}) },
    steps: [
      ...(moment ? [['rebuild', 'Rebuild the database as it was at that minute']] : []),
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

    // ---- A chosen minute becomes a backup first
    if (moment) {
      await status.start('rebuild', { bytes: 0 })
      await mkdir(sourceDir, { recursive: true, mode: 0o700 })
      await buildMoment({
        fromRef,
        moment,
        sourceDir,
        name,
        status,
        storageRoot: inPlace ? STORAGE : SOURCE_STORAGE,
      })
      await status.done('rebuild')
    }

    // ---- Fetch
    let secrets = null
    if (!offsite && !inPlace) {
      // Another project of this server has a Vault key of its own
      const vaultKey = await readFile(path.join(SOURCE_DB_CONFIG, VAULT_KEY), 'utf8')
        .catch(() => readFile(keptVaultKey(fromRef), 'utf8'))
        .catch(() => null)
      if (vaultKey) secrets = { vaultKey }
    }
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
    const parsed = filterToc(rawToc)
    const { toc, late, entries, major, extensions } = parsed
    const here = await serverMajor()
    const refused = whyNotHere({
      major,
      extensions,
      here,
      available: (await sql('select name from pg_available_extensions')).map(([item]) => item),
    })
    if (refused) throw new Error(`${refused} Nothing was changed.`)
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
      `select json_build_object('role', case setrole when 0 then null else setrole::regrole::text end,
                                'setting', setting)
         from pg_db_role_setting, unnest(setconfig) setting
        where setdatabase = (select oid from pg_database where datname = ${literal(database)})`,
      { database: 'template1' }
    )
    const grants = await sql(
      `select format('grant %s on database %I to %s;', privilege_type, ${literal(restoring)},
                     case grantee when 0 then 'public' else grantee::regrole::text end)
         from pg_database, aclexplode(datacl) where datname = ${literal(database)}`,
      { database: 'template1' }
    )
    const own = [
      ...settings
        .map((row) => JSON.parse(row.join('\t')))
        .map(({ role, setting }) =>
          role === null
            ? `alter database ${ident(restoring)} ${setClause(setting)};`
            : `alter role ${role} in database ${ident(restoring)} ${setClause(setting)};`
        ),
      ...grants.map((row) => row.join('\t')),
    ]
    if (own.length) await sqlScript(own.join('\n'), { database: 'template1' })
    if (!inPlace) await bringRoles({ fromRef, database: restoring, withSettings: copy })

    let restored = 0
    await restoreEntries({
      dumpPath,
      tocPath,
      database: restoring,
      onEntry: () => status.progress('database', { done: Math.min(++restored, entries) }),
      tail: (await publicOwnerSql(database)) + (await afterRestore(parsed, dumpPath)),
    })
    // A project of its own does not carry the server's list of projects
    if (ref !== 'default' && fromRef === 'default') {
      await sqlScript(FORGET_SERVER, { database: restoring })
    }
    if (dropSchemas.length) await sqlScript(settleCopy(dropSchemas), { database: restoring })
    // A dashboard session that was signed out after the backup stays signed out
    if (ref === 'default' && inPlace) {
      const ownBackup = !manifest?.serverId || manifest.serverId === (await serverId())
      if (ownBackup) {
        // People removed, passwords changed and tokens ended after the backup stay so. When this
        // cannot be done the restore stops here, and nothing has changed yet.
        await keepDashboardAccess(restoring).catch((error) => {
          throw new Error(
            `The logins of the dashboard could not be kept as they are today, so the backup was not restored: ${error.message}`
          )
        })
      } else {
        await copyMetadataTables(['dashboard_signed_out'], restoring).catch(() => {})
      }
    }
    // A backup from before vector and analytics buckets lacks what Storage needs for them.
    // Storage starts without it too, so a statement that fails is passed over.
    for (const statement of STORAGE_PREPARE_SQL) {
      await sqlScript(`set client_min_messages = warning; ${statement};`, {
        database: restoring,
      }).catch((error) => console.error(`${statement}: ${error.message}`))
    }
    await sqlScript('analyze;', { database: restoring }).catch(() => {})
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
    // The files as they are now, so that an undo finds those that are deleted after the restore
    if (inPlace && (await exists(STORAGE))) {
      const found = new Map()
      await keepFiles(found, () => {})
      await writeFile(path.join(dir, UNDO_FILES), toFileList(found), { mode: 0o600 })
      await ownAs(BACKUPS, path.join(dir, UNDO_FILES))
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
    // Scheduled jobs need the database under its final name. In a copy they start switched
    // off: they would do the work of the project a second time.
    if (late) {
      await writeFile(tocPath, late)
      await restoreEntries({
        dumpPath,
        tocPath,
        database,
        tail: copy ? 'update cron.job set active = false;' : '',
      })
    }
    await rm(tocPath, { force: true })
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
    if (offsite && secrets && manifest?.serverId !== (await serverId())) {
      const differs =
        (secrets.jwtSecret && secrets.jwtSecret !== env.SOCKET_SECRET_JWT) ||
        (secrets.anonKey && secrets.anonKey !== env.SOCKET_SECRET_ANON)
      record.otherServer = {
        keysDiffer: !!differs,
        jwtSecret: differs ? secrets.jwtSecret : null,
        anonKey: differs ? secrets.anonKey : null,
        serviceKey: differs ? secrets.serviceKey : null,
        serverKeys: secrets.serverKeys ?? null,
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
        // Also for a backup on this server, when a file it lists is no longer here
        offsite: offsite ?? (await readOffsite().catch(() => null)),
        needsOffsite: !!offsite,
        scope,
        status,
      })
    }
    await status.done(
      'files',
      manifest?.files?.outside
        ? { note: 'The files were in an S3 bucket and are not part of this backup' }
        : filesResult.lost
          ? { note: `${filesResult.lost} files are in no copy` }
          : {}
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
        await restartServices(ref, { aiTables: false }).catch(() => {})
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
 * Copies tables of Socket's own from the current database into the restored one, structure and
 * rows, in place of what the backup held.
 */
async function copyMetadataTables(names, restoring) {
  const present = []
  for (const name of names) {
    const table = `_socket_metadata.${name}`
    if ((await sql(`select to_regclass('${table}') is not null`))[0]?.[0] === 't') present.push(table)
  }
  if (!present.length) return
  const [[hasSchema]] = await sql(`select to_regnamespace('_socket_metadata') is not null`, {
    database: restoring,
  })
  if (hasSchema !== 't') return
  const reader = pgTool('pg_dump', [
    ...present.flatMap((table) => ['--table', table]),
    '--no-comments',
  ])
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
  writer.child.stdin.write(`drop table if exists ${present.join(', ')} cascade;\n`)
  await Promise.all([
    pipeline(reader.child.stdout, dropLines(UNKNOWN_TO_OLDER_SERVERS), writer.child.stdin),
    reader.done,
    writer.done,
  ])
}

/**
 * Who may use the dashboard is a matter of today, not of the day of the backup: a restore must
 * not let a person back in who was removed since, bring back an old password or switch two-step
 * sign-in off, or revive a token that was deleted. So logins, roles, tokens, connected apps and
 * the audit log stay as they are now. Links of invitations and password resets that the backup
 * holds end, because nobody can tell which of them were withdrawn since.
 */
async function keepDashboardAccess(restoring) {
  await copyMetadataTables(ACCESS_TABLES, restoring)
  // Roles belong to organizations, and an organization made after the backup is not in it
  if ((await sql(`select to_regclass('_socket_metadata.dashboard_users') is not null`))[0]?.[0] !== 't')
    return
  const [[members]] = await sql(
    `select encode(convert_to(coalesce(json_agg(m), '[]'::json)::text, 'UTF8'), 'hex')
       from _socket_metadata.organization_members m`
  )
  await sqlScript(membersScript(Buffer.from(members, 'hex').toString('utf8')), {
    database: restoring,
  })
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
      ['files', 'Put back files deleted since the restore'],
      ['services', 'Start the services again'],
    ],
  })
  try {
    if (!record?.before || record.state !== 'restored' || !(await databaseExists(record.before))) {
      throw new Error('There is no restore to undo: the data from before it is no longer kept.')
    }
    await status.start('swap')
    // Going back a step does not bring back a login that was removed since the restore either
    if (ref === 'default') {
      // Nobody can connect to the data kept from before a restore, this job included
      await sqlScript(`alter database ${ident(record.before)} with allow_connections true;`, {
        database: 'template1',
      })
      try {
        await keepDashboardAccess(record.before)
      } finally {
        await sqlScript(closeSql(record.before), { database: 'template1' })
      }
    }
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
    await status.start('files')
    if (await exists(STORAGE)) {
      await restoreFiles({
        files: await readUndoList(dir),
        sourceRoot: STORAGE,
        status,
      })
    }
    await rm(path.join(dir, UNDO_FILES), { force: true })
    await status.done('files')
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

// ---------------------------------------------------------------------------
// Going back to a minute
//
// PostgreSQL hands every finished piece of its change log (WAL) to archive.sh, which stores
// it with WAL-G in a folder of the database's settings volume. WAL-G is part of the image of
// Postgres 15. That of 17 does not have it, so it is put beside the script from a copy that
// Socket's own image carries. A full copy of the data folder is made there once a day. A chosen minute is rebuilt
// in a second, short-lived database container from the full copy before it plus the changes
// up to it, read out as an ordinary backup, and restored the way every backup is: beside the
// current data, with a switch and a way back.
// ---------------------------------------------------------------------------

const walDir = () => path.join(DB_CONFIG, WAL_FOLDER)
const WALG_ENV = [
  `WALG_FILE_PREFIX=${WAL_FOLDER_IN_DB}/archive`,
  'PGHOST=127.0.0.1',
  'PGUSER=supabase_admin',
  'PGDATABASE=postgres',
  `PGOPTIONS=${OWN_FUNCTIONS_ONLY}`,
]

/** Socket's own copy of WAL-G with the libraries it needs, for images that lack it. */
const WALG_COPY = env.SOCKET_WALG_DIR || '/app/wal-g'

/** Runs WAL-G inside a project's database container, as the user that owns the data. */
async function walg(ref, args) {
  const result = await execIn(
    databaseOf(ref),
    ['sh', '-c', `${walgCommand()} "$@"`, 'sh', ...args],
    WALG_ENV,
    { user: 'postgres' }
  )
  if (result.exitCode !== 0) {
    const lines = result.output.trim().split('\n')
    throw new Error(lines.at(-1)?.replace(/^ERROR: \S+ \S+ /, '') || `wal-g ${args[0]} failed`)
  }
  return result.output
}

/** One statement in a project's database, asked from inside its container. */
async function sqlIn(ref, query) {
  const result = await execIn(
    databaseOf(ref),
    ['psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-c', query],
    ['PGHOST=127.0.0.1', 'PGUSER=supabase_admin', 'PGDATABASE=postgres', `PGOPTIONS=${OWN_FUNCTIONS_ONLY}`]
  )
  if (result.exitCode !== 0) throw new Error(result.output.trim().split('\n').at(-1))
  return result.output.trim()
}

async function folderBytes(dir) {
  let total = 0
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += await folderBytes(full)
    else total += (await stat(full).catch(() => ({ size: 0 }))).size
  }
  return total
}

async function ownTree(reference, dir) {
  const { uid, gid } = await stat(reference)
  const visit = async (item) => {
    await chown(item, uid, gid)
    for (const entry of await readdir(item, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await visit(path.join(item, entry.name))
      else await chown(path.join(item, entry.name), uid, gid)
    }
  }
  await visit(dir)
}

const readGap = async () =>
  (await readFile(path.join(walDir(), 'gap'), 'utf8').catch(() => '')).trim() || null

/** Puts WAL-G beside the script when the database image does not have it. */
async function bringWalg(ref) {
  const own = await execIn(databaseOf(ref), ['sh', '-c', 'command -v wal-g'])
  if (own.exitCode === 0) return
  const from = path.join(WALG_COPY, 'wal-g')
  const target = path.join(walDir(), 'bin')
  if (!(await exists(from))) {
    throw new Error('The database image of this project has no WAL-G, which saves the changes.')
  }
  const [mine, there] = await Promise.all(
    [from, path.join(target, 'wal-g')].map((file) => stat(file).catch(() => null))
  )
  if (there?.size === mine.size && (await exists(path.join(target, 'complete')))) return
  await rm(target, { recursive: true, force: true })
  await cp(WALG_COPY, target, { recursive: true, dereference: true })
  await writeFile(path.join(target, 'complete'), '')
}

async function writeWalFiles(ref) {
  const dir = walDir()
  await mkdir(path.join(dir, 'archive'), { recursive: true })
  await bringWalg(ref)
  await writeFile(path.join(dir, 'archive.sh'), archiveScript(), { mode: 0o755 })
  await writeFile(
    path.join(dir, 'settings'),
    `MAX_KB=${Math.floor(pitrMaxBytes() / 1024)}\nMIN_FREE_KB=${Math.floor((2 * GB) / 1024)}\n`,
    { mode: 0o644 }
  )
  await ownTree(DB_CONFIG, dir)
}

async function writeWalSettings(enabled) {
  const file = path.join(DB_CONFIG, 'wal-g.conf')
  const text = await readFile(file, 'utf8').catch(() => '')
  await writeFile(`${file}.socket-tmp`, walSettings(text, enabled), { mode: 0o644 })
  await ownAs(DB_CONFIG, `${file}.socket-tmp`)
  await rename(`${file}.socket-tmp`, file)
}

/** A full copy of the data folder, taken while the database runs. */
async function makeFullCopy(ref) {
  const [[size]] = await sql('select sum(pg_database_size(datname)) from pg_database')
  const free = await freeBytes(DB_CONFIG)
  if (free < Number(size) + 2 * GB) {
    throw new Error(
      `Not enough disk space for a full copy: ${toGb(free)} GB free, ${toGb(Number(size) + 2 * GB)} GB needed.`
    )
  }
  await walg(ref, ['backup-push', '/var/lib/postgresql/data'])
}

/** Writes what the dashboard shows about going back to a minute. */
async function writePitrState(ref, dir, change = {}) {
  const previous = (await readJson(path.join(dir, 'pitr.json'))) ?? {}
  const state = { ...previous, ...change }
  if (state.enabled) {
    const copies = parseFullCopies(
      await walg(ref, ['backup-list', '--detail', '--json']).catch(() => '')
    )
    Object.assign(state, {
      from: copies[0]?.finishedAt ?? null,
      fullCopies: copies.length,
      lastFullCopyAt: copies.at(-1)?.finishedAt ?? null,
      archiveBytes: await folderBytes(path.join(walDir(), 'archive')),
      maxBytes: pitrMaxBytes(),
      days: pitrDays(),
      gapAt: await readGap(),
    })
  }
  state.checkedAt = new Date().toISOString()
  await writeJson(path.join(dir, 'pitr.json'), state)
  await ownAs(BACKUPS, path.join(dir, 'pitr.json'))
  return state
}

async function runPitrOn({ ref }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await ownAs(BACKUPS, dir, path.dirname(dir))
  const status = createStatus({
    dir,
    type: 'pitr-on',
    ref,
    steps: [
      ['settings', 'Tell the database to save every change'],
      ['restart', 'Restart the database once'],
      ['copy', 'Make the first full copy'],
    ],
  })
  try {
    if (!(await exists(DB_CONFIG))) {
      throw new Error('This database has no settings volume, so its changes cannot be saved.')
    }
    await status.start('settings')
    // Starting again leaves nothing of an earlier time behind: a change log with a hole is of no use
    await rm(path.join(walDir(), 'archive'), { recursive: true, force: true })
    await rm(path.join(walDir(), 'gap'), { force: true })
    await writeWalFiles(ref)
    await walg(ref, ['--version'])
    await writeWalSettings(true)
    await status.done('settings')

    await status.start('restart')
    const [[mode]] = await sql('show archive_mode')
    if (mode === 'on') {
      await sql('select pg_reload_conf()')
      await status.skip('restart', 'The database already saves changes')
    } else {
      await restartServices(ref, { aiTables: false })
      const [[now]] = await sql('show archive_mode')
      if (now !== 'on') throw new Error('The database did not take the new setting.')
      await status.done('restart')
    }

    await status.start('copy')
    await makeFullCopy(ref)
    await status.done('copy')
    await writePitrState(ref, dir, {
      enabled: true,
      enabledAt: new Date().toISOString(),
      error: null,
    })
    await status.finish()
  } catch (error) {
    // Half on is worse than off: PostgreSQL would call a command that saves nothing usable
    await writeWalSettings(false).catch(() => {})
    await sql('select pg_reload_conf()').catch(() => {})
    await rm(path.join(walDir(), 'archive'), { recursive: true, force: true }).catch(() => {})
    await writePitrState(ref, dir, { enabled: false, error: error.message }).catch(() => {})
    await status.finish(error)
    throw error
  }
}

async function runPitrOff({ ref }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  if (await exists(DB_CONFIG)) {
    await writeWalSettings(false)
    await sql('select pg_reload_conf()')
    await rm(walDir(), { recursive: true, force: true })
  }
  await writeJson(path.join(dir, 'pitr.json'), {
    enabled: false,
    disabledAt: new Date().toISOString(),
    checkedAt: new Date().toISOString(),
  })
  await ownAs(BACKUPS, path.join(dir, 'pitr.json'))
}

/**
 * Keeps the saved changes usable and inside their limits. Runs every few minutes and ends
 * within seconds, except on the day's full copy.
 */
async function runPitrTick({ ref }) {
  const dir = path.join(BACKUPS, backupDirOf(ref))
  const state = await readJson(path.join(dir, 'pitr.json'))
  if (!state?.enabled) return
  // A database too large for the limit is not copied in full again every few minutes
  if (
    state.paused?.maxBytes === pitrMaxBytes() &&
    Date.now() - new Date(state.paused.at).getTime() < DAY_MS
  ) {
    return
  }
  let error = null
  let paused = null
  try {
    // An update of Socket or a new limit: the script and its numbers follow
    await writeWalFiles(ref)
    const now = new Date()
    let copies = parseFullCopies(
      await walg(ref, ['backup-list', '--detail', '--json']).catch(() => '')
    )
    const gapAt = await readGap()
    const used = await folderBytes(path.join(walDir(), 'archive'))
    const nearlyFull = used > pitrMaxBytes() * 0.8

    if (gapAt) {
      // Changes were dropped, so nothing saved before now leads anywhere. Start over.
      await rm(path.join(walDir(), 'archive'), { recursive: true, force: true })
      await mkdir(path.join(walDir(), 'archive'), { recursive: true })
      await ownTree(DB_CONFIG, walDir())
      await rm(path.join(walDir(), 'gap'), { force: true })
      copies = []
    }
    if (fullCopyIsDue({ copies, gapAt: null, now }) || nearlyFull) {
      await makeFullCopy(ref)
      copies = parseFullCopies(await walg(ref, ['backup-list', '--detail', '--json']))
    }
    if (copies.length > 1) {
      if (nearlyFull) {
        await walg(ref, ['delete', 'retain', 'FULL', '1', '--confirm'])
      } else {
        const oldest = new Date(now.getTime() - pitrDays() * DAY_MS).toISOString()
        // Keeps the full copy that the oldest wanted minute is rebuilt from
        await walg(ref, ['delete', 'before', 'FIND_FULL', oldest, '--confirm']).catch(() => {})
      }
    }
    if ((await folderBytes(path.join(walDir(), 'archive'))) > pitrMaxBytes()) {
      error = `One full copy of this database is larger than the space allowed for saved changes (SOCKET_PITR_MAX_GB, now ${toGb(pitrMaxBytes())} GB). Until that is raised, this project cannot go back to a minute.`
      // Nothing is saved while it does not fit: the marker makes archive.sh drop every piece
      paused = { maxBytes: pitrMaxBytes(), at: now.toISOString() }
      await writeFile(path.join(walDir(), 'gap'), `${now.toISOString()}\n`)
      await rm(path.join(walDir(), 'archive'), { recursive: true, force: true })
      await mkdir(path.join(walDir(), 'archive'), { recursive: true })
      await ownTree(DB_CONFIG, walDir())
    } else if (gapAt) {
      error = `The space for saved changes was used up at ${gapAt}. Going back is possible from the new full copy on.`
    }
    // Files that were uploaded since the last look get their second name now
    if (await exists(STORAGE)) await keepFiles(new Map(), () => {})
  } catch (failure) {
    error = failure.message
  }
  await writePitrState(ref, dir, { error, paused })
}

/**
 * Counters of unlogged tables that a rebuild left without a value. Postgres empties unlogged
 * tables when it recovers, and their counters may come back unreadable, which stops pg_dump.
 * Left out of the data, they start from the beginning, like the empty tables they count for.
 */
async function lostSequences(server) {
  const names = await sql(
    `select format('%I.%I', n.nspname, c.relname) from pg_class c
       join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'S' and c.relpersistence = 'u'`,
    { server }
  )
  const lost = []
  for (const [name] of names) {
    const rows = await sql(`select last_value from ${name}`, { server }).catch(() => [])
    if (!rows.length) lost.push(name)
  }
  return lost
}

/**
 * Rebuilds the database of project `fromRef` as it was at `moment` and writes it as a backup
 * named `name` into `sourceDir`. The project itself keeps running and is only read.
 */
async function buildMoment({ fromRef, moment, sourceDir, name, status, storageRoot }) {
  const db = databaseOf(fromRef)
  const temp = `${containerOf(fromRef, 'db')}-moment`
  const password = env.SOCKET_JOB_SOURCE_PGPASSWORD || env.PGPASSWORD
  const parts = backupParts(name)
  const state = await readJson(path.join(sourceDir, 'pitr.json'))
  if (!state?.enabled)
    throw new Error('This project does not save its changes, so it cannot go back to a minute.')
  const gap = await execIn(db, ['cat', `${WAL_FOLDER_IN_DB}/gap`])
  if (gap.exitCode === 0 && gap.output.trim()) {
    throw new Error(
      'The space for saved changes is used up, so recent minutes cannot be rebuilt right now.'
    )
  }
  const copy = pickFullCopy(
    parseFullCopies(await walg(fromRef, ['backup-list', '--detail', '--json'])),
    moment
  )
  if (!copy) {
    throw new Error(
      `That minute is before the earliest one this project can go back to${state.from ? ` (${state.from})` : ''}.`
    )
  }

  // The change log is handed over in pieces. One change after the wanted moment, and a
  // finished piece, make sure that everything up to the moment is among what was saved.
  await sqlIn(fromRef, 'select txid_current()')
  const piece = await sqlIn(fromRef, 'select pg_walfile_name(pg_switch_wal())')
  for (let attempt = 0; ; attempt++) {
    const saved = await sqlIn(
      fromRef,
      "select coalesce(last_archived_wal, '') from pg_stat_archiver"
    )
    if (saved.slice(0, 24) >= piece) break
    if (attempt > 60) throw new Error('The latest changes were not saved within two minutes.')
    await sleep(2000)
  }

  const info = await inspectContainer(db)
  const settingsVolume = (info.Mounts || []).find(
    (mount) => mount.Type === 'volume' && mount.Destination === '/etc/postgresql-custom'
  )?.Name
  const network = Object.keys(info.NetworkSettings?.Networks ?? {})[0]
  if (!settingsVolume || !network)
    throw new Error('The database container is not set up as expected.')

  const liveWal = `/live-config/${WAL_FOLDER}`
  const script = `set -e
C=/etc/postgresql-custom
D=/var/lib/postgresql/data
cp /live-config/pgsodium_root.key /live-config/supautils.conf /live-config/read-replica.conf $C/ 2>/dev/null || true
cp -r /live-config/extension-custom-scripts /live-config/conf.d $C/ 2>/dev/null || true
cat > $C/wal-g.conf <<EOF
archive_mode = off
restore_command = 'WALG_DOWNLOAD_CONCURRENCY=1 WALG_FILE_PREFIX=/live-config/${WAL_FOLDER}/archive ${walgCommand(liveWal)} wal-fetch %f %p'
recovery_target_time = '$SOCKET_MOMENT'
recovery_target_action = 'promote'
EOF
mkdir -p $D
chown -R postgres:postgres $C $D
chmod 700 $D
find $D -mindepth 1 -delete
gosu postgres env WALG_FILE_PREFIX=/live-config/${WAL_FOLDER}/archive sh -c '${walgCommand(liveWal)} backup-fetch "$0" "$1"' $D "$SOCKET_FULL_COPY"
gosu postgres touch $D/recovery.signal
libraries=$(gosu postgres postgres -C shared_preload_libraries -c config_file=/etc/postgresql/postgresql.conf | tr -d ' ' | sed -E 's/(^|,)pg_cron//; s/(^|,)pg_net//; s/^,//')
exec docker-entrypoint.sh postgres -c config_file=/etc/postgresql/postgresql.conf -c log_min_messages=warning -c restart_after_crash=off -c "shared_preload_libraries=$libraries"
`
  await docker('DELETE', `/containers/${temp}?force=true&v=true`, undefined, { allow: [404] })
  try {
    await docker('POST', `/containers/create?name=${temp}`, {
      Image: info.Config.Image,
      Entrypoint: ['bash', '-c', script],
      Env: [`SOCKET_MOMENT=${settingsTime(moment)}`, `SOCKET_FULL_COPY=${copy.name}`],
      Labels: { 'socket.backup-job': 'moment', 'socket.project': fromRef },
      HostConfig: {
        Binds: [`${settingsVolume}:/live-config:ro`],
        Tmpfs: { '/etc/postgresql-custom': 'rw,size=16m' },
        // Postgres takes the end of any child process for a crash, and starts over without the
        // wanted moment. What WAL-G leaves running belongs to this first process instead. Should
        // it ever crash for real, it stops (restart_after_crash) and the job says so.
        Init: true,
        NetworkMode: network,
        RestartPolicy: { Name: 'no' },
        SecurityOpt: ['no-new-privileges:true'],
      },
    })
    await docker('POST', `/containers/${temp}/start`)

    const server = { host: temp, password }
    for (let attempt = 0; ; attempt++) {
      const running = await inspectContainer(temp)
      if (!running?.State?.Running) {
        const { body } = await dockerRaw(
          'GET',
          `/containers/${temp}/logs?stdout=true&stderr=true&tail=30`
        )
        const log = demux(body)
        if (/recovery ended before configured recovery target/.test(log)) {
          throw new Error(
            'The saved changes do not reach that minute yet. Try a minute a little earlier.'
          )
        }
        throw new Error(
          `The copy for that minute did not start: ${log.trim().split('\n').at(-1) ?? ''}`
        )
      }
      const answer = await sql('select pg_is_in_recovery()', { server }).catch(() => null)
      if (answer?.[0]?.[0] === 'f') break
      if (attempt > 1800) throw new Error('Rebuilding that minute took longer than an hour.')
      status.progress('rebuild', {})
      await sleep(2000)
    }
    await beforeDump({ server })

    const [[databaseSize]] = await sql('select pg_database_size(current_database())', { server })
    const partial = path.join(sourceDir, `${parts.dump}.partial`)
    const lost = await lostSequences(server)
    const dump = pgTool(
      'pg_dump',
      ['--format=custom', ...lost.map((name) => `--exclude-table-data=${name}`)],
      { server }
    )
    dump.child.stdin.end()
    let written = 0
    dump.child.stdout.on('data', (chunk) => {
      written += chunk.length
      status.progress('rebuild', { bytes: written })
    })
    const results = await Promise.allSettled([
      pipeline(dump.child.stdout, createWriteStream(partial, { mode: 0o600 })),
      dump.done,
    ])
    const failure = results.reverse().find((result) => result.status === 'rejected')
    if (failure) {
      await rm(partial, { force: true })
      throw failure.reason
    }
    // The files the rows of that minute point at
    const objects = await sql(
      `select bucket_id || '/' || name || '/' || version from storage.objects where version is not null`,
      { server }
    ).catch(() => [])
    const sizeOf = async (listed) =>
      (
        (await stat(liveFile(listed, storageRoot)).catch(() => null)) ??
        (await stat(path.join(keptRoot(storageRoot), listed)).catch(() => null))
      )?.size
    const list = new Map()
    for (const [relative] of objects) list.set(relative, (await sizeOf(relative)) ?? 0)
    // And the analytics tables there were. A table's older files stay when it changes, so its
    // whole folder has what that minute needs, and maybe files from after it, which harm nothing.
    const tables = await sql('select location from storage_catalog.tables', { server }).catch(
      () => []
    )
    for (const [location] of tables) {
      const folder = analyticsFolder(location)
      if (!folder) continue
      for (const place of [
        liveFile(folder, storageRoot),
        path.join(keptRoot(storageRoot), folder),
      ]) {
        for await (const file of walk(place)) {
          const listed = `${folder}/${file}`
          if (!file.endsWith('.partial')) list.set(listed, (await sizeOf(listed)) ?? 0)
        }
      }
    }
    await writeFile(path.join(sourceDir, parts.files), toFileList(list), { mode: 0o600 })
    await writeJson(path.join(sourceDir, parts.manifest), {
      format: 2,
      name,
      kind: 'moment',
      createdAt: moment.toISOString(),
      ref: fromRef,
      serverId: await serverId(),
      socketVersion: env.SOCKET_VERSION || null,
      database: {
        name: env.PGDATABASE || 'postgres',
        postgres: await serverMajor(server),
        bytes: written,
        sizeBytes: Number(databaseSize),
        sha256: await sha256File(partial),
      },
      files: { included: true, count: list.size, bytes: 0 },
      offsite: null,
    })
    await rename(partial, path.join(sourceDir, parts.dump))
    await ownAs(BACKUPS, path.join(sourceDir, parts.dump), path.join(sourceDir, parts.files))
  } finally {
    await docker('DELETE', `/containers/${temp}?force=true&v=true`, undefined, {
      allow: [404],
    }).catch(() => {})
  }
}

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
  } else if (type === 'restore' && env.SOCKET_JOB_MOMENT) {
    const moment = assertMoment(env.SOCKET_JOB_MOMENT)
    await runRestore({
      ref,
      name: toBackupName(moment, 'moment'),
      source: 'local',
      fromRef: assertRef(env.SOCKET_JOB_FROM_REF || ref),
      moment,
    })
  } else if (type === 'restore') {
    await runRestore({
      ref,
      name: assertBackupName(env.SOCKET_JOB_BACKUP),
      source: env.SOCKET_JOB_SOURCE === 'offsite' ? 'offsite' : 'local',
      fromRef: assertRef(env.SOCKET_JOB_FROM_REF || ref),
      copy: env.SOCKET_JOB_COPY === 'true',
      dropSchemas: assertDroppableSchemas(JSON.parse(env.SOCKET_JOB_DROP_SCHEMAS || '[]')),
    })
  } else if (type === 'pitr-on') {
    await runPitrOn({ ref })
  } else if (type === 'pitr-off') {
    await runPitrOff({ ref })
  } else if (type === 'pitr-tick') {
    await runPitrTick({ ref })
  } else if (type === 'undo') {
    await runUndo({ ref })
  } else if (MOVE_JOBS.includes(type)) {
    const run = createMoves({
      env,
      prefix,
      backupsRoot: BACKUPS,
      dbConfig: DB_CONFIG,
      exists,
      freeBytes,
      makeBackup: ({ progress }) => runBackup({ ref, kind: 'manual', report: progress }),
      afterRestore,
      beforeDump,
      ownAs,
      pgTool,
      readJson,
      publicOwnerSql,
      restoreEntries,
      serverMajor,
      sleep,
      sql,
      sqlScript,
      status: createStatus,
      waitReady,
      writeJson,
    })
    await run(type, ref, path.join(BACKUPS, backupDirOf(ref)))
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
