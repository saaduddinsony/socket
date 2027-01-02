/**
 * The people who can sign in to the dashboard: their passwords, their second step and their
 * place in the organizations. Everything here is stored in `_socket_metadata`.
 */
import { randomBytes, randomUUID } from 'node:crypto'

import { ensureMetadataSchema, getSocketOrganizationBySlug, hashInvitationToken } from '../metadata'
import {
  accountGone,
  blockCompanyAccounts,
  claimCompanyAccount,
  holderOfAccount,
  isCompanyEmailBlocked,
  readCompanySignIn,
  subsOfAccount,
  unblockCompanyEmail,
} from '../dashboard-signin/store'
import { assertMemberPlace } from '../organization-limits'
import { openSecret, sealSecret } from '../project-settings'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from '../query'
import {
  isRetiredRecord,
  readSecret,
  recordIsGenuine,
  recordsAreBeingProtected,
  recordsAreProtected,
  retireRecords,
  signRecord,
  storeSecret,
} from '../server-keys'
import { companyOwnerLoginsBlocked } from '../dashboard-signin/config'
import { type Caller, getDirectory, invalidateDirectory, roleIn } from './directory'
import { hashPassword, passwordProblem, verifyPassword } from './passwords'
import { accountIsGenuine, memberIsGenuine, signAccount, signMember } from './records'
import {
  atLeast,
  isRole,
  ROLE,
  type Role,
  roleName,
  SERVER_LOGIN_ID,
  SERVER_ORGANIZATION_ID,
} from './roles'
import { TeamError } from './team-error'
import {
  hashRecoveryCode,
  looksLikeRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  totpUri,
} from './totp'

async function query<T = unknown>(options: QueryOptions): Promise<T[]> {
  await ensureMetadataSchema()
  const { data, error } = await runWithDefaultStack(() => executeProjectQuery<T>(options))
  if (error) throw error
  return data ?? []
}

export type Account = {
  id: string
  email: string
  username: string | null
  first_name: string
  last_name: string
  password_hash: string | null
  is_server_login: boolean
  totp_secret: string | null
  totp_pending_secret: string | null
  totp_enabled_at: string | null
  totp_last_step: string | null
  recovery_codes: string[]
  last_sign_in_at: string | null
  created_at: string
  sessions_valid_from_ms: string | number
  signature?: string | null
}

const COLUMNS = `gotrue_id AS id, email, username, first_name, last_name, password_hash,
  is_server_login, totp_secret, totp_pending_secret, totp_enabled_at, totp_last_step::text,
  recovery_codes, last_sign_in_at, created_at, signature,
  (extract(epoch from sessions_valid_from) * 1000)::bigint::text AS sessions_valid_from_ms`

export const normalizeEmail = (email: string) => email.trim().toLowerCase()

export const isEmail = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) &&
  value.length <= 254

/** Rows that this server wrote. What someone else put into the table is nobody's login. */
const believed = (rows: Account[]) =>
  rows
    .filter((row) => accountIsGenuine(row))
    .map((row) => ({ ...row, is_server_login: row.id === SERVER_LOGIN_ID }))

/** The account that signs in with this email address or username, if there is one. */
export async function getAccountByLogin(login: string): Promise<Account | null> {
  const rows = await query<Account>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.dashboard_users
            WHERE email = $1 OR lower(username) = $1 ORDER BY (email = $1) DESC`,
    parameters: [normalizeEmail(login)],
  })
  return believed(rows)[0] ?? null
}

export async function getAccount(id: string): Promise<Account | null> {
  const rows = await query<Account>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.dashboard_users WHERE gotrue_id = $1`,
    parameters: [id],
  })
  return believed(rows)[0] ?? null
}

export class DamagedServerLoginError extends Error {}

export const DAMAGED_SERVER_LOGIN =
  'The record of this login is not the one Socket last saved. On the server, run ./reset-dashboard-login.sh --two-step-off server, then sign in again. It changes nothing but this login.'
export const SERVER_LOGIN_COMES_BACK =
  'A backup was restored, and this login is being prepared. Try again in a minute.'

/**
 * Refuses when the row is gone or was changed: it says whether a second step is asked for, and
 * a session of a login that is not believed would open nothing.
 */
export async function getServerLoginAccount(): Promise<Account | null> {
  const account = await getAccount(SERVER_LOGIN_ID)
  if (account) return account
  if (recordsAreBeingProtected()) {
    const [row] = await query<{ id: string }>({
      query: `SELECT gotrue_id AS id FROM _socket_metadata.dashboard_users WHERE gotrue_id = $1`,
      parameters: [SERVER_LOGIN_ID],
    })
    if (row) throw new DamagedServerLoginError(SERVER_LOGIN_COMES_BACK)
  }
  if (recordsAreProtected(2)) throw new DamagedServerLoginError(DAMAGED_SERVER_LOGIN)
  return null
}

type Changes = {
  username?: string | null
  first_name?: string
  last_name?: string
  password_hash?: string
  sessions_valid_from_ms?: number
  totp_secret?: string | null
  totp_pending_secret?: string | null
  totp_enabled_at?: string | null
  totp_last_step?: number | null
  recovery_codes?: string[]
}

const VALUE_OF: Partial<Record<keyof Changes, (parameter: string) => string>> = {
  // Sessions carry the time they started on Studio's clock, so the time before which they no
  // longer count is taken from the same clock. A session started after this is not affected.
  sessions_valid_from_ms: (parameter) => `to_timestamp(${parameter}::double precision / 1000)`,
  totp_enabled_at: (parameter) => `${parameter}::timestamptz`,
  totp_last_step: (parameter) => `${parameter}::bigint`,
  recovery_codes: (parameter) => `${parameter}::jsonb`,
}

