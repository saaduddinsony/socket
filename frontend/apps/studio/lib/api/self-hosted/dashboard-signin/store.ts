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

import { createHash } from 'node:crypto'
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
  /** The issuer, exactly as discovery returned it (with the trailing slash some providers keep) */
  issuer: string
  clientId: string
  clientSecret: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksUri: string
  /** The userinfo endpoint, when the provider published one. Read only if the ID token has no address. */
  userinfoEndpoint?: string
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
  /**
   * Whether company sign-in may sign a person in to an account that already holds a role above the
   * ones a domain rule can grant (administrator or owner). Off by default: a company sign-in then
   * refuses such an address and the person uses their password, so taking over the provider cannot
   * by itself open an owner's dashboard. An owner turns it on when they want owners to use the
   * company provider too.
   */
  openOwnerLogins?: boolean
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

/**
 * An account at the provider that has claimed the address of an existing login. Kept for an owner
 * to decide on: the provider account is named only by `issuer` and `sub`, never shown, and the
 * login is named by its id. Nobody is let in until an owner says so.
 */
export type WaitingEntry = { issuer: string; sub: string; email: string; name: string; at: string }

/**
 * Everything kept in the volume about who at the provider may sign a login in. Deliberately out of
 * SQL, beside the removed-address list, so that database access on the first project cannot forge a
 * binding, clear a block or let a waiting account in.
 *  - emails:      addresses an owner removed; a domain rule never re-admits them.
 *  - accountSubs: for each login id, the provider account bound to it per issuer ({issuer: sub}). A
 *                 login signs in only with a provider account bound to it.
 *  - waiting:     for each login id, a provider account with that login's address that an owner has
 *                 not yet ruled on. One per login; a newer claim replaces an older.
 *  - gone:        a removed person's provider accounts, by mark(issuer, sub), so they cannot return
 *                 under a new address either. The value is the address they had, for the message.
 */
export type CompanyAccountsState = {
  emails: string[]
  accountSubs: Record<string, Record<string, string>>
  waiting: Record<string, WaitingEntry>
  gone: Record<string, string>
}

const emptyState = (): CompanyAccountsState => ({ emails: [], accountSubs: {}, waiting: {}, gone: {} })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Reads the whole volume state, tolerating an old file that held only `{ emails }`. */
function readState(): CompanyAccountsState {
  const where = removedFile()
  if (!where) return emptyState()
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(where, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw error
  }
  const root = isRecord(parsed) ? parsed : {}
  const subs: CompanyAccountsState['accountSubs'] = {}
  if (isRecord(root.accountSubs)) {
    for (const [id, map] of Object.entries(root.accountSubs)) {
      if (!isRecord(map)) continue
      const clean: Record<string, string> = {}
      for (const [issuer, sub] of Object.entries(map)) if (typeof sub === 'string') clean[issuer] = sub
      if (Object.keys(clean).length) subs[id] = clean
    }
  }
  const waiting: CompanyAccountsState['waiting'] = {}
  if (isRecord(root.waiting)) {
    for (const [id, entry] of Object.entries(root.waiting)) {
      if (!isRecord(entry)) continue
      const { issuer, sub, email, name, at } = entry as Record<string, unknown>
      if (typeof issuer === 'string' && typeof sub === 'string') {
        waiting[id] = {
          issuer,
          sub,
          email: typeof email === 'string' ? email : '',
          name: typeof name === 'string' ? name : '',
          at: typeof at === 'string' ? at : '',
        }
      }
    }
  }
  const gone: CompanyAccountsState['gone'] = {}
  if (isRecord(root.gone)) {
    for (const [mark, email] of Object.entries(root.gone)) if (typeof email === 'string') gone[mark] = email
  }
  return {
    emails: Array.isArray(root.emails) ? root.emails.filter((e): e is string => typeof e === 'string') : [],
    accountSubs: subs,
    waiting,
    gone,
  }
}

function writeState(state: CompanyAccountsState) {
  const where = removedFile()
  if (!where) return
  const draft = `${where}.${process.pid}.tmp`
  fs.writeFileSync(draft, JSON.stringify(state), { mode: 0o600 })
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
    return readState().emails.includes(address)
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
    const state = readState()
    if (state.emails.includes(address)) return
    writeState({ ...state, emails: [...state.emails, address] })
  })
}

