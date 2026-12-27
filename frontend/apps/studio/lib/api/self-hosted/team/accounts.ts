/**
 * The people who can sign in to the dashboard: their passwords, their second step and their
 * place in the organizations. Everything here is stored in `_socket_metadata`.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'

import { ensureMetadataSchema, getSocketOrganizationBySlug } from '../metadata'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from '../query'
import { type Caller, invalidateDirectory, roleIn } from './directory'
import { hashPassword, passwordProblem, verifyPassword } from './passwords'
import { atLeast, isRole, ROLE, type Role, roleName } from './roles'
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
}

const COLUMNS = `gotrue_id AS id, email, username, first_name, last_name, password_hash,
  is_server_login, totp_secret, totp_pending_secret, totp_enabled_at, totp_last_step::text,
  recovery_codes, last_sign_in_at, created_at`

export const normalizeEmail = (email: string) => email.trim().toLowerCase()

export const isEmail = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) &&
  value.length <= 254

/** The account that signs in with this email address or username, if there is one. */
export async function getAccountByLogin(login: string): Promise<Account | null> {
  const rows = await query<Account>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.dashboard_users
            WHERE email = $1 OR lower(username) = $1 ORDER BY (email = $1) DESC LIMIT 1`,
    parameters: [normalizeEmail(login)],
  })
  return rows[0] ?? null
}

export async function getAccount(id: string): Promise<Account | null> {
  const rows = await query<Account>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.dashboard_users WHERE gotrue_id = $1`,
    parameters: [id],
  })
  return rows[0] ?? null
}

