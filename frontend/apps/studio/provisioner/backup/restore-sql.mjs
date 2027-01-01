// Turns a backup into the SQL that restores it, for ../../../../../restore-backup.sh, so that a
// restore from the command line does the same as one from the dashboard.
//
//   node restore-sql.mjs <backup.dump> <major version of the database> < its extensions
//
// Reads the names of the extensions the database can have from its input, one on a line.
// Prints SQL. Says why on stderr when the backup cannot be restored there.

import { spawn } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { text } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'

import {
  filterToc,
  missingRolesSql,
  namedRoles,
  tailSql,
  UNKNOWN_TO_OLDER_SERVERS,
  whyNotHere,
} from './lib.mjs'
import { dropLines } from './lines.mjs'

const [dump, here] = process.argv.slice(2)
const list = `${dump}.list`

/** What pg_restore prints, as bytes, without the lines that older servers refuse. */
async function read(args, target) {
  const child = spawn('pg_restore', [...args, dump], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const closed = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error('This is not a readable backup.'))
    )
  })
  closed.catch(() => {})
  const filter = dropLines(UNKNOWN_TO_OLDER_SERVERS)
  if (target) {
    await pipeline(child.stdout, filter, target, { end: false })
    return closed
  }
  const [text] = await Promise.all([
    (async () => Buffer.concat(await filter.toArray()).toString('utf8'))(),
    pipeline(child.stdout, filter),
    closed,
  ])
  return text
}

/** Some entries of the backup, as SQL. */
async function entries(toc, target, options = []) {
  await writeFile(list, toc, { mode: 0o600 })
  return read([...options, `--use-list=${list}`, '--file=-'], target)
}

try {
  const available = (await text(process.stdin)).split('\n').map((line) => line.trim())
  const parts = filterToc(await read(['--list']))
  const refused = whyNotHere({ ...parts, here: Number(here), available })
  if (refused) throw new Error(refused)
  // A backup names roles and does not hold them, so those that are missing here are made first
  const script = await readFile(new URL('./after-restore.sql', import.meta.url), 'utf8')
  const tail = await tailSql(parts, { script, entries })
  const schema = [tail]
  for (const toc of [parts.toc, parts.late].filter(Boolean)) {
    schema.push(await entries(toc, undefined, ['--schema-only']))
  }
  process.stdout.write(missingRolesSql(namedRoles(schema.join('\n'))))
  await entries(parts.toc, process.stdout)
  if (parts.late) await entries(parts.late, process.stdout)
  process.stdout.write(`\n${tail}\n`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await rm(list, { force: true })
}
