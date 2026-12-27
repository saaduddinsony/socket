// Company sign-in for the dashboard: the one company identity provider a server trusts to sign
// people in, and the rules that say which address gets which role.
//
// It is a server-wide dashboard setting, not a project's. The client secret belongs to another
// company's account, so it is kept in Studio's own volume with the other integration keys (see
// integrations/secrets.ts), out of SQL, out of an access token's reach and out of database
// backups. The page never sees the secret, only that a provider is set. After a restore on
// another server it has to be set again, and the page says so.
//
// The shared username and password keep working whatever is set here, so nobody is ever locked
// out by a provider.

import fs from 'node:fs'
import path from 'node:path'

import { SettingsError } from '../project-settings'

const env: NodeJS.ProcessEnv = process.env
const FILE = '.socket-company-sign-in.json'
/**
 * The addresses of people an owner has removed. Company sign-in will not bring one back through
 * a domain rule: an owner who removed someone meant it, so only an explicit invitation lets them
 * in again (accepting one clears the address here). Kept in Studio's own volume, out of SQL, so
 * nobody with database access on the first project can delete the block to slip a person back in.
 */
const REMOVED_FILE = '.socket-company-sign-in-removed.json'

/** A provider that anyone can sign up at, where a domain rule also needs the organization. */
export type OrgClaim = 'hd' | 'tid'

export type Provider = {
  /** The issuer, exactly as discovery returned it (no trailing slash) */
  issuer: string
  clientId: string
  clientSecret: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksUri: string
  /** Set when the provider is one anyone can sign up at (Google, Microsoft for all orgs) */
  orgClaim?: OrgClaim
  discoveredAt: string
}

export type DomainRule = {
  /** The part after the @, lower-case */
  domain: string
  /** Never administrator or owner: a first sign-in cannot grant those */
  role: 'read_only' | 'developer'
  /** For a provider anyone can sign up at: the organization the address must belong to */
  org?: string
}

export type CompanySignIn = {
  provider?: Provider
  domainRules: DomainRule[]
}

function secretsFolder(): string | null {
  return env.SOCKET_INTEGRATION_SECRETS_DIR || env.SNIPPETS_MANAGEMENT_FOLDER || null
}

function file(): string | null {
  const folder = secretsFolder()
  return folder ? path.join(folder, FILE) : null
}

const normalizeEmail = (value: string) => value.trim().toLowerCase()

function removedFile(): string | null {
  const folder = secretsFolder()
  return folder ? path.join(folder, REMOVED_FILE) : null
}

function readRemoved(): string[] {
  const where = removedFile()
  if (!where) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(where, 'utf8'))
    return Array.isArray(parsed?.emails) ? parsed.emails.filter((e: unknown) => typeof e === 'string') : []
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function writeRemoved(emails: string[]) {
  const where = removedFile()
  if (!where) return
  const draft = `${where}.${process.pid}.tmp`
  fs.writeFileSync(draft, JSON.stringify({ emails }), { mode: 0o600 })
  fs.renameSync(draft, where)
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Runs a read-modify-write of the removed list while holding a lock file, so that two removals at
 * once do not read the same list and each drop the other's entry. A lock left by a crashed writer
 * is broken after a couple of seconds, so a removal is never stuck behind a stale one.
 */
function withRemovedLock<T>(run: () => T): T {
  const where = removedFile()
  if (!where) return run()
  const lock = `${where}.lock`
  const start = Date.now()
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (Date.now() - start > 2000) {
        try {
          fs.unlinkSync(lock)
        } catch {
          /* another writer took it; loop again */
        }
        continue
      }
      sleep(25)
    }
  }
  try {
    return run()
  } finally {
    try {
      fs.unlinkSync(lock)
    } catch {
      /* already gone */
    }
  }
}

/** Whether company sign-in must refuse this address because an owner removed the person. */
export function isCompanyEmailBlocked(email: string): boolean {
  const address = normalizeEmail(email)
  try {
    return readRemoved().includes(address)
  } catch {
    // A block that cannot be read is treated as present, so a removed person is not let back in
    // by a damaged file. The owner can still re-invite, which rewrites the file.
    return true
  }
}

/**
 * Records that an owner removed this address, so company sign-in will not re-admit it. Throws if
 * the record cannot be written, so the caller can refuse to remove the person while the block is
 * missing. A no-op, not an error, when there is no volume to write to (company sign-in cannot be
 * set up there, so there is nothing to block). The match is exact on the lower-cased address, so
 * a spelling variant of the same address counts as a different address.
 */
export function blockCompanyEmail(email: string): void {
  const where = removedFile()
  if (!where) return // No volume means no company sign-in either, so nothing to block
  const address = normalizeEmail(email)
  withRemovedLock(() => {
    const emails = readRemoved()
    if (emails.includes(address)) return
    writeRemoved([...emails, address])
  })
}

/** Clears the block for an address, so an explicit invitation can let the person back in. */
export function unblockCompanyEmail(email: string): void {
  const where = removedFile()
  if (!where) return
  const address = normalizeEmail(email)
  try {
    withRemovedLock(() => {
      const emails = readRemoved()
      if (!emails.includes(address)) return
      writeRemoved(emails.filter((candidate) => candidate !== address))
    })
  } catch (error) {
    // An invitation must not fail because the block could not be cleared; the person can still
    // sign in with a password, and the owner can clear it by inviting again.
    console.error('Could not clear a removed address for company sign-in:', error)
  }
}

export function readCompanySignIn(): CompanySignIn {
  const where = file()
  if (!where) return { domainRules: [] }
  try {
    const parsed = JSON.parse(fs.readFileSync(where, 'utf8'))
    return {
      provider: parsed?.provider,
      domainRules: Array.isArray(parsed?.domainRules) ? parsed.domainRules : [],
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { domainRules: [] }
    // Treating a damaged file as empty would drop a working provider at the next save
    throw error
  }
}

export function writeCompanySignIn(value: CompanySignIn) {
  const where = file()
  if (!where) {
    throw new SettingsError(
      'This server has no folder to keep keys in. Update docker-compose.yml to the current release, which gives Studio one.',
      503
    )
  }
  const draft = `${where}.${process.pid}.tmp`
  try {
    fs.writeFileSync(draft, JSON.stringify(value), { mode: 0o600 })
    fs.renameSync(draft, where)
  } catch {
    throw new SettingsError('It could not be saved: Studio cannot write to its folder.', 503)
  }
}