/** Changes a login and signs it anew. The signature it had stops counting. */
async function saveAccount(id: string, changes: Changes): Promise<Account> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const account = await getAccount(id)
    if (!account) throw new TeamError(404, 'This login no longer exists')

    const parameters: unknown[] = [
      id,
      account.signature ?? null,
      signAccount({ ...account, ...changes }),
    ]
    const sets = (Object.keys(changes) as (keyof Changes)[]).map((column) => {
      const value = changes[column]
      parameters.push(column === 'recovery_codes' ? JSON.stringify(value) : value)
      const target = column === 'sessions_valid_from_ms' ? 'sessions_valid_from' : column
      const place = `$${parameters.length}`
      return `${target} = ${VALUE_OF[column]?.(place) ?? place}`
    })
    const rows = await query<Account>({
      query: `UPDATE _socket_metadata.dashboard_users SET ${['signature = $3', ...sets].join(', ')}
              WHERE gotrue_id = $1 AND signature IS NOT DISTINCT FROM $2 RETURNING ${COLUMNS}`,
      parameters,
    })
    // Another request changed the same login in between: look again
    if (rows.length === 0) continue
    retireRecords([account.signature])
    invalidateDirectory()
    return rows[0]
  }
  throw new TeamError(409, 'This login is being changed at the moment. Try again.')
}

export async function recordSignIn(id: string): Promise<void> {
  await query({
    query: `UPDATE _socket_metadata.dashboard_users SET last_sign_in_at = NOW() WHERE gotrue_id = $1`,
    parameters: [id],
  })
}

/** Ends every session of this person, on every device. */
export async function endSessions(id: string): Promise<void> {
  await saveAccount(id, { sessions_valid_from_ms: Date.now() })
}

export async function changeOwnPassword(
  id: string,
  currentPassword: unknown,
  newPassword: unknown
): Promise<void> {
  const account = await getAccount(id)
  if (!account) throw new TeamError(404, 'This login no longer exists')
  if (account.is_server_login) {
    throw new TeamError(
      400,
      "This is the server's own login. Its password is DASHBOARD_PASSWORD in the server's settings."
    )
  }
  if (!(await verifyPassword(currentPassword, account.password_hash))) {
    throw new TeamError(403, 'The current password is wrong')
  }
  const problem = passwordProblem(newPassword)
  if (problem) throw new TeamError(400, problem)

  // Every session ends. The caller starts a new one right after this.
  await saveAccount(id, {
    password_hash: await hashPassword(newPassword as string),
    sessions_valid_from_ms: Date.now(),
  })
}

export async function updateOwnProfile(
  id: string,
  updates: { first_name?: unknown; last_name?: unknown; username?: unknown }
): Promise<Account> {
  const text = (value: unknown, max: number) =>
    typeof value === 'string' ? value.trim().slice(0, max) : null
  const username = text(updates.username, 60)
  if (username && !/^[a-zA-Z0-9._-]+$/.test(username)) {
    throw new TeamError(400, 'A username can have letters, digits, dots, dashes and underscores')
  }
  const account = await getAccount(id)
  if (!account) throw new TeamError(404, 'This login no longer exists')
  if (username && username.toLowerCase() !== (account.username ?? '').toLowerCase()) {
    if (account.is_server_login) {
      throw new TeamError(
        400,
        "This is the server's own login. Its username is DASHBOARD_USERNAME in the server's settings."
      )
    }
    const taken = await getAccountByLogin(username)
    if (taken && taken.id !== id) throw new TeamError(409, 'That username is taken')
  }
  const saved = await saveAccount(id, {
    first_name: text(updates.first_name, 100) ?? account.first_name,
    last_name: text(updates.last_name, 100) ?? account.last_name,
    username: username || account.username,
  })
  await query({
    query: `UPDATE _socket_metadata.organization_members SET username = $2 WHERE gotrue_id = $1`,
    parameters: [id, saved.username],
  })
  return saved
}

// ---------------------------------------------------------------------------
// The second step: a code from an authenticator app
// ---------------------------------------------------------------------------

/** Authenticator secrets are stored sealed, and open only for the person they belong to. */
const twoStepPurpose = (id: string) => `dashboard-two-step:${id}`

export const hasTwoStep = (account: Account) => !!account.totp_enabled_at && !!account.totp_secret

/**
 * A login that has no password of its own. These are the accounts company sign-in makes, which
 * sign in only through the company provider. The server's own login is never one of these: its
 * password lives in the server's settings, not in this row.
 */
const hasNoPassword = (account: Account) => !account.is_server_login && !account.password_hash

const NO_PASSWORD_FOR_TWO_STEP =
  'This login has no password, so two-step sign-in cannot be added to it. People who sign in through the company provider rely on its own two-step.'
const NO_PASSWORD_FOR_ELEVATION =
  'This person signs in through the company provider and has no password, so they would be locked out of an elevated login. Send them a password reset from the Team page so they can set one, or turn on "company sign-in may open owner logins", before making them an administrator or owner.'
const NO_PASSWORD_TO_OWN =
  'You sign in through the company provider and have no password, so you would be locked out of an organization you own. An owner must turn on "company sign-in may open owner logins", or send you a password reset, before you can create one.'

/** Makes a new secret to scan. Nothing changes for signing in until a code confirms it. */
export async function startTwoStep(id: string): Promise<{ secret: string; uri: string }> {
  const account = await getAccount(id)
  if (!account) throw new TeamError(404, 'This login no longer exists')
  if (hasTwoStep(account)) throw new TeamError(409, 'Two-step sign-in is already on')
  // A passwordless login cannot be sent to a password at sign-in, so it must not gain a second step
  // that would require one. Its company provider applies its own two-step.
  if (hasNoPassword(account)) throw new TeamError(400, NO_PASSWORD_FOR_TWO_STEP)

  const secret = newTotpSecret()
  await saveAccount(id, { totp_pending_secret: sealSecret(secret, twoStepPurpose(id)) })
  return { secret, uri: totpUri(secret, account.email) }
}

