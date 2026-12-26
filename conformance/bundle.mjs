#!/usr/bin/env node
// Moves a project bundle between a Socket install and a folder, so that the
// project can live in git. It needs Node 22 and nothing else.
//
//   node bundle.mjs pull ./my-project            the install -> the folder
//   node bundle.mjs pull ./my-project --seed     with the rows of small tables
//   node bundle.mjs push ./my-project --dry-run  check the folder against the install
//   node bundle.mjs push ./my-project            the folder -> the install
//   node bundle.mjs push ./my-project --replace  drop the bundle's schemas first
//
// The install is named by SOCKET_URL, and SOCKET_SERVICE_KEY is its service key.

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

const [command, folderArgument, ...flags] = process.argv.slice(2)
const url = (process.env.SOCKET_URL || '').replace(/\/+$/, '')
const key = process.env.SOCKET_SERVICE_KEY || ''

function stop(message) {
  console.error(message)
  process.exit(1)
}

if (!['pull', 'push'].includes(command) || !folderArgument) {
  stop('Usage: node bundle.mjs pull|push <folder> [--seed] [--dry-run] [--replace]')
}
if (!url || !key) stop('Set SOCKET_URL and SOCKET_SERVICE_KEY.')

const folder = resolve(folderArgument)
// What a bundle is made of. Anything else in the folder is left alone.
const PARTS = ['schema', 'policies', 'storage', 'auth', 'realtime', 'functions', 'seed']

async function request(path, options = {}) {
  const response = await fetch(`${url}/socket/v1/admin${path}`, {
    ...options,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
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

if (command === 'pull') {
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
} else {
  const files = {}
  const paths = [join(folder, 'socket.toml'), ...(await Promise.all(PARTS.map((part) => filesUnder(join(folder, part))))).flat()]
  for (const path of paths) {
    const name = relative(folder, path).split(sep).join('/')
    files[name] = await readFile(path, 'utf8').catch(() => stop(`Cannot read ${name}`))
  }
  const query = new URLSearchParams()
  if (flags.includes('--replace')) query.set('mode', 'replace')
  if (flags.includes('--dry-run')) query.set('dry_run', 'true')
  const result = await request(`/import?${query}`, {
    method: 'POST',
    body: JSON.stringify({ format: 1, files }),
  })
  console.log(
    result.dry_run
      ? `The bundle would import cleanly: ${result.summary.tables} tables, ${result.summary.policies} policies.`
      : `Imported ${result.summary.tables} tables and ${result.summary.policies} policies.`
  )
}