export async function getServerLoginAccount(): Promise<Account | null> {
  const rows = await query<Account>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.dashboard_users WHERE is_server_login`,
  })
  return rows[0] ?? null
}

export async function recordSignIn(id: string): Promise<void> {
  await query({
    query: `UPDATE _socket_metadata.dashboard_users SET last_sign_in_at = NOW() WHERE gotrue_id = $1`,
    parameters: [id],
  })
}

/**
 * Sessions carry the time they started on Studio's clock, so the time before which they no
 * longer count is taken from the same clock. A session started after this is not affected.
 */
const CUT_OFF = (parameter: string) => `to_timestamp(${parameter}::double precision / 1000)`

/** Ends every session of this person, on every device. */
export async function endSessions(id: string): Promise<void> {
  await query({
    query: `UPDATE _socket_metadata.dashboard_users SET sessions_valid_from = ${CUT_OFF('$2')} WHERE gotrue_id = $1`,
    parameters: [id, Date.now()],
  })
  invalidateDirectory()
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
  const passwordHash = await hashPassword(newPassword as string)
  await query({
    query: `UPDATE _socket_metadata.dashboard_users
            SET password_hash = $2, sessions_valid_from = ${CUT_OFF('$3')}
            WHERE gotrue_id = $1`,
    parameters: [id, passwordHash, Date.now()],
  })
  invalidateDirectory()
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
  const rows = await query<Account>({
    query: `UPDATE _socket_metadata.dashboard_users
            SET first_name = coalesce($2, first_name), last_name = coalesce($3, last_name),
                username = coalesce(nullif($4, ''), username)
            WHERE gotrue_id = $1 RETURNING ${COLUMNS}`,
    parameters: [id, text(updates.first_name, 100), text(updates.last_name, 100), username],
  })
  await query({
    query: `UPDATE _socket_metadata.organization_members SET username = $2 WHERE gotrue_id = $1`,
    parameters: [id, rows[0].username],
  })
  invalidateDirectory()
  return rows[0]
}

// ---------------------------------------------------------------------------
// The second step: a code from an authenticator app
// ---------------------------------------------------------------------------

function sealKey(): Buffer {
  return createHmac('sha256', process.env.AUTH_JWT_SECRET || 'socket-dashboard')
    .update('socket-dashboard-two-step')
    .digest()
}

/** Authenticator secrets are stored encrypted, so that a copy of the table alone is no use. */
export function seal(text: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', sealKey(), iv)
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return `s1.${iv.toString('base64url')}.${body.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`
}

export function unseal(sealed: string | null | undefined): string | null {
  const [version, iv, body, tag] = (sealed ?? '').split('.')
  if (version !== 's1' || !iv || !body || !tag) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', sealKey(), Buffer.from(iv, 'base64url'))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([
      decipher.update(Buffer.from(body, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    return null
  }
}

export const hasTwoStep = (account: Account) => !!account.totp_enabled_at && !!account.totp_secret

/** Makes a new secret to scan. Nothing changes for signing in until a code confirms it. */
export async function startTwoStep(id: string): Promise<{ secret: string; uri: string }> {
  const account = await getAccount(id)
  if (!account) throw new TeamError(404, 'This login no longer exists')
  if (hasTwoStep(account)) throw new TeamError(409, 'Two-step sign-in is already on')

  const secret = newTotpSecret()
  await query({
    query: `UPDATE _socket_metadata.dashboard_users SET totp_pending_secret = $2 WHERE gotrue_id = $1`,
    parameters: [id, seal(secret)],
  })
  return { secret, uri: totpUri(secret, account.email) }
}

/** Turns two-step sign-in on once the app shows the right code. Returns the recovery codes. */
export async function confirmTwoStep(id: string, code: unknown): Promise<string[]> {
  const account = await getAccount(id)
  if (!account) throw new TeamError(404, 'This login no longer exists')
  if (hasTwoStep(account)) throw new TeamError(409, 'Two-step sign-in is already on')

  const secret = unseal(account.totp_pending_secret)
  if (!secret) throw new TeamError(400, 'Start again: there is no code waiting to be confirmed')
  const step = matchTotp(secret, code)
  if (step === null)
    throw new TeamError(400, 'That code is not right. Check the app and try again.')

  const recoveryCodes = newRecoveryCodes()
  await query({
    query: `UPDATE _socket_metadata.dashboard_users
            SET totp_secret = totp_pending_secret, totp_pending_secret = NULL,
                totp_enabled_at = NOW(), totp_last_step = $2::bigint, recovery_codes = $3::jsonb
            WHERE gotrue_id = $1`,
    parameters: [id, step, JSON.stringify(recoveryCodes.map(hashRecoveryCode))],
  })
  invalidateDirectory()
  return recoveryCodes
}

export async function turnOffTwoStep(id: string): Promise<void> {
  await query({
    query: `UPDATE _socket_metadata.dashboard_users
            SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL,
                totp_last_step = NULL, recovery_codes = '[]'::jsonb
            WHERE gotrue_id = $1`,
    parameters: [id],
  })
  invalidateDirectory()
}

/**
 * Checks the second step: a code from the app, or one of the recovery codes. A code from the
 * app works once, and a recovery code is gone after it is used.
 */
export async function checkSecondStep(
  account: Account,
  code: unknown
): Promise<false | 'app' | 'recovery'> {
  const secret = unseal(account.totp_secret)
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

  if (looksLikeRecoveryCode(code)) {
    const rows = await query({
      query: `UPDATE _socket_metadata.dashboard_users SET recovery_codes = recovery_codes - $2::text
              WHERE gotrue_id = $1 AND recovery_codes ? $2::text RETURNING id`,
      parameters: [account.id, hashRecoveryCode(code)],
    })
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

const MEMBER_QUERY = `
  SELECT m.id, m.gotrue_id, coalesce(u.email, m.primary_email) AS primary_email,
         coalesce(u.username, m.username, split_part(m.primary_email, '@', 1)) AS username,
         m.role_id, m.created_at, u.gotrue_id IS NOT NULL AS has_login,
         coalesce(u.is_server_login, false) AS is_server_login,
         u.totp_enabled_at IS NOT NULL AS mfa_enabled, u.last_sign_in_at
  FROM _socket_metadata.organization_members m
  LEFT JOIN _socket_metadata.dashboard_users u ON u.gotrue_id = m.gotrue_id
`

export async function listMembers(slug: string): Promise<TeamMember[]> {
  const organization = await organizationBySlug(slug)
  return query<TeamMember>({
    query: `${MEMBER_QUERY} WHERE m.organization_id = $1 ORDER BY m.role_id, m.id`,
    parameters: [organization.id],
  })
}

async function memberOf(organizationId: number, memberId: string): Promise<TeamMember> {
  const rows = await query<TeamMember>({
    query: `${MEMBER_QUERY} WHERE m.organization_id = $1 AND (m.gotrue_id = $2 OR m.id::text = $2)
            ORDER BY (m.gotrue_id = $2) DESC LIMIT 1`,
    parameters: [organizationId, memberId],
  })
  if (!rows[0]) throw new TeamError(404, 'Member not found')
  return rows[0]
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

  await query({
    query: `UPDATE _socket_metadata.organization_members SET role_id = $1, project_scoped_roles = '[]'::jsonb WHERE id = $2`,
    parameters: [role, member.id],
  })
  invalidateDirectory()
  return { ...member, role_id: role }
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

  await query({
    query: `DELETE FROM _socket_metadata.organization_members WHERE id = $1`,
    parameters: [member.id],
  })
  if (member.has_login) {
    await query({
      query: `DELETE FROM _socket_metadata.dashboard_users u
              WHERE u.gotrue_id = $1 AND NOT u.is_server_login
                AND NOT EXISTS (SELECT 1 FROM _socket_metadata.organization_members m WHERE m.gotrue_id = u.gotrue_id)`,
      parameters: [member.gotrue_id],
    })
  }
  invalidateDirectory()
  return member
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
  await turnOffTwoStep(member.gotrue_id)
  await endSessions(member.gotrue_id)
  return member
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

export async function listInvitations(slug: string): Promise<Invitation[]> {
  const organization = await organizationBySlug(slug)
  return query<Invitation>({
    query: `${INVITATION_QUERY} WHERE i.organization_id = $1 AND i.status = 'pending' AND i.expires_at > NOW() ORDER BY i.id DESC`,
    parameters: [organization.id],
  })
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
  const members = await query({
    query: `SELECT 1 FROM _socket_metadata.organization_members m
            JOIN _socket_metadata.dashboard_users u ON u.gotrue_id = m.gotrue_id
            WHERE m.organization_id = $1 AND u.email = $2`,
    parameters: [organization.id, invitedEmail],
  })
  if (members.length > 0) throw new TeamError(409, 'That person is already a member')

  // One open invitation per person: a new one replaces the old link
  await query({
    query: `DELETE FROM _socket_metadata.organization_invitations
            WHERE organization_id = $1 AND invited_email = $2 AND status = 'pending'`,
    parameters: [organization.id, invitedEmail],
  })
  const token = randomBytes(24).toString('hex')
  await query({
    query: `INSERT INTO _socket_metadata.organization_invitations
              (organization_id, invited_email, role_id, token, invited_by)
            VALUES ($1, $2, $3, $4, $5)`,
    parameters: [organization.id, invitedEmail, role, token, actor.id],
  })
  return (await findInvitation(token)) as Invitation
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

  await query({
    query: `DELETE FROM _socket_metadata.organization_invitations
            WHERE organization_id = $1 AND invited_email = $2 AND status = 'pending'`,
    parameters: [organization.id, member.primary_email],
  })
  const token = randomBytes(24).toString('hex')
  await query({
    query: `INSERT INTO _socket_metadata.organization_invitations
              (organization_id, invited_email, role_id, token, invited_by, resets_password, expires_at)
            VALUES ($1, $2, $3, $4, $5, TRUE, NOW() + INTERVAL '1 day')`,
    parameters: [organization.id, member.primary_email, member.role_id, token, actor.id],
  })
  return (await findInvitation(token)) as Invitation
}

export async function deleteInvitation(slug: string, id: number): Promise<Invitation | null> {
  const organization = await organizationBySlug(slug)
  const rows = await query<{ invited_email: string; role_id: number }>({
    query: `DELETE FROM _socket_metadata.organization_invitations
            WHERE id = $1 AND organization_id = $2 RETURNING invited_email, role_id`,
    parameters: [id, organization.id],
  })
  return (rows[0] as unknown as Invitation) ?? null
}

export const isInvitationToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{48}$/.test(value)

export async function findInvitation(token: string): Promise<Invitation | null> {
  if (!isInvitationToken(token)) return null
  const rows = await query<Invitation>({
    query: `${INVITATION_QUERY} WHERE i.token = $1`,
    parameters: [token],
  })
  return rows[0] ?? null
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
  let accountId: string
  let created = false

  if (existing && !invitation.resets_password) {
    if (signedInAs !== existing.id) {
      throw new TeamError(401, `Sign in as ${existing.email} first, then open this link again`)
    }
    accountId = existing.id
  } else {
    const problem = passwordProblem(input.password)
    if (problem) throw new TeamError(400, problem)
    const passwordHash = await hashPassword(input.password as string)

    if (existing) {
      if (existing.is_server_login) throw new TeamError(400, 'This link cannot be used')
      accountId = existing.id
      await query({
        query: `UPDATE _socket_metadata.dashboard_users
                SET password_hash = $2, sessions_valid_from = ${CUT_OFF('$3')},
                    totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL,
                    totp_last_step = NULL, recovery_codes = '[]'::jsonb
                WHERE gotrue_id = $1`,
        parameters: [accountId, passwordHash, Date.now()],
      })
    } else {
      const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 100) : '')
      accountId = randomUUID()
      created = true
      await query({
        query: `INSERT INTO _socket_metadata.dashboard_users (gotrue_id, email, first_name, last_name, password_hash)
                VALUES ($1, $2, $3, $4, $5)`,
        parameters: [
          accountId,
          invitation.invited_email,
          text(input.first_name),
          text(input.last_name),
          passwordHash,
        ],
      })
    }
  }

  // Claim the invitation before giving the role, so that a link cannot be used twice at once
  const claimed = await query({
    query: `UPDATE _socket_metadata.organization_invitations SET status = 'accepted'
            WHERE id = $1 AND status = 'pending' RETURNING id`,
    parameters: [invitation.id],
  })
  if (claimed.length === 0) throw new TeamError(410, 'This link was already used')

  if (!invitation.resets_password) {
    await query({
      query: `INSERT INTO _socket_metadata.organization_members
                (organization_id, primary_email, username, role_id, gotrue_id)
              VALUES ($1, $2, split_part($2, '@', 1), $3, $4)
              ON CONFLICT (organization_id, primary_email)
              DO UPDATE SET role_id = EXCLUDED.role_id, gotrue_id = EXCLUDED.gotrue_id`,
      parameters: [
        invitation.organization_id,
        invitation.invited_email,
        invitation.role_id,
        accountId,
      ],
    })
  }
  invalidateDirectory()
  return { accountId, organizationSlug: invitation.organization_slug, created }
}

/** After someone made an organization: they own it. The server login owns all of them anyway. */
export async function addOwner(organizationId: number, caller: Caller): Promise<void> {
  if (caller.isServerLogin) return
  await query({
    query: `INSERT INTO _socket_metadata.organization_members
              (organization_id, primary_email, username, role_id, gotrue_id)
            VALUES ($1, $2, split_part($2, '@', 1), ${ROLE.OWNER}, $3)
            ON CONFLICT (organization_id, primary_email) DO UPDATE SET role_id = ${ROLE.OWNER}, gotrue_id = EXCLUDED.gotrue_id`,
    parameters: [organizationId, caller.email, caller.id],
  })
  invalidateDirectory()
}

export type { Role }