/** Turns two-step sign-in on once the app shows the right code. Returns the recovery codes. */
export async function confirmTwoStep(id: string, code: unknown): Promise<string[]> {
  const account = await getAccount(id)
  if (!account) throw new TeamError(404, 'This login no longer exists')
  if (hasTwoStep(account)) throw new TeamError(409, 'Two-step sign-in is already on')
  if (hasNoPassword(account)) throw new TeamError(400, NO_PASSWORD_FOR_TWO_STEP)

  const secret = openSecret(account.totp_pending_secret, twoStepPurpose(id))
  if (!secret) throw new TeamError(400, 'Start again: there is no code waiting to be confirmed')
  const step = matchTotp(secret, code)
  if (step === null)
    throw new TeamError(400, 'That code is not right. Check the app and try again.')

  const recoveryCodes = newRecoveryCodes()
  await saveAccount(id, {
    // Sealed again rather than moved: what is saved is the secret that was just checked
    totp_secret: sealSecret(secret, twoStepPurpose(id)),
    totp_pending_secret: null,
    totp_enabled_at: new Date().toISOString(),
    totp_last_step: step,
    recovery_codes: recoveryCodes.map((item) => storedRecoveryCode(id, item)),
  })
  return recoveryCodes
}

const recoveryCodeFields = (id: string, code: string) => [id, hashRecoveryCode(code)]

/** Signed, so that nobody can add a code of their own to a login */
const storedRecoveryCode = (id: string, code: string) =>
  signRecord('recovery-code', recoveryCodeFields(id, code)) ?? hashRecoveryCode(code)

const isRecoveryCode = (stored: string, id: string, code: string) =>
  !isRetiredRecord(stored) &&
  (stored.startsWith('v1:')
    ? recordIsGenuine(stored, 'recovery-code', recoveryCodeFields(id, code))
    : !recordsAreProtected(2) && stored === hashRecoveryCode(code))

const NO_TWO_STEP = {
  totp_secret: null,
  totp_pending_secret: null,
  totp_enabled_at: null,
  totp_last_step: null,
  recovery_codes: [],
} satisfies Changes

export async function turnOffTwoStep(id: string): Promise<void> {
  await saveAccount(id, NO_TWO_STEP)
}

/**
 * Checks the second step: a code from the app, or one of the recovery codes. A code from the
 * app works once, and a recovery code is gone after it is used.
 */
export async function checkSecondStep(
  account: Account,
  code: unknown
): Promise<false | 'app' | 'recovery'> {
  const secret = openSecret(account.totp_secret, twoStepPurpose(account.id))
  if (!secret) return false

  const lastStep = account.totp_last_step === null ? null : Number(account.totp_last_step)
  const step = matchTotp(secret, code, Date.now(), lastStep)
  if (step !== null) {
    // Only one request can move the counter forward, so two with the same code cannot both pass
    const rows = await query({
      query: `UPDATE _socket_metadata.dashboard_users SET totp_last_step = $2::bigint
              WHERE gotrue_id = $1 AND coalesce(totp_last_step, 0) < $2::bigint RETURNING id`,
      parameters: [account.id, step],
    })
    return rows.length > 0 ? 'app' : false
  }

  const stored = looksLikeRecoveryCode(code)
    ? (account.recovery_codes ?? []).find((item) => isRecoveryCode(item, account.id, code))
    : undefined
  if (stored) {
    const rows = await query({
      query: `UPDATE _socket_metadata.dashboard_users SET recovery_codes = recovery_codes - $2::text
              WHERE gotrue_id = $1 AND recovery_codes ? $2::text RETURNING id`,
      parameters: [account.id, stored],
    })
    // It stays used, also when an older copy of the row is put back
    if (rows.length > 0) retireRecords([stored])
    return rows.length > 0 ? 'recovery' : false
  }
  return false
}

// ---------------------------------------------------------------------------
// Members of an organization
// ---------------------------------------------------------------------------

type Organization = { id: number; name: string; slug: string }

async function organizationBySlug(slug: string): Promise<Organization> {
  const organization = await getSocketOrganizationBySlug(slug)
  if (!organization) throw new TeamError(404, 'Organization not found')
  return organization
}

export type TeamMember = {
  id: number
  organization_id: number
  gotrue_id: string
  primary_email: string
  username: string
  role_id: number
  created_at: string
  has_login: boolean
  is_server_login: boolean
  mfa_enabled: boolean
  last_sign_in_at: string | null
}

type MemberRow = TeamMember & { signature?: string | null }

/** Rows that this server wrote, without what only the server needs */
const believedMembers = (rows: MemberRow[]): MemberRow[] =>
  rows
    .filter(memberIsGenuine)
    .map((row) => ({ ...row, is_server_login: row.gotrue_id === SERVER_LOGIN_ID }))

const withoutSignature = ({ signature: _signature, ...member }: MemberRow): TeamMember => member

const MEMBER_QUERY = `
  SELECT m.id, m.organization_id, m.signature, m.gotrue_id, coalesce(u.email, m.primary_email) AS primary_email,
         coalesce(u.username, m.username, split_part(m.primary_email, '@', 1)) AS username,
         m.role_id, m.created_at, u.gotrue_id IS NOT NULL AS has_login,
         coalesce(u.is_server_login, false) AS is_server_login,
         u.totp_enabled_at IS NOT NULL AS mfa_enabled, u.last_sign_in_at
  FROM _socket_metadata.organization_members m
  LEFT JOIN _socket_metadata.dashboard_users u ON u.gotrue_id = m.gotrue_id
`

