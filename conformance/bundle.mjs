#!/usr/bin/env node
// Moves a project bundle between a Socket install and a folder, so that the
// project can live in git. It needs Node 22 and nothing else.
//
//   node bundle.mjs pull ./my-project            the install -> the folder
//   node bundle.mjs pull ./my-project --seed     with the rows of small tables
//   node bundle.mjs push ./my-project --dry-run  check the folder against the install
//   node bundle.mjs push ./my-project            the folder -> the install
//   node bundle.mjs push ./my-project --replace  drop the bundle's schemas first
//   node bundle.mjs push ./my-project --functions  only the server functions, over those that are there
//   node bundle.mjs push ./my-project --sign-in  only the sign-in settings
//   node bundle.mjs diff ./my-project            what differs, and what would drop data. It writes nothing
//   node bundle.mjs diff ./my-project --json     the same for programs
//
// diff ends with 0. With --exit-code it ends with 2 when something differs.
//
// The install is named by SOCKET_URL, and SOCKET_SERVICE_KEY is its service key.
// Sign-in settings change only when SOCKET_ACCESS_TOKEN holds an access token that may manage
// projects, made in the dashboard. Without it, push names the settings and changes none.

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { difference, report } from './src/difference.mjs'

const [command, folderArgument, ...flags] = process.argv.slice(2)
const url = (process.env.SOCKET_URL || '').replace(/\/+$/, '')
const key = process.env.SOCKET_SERVICE_KEY || ''
const token = process.env.SOCKET_ACCESS_TOKEN || ''

function stop(message) {
  console.error(message)
  process.exit(1)
}

if (!['pull', 'push', 'diff'].includes(command) || !folderArgument) {
  stop('Usage: node bundle.mjs pull|push|diff <folder> [--seed] [--dry-run] [--replace] [--functions | --sign-in] [--json] [--exit-code]')
}
if (!url || !key) stop('Set SOCKET_URL and SOCKET_SERVICE_KEY.')

const folder = resolve(folderArgument)
// What a bundle is made of. Anything else in the folder is left alone.
const PARTS = ['schema', 'policies', 'storage', 'auth', 'realtime', 'functions', 'seed']

async function request(path, options = {}, allowed = false) {
  const response = await fetch(`${url}/socket/v1/admin${path}`, {
    ...options,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...options.headers },
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  if (!response.ok && allowed) return null
  if (!response.ok) stop(`The install answered ${response.status}: ${json?.message ?? text.slice(0, 300)}`)
  return json
}

async function filesUnder(directory) {
  const found = []
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await filesUnder(path)))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

/** The folder as a bundle */
async function readFolder() {
  const files = {}
  const paths = [join(folder, 'socket.toml'), ...(await Promise.all(PARTS.map((part) => filesUnder(join(folder, part))))).flat()]
  for (const path of paths) {
    const name = relative(folder, path).split(sep).join('/')
    // A file with passwords beside a function, such as functions/.env, never leaves the computer
    if (name.split('/').some((part) => part.startsWith('.'))) continue
    files[name] = await readFile(path, 'utf8').catch(() => stop(`Cannot read ${name}`))
  }
  return files
}

/** Whether these tables have rows, and null where the install cannot say. Reads one row of each, and keeps none. */
async function withRows(tables) {
  const found = new Map()
  const queue = [...tables]
  const work = async () => {
    for (let table = queue.shift(); table; table = queue.shift()) {
      const page = await request(`/rows?${new URLSearchParams({ table, limit: '1' })}`, {}, true)
      found.set(table, page ? page.rows.length > 0 : null)
    }
  }
  await Promise.all(Array.from({ length: 6 }, work))
  return found
}