/** Clears the block for an address, so an explicit invitation can let the person back in. */
export function unblockCompanyEmail(email: string): void {
  const where = removedFile()
  if (!where) return
  const address = normalizeEmail(email)
  try {
    withRemovedLock(() => {
      const state = readState()
      if (!state.emails.includes(address)) return
      writeState({ ...state, emails: state.emails.filter((candidate) => candidate !== address) })
    })
  } catch (error) {
    // An invitation must not fail because the block could not be cleared; the person can still
    // sign in with a password, and the owner can clear it by inviting again.
    console.error('Could not clear a removed address for company sign-in:', error)
  }
}

/** An account at the provider, written down without keeping who it is: the hash of issuer and sub. */
export function companyMark(issuer: string, sub: string): string {
  return createHash('sha256').update(`${issuer}\n${sub}`).digest('hex')
}

/** The login id a provider account is bound to, or null. The account decides, not its address. */
export function holderOfAccount(issuer: string, sub: string): string | null {
  const subs = readState().accountSubs
  for (const [id, map] of Object.entries(subs)) if (map[issuer] === sub) return id
  return null
}

/** The provider accounts bound to a login, per issuer. */
export function subsOfAccount(accountId: string): Record<string, string> {
  return readState().accountSubs[accountId] ?? {}
}

/** Whether a removed person's provider account is blocked; the address they had, or null. */
export function accountGone(issuer: string, sub: string): string | null {
  return readState().gone[companyMark(issuer, sub)] ?? null
}

/** Binds a provider account to a login and clears any block on that account. Under the lock. */
export function bindCompanyAccount(accountId: string, issuer: string, sub: string): void {
  if (!removedFile()) return
  withRemovedLock(() => {
    const state = readState()
    const map = { ...(state.accountSubs[accountId] ?? {}), [issuer]: sub }
    const gone = { ...state.gone }
    delete gone[companyMark(issuer, sub)]
    writeState({ ...state, accountSubs: { ...state.accountSubs, [accountId]: map }, gone })
  })
}

/**
 * Decides, inside the one lock, whether a provider account may sign a login in or has to wait for an
 * owner, and writes the result in the same held lock, so two sign-ins at once cannot both pass. The
 * account may sign in only when this login already holds exactly this account for the issuer, or the
 * account is bound to nobody and nobody else holds it and no removal blocks it under another address.
 * Anything else (the login already has another account for this issuer, another login holds this one,
 * or a removed person had it under another address) goes to the waiting list for the owner to rule on.
 * Returns 'signed-in' when the account may open the login, or 'waiting' when it is held.
 */
export function claimCompanyAccount(
  login: string,
  issuer: string,
  sub: string,
  address: string,
  entry: WaitingEntry
): 'signed-in' | 'waiting' {
  if (!removedFile()) return 'signed-in' // no volume means no company sign-in set up; nothing to hold
  let result: 'signed-in' | 'waiting' = 'signed-in'
  withRemovedLock(() => {
    const state = readState()
    const known = state.accountSubs[login]?.[issuer] ?? null
    if (known === sub) {
      result = 'signed-in'
      return
    }
    const mark = companyMark(issuer, sub)
    const heldByAnother = Object.entries(state.accountSubs).some(
      ([id, map]) => id !== login && map[issuer] === sub
    )
    const goneEmail = state.gone[mark] ?? null
    if (known !== null || heldByAnother || (goneEmail !== null && goneEmail !== address)) {
      result = 'waiting'
      writeState({ ...state, waiting: { ...state.waiting, [login]: entry } })
      return
    }
    const map = { ...(state.accountSubs[login] ?? {}), [issuer]: sub }
    const gone = { ...state.gone }
    delete gone[mark]
    writeState({ ...state, accountSubs: { ...state.accountSubs, [login]: map }, gone })
    result = 'signed-in'
  })
  return result
}

/** Whether the volume state file exists at all (as opposed to being present but empty). */
export function hasCompanyStateFile(): boolean {
  const where = removedFile()
  if (!where) return false
  try {
    fs.accessSync(where)
    return true
  } catch {
    return false
  }
}