export async function listMembers(slug: string): Promise<TeamMember[]> {
  const organization = await organizationBySlug(slug)
  const rows = await query<MemberRow>({
    query: `${MEMBER_QUERY} WHERE m.organization_id = $1 ORDER BY m.role_id, m.id`,
    parameters: [organization.id],
  })
  return believedMembers(rows).map(withoutSignature)
}

async function memberOf(organizationId: number, memberId: string): Promise<MemberRow> {
  const rows = await query<MemberRow>({
    query: `${MEMBER_QUERY} WHERE m.organization_id = $1 AND (m.gotrue_id = $2 OR m.id::text = $2)
            ORDER BY (m.gotrue_id = $2) DESC`,
    parameters: [organizationId, memberId],
  })
  const member = believedMembers(rows)[0]
  if (!member) throw new TeamError(404, 'Member not found')
  return member
}

/** Gives a role. A row the person already has in the organization is replaced. */
async function saveMember(member: {
  organization_id: number
  gotrue_id: string
  email: string
  role_id: number
}): Promise<void> {
  const before = await query<{ signature: string | null }>({
    query: `SELECT signature FROM _socket_metadata.organization_members
            WHERE organization_id = $1 AND (primary_email = $2 OR gotrue_id = $3)`,
    parameters: [member.organization_id, member.email, member.gotrue_id],
  })
  await query({
    query: `DELETE FROM _socket_metadata.organization_members
            WHERE organization_id = $1 AND gotrue_id = $3 AND primary_email <> $2`,
    parameters: [member.organization_id, member.email, member.gotrue_id],
  })
  await query({
    query: `INSERT INTO _socket_metadata.organization_members
              (organization_id, primary_email, username, role_id, gotrue_id, signature)
            VALUES ($1, $2, split_part($2, '@', 1), $3, $4, $5)
            ON CONFLICT (organization_id, primary_email)
            DO UPDATE SET role_id = EXCLUDED.role_id, gotrue_id = EXCLUDED.gotrue_id,
                          signature = EXCLUDED.signature`,
    parameters: [
      member.organization_id,
      member.email,
      member.role_id,
      member.gotrue_id,
      signMember(member),
    ],
  })
  retireRecords(before.map((row) => row.signature))
  invalidateDirectory()
}

/**
 * A new password or no second step opens everything the person can open. So whoever arranges
 * that has to be able to manage them in every organization they belong to, not only in one.
 */
async function assertMayManageEverywhere(actor: Caller, userId: string): Promise<void> {
  const roles = (await getDirectory()).roles.get(userId) ?? new Map<number, Role>()
  for (const [organizationId, role] of roles) {
    const own = roleIn(actor, organizationId)
    if (!atLeast(own, ROLE.ADMINISTRATOR) || !atLeast(own, role)) {
      throw new TeamError(
        403,
        "This person also belongs to an organization that you don't manage. Ask somebody who manages all of them, or use the server's own login."
      )
    }
  }
}

/** A person may only give or take away roles that are not above their own. */
function assertMayManage(actor: Caller, organizationId: number, ...roles: number[]) {
  const own = roleIn(actor, organizationId)
  if (!atLeast(own, ROLE.ADMINISTRATOR)) {
    throw new TeamError(403, 'Only owners and administrators manage members')
  }
  for (const role of roles) {
    if (!isRole(role)) throw new TeamError(400, 'That is not a role')
    if (!atLeast(own, role)) {
      throw new TeamError(
        403,
        `Your role is ${roleName(own)}, which cannot manage the role ${roleName(role)}`
      )
    }
  }
}

/**
 * Serializes, within this server process, the two changes that could together strand a passwordless
 * login outside an elevated role: raising someone to administrator or owner (the role lives in the
 * database) and turning off "company sign-in may open owner logins" (the choice lives in a file).
 * Each runs to the end before the next begins, so the second always sees the first's result and its
 * guard fires. Self-hosted Studio runs as one process, which is the boundary this guards; the file
 * lock still protects the choice file itself across processes.
 */