if (command === 'diff') {
  // Two reads and no more: the install exports itself, and says which tables have rows
  const [files, bundle] = [await readFolder(), await request('/export')]
  const found = difference(files, bundle.files)
  const dropped = found.would_drop.map((one) => one.table).filter(Boolean)
  const rows = await withRows(new Set([...dropped, ...found.push.replaces_tables]))
  found.would_drop = found.would_drop.map(({ table, ...one }) => (table ? { ...one, has_rows: rows.get(table) } : one))
  found.push.loses_rows_of = found.push.replaces_tables.filter((table) => rows.get(table) !== false)
  console.log(flags.includes('--json') ? JSON.stringify(found, null, 2) : report(found, { folder: folderArgument, install: url }))
  if (flags.includes('--exit-code') && !found.same) process.exitCode = 2
} else if (command === 'pull') {
  const bundle = await request(`/export${flags.includes('--seed') ? '?seed=true' : ''}`)
  // The folder becomes exactly the bundle: a table dropped since the last pull loses its file
  for (const part of PARTS) await rm(join(folder, part), { recursive: true, force: true })
  for (const [path, content] of Object.entries(bundle.files)) {
    const target = resolve(folder, path)
    if (target !== folder && !target.startsWith(folder + sep)) stop(`Refusing to write outside the folder: ${path}`)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  console.log(`Wrote ${Object.keys(bundle.files).length} files to ${folder}`)
  if (Object.keys(bundle.files).some((path) => /^functions\/[^/]+\//.test(path))) {
    console.log('What is set under Secrets stays behind. A key that stands in the code of a function goes along, so look before you share the folder.')
  }
  if (bundle.may_hold_keys?.length > 0) {
    console.log('These webhooks send headers or parameters, which are in schema/postgres.sql now. Look for a key there before you share the folder:')
    for (const one of bundle.may_hold_keys) {
      const what = [...one.headers, ...(one.address ? ['what is in the address or its parameters'] : [])].join(', ')
      console.log(`  ${one.trigger} on ${one.schema}.${one.table}: ${what}`)
    }
  }
} else {
  let files = await readFolder()
  const query = new URLSearchParams()
  const part = flags.includes('--functions') ? 'functions/' : flags.includes('--sign-in') ? 'auth/' : ''
  const alone = part !== ''
  // Without a schema in it, "replace" has no table to drop
  if (alone) files = Object.fromEntries(Object.entries(files).filter(([path]) => path === 'socket.toml' || path.startsWith(part)))
  if (part === 'functions/' || flags.includes('--replace')) query.set('mode', 'replace')
  if (flags.includes('--dry-run')) query.set('dry_run', 'true')
  const result = await request(`/import?${query}`, {
    method: 'POST',
    headers: token && files['auth/config.json'] ? { 'X-Socket-Access-Token': token } : {},
    body: JSON.stringify({ format: 1, files }),
  })
  if (!alone) console.log(
    result.dry_run
      ? `The bundle would import cleanly: ${result.summary.tables} tables, ${result.summary.policies} policies.`
      : `Imported ${result.summary.tables} tables and ${result.summary.policies} policies.`
  )
  if (result.closed_tables?.length > 0) {
    console.log(`Open where they come from, and closed here until a policy opens them: ${result.closed_tables.join(', ')}.`)
  }
  const server = Object.keys(files).some((path) => /^functions\/[^/]+\//.test(path))
  if (!result.functions) {
    if (server) console.log('This install is older than functions in a bundle, and did not take them. Update it, or deploy them under Functions.')
  } else {
    const { written, unchanged, skipped, failed = [], waiting, missing_secrets: missing } = result.functions
    if (written.length > 0) console.log(`${result.dry_run ? 'Functions it would write' : 'Functions written'}: ${written.join(', ')}.`)
    if (unchanged.length > 0) console.log(`Functions that are there as they are: ${unchanged.join(', ')}.`)
    for (const one of skipped) console.log(`Left out ${one.slug}: ${one.why}`)
    for (const one of failed) console.error(`Not written: ${one.slug}: ${one.why}`)
    if (failed.length > 0) {
      console.error(`The rest of the folder is in. Send the functions again with: node bundle.mjs push ${folderArgument} --functions`)
      process.exitCode = 1
    }
    if (waiting.length > 0) console.log(`An owner has to read these in the dashboard before they run: ${waiting.join(', ')}.`)
    if (missing.length > 0) console.log(`Secrets to set under Functions, Secrets: ${missing.join(', ')}.`)
  }
  if (files['auth/config.json'] && !result.auth) {
    console.log('This install is older than sign-in settings in a bundle, and did not take them.')
  } else if (part !== 'functions/' && result.auth) {
    const { changed, kept, left_out: out, missing_secrets: missing, waiting = [] } = result.auth
    if (changed.length > 0) console.log(`${result.dry_run ? 'Sign-in settings it would change' : 'Sign-in settings changed'}: ${changed.join(', ')}.`)
    if (waiting.length > 0) {
      console.log(`Sign-in settings that only an owner or administrator may change: ${waiting.join(', ')}.`)
      console.log(`Set SOCKET_ACCESS_TOKEN to an access token that may manage projects${result.dry_run ? '.' : `, and send them with: node bundle.mjs push ${folderArgument} --sign-in${flags.includes('--replace') ? ' --replace' : ''}`}`)
    }
    if (kept.length > 0) console.log(`Sign-in settings that stay as this install has them: ${kept.join(', ')}.`)
    for (const one of out) console.log(`Sign-in setting left out: ${one.name}: ${one.why}`)
    if (missing.length > 0) console.log(`Switched off until you enter the secret under Authentication, Providers: ${missing.join(', ')}.`)
  }
}