/**
 * Makes sure the volume state file exists, writing an empty one if it does not. Called when a
 * provider is connected, so that the file's later ABSENCE means the bindings were lost (a restore
 * or move that did not carry the secrets volume), not merely that nobody has signed in yet.
 */
export function ensureCompanyStateFile(): void {
  if (!removedFile() || hasCompanyStateFile()) return
  withRemovedLock(() => {
    if (!hasCompanyStateFile()) writeState(emptyState())
  })
}

/** Adds a provider account to the waiting list for a login (one per login: a newer claim replaces). */
export function addCompanyWaiting(accountId: string, entry: WaitingEntry): void {
  if (!removedFile()) return
  withRemovedLock(() => {
    const state = readState()
    writeState({ ...state, waiting: { ...state.waiting, [accountId]: entry } })
  })
}

/** The waiting list for the owner page: the login id, address, name, the account's mark, and when. */
export function companyWaitingList(): { login: string; email: string; name: string; account: string; at: string }[] {
  const { waiting } = readState()
  return Object.entries(waiting).map(([login, e]) => ({
    login,
    email: e.email,
    name: e.name,
    account: companyMark(e.issuer, e.sub),
    at: e.at,
  }))
}

/**
 * An owner's decision on a waiting provider account. `account` is the mark the page was shown; if it
 * no longer matches what waits (the page is stale, or a newer claim replaced it), the decision is
 * refused. On let-in the account is bound to the login, unless another login has taken it meanwhile.
 * Returns the address for the audit line, or a conflict the caller turns into a 409.
 */
export function settleCompanyWaiting(
  login: string,
  account: string,
  letIn: boolean
): { email: string } | { conflict: string } {
  if (!removedFile()) return { conflict: 'Company sign-in is not set up on this server.' }
  let result: { email: string } | { conflict: string } = { conflict: 'Nobody waits with this account any more. Load the page again.' }
  withRemovedLock(() => {
    const state = readState()
    const entry = state.waiting[login]
    if (!entry || companyMark(entry.issuer, entry.sub) !== account) return
    const waiting = { ...state.waiting }
    delete waiting[login]
    if (!letIn) {
      writeState({ ...state, waiting })
      result = { email: entry.email }
      return
    }
    if (holderOfAccount(entry.issuer, entry.sub) !== null) {
      result = { conflict: 'This account opens another login by now.' }
      return
    }
    const map = { ...(state.accountSubs[login] ?? {}), [entry.issuer]: entry.sub }
    const gone = { ...state.gone }
    delete gone[account]
    writeState({ ...state, waiting, accountSubs: { ...state.accountSubs, [login]: map }, gone })
    result = { email: entry.email }
  })
  return result
}

/**
 * Records that a removed person's provider accounts may not return, and drops any waiting entry for
 * the login. Called in the same locked write as the address block, so a removal leaves no way back.
 */
export function blockCompanyAccounts(accountId: string, subs: Record<string, string>, email: string): void {
  if (!removedFile()) return
  const address = normalizeEmail(email)
  withRemovedLock(() => {
    const state = readState()
    const gone = { ...state.gone }
    for (const [issuer, sub] of Object.entries(subs)) gone[companyMark(issuer, sub)] = address
    const waiting = { ...state.waiting }
    delete waiting[accountId]
    const accountSubs = { ...state.accountSubs }
    delete accountSubs[accountId]
    const emails = state.emails.includes(address) ? state.emails : [...state.emails, address]
    writeState({ ...state, emails, gone, waiting, accountSubs })
  })
}

/** Clears the whole waiting list, for when the provider is replaced by a different one. */
export function clearCompanyWaiting(): void {
  if (!removedFile()) return
  withRemovedLock(() => {
    const state = readState()
    if (Object.keys(state.waiting).length === 0) return
    writeState({ ...state, waiting: {} })
  })
}

export function readCompanySignIn(): CompanySignIn {
  const where = file()
  if (!where) return { domainRules: [] }
  try {
    const parsed = JSON.parse(fs.readFileSync(where, 'utf8'))
    return {
      provider: parsed?.provider,
      domainRules: Array.isArray(parsed?.domainRules) ? parsed.domainRules : [],
      openOwnerLogins: parsed?.openOwnerLogins === true,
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