let ownerChoiceChain: Promise<unknown> = Promise.resolve()
export function withOwnerChoiceLock<T>(run: () => Promise<T>): Promise<T> {
  const next = ownerChoiceChain.then(run, run)
  ownerChoiceChain = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

export async function changeMemberRole(
  actor: Caller,
  slug: string,
  memberId: string,
  role: number
): Promise<TeamMember> {
  const organization = await organizationBySlug(slug)
  const member = await memberOf(organization.id, memberId)
  if (member.is_server_login) {
    throw new TeamError(400, "The server's own login is always an owner")
  }
  assertMayManage(actor, organization.id, member.role_id, role)

  // The guard and the write run under the owner-choice lock, so turning owner logins off cannot slip
  // between the check and the write and leave a passwordless login elevated while it is off.
  return withOwnerChoiceLock(async () => {
    // A passwordless (company-only) login must not be raised to an elevated role while company sign-in
    // may not open owner logins: it would then be sent at sign-in to a password it does not have.
    if (atLeast(role, ROLE.ADMINISTRATOR) && companyOwnerLoginsBlocked()) {
      const account = await getAccount(member.gotrue_id)
      if (account && hasNoPassword(account)) throw new TeamError(400, NO_PASSWORD_FOR_ELEVATION)
    }

    await query({
      query: `UPDATE _socket_metadata.organization_members SET role_id = $1, project_scoped_roles = '[]'::jsonb, signature = $3 WHERE id = $2`,
      parameters: [role, member.id, signMember({ ...member, role_id: role })],
    })
    retireRecords([member.signature])
    invalidateDirectory()
    return withoutSignature({ ...member, role_id: role })
  })
}

/** Removes a member. A login that is left without any organization is deleted with it. */
export async function removeMember(
  actor: Caller,
  slug: string,
  memberId: string
): Promise<TeamMember> {
  const organization = await organizationBySlug(slug)
  const member = await memberOf(organization.id, memberId)
  if (member.is_server_login) {
    throw new TeamError(400, "The server's own login cannot be removed")
  }
  // Anyone may leave by themselves
  if (member.gotrue_id !== actor.id) assertMayManage(actor, organization.id, member.role_id)

  // Record the block BEFORE anything is deleted, and so that company sign-in cannot re-admit
  // them on their own (this holds for someone who leaves by themselves too). If the record
  // cannot be written while company sign-in is set up, the removal fails rather than leaving a
  // path back in. Where company sign-in was never set up, there is nothing to block, so a write
  // problem does not stop the removal.
  const companySignInConfigured = !!readCompanySignIn().provider
  try {
    // Blocks the address and every provider account bound to this login, and drops any account
    // waiting on it, in one write, so no address change or held account brings the person back.
    blockCompanyAccounts(member.gotrue_id, subsOfAccount(member.gotrue_id), member.primary_email)
  } catch (error) {
    if (companySignInConfigured) {
      throw new TeamError(
        503,
        'The removal was not completed: the record that stops a removed person from signing back in through your company provider could not be written. Try again.'
      )
    }
    console.error('Could not record a removed address (company sign-in is not set up):', error)
  }

  await query({
    query: `DELETE FROM _socket_metadata.organization_members WHERE id = $1`,
    parameters: [member.id],
  })
  retireRecords([member.signature])
  if (member.has_login) {
    const deleted = await query<{ signature: string | null }>({
      query: `DELETE FROM _socket_metadata.dashboard_users u
              WHERE u.gotrue_id = $1 AND u.gotrue_id <> '${SERVER_LOGIN_ID}'
                AND NOT EXISTS (SELECT 1 FROM _socket_metadata.organization_members m WHERE m.gotrue_id = u.gotrue_id)
              RETURNING u.signature`,
      parameters: [member.gotrue_id],
    })
    retireRecords(deleted.map((row) => row.signature))
  }
  invalidateDirectory()
  return withoutSignature(member)
}

/** An owner or administrator turns off a member's second step, for a lost phone. */
export async function resetMemberTwoStep(
  actor: Caller,
  slug: string,
  memberId: string
): Promise<TeamMember> {
  const organization = await organizationBySlug(slug)
  const member = await memberOf(organization.id, memberId)
  if (member.is_server_login && !actor.isServerLogin) {
    throw new TeamError(
      403,
      "Only the server's own login can reset itself. See reset-dashboard-login.sh."
    )
  }
  assertMayManage(actor, organization.id, member.role_id)
  if (!member.is_server_login) await assertMayManageEverywhere(actor, member.gotrue_id)
  await saveAccount(member.gotrue_id, { ...NO_TWO_STEP, sessions_valid_from_ms: Date.now() })
  return withoutSignature(member)
}

// ---------------------------------------------------------------------------
// Invitations: a link that lets one person set a password and join
// ---------------------------------------------------------------------------

export type Invitation = {
  id: number
  organization_id: number
  organization_name: string
  organization_slug: string
  invited_email: string
  role_id: number
  token: string
  invited_at: string
  expires_at: string
  status: string
  resets_password: boolean
}

const INVITATION_QUERY = `
  SELECT i.id, i.organization_id, o.name AS organization_name, o.slug AS organization_slug,
         i.invited_email, i.role_id, i.token, i.invited_at, i.expires_at, i.status, i.resets_password
  FROM _socket_metadata.organization_invitations i
  JOIN _socket_metadata.organizations o ON o.id = i.organization_id
`

/** The code of an invitation is sealed together with what the invitation gives, and until when. */
const invitationSeal = (
  row: Pick<
    Invitation,
    'organization_id' | 'invited_email' | 'role_id' | 'resets_password' | 'expires_at'
  >
) =>
  `dashboard-invitation:${JSON.stringify([
    Number(row.organization_id),
    row.invited_email,
    Number(row.role_id),
    !!row.resets_password,
    new Date(row.expires_at).getTime(),
  ])}`

/** The invitation with its code readable, or null for a row that somebody else wrote or ended. */
function openInvitation(row: Invitation): Invitation | null {
  const token = readSecret(row.token, invitationSeal(row))
  return token && !isRetiredRecord(`invitation:${token}`) ? { ...row, token } : null
}

/** Makes the link and ends an open one for the same person. */
async function saveInvitation(
  invitation: Pick<Invitation, 'organization_id' | 'invited_email' | 'role_id' | 'resets_password'>,
  invitedBy: string,
  days: number
): Promise<Invitation> {
  await query({
    query: `DELETE FROM _socket_metadata.organization_invitations
            WHERE organization_id = $1 AND invited_email = $2`,
    parameters: [invitation.organization_id, invitation.invited_email],
  })
  const token = randomBytes(24).toString('hex')
  const expires_at = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
  await query({
    query: `INSERT INTO _socket_metadata.organization_invitations
              (organization_id, invited_email, role_id, token, token_hash, invited_by, resets_password, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7::boolean, $8::timestamptz)`,
    parameters: [
      invitation.organization_id,
      invitation.invited_email,
      invitation.role_id,
      storeSecret(token, invitationSeal({ ...invitation, expires_at })),
      hashInvitationToken(token),
      invitedBy,
      invitation.resets_password,
      expires_at,
    ],
  })
  return (await findInvitation(token)) as Invitation
}

export async function listInvitations(slug: string): Promise<Invitation[]> {
  const organization = await organizationBySlug(slug)
  const rows = await query<Invitation>({
    query: `${INVITATION_QUERY} WHERE i.organization_id = $1 AND i.status = 'pending' AND i.expires_at > NOW() ORDER BY i.id DESC`,
    parameters: [organization.id],
  })
  return rows.map(openInvitation).filter((row): row is Invitation => row !== null)
}

export async function createInvitation(
  actor: Caller,
  slug: string,
  email: unknown,
  role: number
): Promise<Invitation> {
  if (!isEmail(email)) throw new TeamError(400, 'Enter an email address')
  const organization = await organizationBySlug(slug)
  assertMayManage(actor, organization.id, role)

  const invitedEmail = normalizeEmail(email)
  const existing = await getAccountByLogin(invitedEmail)
  if (existing?.is_server_login) {
    throw new TeamError(
      409,
      "That is the server's own login, which already owns every organization"
    )
  }
  if (existing && (await getDirectory()).roles.get(existing.id)?.has(organization.id)) {
    throw new TeamError(409, 'That person is already a member')
  }
  await assertMemberPlace(organization.id, invitedEmail)

  return saveInvitation(
    {
      organization_id: organization.id,
      invited_email: invitedEmail,
      role_id: role,
      resets_password: false,
    },
    actor.id,
    7
  )
}

/**
 * A link that lets a member who forgot their password set a new one. It also turns off their
 * second step and ends their sessions once it is used.
 */
export async function createPasswordResetLink(
  actor: Caller,
  slug: string,
  memberId: string
): Promise<Invitation> {
  const organization = await organizationBySlug(slug)
  const member = await memberOf(organization.id, memberId)
  if (member.is_server_login) {
    throw new TeamError(400, "The server's own login is changed in the server's settings")
  }
  if (!member.has_login) throw new TeamError(400, 'This member has no login. Invite them again.')
  assertMayManage(actor, organization.id, member.role_id)

  await assertMayManageEverywhere(actor, member.gotrue_id)

  return saveInvitation(
    {
      organization_id: organization.id,
      invited_email: member.primary_email,
      role_id: member.role_id,
      resets_password: true,
    },
    actor.id,
    1
  )
}

export async function deleteInvitation(
  actor: Caller,
  slug: string,
  id: number
): Promise<Invitation | null> {
  const organization = await organizationBySlug(slug)
  assertMayManage(actor, organization.id)
  const rows = await query<Invitation>({
    query: `DELETE FROM _socket_metadata.organization_invitations
            WHERE id = $1 AND organization_id = $2 RETURNING *`,
    parameters: [id, organization.id],
  })
  if (!rows[0]) return null
  const token = readSecret(rows[0].token, invitationSeal(rows[0]))
  if (token) retireRecords([`invitation:${token}`])
  return rows[0]
}

export const isInvitationToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{48}$/.test(value)

export async function findInvitation(token: string): Promise<Invitation | null> {
  if (!isInvitationToken(token)) return null
  const rows = await query<Invitation>({
    query: `${INVITATION_QUERY} WHERE i.token_hash = $1`,
    parameters: [hashInvitationToken(token)],
  })
  return rows.map(openInvitation).find((row) => row?.token === token) ?? null
}

export const isInvitationOpen = (invitation: Invitation, now = Date.now()) =>
  invitation.status === 'pending' && new Date(invitation.expires_at).getTime() > now

export type AcceptedInvitation = { accountId: string; organizationSlug: string; created: boolean }

/**
 * Uses an invitation. A new person chooses a password and gets a login. Someone who already has
 * a login must be signed in with it (`signedInAs`). A reset link sets a new password.
 */
export async function acceptInvitation(
  token: string,
  input: { password?: unknown; first_name?: unknown; last_name?: unknown },
  signedInAs: string | null
): Promise<AcceptedInvitation> {
  const invitation = await findInvitation(token)
  if (!invitation || !isInvitationOpen(invitation)) {
    throw new TeamError(410, 'This link is no longer valid. Ask for a new one.')
  }
  const existing = await getAccountByLogin(invitation.invited_email)
  const isNew = !existing
  if (existing && !invitation.resets_password && signedInAs !== existing.id) {
    throw new TeamError(401, `Sign in as ${existing.email} first, then open this link again`)
  }
  if (invitation.resets_password && (!existing || existing.is_server_login)) {
    throw new TeamError(400, 'This link cannot be used')
  }
  let passwordHash: string | undefined
  if (isNew || invitation.resets_password) {
    const problem = passwordProblem(input.password)
    if (problem) throw new TeamError(400, problem)
    passwordHash = await hashPassword(input.password as string)
  }

  // A role-granting invitation (one that does not set a password) would leave an existing
  // passwordless login holding an elevated role, which company sign-in then sends to a password it
  // does not have. Refuse it here, before the link is spent, while owner logins may not be opened.
  if (
    existing &&
    !invitation.resets_password &&
    atLeast(invitation.role_id, ROLE.ADMINISTRATOR) &&
    hasNoPassword(existing) &&
    companyOwnerLoginsBlocked()
  ) {
    throw new TeamError(400, NO_PASSWORD_FOR_ELEVATION)
  }

  // Claim the invitation before anything changes, so that a link cannot be used twice at once
  const claimed = await query({
    query: `UPDATE _socket_metadata.organization_invitations SET status = 'accepted'
            WHERE id = $1 AND status = 'pending' RETURNING id`,
    parameters: [invitation.id],
  })
  if (claimed.length === 0) throw new TeamError(410, 'This link was already used')
  retireRecords([`invitation:${token}`])

  let accountId: string
  if (existing) {
    accountId = existing.id
    if (invitation.resets_password) {
      await saveAccount(accountId, {
        ...NO_TWO_STEP,
        password_hash: passwordHash,
        sessions_valid_from_ms: Date.now(),
      })
    }
  } else {
    accountId = await createAccount(invitation.invited_email, passwordHash as string, input)
  }

  if (!invitation.resets_password) {
    await saveMember({
      organization_id: invitation.organization_id,
      gotrue_id: accountId,
      email: invitation.invited_email,
      role_id: invitation.role_id,
    })
    // An explicit invitation is an owner choosing to let this address in, so it may sign in with
    // the company provider again.
    unblockCompanyEmail(invitation.invited_email)
  }
  invalidateDirectory()
  return { accountId, organizationSlug: invitation.organization_slug, created: isNew }
}

async function createAccount(
  email: string,
  password_hash: string,
  names: { first_name?: unknown; last_name?: unknown }
): Promise<string> {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 100) : '')
  const id = randomUUID()
  // A row with this address that Socket did not write is nobody's login, and in the way
  await query({
    query: `DELETE FROM _socket_metadata.dashboard_users
            WHERE email = $1 AND gotrue_id <> '${SERVER_LOGIN_ID}'`,
    parameters: [email],
  })
  await query({
    query: `INSERT INTO _socket_metadata.dashboard_users
              (gotrue_id, email, first_name, last_name, password_hash, signature)
            VALUES ($1, $2, $3, $4, $5, $6)`,
    parameters: [
      id,
      email,
      text(names.first_name),
      text(names.last_name),
      password_hash,
      signAccount({
        id,
        email,
        username: null,
        password_hash,
        totp_secret: null,
        totp_enabled_at: null,
        sessions_valid_from_ms: 0,
      }),
    ],
  })
  return id
}

