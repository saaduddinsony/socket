// What Studio must show the project helper with every request.

import crypto from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** The token of servers whose compose file has no volume for the helper's own secret yet. */
export function provisionerToken(jwtSecret) {
  return crypto.createHash('sha256').update(`socket-provisioner:${jwtSecret}`).digest('hex')
}

/**
 * The helper's own secret: random, kept in a volume that only Studio also mounts. The
 * JWT secret can be read by anyone who may run SQL on the default database, so a token
 * made from it would let them reach Docker through this service.
 */
export function ownSecret(file) {
  try {
    const kept = readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{64}$/.test(kept)) return kept
  } catch {
    // not written yet
  }
  const secret = crypto.randomBytes(32).toString('hex')
  mkdirSync(dirname(file), { recursive: true })
  const draft = `${file}.${process.pid}`
  // Studio runs as another user and only reads
  writeFileSync(draft, `${secret}\n`, { mode: 0o444 })
  chmodSync(draft, 0o444)
  renameSync(draft, file)
  return secret
}