/**
 * A dashboard login with no password, for someone a company identity provider vouches for. They
 * sign in only through that provider, never with a password, so password_hash stays null. Signed
 * like any other account, so the directory believes it.
 */
async function createPasswordlessAccount(
  email: string,
  names: { first_name?: unknown; last_name?: unknown }
): Promise<string> {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 100) : '')
  const id = randomUUID()
  // A row with this address that Socket did not write is nobody's login, and in the way
  await query({
    query: `DELETE FROM _socket_metadata.dashboard_users
            WHERE email = $1 AND gotrue_id <> '${SERVER_LOGIN_ID}'`,
    parameters: [email],
  })
  await query({
    query: `INSERT INTO _socket_metadata.dashboard_users
              (gotrue_id, email, first_name, last_name, password_hash, signature)
            VALUES ($1, $2, $3, $4, NULL, $5)`,
    parameters: [
      id,
      email,
      text(names.first_name),
      text(names.last_name),
      signAccount({
        id,
        email,
        username: null,
        password_hash: null,
        totp_secret: null,
        totp_enabled_at: null,
        sessions_valid_from_ms: 0,
      }),
    ],
  })
  return id
}

/**
 * Thrown when company sign-in will not open a session and the person must finish with their
 * password (and second step): an account with two-step sign-in on, or an administrator or owner
 * login while the owner option is off. The callback turns this into a redirect to the password
 * sign-in, which asks for the code too. Separate from a plain failure so the message can say so.
 */
export class UsePasswordInstead extends TeamError {
  constructor(message: string) {
    super(403, message)
  }
}

/**
 * Thrown when a provider account has the address of a login that another provider account already
 * opens, or that a different account opened before. Only an owner knows whether it is the same
 * person, so the account is held on the Company sign-in page and nobody is signed in meanwhile. The
 * callback turns this into a neutral marker on the sign-in page.
 */
export class OtherAccount extends TeamError {
  constructor(message: string) {
    super(403, message)
  }
}

/**
 * The addresses of logins that have no password but hold an administrator or owner role in some
 * organization. Turning off "company sign-in may open owner logins" while one of these exists would
 * lock them out, so the setting's guard names them. Only genuine (server-signed) roles count.
 */
export async function elevatedPasswordlessEmails(): Promise<string[]> {
  const rows = await query<MemberRow>({
    query: `${MEMBER_QUERY} WHERE m.role_id <= $1 AND u.password_hash IS NULL
              AND coalesce(u.is_server_login, false) = false`,
    parameters: [ROLE.ADMINISTRATOR],
  })
  const emails = new Set<string>()
  for (const member of believedMembers(rows)) emails.add(member.primary_email)
  return [...emails]
}

/** One genuine (server-signed) membership of a person: which organization and at what role. */
type GenuineMembership = { organization_id: number; role_id: number }

/**
 * Every genuine membership the person holds, across all organizations. A row Socket did not sign
 * is dropped (it "gives nobody anything"). This does not catch: a read that fails throws, so the
 * caller refuses rather than treating a database error as "no membership".
 */
export async function genuineMembershipsOf(memberId: string): Promise<GenuineMembership[]> {
  const rows = await query<MemberRow>({
    query: `${MEMBER_QUERY} WHERE (m.gotrue_id = $1 OR m.id::text = $1)`,
    parameters: [memberId],
  })
  return believedMembers(rows).map((row) => ({
    organization_id: row.organization_id,
    role_id: row.role_id,
  }))
}

/** What company sign-in should do with an existing account, given its genuine memberships. */
export type CompanyLoginOutcome =
  | { outcome: 'ok' }
  | { outcome: 'add_baseline' }
  | { outcome: 'use_password'; reason: 'two_step' | 'elevated_role' }

/**
 * The decision for an account that already has a login, kept pure so it can be tested without a
 * database. Two-step wins over everything: such a person finishes with their password and code.
 * Otherwise, unless the owner has turned owner logins on, a person whose highest genuine role in
 * ANY organization is administrator or owner is sent to their password, so taking over the provider
 * cannot open an elevated login. A domain rule's role is added only for a person with no genuine
 * membership in the server organization yet; an existing server-organization member keeps the role
 * they were already given.
 */
export function companyLoginDecision(input: {
  hasTwoStep: boolean
  memberships: GenuineMembership[]
  allowOwnerLogins: boolean
}): CompanyLoginOutcome {
  if (input.hasTwoStep) return { outcome: 'use_password', reason: 'two_step' }
  if (!input.allowOwnerLogins && input.memberships.length > 0) {
    // A lower role number is more powerful, so the smallest is the highest role anywhere.
    const highest = Math.min(...input.memberships.map((m) => m.role_id))
    if (atLeast(highest, ROLE.ADMINISTRATOR)) {
      return { outcome: 'use_password', reason: 'elevated_role' }
    }
  }
  const inServerOrg = input.memberships.some((m) => m.organization_id === SERVER_ORGANIZATION_ID)
  return inServerOrg ? { outcome: 'ok' } : { outcome: 'add_baseline' }
}

/**
 * The account that company sign-in should sign in, given a provider-verified email and the role
 * a domain rule grants. A new address becomes a passwordless account in the server organization
 * at that role. An address that already has a login keeps the login and, crucially, the role it
 * was already given: a domain rule only grants a baseline to people new to the dashboard, so it
 * can never raise a member above their invitation nor lower an owner or administrator. The caller
 * has already checked, against the identity provider, that the address belongs to the company.
 */
export async function ensureCompanyMember(
  email: string,
  names: { first_name?: unknown; last_name?: unknown },
  role: Role,
  options: { allowOwnerLogins?: boolean; issuer?: string; sub?: string } = {}
): Promise<string> {
  const address = normalizeEmail(email)
  const { issuer, sub } = options
  const bindable = typeof issuer === 'string' && issuer !== '' && typeof sub === 'string' && sub !== ''
  // An owner who removed this person meant it: a domain rule must not bring them back. Only an
  // explicit invitation (which clears the block) lets the address in again.
  if (isCompanyEmailBlocked(address)) {
    throw new TeamError(403, 'This address was removed from the dashboard and must be invited again.')
  }
  // The account decides, not its address: a login keeps signing in with the provider account bound
  // to it even if that account's address changes, and a new address does not open a login that
  // somebody else had under it. Fall back to the address only for an account not bound yet.
  let existing = bindable ? await getAccountByHolder(issuer, sub) : null
  if (!existing) existing = await getAccountByLogin(address)
  if (existing?.is_server_login) {
    throw new TeamError(409, 'That address is the server login and cannot be used for company sign-in.')
  }
  if (existing) {
    // Reads the person's genuine memberships everywhere, then decides. The read throws on failure,
    // so a database error refuses rather than quietly opening a login.
    const decision = companyLoginDecision({
      hasTwoStep: hasTwoStep(existing),
      memberships: await genuineMembershipsOf(existing.id),
      allowOwnerLogins: options.allowOwnerLogins === true,
    })
    if (decision.outcome === 'use_password') {
      throw new UsePasswordInstead(
        decision.reason === 'two_step'
          ? 'This account uses two-step sign-in. Sign in with your password and code.'
          : 'Company sign-in is turned off for administrator and owner logins. Sign in with your password.'
      )
    }
    if (bindable) {
      // The claim compares and writes inside one lock, so two provider accounts arriving together
      // for the same address cannot both open this login: the first binds, the rest wait.
      const outcome = claimCompanyAccount(existing.id, issuer, sub, address, {
        issuer,
        sub,
        email: existing.email,
        name: displayName(names),
        at: new Date().toISOString(),
      })
      if (outcome === 'waiting') {
        throw new OtherAccount(
          'Another account at your provider has the address of this login. An owner can let it in on the Company sign-in page.'
        )
      }
    }
    if (decision.outcome === 'ok') return existing.id
    // No genuine server-organization membership yet (a row Socket did not sign does not count):
    // give the baseline the domain rule grants.
    await saveMember({
      organization_id: SERVER_ORGANIZATION_ID,
      gotrue_id: existing.id,
      email: existing.email,
      role_id: role,
    })
    return existing.id
  }
  // A brand-new login. A removed person's provider account cannot open one under a new address.
  if (bindable && accountGone(issuer, sub) !== null) {
    throw new TeamError(403, 'This address was removed from the dashboard and must be invited again.')
  }
  const id = await createPasswordlessAccount(address, names)
  await saveMember({
    organization_id: SERVER_ORGANIZATION_ID,
    gotrue_id: id,
    email: address,
    role_id: role,
  })
  if (bindable) {
    const outcome = claimCompanyAccount(id, issuer, sub, address, {
      issuer,
      sub,
      email: address,
      name: displayName(names),
      at: new Date().toISOString(),
    })
    // A brand-new login cannot already hold this account, so a claim only waits if another login
    // took the account in the same instant; hand that to an owner rather than open a second login.
    if (outcome === 'waiting') {
      throw new OtherAccount(
        'Another account at your provider has this address. An owner can let it in on the Company sign-in page.'
      )
    }
  }
  return id
}

/** The name to show on the waiting list, from the provider's given and family names. */
function displayName(names: { first_name?: unknown; last_name?: unknown }): string {
  const parts = [names.first_name, names.last_name].filter((p): p is string => typeof p === 'string' && p !== '')
  return parts.join(' ').trim()
}

/** The account a provider account is bound to, if that login still exists. */
async function getAccountByHolder(issuer: string, sub: string): Promise<Account | null> {
  const id = holderOfAccount(issuer, sub)
  return id ? getAccount(id) : null
}

/**
 * Refuses a passwordless (company-only) caller from creating an organization they would own, while
 * company sign-in may not open owner logins: they would otherwise be locked out of the owner login
 * they just made. Call it before the organization is created. The server login is always exempt.
 */
export async function assertMayBecomeOwner(caller: Caller): Promise<void> {
  if (caller.isServerLogin || !companyOwnerLoginsBlocked()) return
  const account = await getAccount(caller.id)
  if (account && hasNoPassword(account)) throw new TeamError(400, NO_PASSWORD_TO_OWN)
}

/** After someone made an organization: they own it. The server login owns all of them anyway. */
export async function addOwner(organizationId: number, caller: Caller): Promise<void> {
  if (caller.isServerLogin) return
  await saveMember({
    organization_id: organizationId,
    gotrue_id: caller.id,
    email: caller.email,
    role_id: ROLE.OWNER,
  })
}

export type { Role }
